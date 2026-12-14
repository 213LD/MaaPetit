//! 内置 Streamable HTTP MCP 桥接服务（`/mcp` 与 `/api/mcp`）
//!
//! 在客户端默认启动的本地 Web 服务（`127.0.0.1:12701`）上直接暴露 MCP `2025-06-18` JSON-RPC 2.0 端点，
//! 内部惰性拉起并长连接复用单个内置 `python -u -m maapetit.mcp` 工作进程，
//! 使配置热读写、实时游戏角色运动操控与 `M` 大地图操控开箱即用且保持 OCR/控制器热态。

use std::io::{BufRead, BufReader, Write};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};

use axum::{
    http::{header, HeaderMap, StatusCode},
    response::IntoResponse,
    Json,
};
use serde_json::{json, Value};

struct McpWorker {
    base_dir: PathBuf,
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

impl McpWorker {
    fn resolve_python(base_dir: &Path) -> PathBuf {
        #[cfg(windows)]
        let candidates = [
            base_dir.join("python").join("python.exe"),
            base_dir.join(".venv").join("Scripts").join("python.exe"),
        ];
        #[cfg(not(windows))]
        let candidates = [
            base_dir.join("python").join("bin").join("python3"),
            base_dir.join(".venv").join("bin").join("python3"),
        ];
        for cand in candidates {
            if cand.is_file() {
                return cand;
            }
        }
        #[cfg(windows)]
        {
            PathBuf::from("python.exe")
        }
        #[cfg(not(windows))]
        {
            PathBuf::from("python3")
        }
    }

    fn spawn(base_dir: &Path) -> Result<Self, String> {
        let python = Self::resolve_python(base_dir);
        let mut cmd = Command::new(&python);
        cmd.args(["-u", "-m", "maapetit.mcp"])
            .current_dir(base_dir)
            .env("MAAPETIT_ROOT", base_dir)
            .env("PYTHONUTF8", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let maafw = base_dir.join("maafw");
        if maafw.is_dir() {
            cmd.env("MAAFW_BINARY_PATH", &maafw);
        }
        #[cfg(windows)]
        {
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("启动内置 MCP Agent 进程失败 ({:?}): {}", python, e))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "无法获取 MCP Agent stdin 管道".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "无法获取 MCP Agent stdout 管道".to_string())?;
        Ok(Self {
            base_dir: base_dir.to_path_buf(),
            child,
            stdin,
            stdout: BufReader::new(stdout),
        })
    }

    fn exchange_blocking(&mut self, req: &Value) -> Result<Value, String> {
        let mut line = serde_json::to_string(req).map_err(|e| e.to_string())?;
        line.push('\n');
        self.stdin
            .write_all(line.as_bytes())
            .map_err(|e| format!("写入 MCP Agent 请求失败: {e}"))?;
        self.stdin
            .flush()
            .map_err(|e| format!("刷新 MCP Agent 请求失败: {e}"))?;

        let mut resp_line = String::new();
        let read_res = self
            .stdout
            .read_line(&mut resp_line)
            .map_err(|e| format!("读取 MCP Agent 响应失败: {e}"))?;
        if read_res == 0 {
            return Err("MCP Agent 子进程已意外退出".to_string());
        }
        serde_json::from_str::<Value>(resp_line.trim())
            .map_err(|e| format!("解析 MCP Agent JSON 响应失败: {e}"))
    }

    fn kill_sync(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

static MCP_WORKER: OnceLock<Arc<Mutex<Option<McpWorker>>>> = OnceLock::new();

fn worker_slot() -> Arc<Mutex<Option<McpWorker>>> {
    MCP_WORKER
        .get_or_init(|| Arc::new(Mutex::new(None)))
        .clone()
}

fn resolve_base_dir(configured_base: &str) -> PathBuf {
    let trimmed = configured_base.trim();
    if !trimmed.is_empty() {
        let p = PathBuf::from(trimmed);
        if p.is_dir() {
            return p;
        }
    }
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .unwrap_or_else(|| PathBuf::from("."))
}

fn dispatch_single_blocking(base_dir: &Path, msg: &Value) -> Result<Option<Value>, String> {
    let Some(obj) = msg.as_object() else {
        return Ok(Some(json!({
            "jsonrpc": "2.0",
            "id": Value::Null,
            "error": { "code": -32600, "message": "Invalid Request" }
        })));
    };
    if !obj.contains_key("id") {
        return Ok(None);
    }

    let slot = worker_slot();
    let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
    let needs_respawn = match guard.as_mut() {
        Some(w) => w.base_dir != base_dir || matches!(w.child.try_wait(), Ok(Some(_)) | Err(_)),
        None => true,
    };
    if needs_respawn {
        if let Some(mut old) = guard.take() {
            old.kill_sync();
        }
        *guard = Some(McpWorker::spawn(base_dir)?);
    }

    let worker = guard.as_mut().expect("worker initialized");
    match worker.exchange_blocking(msg) {
        Ok(reply) => Ok(Some(reply)),
        Err(err) => {
            log::warn!("MCP worker exchange failed, resetting worker: {}", err);
            if let Some(mut dead) = guard.take() {
                dead.kill_sync();
            }
            Err(err)
        }
    }
}

pub async fn handle_mcp_get(headers: HeaderMap) -> impl IntoResponse {
    if let Some(accept) = headers.get(header::ACCEPT).and_then(|v| v.to_str().ok()) {
        if accept.contains("text/event-stream") && !accept.contains("application/json") {
            return StatusCode::METHOD_NOT_ALLOWED.into_response();
        }
    }
    (
        StatusCode::OK,
        Json(json!({
            "name": "maapetit",
            "protocolVersion": "2025-06-18",
            "transport": "streamable-http",
            "defaultEnabled": true,
            "status": "ready"
        })),
    )
        .into_response()
}

pub async fn handle_mcp_post(base_path: String, body: Value) -> axum::response::Response {
    let base_dir = resolve_base_dir(&base_path);
    let join_res = tokio::task::spawn_blocking(move || {
        if let Some(arr) = body.as_array() {
            let mut replies = Vec::new();
            for item in arr {
                match dispatch_single_blocking(&base_dir, item) {
                    Ok(Some(rep)) => replies.push(rep),
                    Ok(None) => {}
                    Err(err) => {
                        let id = item.get("id").cloned().unwrap_or(Value::Null);
                        replies.push(json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "error": { "code": -32603, "message": err }
                        }));
                    }
                }
            }
            return (replies.is_empty(), Value::Array(replies));
        }

        match dispatch_single_blocking(&base_dir, &body) {
            Ok(Some(reply)) => (false, reply),
            Ok(None) => (true, Value::Null),
            Err(err) => {
                let id = body.get("id").cloned().unwrap_or(Value::Null);
                (
                    false,
                    json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": { "code": -32603, "message": err }
                    }),
                )
            }
        }
    })
    .await;

    match join_res {
        Ok((true, _)) => StatusCode::ACCEPTED.into_response(),
        Ok((false, payload)) => (StatusCode::OK, Json(payload)).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({
                "jsonrpc": "2.0",
                "id": Value::Null,
                "error": { "code": -32603, "message": format!("MCP task join error: {err}") }
            })),
        )
            .into_response(),
    }
}

pub fn shutdown_mcp_bridge() {
    if let Some(slot) = MCP_WORKER.get() {
        if let Ok(mut guard) = slot.lock() {
            if let Some(mut worker) = guard.take() {
                worker.kill_sync();
            }
        }
    }
}
