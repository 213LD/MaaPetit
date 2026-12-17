# AGENTS.md

MaaPetit 仓库的公开开发参考（面向协作者与 Coding Agent）。

## 目录结构

- `src/maapetit/`：Python 3.12 包（`paths.py`、`mcp.py` 及 `agent/` 视觉、动作、常驻辅助、寻路、ONNX 推理）。
- `client/src/`：React 19 + TypeScript + Vite + Zustand 前端（桌面与局域网 Web 共用）。
- `client/src-tauri/`：Rust Tauri 2 Workspace（`src/` 桌面壳 `mxu` -> `MaaPetit.exe`、`crates/maapetit-core/` 核心命令/HDR 色调映射/鼠标守护/Axum Web 服务、`crates/maapetit-daemon/` 无头守护进程）。
- `interface.json`、`tasks/`、`options/`、`resource/`：MaaFramework ProjectInterface v2 清单、Pipeline、模板/模型与 `resource/i18n/` 双语字典。
- `ai/`：随发行包分发给用户的公开 MCP 工具与引导技能。
- `docs/`：`zh-cn/` 与 `en-us/` 1:1 镜像文档、`images/` 共享截图与 `nav.json`。
- `changelog.d/`、`build/`、`scripts/`、`tests/`、`licenses/`：更新日志碎片、依赖/模型锁、校验打包脚本、离线单测与许可。

## 校验与测试命令

按改动范围运行对应离线检查（与 `.github/workflows/ci.yml` 对齐）：

```bash
# 必跑：清单、版本号、锁文件、JSON/Python 语法与 OCR 模型哈希
uv run --no-project python scripts/release.py check

# Python 改动（src/、scripts/、tasks/、options/、resource/、tests/）
uv sync --frozen
uv run --frozen ty check
uv run --frozen pytest -v

# 文档 / MCP 改动（docs/、README*、ai/、src/maapetit/mcp.py）
uv run --frozen pytest tests/test_docs_and_mcp.py -v

# 前端改动（client/src/）
pnpm --dir client install --frozen-lockfile
pnpm --dir client run build
pnpm --dir client test

# Rust 改动（client/src-tauri/）
cargo check --manifest-path client/src-tauri/Cargo.toml --locked
cargo test --manifest-path client/src-tauri/Cargo.toml --lib --locked
```

## 项目硬约束

- **版本号与锁文件**：日常 PR 不修改 `interface.json` 版本号，也不修改三处需保持同步的客户端版本号（`client/package.json`、`client/src-tauri/Cargo.toml`、`client/src-tauri/tauri.conf.json`）。更新 Python 依赖须同步 `uv.lock`，且不向 `[project].dependencies` 引入 `onnxruntime`、`torch` 等重型推理包（推理经 `ort_ctypes.py` 复用 `maafw/onnxruntime_maa.dll`）；更新 `resource/model/ocr/` 须同步 `build/resource-models.lock.json` 与 `THIRD_PARTY_NOTICES.md`。
- **配置兼容**：不要重命名 `tasks/*.json`、`options/*.json` 中已发布的 `name` 键名，避免破坏用户本地 `config/mxu-MaaPetit.json`。
- **前端界面验收**：改动涉及 `client/src/` 前端代码时，提交 PR 必须附上打包构建后的实际界面截图（含受影响页面的亮/暗主题或关键交互状态）。
- **Agent 运行边界**：新增 `@agent_action` / `@agent_recognition` 模块必须在 `src/maapetit/agent/main.py` 显式导入；禁止长阻塞 `time.sleep` 或吞掉 `TaskStopped`；键鼠操作统一经 `Runtime`（配合 `mouse_guard`），按键用逻辑名，坐标兼容 16:9 与 16:10。所有需要体力恢复或进食的任务必须复用 `maapetit.agent.stamina.StaminaService`，禁止在任务内自行实现进食逻辑。
- **双语与文档镜像**：修改 `$` 文案须同步 `resource/i18n/zh_cn.json` 与 `en_us.json`；`docs/zh-cn/` 与 `docs/en-us/` 保持 1:1 路径镜像并维护 `docs/nav.json`，文档正文禁用原始 HTML 标签。
- **更新日志**：用户可见改动或需署名的内部重构在 `changelog.d/<slug>.<feat|opt|fix|refactor|docs>.md` 新增独立碎片（单级 `- ` 列表，无标题），不要直接修改 `CHANGELOG.md`。
- **隐私与仓库卫生**：游戏截图与诊断图入库/保存前必须遮黑右下角玩家 UID（代码中调用 `diagnostics.diagnostic_image(frame, full_frame=True)`）；禁止提交 `.build/`、`artifacts/`、`config/`、`logs/`、`debug/`、密钥、本机路径及个人本地 AI 配置文件（如 `AGENTS.override.md`、`CLAUDE*.md`、`.cursor/`、`.mcp.json` 等）。

## 深入文档

- 系统架构与隐私边界：`docs/zh-cn/develop/architecture.md`
- 本地构建与打包：`docs/zh-cn/develop/build.md`
- Agent 扩展与运行约定：`docs/zh-cn/develop/custom-agent.md`
- Interface / Pipeline / MCP 协议：`docs/zh-cn/protocol/README.md`
- 测试、CI、贡献与文档规范：`docs/zh-cn/develop/testing-and-ci.md`、`docs/zh-cn/develop/contributing.md`、`docs/zh-cn/develop/documentation-guidelines.md`
