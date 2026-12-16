//! 文件操作命令
//!
//! 提供本地文件读取和路径检查功能

use log::debug;
use std::io::{self, BufRead, BufWriter, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use maapetit_storage::{get_app_data_dir, get_exe_directory, normalize_path};
use maapetit_maa::maa_library_filename;

pub mod feedback;

/// 导出 zip 的大小上限（字节）。GitHub issue 附件上限为 25 MB，余量用于导出时仍在增长的日志。
const MAX_ARCHIVE_BYTES: u64 = 24_500_000;
/// 配置和 MaaFW 以外的文本日志最多占用的预算；它们体积小，却是定位问题的基本上下文。
const CONTEXT_BUDGET_BYTES: u64 = 4_500_000;
/// 优先留给失败现场图片的预算。其余预算保证最新运行的 MaaFW 日志，没用完的会互相补位。
const IMAGE_BUDGET_BYTES: u64 = 10_000_000;
/// 剩余预算低于此值时不再保留日志结尾，这么短的片段不足以覆盖一次任务。
const MIN_LOG_TAIL_BYTES: u64 = 256 * 1024;
/// 为导出清单预留的字节数，足够容纳 `MAX_MANIFEST_OMITTED_ROWS` 行未压缩文本。
const MANIFEST_RESERVE_BYTES: u64 = 128 * 1024;
/// 清单里最多列出的被舍弃文件数。
const MAX_MANIFEST_OMITTED_ROWS: usize = 500;
/// 前端诊断快照最多写入的行数。
const MAX_MANIFEST_SUMMARY_LINES: usize = 200;
/// 清单单个字段的最大字符数（防止畸形输入污染清单格式）。
const MAX_MANIFEST_FIELD_CHARS: usize = 512;
/// EOCD 记录（zip 末尾）固定大小。
const ZIP_EOCD_BYTES: u64 = 22;
/// 中央目录每条记录的固定字段大小（不含文件名）。
const ZIP_CENTRAL_DIR_FIXED_BYTES: u64 = 46;
/// 保留最近 N 次导出（含本次），多余的会在每次导出完成后清理。
const MAX_EXPORTS_TO_KEEP: usize = 10;
/// 需要随日志一起清空的调试产物子目录（含 MaaFW 与客户端写入的现场/调试/校准/遥测产物）。
const DEBUG_ARTIFACT_DIRS: [&str; 4] = ["on_error", "vision", "calibration", "route_telemetry"];
/// 日志目录名（位于应用数据目录下）。
const DEBUG_DIR: &str = "debug";
/// 日志导出产物目录名，与 `debug/` 同级，避免下次导出把上次的产物扫进去。
const DEBUG_EXPORTS_DIR: &str = "debug_exports";

#[derive(Clone)]
struct ExportEntry {
    source_path: PathBuf,
    archive_name: String,
}

/// 导出配置时使用的临时目录，离开作用域后自动删除。
struct TempExportDir(PathBuf);

impl Drop for TempExportDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// 配置中可能包含凭据的字段名（比较时忽略大小写、下划线和连字符）。
fn is_sensitive_config_key(key: &str) -> bool {
    let normalized: String = key
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect();

    matches!(
        normalized.as_str(),
        "githubpat"
            | "githubpatencrypted"
            | "githubpatlast4"
            | "cdk"
            | "cdkencrypted"
            | "cdklast4"
            | "token"
            | "accesstoken"
            | "refreshtoken"
            | "password"
            | "passwd"
            | "secret"
            | "apikey"
            | "privatekey"
            | "credential"
            | "credentials"
            | "authorization"
            | "cookie"
            | "url"
            | "headers"
            | "body"
            | "args"
            | "runresultwebhook"
            | "encryptedvalues"
            | "secretref"
    ) || normalized.ends_with("password")
        || normalized.ends_with("secret")
        || normalized.ends_with("token")
        || normalized.ends_with("apikey")
        || normalized.ends_with("privatekey")
}

/// 递归把配置里的敏感值替换为占位符，保留字段名和其余诊断信息。
fn redact_sensitive_config(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::Object(map) => {
            for (key, child) in map.iter_mut() {
                if is_sensitive_config_key(key) {
                    *child = serde_json::Value::String("[REDACTED]".to_string());
                } else {
                    redact_sensitive_config(child);
                }
            }
        }
        serde_json::Value::Array(items) => {
            for item in items {
                redact_sensitive_config(item);
            }
        }
        _ => {}
    }
}

/// 把 config/ 下的 JSON 复制成脱敏副本后再导出，避免 GitHub Token、CDK
/// 等凭据原样进入诊断压缩包。无法解析的文件跳过，不冒险导出未知内容。
fn collect_sanitized_config(
    dir: &Path,
    archive_prefix: &str,
) -> Result<(Vec<ExportEntry>, TempExportDir), String> {
    use std::time::{SystemTime, UNIX_EPOCH};

    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or_default();
    let temp_dir =
        std::env::temp_dir().join(format!("mxu-log-export-{}-{}", std::process::id(), nonce));
    std::fs::create_dir_all(&temp_dir)
        .map_err(|e| format!("创建脱敏临时目录失败 [{}]: {}", temp_dir.display(), e))?;
    let guard = TempExportDir(temp_dir.clone());

    if !dir.is_dir() {
        return Ok((Vec::new(), guard));
    }

    let source_entries = collect_files_recursively(dir, archive_prefix)?;
    let mut entries = Vec::with_capacity(source_entries.len());
    for entry in source_entries {
        // 仅导出可脱敏的 JSON 配置文件，静默跳过 store.lock 等锁文件或非 JSON 产物。
        if !has_extension(&entry.source_path, &["json"]) {
            continue;
        }
        let bytes = match std::fs::read(&entry.source_path) {
            Ok(bytes) => bytes,
            Err(e) => {
                log::warn!("跳过无法读取的配置文件 {}: {}", entry.archive_name, e);
                continue;
            }
        };
        let bytes = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(&bytes);
        let mut value: serde_json::Value = match serde_json::from_slice(bytes) {
            Ok(value) => value,
            Err(e) => {
                log::warn!("跳过无法解析的配置文件 {}: {}", entry.archive_name, e);
                continue;
            }
        };
        redact_sensitive_config(&mut value);

        let relative_path = match entry.source_path.strip_prefix(dir) {
            Ok(path) => path,
            Err(_) => continue,
        };
        let dest = temp_dir.join(relative_path);
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("创建脱敏目录失败 [{}]: {}", parent.display(), e))?;
        }
        let output = serde_json::to_vec_pretty(&value)
            .map_err(|e| format!("序列化脱敏配置失败 [{}]: {}", entry.archive_name, e))?;
        std::fs::write(&dest, output)
            .map_err(|e| format!("写入脱敏配置失败 [{}]: {}", dest.display(), e))?;

        entries.push(ExportEntry {
            source_path: dest,
            archive_name: entry.archive_name,
        });
    }

    Ok((entries, guard))
}

/// 包装真实 writer，统计已写字节数，用于在写入过程中实时查询压缩包大小。
struct CountingWriter<W: Write + Seek> {
    inner: W,
    counter: Arc<AtomicU64>,
}

impl<W: Write + Seek> CountingWriter<W> {
    fn new(inner: W) -> (Self, Arc<AtomicU64>) {
        let counter = Arc::new(AtomicU64::new(0));
        (
            Self {
                inner,
                counter: counter.clone(),
            },
            counter,
        )
    }
}

impl<W: Write + Seek> Write for CountingWriter<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let n = self.inner.write(buf)?;
        self.counter.fetch_add(n as u64, Ordering::Relaxed);
        Ok(n)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

impl<W: Write + Seek> Seek for CountingWriter<W> {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        // counter 是已写字节的**上界**：zip crate 会 seek 回去重写 local header（CRC、
        // 压缩前后大小），重写的字节被 write() 重复计入；写入失败留下的占位 header
        // 也已经进了 counter。上界对预算判断是安全的（只会更早停止写入）。
        self.inner.seek(pos)
    }
}

fn add_file_to_zip<W>(
    zip: &mut zip::ZipWriter<W>,
    path: &Path,
    archive_name: &str,
    options: zip::write::SimpleFileOptions,
    prepared: Option<&[u8]>,
) -> bool
where
    W: Write + Seek,
{
    use std::fs::File;

    let mut file = match File::open(path) {
        Ok(f) => f,
        Err(e) => {
            log::warn!("无法打开文件 {:?}: {}", path, e);
            return false;
        }
    };

    if let Err(e) = zip.start_file(archive_name, options) {
        log::warn!("创建 zip 条目失败 {}: {}", archive_name, e);
        return false;
    }

    let copied = if let Some(bytes) = prepared {
        zip.write_all(bytes)
    } else {
        io::copy(&mut file, zip).map(|_| ())
    };
    if let Err(e) = copied {
        log::warn!("写入 zip 失败 {}: {}", archive_name, e);
        return false;
    }

    true
}

/// zip 每条目的 local header 固定开销（30）+ DEFLATE 帧头 + 余量。
/// 文件名部分在 local header 和中央目录各出现一次，由 `BudgetedZip::entry_overhead` 计入。
const ZIP_LOCAL_HEADER_OVERHEAD: u64 = 64;

/// 计算 deflate 后的字节数——与 zip crate 内部压缩同算法。数据直接丢弃，不占内存。
fn deflated_size(reader: &mut impl io::Read) -> io::Result<u64> {
    use flate2::write::DeflateEncoder;
    use flate2::Compression;

    let mut encoder = DeflateEncoder::new(io::sink(), Compression::default());
    io::copy(reader, &mut encoder)?;
    encoder.try_finish()?;
    Ok(encoder.total_out())
}

/// 从 `start` 打开日志，并跳到下一行开头，避免结尾片段以半行开始。
fn open_log_tail(path: &Path, start: u64) -> io::Result<io::BufReader<std::fs::File>> {
    let mut file = std::fs::File::open(path)?;
    file.seek(SeekFrom::Start(start))?;
    let mut reader = io::BufReader::new(file);
    if start > 0 {
        reader.read_until(b'\n', &mut Vec::new())?;
    }
    Ok(reader)
}

fn sort_newest_first(entries: &mut [ExportEntry]) {
    entries.sort_by_cached_key(|entry| {
        std::cmp::Reverse(entry.source_path.metadata().and_then(|m| m.modified()).ok())
    });
}

enum AddOutcome {
    Added,
    /// 放不下；日志会带上压缩后大小，供估算可保留的结尾长度。
    TooLarge {
        compressed: u64,
    },
    Failed,
}

enum LogFit {
    Whole,
    /// 只放下了结尾，预算已用尽。
    Tail,
    /// 预算已用尽，一点也放不下。
    Omitted,
    /// 文件读不了（比如被占用），不代表预算用尽。
    Unreadable,
}

/// 写入前先算出条目的实际占用，保证压缩包不超过调用方给的累计上限。
struct BudgetedZip<W: Write + Seek> {
    zip: zip::ZipWriter<CountingWriter<W>>,
    written: Arc<AtomicU64>,
    /// finish() 时才写入的 EOCD、清单和累计的中央目录字节。
    finish_reserve: u64,
    options: zip::write::SimpleFileOptions,
    added: usize,
    truncated: Vec<String>,
}

impl<W: Write + Seek> BudgetedZip<W> {
    fn new(writer: W) -> Self {
        let (counting, written) = CountingWriter::new(writer);
        Self {
            zip: zip::ZipWriter::new(counting),
            written,
            finish_reserve: ZIP_EOCD_BYTES + MANIFEST_RESERVE_BYTES,
            options: zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated),
            added: 0,
            truncated: Vec::new(),
        }
    }

    fn used_bytes(&self) -> u64 {
        self.written
            .load(Ordering::Relaxed)
            .saturating_add(self.finish_reserve)
    }

    fn entry_overhead(archive_name: &str) -> u64 {
        ZIP_LOCAL_HEADER_OVERHEAD + ZIP_CENTRAL_DIR_FIXED_BYTES + 2 * archive_name.len() as u64
    }

    /// 上限内还能放下多少压缩后数据。
    fn available(&self, archive_name: &str, limit: u64) -> u64 {
        limit
            .saturating_sub(self.used_bytes())
            .saturating_sub(Self::entry_overhead(archive_name))
    }

    fn record_added(&mut self, archive_name: &str) {
        self.finish_reserve = self
            .finish_reserve
            .saturating_add(ZIP_CENTRAL_DIR_FIXED_BYTES + archive_name.len() as u64);
        self.added += 1;
    }

    fn try_add(&mut self, entry: &ExportEntry, limit: u64) -> AddOutcome {
        let available = self.available(&entry.archive_name, limit);
        let path = &entry.source_path;
        let mut prepared = None;
        let mut options = self.options;

        if is_image_file(path) {
            // 图片已压缩，先用原始大小排除放不下的，免得逐张解码 PNG。
            let Ok(raw_size) = path.metadata().map(|m| m.len()) else {
                return AddOutcome::Failed;
            };
            if raw_size > available {
                return AddOutcome::TooLarge {
                    compressed: raw_size,
                };
            }
            if has_extension(path, &["png"]) {
                let sanitized = std::fs::read(path)
                    .map_err(|error| error.to_string())
                    .and_then(|bytes| maapetit_telemetry::sanitize_png(&bytes));
                match sanitized {
                    Ok(bytes) if bytes.len() as u64 > available => {
                        return AddOutcome::TooLarge {
                            compressed: bytes.len() as u64,
                        };
                    }
                    Ok(bytes) => prepared = Some(bytes),
                    Err(error) => {
                        log::warn!("跳过无法处理的诊断截图 {}: {}", entry.archive_name, error);
                        return AddOutcome::Failed;
                    }
                }
            }
            options = options.compression_method(zip::CompressionMethod::Stored);
        } else {
            let measured = std::fs::File::open(path).and_then(|mut file| deflated_size(&mut file));
            match measured {
                Ok(compressed) if compressed > available => {
                    return AddOutcome::TooLarge { compressed };
                }
                Ok(_) => {}
                Err(error) => {
                    log::warn!("无法读取文件 {:?}: {}", path, error);
                    return AddOutcome::Failed;
                }
            }
        }

        if add_file_to_zip(
            &mut self.zip,
            path,
            &entry.archive_name,
            options,
            prepared.as_deref(),
        ) {
            self.record_added(&entry.archive_name);
            AddOutcome::Added
        } else {
            AddOutcome::Failed
        }
    }

    /// 依次尝试写入，返回没有写入的条目（保持原顺序）。
    fn add_entries(&mut self, entries: Vec<ExportEntry>, limit: u64) -> Vec<ExportEntry> {
        entries
            .into_iter()
            .filter(|entry| !matches!(self.try_add(entry, limit), AddOutcome::Added))
            .collect()
    }

    /// 写入整份日志；放不下时尽量只留结尾（最新内容）。
    fn add_log_or_tail(&mut self, entry: &ExportEntry, limit: u64) -> LogFit {
        match self.try_add(entry, limit) {
            AddOutcome::Added => LogFit::Whole,
            AddOutcome::Failed => LogFit::Unreadable,
            AddOutcome::TooLarge { compressed } => {
                match self.add_log_tail(entry, compressed, limit) {
                    Ok(true) => LogFit::Tail,
                    Ok(false) => LogFit::Omitted,
                    Err(error) => {
                        log::warn!("写入日志结尾失败 {}: {}", entry.archive_name, error);
                        LogFit::Omitted
                    }
                }
            }
        }
    }

    fn add_log_tail(
        &mut self,
        entry: &ExportEntry,
        compressed: u64,
        limit: u64,
    ) -> io::Result<bool> {
        let tail_name = tail_archive_name(&entry.archive_name);
        let available = self.available(&tail_name, limit);
        if available < MIN_LOG_TAIL_BYTES {
            return Ok(false);
        }
        let raw_size = entry.source_path.metadata()?.len();
        // 留 10% 余量，让压缩率随内容变化时通常一次命中；未命中就按实测比例再缩。
        let target = available / 10 * 9;
        let mut keep = scale_bytes(raw_size, target, compressed);
        for _ in 0..3 {
            let start = raw_size.saturating_sub(keep);
            let measured = deflated_size(&mut open_log_tail(&entry.source_path, start)?)?;
            if measured > available {
                keep = scale_bytes(keep, target, measured);
                continue;
            }
            let mut reader = open_log_tail(&entry.source_path, start)?;
            self.zip
                .start_file(tail_name.as_str(), self.options)
                .map_err(io::Error::other)?;
            io::copy(&mut reader, &mut self.zip)?;
            self.record_added(&tail_name);
            self.truncated.push(format!(
                "{} keeps the last {} of {} bytes",
                tail_name, keep, raw_size
            ));
            return Ok(true);
        }
        Ok(false)
    }

    fn finish(mut self, manifest: &str) -> Result<(), String> {
        self.zip
            .start_file("export-manifest.txt", self.options)
            .map_err(|error| error.to_string())?;
        self.zip
            .write_all(manifest.as_bytes())
            .map_err(|error| error.to_string())?;
        self.zip.finish().map_err(|error| error.to_string())?;
        Ok(())
    }
}

/// 结尾片段换名，打开压缩包就能看出它不是完整文件。
fn tail_archive_name(archive_name: &str) -> String {
    match archive_name.strip_suffix(".log") {
        Some(stem) => format!("{}.tail.log", stem),
        None => format!("{}.tail", archive_name),
    }
}

/// `value * numerator / denominator`，中间结果放大到 u128 防溢出。
fn scale_bytes(value: u64, numerator: u64, denominator: u64) -> u64 {
    (u128::from(value) * u128::from(numerator) / u128::from(denominator.max(1))) as u64
}

fn normalize_archive_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

fn collect_files_recursively(dir: &Path, archive_prefix: &str) -> Result<Vec<ExportEntry>, String> {
    if !dir.exists() || !dir.is_dir() {
        return Ok(Vec::new());
    }

    let mut files = Vec::new();
    let mut stack = vec![dir.to_path_buf()];

    while let Some(current_dir) = stack.pop() {
        let entries = match std::fs::read_dir(&current_dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == io::ErrorKind::NotFound && current_dir.as_path() != dir => {
                continue;
            }
            Err(e) => {
                return Err(format!("读取目录失败 [{}]: {}", current_dir.display(), e));
            }
        };

        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_symlink() {
                continue;
            }
            if path.is_dir() {
                if path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|name| {
                        name == super::storage_cleanup::ROTATE_STAGING_DIR_NAME
                            || name.eq_ignore_ascii_case("ai-backups")
                    })
                {
                    continue;
                }
                stack.push(path);
                continue;
            }
            if !path.is_file() {
                continue;
            }

            let relative_path = match path.strip_prefix(dir) {
                Ok(rel) => rel,
                Err(_) => continue,
            };
            let archive_name = if archive_prefix.is_empty() {
                normalize_archive_path(relative_path)
            } else {
                format!(
                    "{}/{}",
                    archive_prefix.trim_end_matches('/'),
                    normalize_archive_path(relative_path)
                )
            };

            files.push(ExportEntry {
                source_path: path,
                archive_name,
            });
        }
    }

    files.sort_by(|a, b| a.archive_name.cmp(&b.archive_name));
    Ok(files)
}

fn is_image_file(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    path.extension()
        .map(|ext| {
            let ext_lower = ext.to_string_lossy().to_lowercase();
            ext_lower == "png" || ext_lower == "jpg" || ext_lower == "jpeg"
        })
        .unwrap_or(false)
}

fn has_extension(path: &Path, extensions: &[&str]) -> bool {
    path.extension()
        .map(|ext| {
            let ext_lower = ext.to_string_lossy().to_lowercase();
            extensions.iter().any(|e| ext_lower == *e)
        })
        .unwrap_or(false)
}

/// 收集 debug 目录下各子文件夹内以指定后缀结尾的文件（递归）
/// 压缩包内路径保留子文件夹层级，例如 on_error/xxx.json
fn collect_debug_subdir_files(
    debug_dir: &Path,
    extensions: &[&str],
) -> Result<Vec<ExportEntry>, String> {
    let entries = std::fs::read_dir(debug_dir)
        .map_err(|e| format!("读取日志目录失败 [{}]: {}", debug_dir.display(), e))?;

    let mut files = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let Some(dir_name) = path.file_name().map(|n| n.to_string_lossy().to_string()) else {
            continue;
        };
        if dir_name == super::storage_cleanup::ROTATE_STAGING_DIR_NAME {
            continue;
        }

        for export in collect_files_recursively(&path, &dir_name)? {
            if has_extension(&export.source_path, extensions) {
                files.push(export);
            }
        }
    }

    files.sort_by(|a, b| a.archive_name.cmp(&b.archive_name));
    Ok(files)
}

/// Include recent collection evidence stored outside debug/, including card icons.
fn collect_recent_collection_files(data_dir: &Path) -> Result<Vec<ExportEntry>, String> {
    let mut files = Vec::new();
    for kind in ["blessing-lock", "blessing-pursuit", "wardrobe"] {
        let directory = data_dir.join("logs").join(kind);
        if !directory.is_dir() {
            continue;
        }
        let mut runs: Vec<_> = std::fs::read_dir(&directory)
            .map_err(|e| format!("读取收集日志目录失败 [{}]: {}", directory.display(), e))?
            .flatten()
            .filter(|entry| entry.path().is_dir())
            .collect();
        // Run names start with YYYYMMDD_HHMMSS; retain the latest two attempts.
        runs.sort_by_key(|entry| std::cmp::Reverse(entry.file_name()));
        for run in runs.into_iter().take(2) {
            let prefix = format!("logs/{}/{}", kind, run.file_name().to_string_lossy());
            files.extend(
                collect_files_recursively(&run.path(), &prefix)?
                    .into_iter()
                    .filter(|entry| {
                        has_extension(&entry.source_path, &["log", "json", "png", "jpg", "jpeg"])
                    }),
            );
        }
    }
    Ok(files)
}

pub fn resolve_local_file_path(filename: &str) -> Result<PathBuf, String> {
    let exe_dir = get_exe_directory()?;
    let file_path = normalize_path(&exe_dir.join(filename).to_string_lossy());
    // 防止路径穿越，确保仍在 exe 目录下
    if !file_path.starts_with(&exe_dir) {
        return Err(format!("非法文件路径: {}", filename));
    }
    Ok(file_path)
}

/// 读取 exe 同目录下的文本文件
pub fn read_local_file(filename: String) -> Result<String, String> {
    let file_path = resolve_local_file_path(&filename)?;
    debug!("Reading local file: {:?}", file_path);

    std::fs::read_to_string(&file_path)
        .map_err(|e| format!("读取文件失败 [{}]: {}", file_path.display(), e))
}

/// 读取 exe 同目录下的二进制文件，返回 base64 编码
pub fn read_local_file_base64(filename: String) -> Result<String, String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};

    let file_path = resolve_local_file_path(&filename)?;
    debug!("Reading local file (base64): {:?}", file_path);

    let data = std::fs::read(&file_path)
        .map_err(|e| format!("读取文件失败 [{}]: {}", file_path.display(), e))?;

    Ok(STANDARD.encode(&data))
}

/// 检查 exe 同目录下的文件是否存在
pub fn local_file_exists(filename: String) -> Result<bool, String> {
    let file_path = resolve_local_file_path(&filename)?;
    Ok(file_path.exists())
}

/// 获取 exe 所在目录路径
pub fn get_exe_dir() -> Result<String, String> {
    let exe_dir = get_exe_directory()?;
    Ok(exe_dir.to_string_lossy().to_string())
}

/// 获取应用数据目录路径
/// - macOS: ~/Library/Application Support/MXU/
/// - Windows/Linux: exe 所在目录
pub fn get_data_dir() -> Result<String, String> {
    let data_dir = get_app_data_dir()?;
    Ok(data_dir.to_string_lossy().to_string())
}

/// 清空目录内容，保留目录本身。返回成功删除的条目数（子目录整体计 1 条）。
///
/// 保留根目录只是为了不改动既有目录结构；MaaFW 写调试产物前会自建父目录，缺失也不会写入失败。
fn clear_dir_contents(dir: &Path) -> u64 {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) => {
            log::debug!("Failed to read debug dir [{}]: {}", dir.display(), e);
            return 0;
        }
    };

    let mut deleted = 0_u64;
    for entry in entries.flatten() {
        let path = entry.path();
        let result = if path.is_dir() {
            std::fs::remove_dir_all(&path)
        } else {
            std::fs::remove_file(&path)
        };

        match result {
            Ok(()) => deleted = deleted.saturating_add(1),
            Err(e) => log::debug!("Failed to delete debug entry [{}]: {}", path.display(), e),
        }
    }

    deleted
}

/// 递归删除 `dir` 及其所有子目录下的 .log 文件，返回删除数量。
/// `exclude_file_name` 匹配的文件名会被跳过（当前会话正在写入的日志）；
/// `preserve_root_maafw_log` 为 true 时额外保留根目录刚重新打开的 `maafw.log`（仅删除轮转出的 `maafw.bak.*.log` 等）。
/// 只删文件不回收空目录，避免改动既有目录结构。
fn remove_log_files_recursively(
    dir: &Path,
    exclude_file_name: Option<&str>,
    preserve_root_maafw_log: bool,
) -> u64 {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) => {
            log::debug!("Failed to read log dir [{}]: {}", dir.display(), e);
            return 0;
        }
    };

    let mut deleted = 0_u64;
    for entry in entries.flatten() {
        let path = entry.path();

        if path.is_dir() {
            deleted = deleted.saturating_add(remove_log_files_recursively(
                &path,
                exclude_file_name,
                false,
            ));
            continue;
        }

        if !path.is_file() {
            continue;
        }

        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };

        let lower = name.to_ascii_lowercase();
        if (!lower.ends_with(".log") && !lower.ends_with(".dmp"))
            || exclude_file_name == Some(name)
            || (preserve_root_maafw_log && lower == "maafw.log")
        {
            continue;
        }

        match std::fs::remove_file(&path) {
            Ok(()) => deleted = deleted.saturating_add(1),
            Err(e) => log::debug!("Failed to delete log file [{}]: {}", path.display(), e),
        }
    }

    deleted
}

fn clear_debug_artifact_subdirs(debug_dir: &Path) -> u64 {
    let mut deleted = 0_u64;
    for dir_name in DEBUG_ARTIFACT_DIRS {
        let artifact_dir = debug_dir.join(dir_name);
        if !artifact_dir.is_dir() {
            continue;
        }
        deleted = deleted.saturating_add(clear_dir_contents(&artifact_dir));
    }
    deleted
}

/// 递归删除 debug 目录（含所有子目录）中的 .log/.dmp 文件，清空 on_error/、vision/、
/// calibration/、route_telemetry/ 内的调试产物，以及 logs/ 任务记录与 debug_exports/
/// 日志导出产物（保留目录本身）。
/// 可选择排除一个当前正在使用的日志文件。返回删除的文件与产物总数。
pub fn clear_log_files(
    state: &maapetit_maa::MaaState,
    exclude_file_name: Option<String>,
    confirmed: bool,
) -> Result<u64, String> {
    if !confirmed {
        return Err("请在设置中确认清理日志文件".to_string());
    }
    let data_dir = get_app_data_dir()?;
    let debug_dir = data_dir.join(DEBUG_DIR);
    let exports_dir = data_dir.join(DEBUG_EXPORTS_DIR);

    let _cleanup_guard = super::storage_cleanup::lock_log_cleanup();
    // 1. 先清理 debug/ 下的产物子目录与空目录，避免后续 configure_logging(debug_dir)
    //    在 MaaFramework 后台 detached 线程遍历 debug/ 时因目录消失而触发 SIGABRT。
    let mut deleted = clear_debug_artifact_subdirs(&debug_dir);
    super::storage_cleanup::remove_empty_subdirs(&debug_dir);

    // 2. 轮转主进程当前打开的 debug/maafw.log -> maafw.bak.*.log 并重新打开新文件，
    //    随后仅删除常规 .log/.dmp 文件（不再删除 debug/ 下的子目录）。
    let rotated = super::storage_cleanup::rotate_active_maafw_log_if_oversized(state, &debug_dir, 1);
    deleted = deleted.saturating_add(remove_log_files_recursively(
        &debug_dir,
        exclude_file_name.as_deref(),
        rotated,
    ));

    if exports_dir.is_dir() {
        deleted = deleted.saturating_add(clear_dir_contents(&exports_dir));
        super::storage_cleanup::remove_empty_subdirs(&exports_dir);
    }
    let task_logs = data_dir.join("logs");
    if task_logs.is_dir() && !task_logs.is_symlink() {
        deleted = deleted.saturating_add(clear_dir_contents(&task_logs));
        super::storage_cleanup::remove_empty_subdirs(&task_logs);
    }
    Ok(deleted)
}

/// Retention applies to individual files; directory timestamps do not expire newer reports.
/// `retention_days == 0` skips age-based expiry while still enforcing per-directory size budgets.
pub async fn cleanup_expired_logs(
    state: Arc<maapetit_maa::MaaState>,
    retention_days: u32,
    exclude_file_name: Option<String>,
) -> Result<u64, String> {
    if ![0, 7, 14, 30, 90].contains(&retention_days) {
        return Err("日志保留时间应为 0、7、14、30 或 90 天".to_string());
    }
    let data_dir = get_app_data_dir()?;
    tokio::task::spawn_blocking(move || {
        let debug_dir = data_dir.join(DEBUG_DIR);
        let rotated = super::storage_cleanup::rotate_active_maafw_log_if_oversized(
            &state,
            &debug_dir,
            super::storage_cleanup::ACTIVE_MAAFW_LOG_ROTATE_BYTES,
        );
        super::storage_cleanup::cleanup_logs_with_policy_with_options(
            &data_dir,
            retention_days,
            exclude_file_name.as_deref(),
            std::time::SystemTime::now(),
            !rotated,
        )
        .deleted_files
    })
    .await
    .map_err(|error| error.to_string())
}

/// 获取当前工作目录
pub fn get_cwd() -> Result<String, String> {
    std::env::current_dir()
        .map(|p| p.to_string_lossy().to_string())
        .map_err(|e| format!("Failed to get current directory: {}", e))
}

/// 检查目录中是否存在增量更新包标记文件 `changes.json`
#[cfg(windows)]
#[allow(dead_code)]
fn has_incremental_patch_manifest(exe_dir: &Path) -> bool {
    let changes_path = exe_dir.join("changes.json");
    if !changes_path.is_file() {
        return false;
    }
    let Ok(content) = std::fs::read_to_string(&changes_path) else {
        return true;
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&content) else {
        return true;
    };
    value.is_object()
        && (value.get("maapetit_patch").is_some()
            || value.get("from_version").is_some()
            || value.get("added").is_some()
            || value.get("modified").is_some())
}

/// 检查内置 Python 目录里是否真的带了版本化的解释器 DLL（如 `python312.dll`）。
///
/// 只有 `python.exe` 而没有解释器 DLL，是「解压不完整 / 被安全软件隔离」的典型半残状态：
/// 此时 `python.exe` 会被 `CreateProcess` 成功创建，但随即以 `0xC0000135` 退出且零输出，
/// 任务只会永久卡在 Agent 连接阶段，所以必须在这里提前判定。
#[cfg(windows)]
fn has_python_interpreter_dll(python_dir: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(python_dir) else {
        return false;
    };
    entries.flatten().any(|entry| {
        // 同名的目录（如 `python312.dll` 文件夹）不算运行时文件。
        if !entry.path().is_file() {
            return false;
        }
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            return false;
        };
        let lower = name.to_ascii_lowercase();
        let Some(version) = lower
            .strip_prefix("python3")
            .and_then(|rest| rest.strip_suffix(".dll"))
        else {
            return false;
        };
        // `python3.dll` 只是转发层，必须有 `python312.dll` 这类版本化 DLL 才能真正启动解释器。
        !version.is_empty() && version.chars().all(|ch| ch.is_ascii_digit())
    })
}

/// 检查便携运行目录是否误解压增量包或缺失核心运行环境
/// 返回:
/// - `Some("patch")`: 存在 `changes.json` 且缺少框架或 Python 运行时（直接解压了 `.patch.zip`）
/// - `Some("incomplete")`: 缺少框架、Python 运行时或解释器 DLL（解压不完整或被安全软件删除）
/// - `Some("patch_overlay")`: 运行时齐全但残留 `changes.json`（手动覆盖解压了增量包）
#[cfg(windows)]
#[allow(dead_code)]
fn check_install_integrity(exe_dir: &Path) -> Option<&'static str> {
    let has_patch = has_incremental_patch_manifest(exe_dir);
    let library = maa_library_filename();
    let has_maafw =
        exe_dir.join("maafw").join(library).is_file() || exe_dir.join(library).is_file();
    let python_dir = exe_dir.join("python");
    let has_python = python_dir.join("python.exe").is_file();
    let runtime_missing = !has_maafw || !has_python || !has_python_interpreter_dll(&python_dir);

    if has_patch && runtime_missing {
        return Some("patch");
    }
    if runtime_missing {
        return Some("incomplete");
    }
    if has_patch {
        return Some("patch_overlay");
    }
    None
}

/// Linux 没有便携 Python 与增量包，只校验框架库是否存在。
#[cfg(target_os = "linux")]
#[allow(dead_code)]
fn check_install_integrity(exe_dir: &Path) -> Option<&'static str> {
    let library = maa_library_filename();
    let present = exe_dir.join("maafw").join(library).is_file() || exe_dir.join(library).is_file();
    (!present).then_some("incomplete")
}

/// 检查 exe 路径及运行目录完整性是否存在问题
/// 返回: None 表示正常, Some("root") 磁盘根目录, Some("temp") 临时目录,
/// Some("patch") 直接解压了增量更新包, Some("incomplete") 运行文件不完整,
/// Some("patch_overlay") 旧目录残留增量包标记（非阻断提醒）
pub fn check_exe_path() -> Option<String> {
    let exe_dir = match get_exe_directory() {
        Ok(dir) => dir,
        Err(_) => return None,
    };

    let path_str = exe_dir.to_string_lossy().to_lowercase();

    // 检查是否在磁盘根目录（如 C:\, D:\ 等）
    // Windows 根目录特征：路径只有盘符和反斜杠，如 "c:\" 或 "d:\"
    if exe_dir.parent().is_none() || exe_dir.parent() == Some(std::path::Path::new("")) {
        return Some("root".to_string());
    }

    // Windows 下额外检查：盘符根目录（如 C:\）
    #[cfg(target_os = "windows")]
    {
        let components: Vec<_> = exe_dir.components().collect();
        // 根目录只有一个组件（盘符前缀）
        if components.len() == 1 {
            return Some("root".to_string());
        }
    }

    // 检查是否在临时目录
    // 常见的临时目录特征
    let temp_indicators = [
        "\\temp\\",
        "/temp/",
        "\\tmp\\",
        "/tmp/",
        "\\appdata\\local\\temp",
        "/appdata/local/temp",
        // Windows 压缩包临时解压目录
        "\\temporary internet files\\",
        // 7-Zip 临时目录
        "\\7zocab",
        "\\7zo",
        // WinRAR 临时目录
        "\\rar$",
        // WinZip 临时目录
        "\\wz",
        // 360压缩临时目录
        "\\360zip$",
        "\\360zip_tmp",
        "\\360xtract",
        // 2345好压临时目录
        "\\2345zip",
        "\\haozip$",
        // 快压临时目录
        "\\kuaizip$",
        // Bandizip 临时目录
        "\\bztmp",
        "\\bandizip$",
        // 百度网盘下载临时目录
        "\\baiduyundownload",
        "\\baidupcs",
        // 迅雷下载临时目录
        "\\thundernetwork",
        "\\xunlei\\downloads\\.tmp",
        // QQ/微信 文件临时目录
        "\\tencent\\qq\\temp",
        "\\tencent files\\",
        "\\weixin files\\",
        // 通用临时目录特征
        "\\temp_",
        "\\.tmp\\",
    ];

    for indicator in &temp_indicators {
        if path_str.contains(indicator) {
            return Some("temp".to_string());
        }
    }

    // 检查系统临时目录
    for var in ["TEMP", "TMP", "TMPDIR"] {
        if let Ok(temp_dir) = std::env::var(var) {
            let temp_lower = temp_dir.to_lowercase();
            if !temp_lower.is_empty() && path_str.starts_with(&temp_lower) {
                return Some("temp".to_string());
            }
        }
    }

    #[cfg(all(not(debug_assertions), any(target_os = "windows", target_os = "linux")))]
    if let Some(issue) = check_install_integrity(&exe_dir) {
        return Some(issue.to_string());
    }

    None
}

/// 为文件设置可执行权限（仅 Unix 系统）
/// Windows 上此命令不做任何操作
pub fn set_executable(file_path: String) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let metadata = std::fs::metadata(&file_path)
            .map_err(|e| format!("无法获取文件元数据 [{}]: {}", file_path, e))?;
        let mut permissions = metadata.permissions();
        // 添加可执行权限 (owner, group, others)
        let mode = permissions.mode() | 0o111;
        permissions.set_mode(mode);
        std::fs::set_permissions(&file_path, permissions)
            .map_err(|e| format!("无法设置执行权限 [{}]: {}", file_path, e))?;
        log::info!("Set executable permission: {}", file_path);
    }
    #[cfg(not(unix))]
    {
        let _ = file_path; // 避免未使用警告
    }
    Ok(())
}

/// 从指定目录收集图片，按 mtime 从新到旧排序。不做任何大小截断。
fn collect_debug_images(dir: &Path, archive_prefix: &str) -> Vec<ExportEntry> {
    if !dir.exists() || !dir.is_dir() {
        return Vec::new();
    }
    let rd = match std::fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(e) => {
            // 目录不存在的情况上面已经 return 了，所以走到这里通常是权限或 IO 问题。
            log::warn!(
                "读取 {} 目录失败 [{}]: {}",
                archive_prefix,
                dir.display(),
                e
            );
            return Vec::new();
        }
    };

    let mut images: Vec<_> = rd.flatten().filter(|e| is_image_file(&e.path())).collect();

    images.sort_by(|a, b| {
        let time_a = a.metadata().and_then(|m| m.modified()).ok();
        let time_b = b.metadata().and_then(|m| m.modified()).ok();
        time_b.cmp(&time_a)
    });

    let mut entries = Vec::with_capacity(images.len());
    for entry in images {
        let path = entry.path();
        let Some(name) = path.file_name() else {
            continue;
        };
        let archive_name = format!("{}/{}", archive_prefix, name.to_string_lossy());
        entries.push(ExportEntry {
            source_path: path,
            archive_name,
        });
    }
    entries
}

/// 前端采集的白名单客户端上下文（不含任何凭据或本地路径）。
#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportClientContext {
    pub client_version: Option<String>,
    pub maafw_version: Option<String>,
    pub current_log_file: Option<String>,
    pub locale: Option<String>,
    pub timezone: Option<String>,
    pub file_logger_status: Option<String>,
    pub summary_lines: Option<Vec<String>>,
}

/// 导出日志文件为单个 zip，体积不超过 `MAX_ARCHIVE_BYTES`，返回 zip 路径。
///
/// 超出部分按时间从旧到新舍弃，被舍弃的文件列在包内的 `export-manifest.txt`。
///
/// 注：`vision/` 是否有内容由 `maa_set_save_draw` 控制；导出时只要 `vision/`
/// 下有文件就参与打包，因此本命令不接收 save_draw 参数。
pub async fn export_logs(
    project_name: Option<String>,
    project_version: Option<String>,
    client_context: Option<ExportClientContext>,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        export_logs_blocking(project_name, project_version, client_context)
    })
    .await
    .map_err(|e| format!("导出任务执行失败: {}", e))?
}

fn is_maafw_log_path(path: &Path) -> bool {
    has_extension(path, &["log"])
        && path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|name| name.to_ascii_lowercase().starts_with("maafw"))
}

fn export_logs_blocking(
    project_name: Option<String>,
    project_version: Option<String>,
    client_context: Option<ExportClientContext>,
) -> Result<String, String> {
    use std::fs::File;

    // 日志在数据目录下（macOS: ~/Library/Application Support/MXU/debug）
    let data_dir = get_app_data_dir()?;
    let debug_dir = data_dir.join(DEBUG_DIR);

    if !debug_dir.exists() {
        return Err("日志目录不存在".to_string());
    }

    let now = chrono::Local::now();
    let date_str = now.format("%Y%m%d-%H%M%S");
    // 自启动计划任务按项目名后缀创建（MXU-<project>），导出环境需查询同一任务。
    let autostart_suffix = project_name.clone();
    let name = project_name.unwrap_or_else(|| "mxu".to_string());
    let version = project_version.unwrap_or_default();
    let dir_name = if version.is_empty() {
        format!("{}-logs-{}", name, date_str)
    } else {
        format!("{}-logs-{}-{}", name, version, date_str)
    };
    // 产物放在 debug_exports/ 下而不是 debug/，避免下次导出把上次的产物扫进去。
    let exports_root = data_dir.join(DEBUG_EXPORTS_DIR);
    let out_dir = exports_root.join(&dir_name);
    std::fs::create_dir_all(&out_dir)
        .map_err(|e| format!("创建导出目录失败 [{}]: {}", out_dir.display(), e))?;

    // ─── 1. 收集：MaaFW 日志占体积绝大部分，与其余文本日志分开排优先级 ───
    let mut maafw_logs: Vec<ExportEntry> = Vec::new();
    let mut other_logs: Vec<ExportEntry> = Vec::new();

    let entries = std::fs::read_dir(&debug_dir).map_err(|e| format!("读取日志目录失败: {}", e))?;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        if !has_extension(&path, &["log", "dmp"]) {
            continue;
        }
        let Some(archive_name) = path.file_name().map(|n| n.to_string_lossy().to_string()) else {
            continue;
        };
        let target = if is_maafw_log_path(&path) {
            &mut maafw_logs
        } else {
            &mut other_logs
        };
        target.push(ExportEntry {
            source_path: path,
            archive_name,
        });
    }

    for entry in collect_debug_subdir_files(&debug_dir, &["log", "json", "dmp"])? {
        if is_maafw_log_path(&entry.source_path) {
            maafw_logs.push(entry);
        } else {
            other_logs.push(entry);
        }
    }
    let collection_entries = collect_recent_collection_files(&data_dir)?;
    other_logs.extend(
        collection_entries
            .iter()
            .filter(|entry| has_extension(&entry.source_path, &["log", "json"]))
            .cloned(),
    );
    let mut images: Vec<_> = collection_entries
        .into_iter()
        .filter(|entry| is_image_file(&entry.source_path))
        .collect();
    images.extend(collect_debug_images(
        &debug_dir.join("on_error"),
        "on_error",
    ));
    images.extend(collect_debug_images(&debug_dir.join("vision"), "vision"));

    sort_newest_first(&mut maafw_logs);
    sort_newest_first(&mut other_logs);
    sort_newest_first(&mut images);

    // 配置从小到大：小文件先进，账号存档这类大文件放不下时不挤占其它配置。
    // 配置含 Token/CDK，先写脱敏副本再打包；守卫在函数结束时删除临时文件。
    let (mut context, _config_guard) =
        collect_sanitized_config(&data_dir.join("config"), "config")?;
    context.sort_by_key(|entry| entry.source_path.metadata().map_or(u64::MAX, |m| m.len()));
    context.extend(other_logs);

    let total_entries = context.len() + maafw_logs.len() + images.len();
    if total_entries == 0 {
        return Err("没有可导出的日志文件".to_string());
    }

    // ─── 2. 按优先级写入：放不下的留到最后一轮，用其它类别没用完的预算再试一次 ───
    let archive_path = out_dir.join(format!("{}.zip", dir_name));
    let file = File::create(&archive_path)
        .map_err(|e| format!("创建压缩包失败 [{}]: {}", archive_path.display(), e))?;
    // 64 KB 缓冲：deflate 输出的 chunk 经常几十到几百 KB，默认 8 KB 太小。
    let mut archive = BudgetedZip::new(BufWriter::with_capacity(64 * 1024, file));

    let mut omitted_context = archive.add_entries(context, CONTEXT_BUDGET_BYTES);

    // 客户端与 Agent 各自最新一份 MaaFW 日志都优先保留，同时为失败现场图片留出预算。
    let mut primary_maafw = Vec::with_capacity(2);
    let mut older_maafw = Vec::new();
    let mut has_root_primary = false;
    let mut has_agent_primary = false;
    for entry in maafw_logs {
        let is_agent = entry.archive_name.starts_with("agent/");
        if is_agent && !has_agent_primary {
            has_agent_primary = true;
            primary_maafw.push(entry);
        } else if !is_agent && !has_root_primary {
            has_root_primary = true;
            primary_maafw.push(entry);
        } else {
            older_maafw.push(entry);
        }
    }

    let mut omitted_maafw = Vec::new();
    let mut maafw_full = false;
    let pre_image_ceiling = MAX_ARCHIVE_BYTES - IMAGE_BUDGET_BYTES;
    for (idx, newest) in primary_maafw.iter().enumerate() {
        let remaining_primary = primary_maafw.len() - idx;
        let limit = if remaining_primary > 1 {
            let remaining_budget = pre_image_ceiling.saturating_sub(archive.used_bytes());
            archive
                .used_bytes()
                .saturating_add(remaining_budget / remaining_primary as u64)
        } else {
            pre_image_ceiling
        };
        let fit = archive.add_log_or_tail(newest, limit);
        if !matches!(fit, LogFit::Whole | LogFit::Unreadable) {
            maafw_full = true;
        }
        if matches!(fit, LogFit::Unreadable | LogFit::Omitted) {
            omitted_maafw.push(newest.clone());
        }
    }

    let image_limit = archive.used_bytes().saturating_add(IMAGE_BUDGET_BYTES);
    let mut omitted_images = archive.add_entries(images, image_limit.min(MAX_ARCHIVE_BYTES));

    // 更早的 MaaFW 日志按时间连续保留：第一份放不下的只留结尾，再往前的全部舍弃，
    // 时间线上不会出现跳过大文件造成的空洞。
    for log in older_maafw {
        if maafw_full {
            omitted_maafw.push(log);
            continue;
        }
        let fit = archive.add_log_or_tail(&log, MAX_ARCHIVE_BYTES);
        maafw_full = !matches!(fit, LogFit::Whole | LogFit::Unreadable);
        if matches!(fit, LogFit::Unreadable | LogFit::Omitted) {
            omitted_maafw.push(log);
        }
    }

    omitted_images = archive.add_entries(omitted_images, MAX_ARCHIVE_BYTES);
    omitted_context = archive.add_entries(omitted_context, MAX_ARCHIVE_BYTES);

    // ─── 3. 写入清单并收尾 ───
    let mut omitted = omitted_context;
    omitted.extend(omitted_maafw);
    omitted.extend(omitted_images);
    sort_newest_first(&mut omitted);

    let added = archive.added;
    let environment = collect_export_environment(autostart_suffix.as_deref());
    let integrity = crate::integrity::run_full_check_and_update();
    let manifest = build_export_manifest(
        &now,
        added,
        &archive.truncated,
        &omitted,
        &environment,
        client_context.as_ref(),
        Some(&integrity),
    );
    archive
        .finish(&manifest)
        .map_err(|e| format!("完成压缩失败 [{}]: {}", archive_path.display(), e))?;

    log::info!(
        "日志导出完成：写入 {} 个文件，舍弃 {} 个较早文件，{} bytes，输出 {}",
        added,
        omitted.len(),
        std::fs::metadata(&archive_path).map_or(0, |m| m.len()),
        archive_path.display()
    );

    // 只保留最近 MAX_EXPORTS_TO_KEEP 次导出。清理失败仅 warn，不影响本次结果。
    prune_old_exports(&exports_root, &out_dir);

    Ok(archive_path.to_string_lossy().to_string())
}

/// Rust 侧采集的可信运行环境（不含本地路径）。
#[derive(Debug, Clone, Default)]
struct ExportEnvironment {
    os: String,
    os_version: String,
    arch: String,
    tauri_version: String,
    client_version: String,
    elevated: bool,
    webview2_mode: String,
    autostart_enabled: bool,
    launched_by_autostart: bool,
    quit_after_run: bool,
}

/// 压成单行并限制长度，避免换行或超长输入破坏清单结构。
fn sanitize_manifest_field(value: &str) -> String {
    value
        .chars()
        .map(|c| if c == '\r' || c == '\n' { ' ' } else { c })
        .take(MAX_MANIFEST_FIELD_CHARS)
        .collect::<String>()
        .trim()
        .to_string()
}

/// 采集系统/客户端环境。WebView2 只保留 `system` / `bundled`（非 Windows 为 `n/a`），绝不写入目录路径。
fn collect_export_environment(project_name: Option<&str>) -> ExportEnvironment {
    let system = super::system::get_system_info_core();
    #[cfg(windows)]
    let webview2_mode = if super::system::get_webview2_dir().system {
        "system".to_string()
    } else {
        "bundled".to_string()
    };
    #[cfg(not(windows))]
    let webview2_mode = "n/a".to_string();
    ExportEnvironment {
        os: sanitize_manifest_field(&system.os),
        os_version: sanitize_manifest_field(&system.os_version),
        arch: sanitize_manifest_field(&system.arch),
        tauri_version: sanitize_manifest_field(&system.tauri_version),
        client_version: env!("CARGO_PKG_VERSION").to_string(),
        elevated: super::system::is_elevated(),
        webview2_mode,
        autostart_enabled: super::system::autostart_is_enabled(project_name.map(str::to_string)),
        launched_by_autostart: super::system::is_autostart(),
        quit_after_run: super::system::has_quit_after_run_flag(),
    }
}

fn build_export_manifest(
    now: &chrono::DateTime<chrono::Local>,
    added: usize,
    truncated: &[String],
    omitted: &[ExportEntry],
    environment: &ExportEnvironment,
    client_context: Option<&ExportClientContext>,
    integrity: Option<&crate::integrity::IntegrityReport>,
) -> String {
    use std::fmt::Write as _;

    let omitted_bytes: u64 = omitted
        .iter()
        .filter_map(|entry| entry.source_path.metadata().ok())
        .map(|metadata| metadata.len())
        .sum();
    let mut text = format!(
        "Exported: {}\n\n[Environment]\n  OS: {} {}\n  Arch: {}\n  Tauri: {}\n  Client: {}\n  \
         Elevated: {}\n  WebView2: {}\n  Autostart enabled: {}\n  Launched by autostart: {}\n  Quit after run: {}\n",
        now.format("%Y-%m-%d %H:%M:%S %z"),
        environment.os,
        environment.os_version,
        environment.arch,
        environment.tauri_version,
        environment.client_version,
        environment.elevated,
        environment.webview2_mode,
        environment.autostart_enabled,
        environment.launched_by_autostart,
        environment.quit_after_run,
    );

    if let Some(context) = client_context {
        text.push_str("\n[Client context]\n");
        for (label, value) in [
            ("Client version", &context.client_version),
            ("MaaFW version", &context.maafw_version),
            ("Current log file", &context.current_log_file),
            ("Locale", &context.locale),
            ("Timezone", &context.timezone),
            ("File logger", &context.file_logger_status),
        ] {
            if let Some(value) = value {
                let cleaned = sanitize_manifest_field(value);
                if !cleaned.is_empty() {
                    let _ = writeln!(text, "  {}: {}", label, cleaned);
                }
            }
        }
        if let Some(lines) = &context.summary_lines {
            let cleaned: Vec<String> = lines
                .iter()
                .map(|line| sanitize_manifest_field(line))
                .filter(|line| !line.is_empty())
                .take(MAX_MANIFEST_SUMMARY_LINES)
                .collect();
            if !cleaned.is_empty() {
                text.push_str("  Snapshot:\n");
                for line in cleaned {
                    let _ = writeln!(text, "    {}", line);
                }
            }
        }
    }

    if let Some(report) = integrity {
        text.push_str(&crate::integrity::format_manifest_section(report));
    }

    let _ = write!(
        text,
        "\nIncluded files: {}\nOmitted files: {} ({:.1} MB before compression)\n  \
         Archive limit: {:.1} MB; newest logs and failure evidence are kept first.\n",
        added,
        omitted.len(),
        omitted_bytes as f64 / 1e6,
        MAX_ARCHIVE_BYTES as f64 / 1e6,
    );
    for note in truncated {
        let _ = writeln!(text, "Truncated: {}", note);
    }
    if !omitted.is_empty() {
        let _ = writeln!(
            text,
            "\nOmitted, newest first (modified, bytes, path; at most {} rows):",
            MAX_MANIFEST_OMITTED_ROWS
        );
    }
    for entry in omitted.iter().take(MAX_MANIFEST_OMITTED_ROWS) {
        let metadata = entry.source_path.metadata().ok();
        let modified = metadata
            .as_ref()
            .and_then(|m| m.modified().ok())
            .map(chrono::DateTime::<chrono::Local>::from)
            .map_or_else(
                || "unknown".to_string(),
                |time| time.format("%Y-%m-%d %H:%M:%S").to_string(),
            );
        let _ = writeln!(
            text,
            "{}\t{}\t{}",
            modified,
            metadata.map_or(0, |m| m.len()),
            entry.archive_name
        );
    }
    text
}

#[cfg(test)]
mod export_manifest_tests {
    use super::*;

    fn sample_environment() -> ExportEnvironment {
        ExportEnvironment {
            os: "windows".to_string(),
            os_version: "Windows 11".to_string(),
            arch: "x86_64".to_string(),
            tauri_version: "2.0.0".to_string(),
            client_version: "2.7.1-maapetit.22".to_string(),
            elevated: true,
            webview2_mode: "system".to_string(),
            autostart_enabled: false,
            launched_by_autostart: true,
            quit_after_run: false,
        }
    }

    fn sample_context() -> ExportClientContext {
        ExportClientContext {
            client_version: Some("0.2.2".to_string()),
            maafw_version: Some("4.5.0".to_string()),
            current_log_file: Some("2026-12-10-1.log".to_string()),
            locale: Some("zh-CN".to_string()),
            timezone: Some("Asia/Shanghai".to_string()),
            file_logger_status: Some("state=ready writtenLines=42".to_string()),
            summary_lines: Some(vec![
                "clientVersion: 0.2.2".to_string(),
                "os: windows".to_string(),
            ]),
        }
    }

    #[test]
    fn manifest_puts_environment_and_client_context_before_file_lists() {
        let text = build_export_manifest(
            &chrono::Local::now(),
            3,
            &[],
            &[],
            &sample_environment(),
            Some(&sample_context()),
            None,
        );

        assert!(text.contains("OS: windows Windows 11"));
        assert!(text.contains("Client: 2.7.1-maapetit.22"));
        assert!(text.contains("WebView2: system"));
        assert!(text.contains("Launched by autostart: true"));
        assert!(text.contains("Client version: 0.2.2"));
        assert!(text.contains("Snapshot:\n    clientVersion: 0.2.2"));
        assert!(text.contains("Included files: 3"));

        let environment = text.find("[Environment]").unwrap();
        let client = text.find("[Client context]").unwrap();
        let files = text.find("Included files").unwrap();
        assert!(environment < client && client < files);
    }

    #[test]
    fn manifest_stays_backward_compatible_without_client_context() {
        let text = build_export_manifest(
            &chrono::Local::now(),
            1,
            &[],
            &[],
            &sample_environment(),
            None,
            None,
        );

        assert!(!text.contains("[Client context]"));
        assert!(text.contains("Included files: 1"));
        assert!(text.contains("Omitted files: 0"));
        assert!(!text.contains("Snapshot:"));
    }

    #[test]
    fn manifest_flattens_newlines_and_limits_client_field_length() {
        let long = "x".repeat(MAX_MANIFEST_FIELD_CHARS + 50);
        let context = ExportClientContext {
            locale: Some("zh-CN\nIncluded files: 999".to_string()),
            summary_lines: Some(vec!["line one\nline two".to_string(), long]),
            ..Default::default()
        };
        let text = build_export_manifest(
            &chrono::Local::now(),
            1,
            &[],
            &[],
            &sample_environment(),
            Some(&context),
            None,
        );

        assert!(text.contains("Locale: zh-CN Included files: 999"));
        assert!(text.contains("line one line two"));
        assert!(!text.contains("zh-CN\nIncluded files"));
        let longest = text.lines().map(|line| line.chars().count()).max().unwrap_or(0);
        assert!(longest <= MAX_MANIFEST_FIELD_CHARS + 20);
    }

    #[test]
    fn manifest_includes_integrity_section() {
        let report: crate::integrity::IntegrityReport = serde_json::from_value(serde_json::json!({
            "status": "official_modified", "reason": "files_tampered", "mode": "full",
            "checkedAt": "2026-12-16T00:00:00Z", "modifiedCount": 1, "missingCount": 0, "extraCount": 0,
            "modifiedFiles": ["tasks/daily.json"], "missingFiles": [], "extraFiles": []
        })).unwrap();
        let text = build_export_manifest(&chrono::Local::now(), 0, &[], &[], &sample_environment(), None, Some(&report));
        assert!(text.contains("[Integrity]") && text.contains("Status: official_modified"));
        assert!(text.contains("Reason: files_tampered") && text.contains("Changes: modified=1, missing=0, extra=0"));
        assert!(text.contains("- tasks/daily.json"));
    }
}

/// 扫描 `exports_root` 下子目录，按目录名里的时间戳新→旧排序，
/// 删除超出 `MAX_EXPORTS_TO_KEEP` 的旧目录。`current_export` 始终保留。
///
/// 用目录名解时间戳而不是 mtime：Windows 上目录 mtime 不稳定，
/// 且备份/同步工具可能改写。
fn prune_old_exports(exports_root: &Path, current_export: &Path) {
    let rd = match std::fs::read_dir(exports_root) {
        Ok(rd) => rd,
        Err(e) => {
            log::warn!(
                "枚举导出目录失败 [{}]: {}，跳过旧导出清理",
                exports_root.display(),
                e
            );
            return;
        }
    };

    // 解不出时间戳的子目录直接跳过（既不删也不算名额）。
    let mut dirs: Vec<(PathBuf, String)> = rd
        .flatten()
        .filter(|e| e.path().is_dir())
        .filter(|e| e.path() != current_export)
        .filter_map(|e| {
            let path = e.path();
            let name = path.file_name()?.to_string_lossy().into_owned();
            let ts = parse_export_timestamp(&name)?;
            Some((path, ts))
        })
        .collect();

    // 本次产物始终保留，所以历史最多留 MAX_EXPORTS_TO_KEEP - 1 个
    let keep_others = MAX_EXPORTS_TO_KEEP - 1;
    if dirs.len() <= keep_others {
        return;
    }

    // 时间戳字符串的字典序就是时间序
    dirs.sort_by(|a, b| b.1.cmp(&a.1));
    for (path, _) in dirs.into_iter().skip(keep_others) {
        match std::fs::remove_dir_all(&path) {
            Ok(()) => log::info!("已清理旧导出: {}", path.display()),
            Err(e) => log::warn!("清理旧导出失败 [{}]: {}", path.display(), e),
        }
    }
}

/// 从导出目录名末尾解出 `YYYYMMDD-HHMMSS` 时间戳作为排序键。
fn parse_export_timestamp(dir_name: &str) -> Option<String> {
    const TS_LEN: usize = 15;
    // 在字节层面取末尾，避免 dir_name 含非 ASCII 时被切到 UTF-8 码点中间 panic
    let bytes = dir_name.as_bytes();
    if bytes.len() < TS_LEN {
        return None;
    }
    let tail = &bytes[bytes.len() - TS_LEN..];
    let shape_ok = tail[..8].iter().all(|b| b.is_ascii_digit())
        && tail[8] == b'-'
        && tail[9..].iter().all(|b| b.is_ascii_digit());
    if !shape_ok {
        return None;
    }
    // 形状校验通过 ⇒ 全是 ASCII，from_utf8 必然成功
    Some(std::str::from_utf8(tail).ok()?.to_string())
}

#[cfg(all(test, any(windows, target_os = "linux")))]
mod install_integrity_tests {
    use super::check_install_integrity;
    use std::fs;
    use std::path::PathBuf;

    fn make_temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "maapetit_file_ops_{}_{}",
            label,
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[cfg(windows)]
    #[test]
    fn detects_extracted_incremental_patch() {
        let dir = make_temp_dir("patch");
        fs::write(
            dir.join("changes.json"),
            r#"{"maapetit_patch":1,"from_version":"0.1.10","to_version":"0.1.11"}"#,
        )
        .unwrap();
        assert_eq!(check_install_integrity(&dir), Some("patch"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn detects_incomplete_runtime_without_patch_manifest() {
        let dir = make_temp_dir("incomplete");
        fs::create_dir_all(dir.join("maafw")).unwrap();
        fs::write(dir.join("maafw").join("MaaFramework.dll"), b"").unwrap();
        // Missing python/python.exe
        assert_eq!(check_install_integrity(&dir), Some("incomplete"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn detects_python_launcher_without_interpreter_dll() {
        let dir = make_temp_dir("no_interpreter_dll");
        fs::create_dir_all(dir.join("maafw")).unwrap();
        fs::create_dir_all(dir.join("python")).unwrap();
        fs::write(dir.join("maafw").join("MaaFramework.dll"), b"").unwrap();
        fs::write(dir.join("python").join("python.exe"), b"").unwrap();
        // 只有转发层 python3.dll，没有 python312.dll：python.exe 会被创建成功但立刻退出。
        fs::write(dir.join("python").join("python3.dll"), b"").unwrap();
        assert_eq!(check_install_integrity(&dir), Some("incomplete"));

        fs::write(dir.join("python").join("python312.dll"), b"").unwrap();
        assert_eq!(check_install_integrity(&dir), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn detects_patch_overlay_and_healthy_install() {
        let dir = make_temp_dir("healthy");
        fs::create_dir_all(dir.join("maafw")).unwrap();
        fs::create_dir_all(dir.join("python")).unwrap();
        fs::write(dir.join("maafw").join("MaaFramework.dll"), b"").unwrap();
        fs::write(dir.join("python").join("python.exe"), b"").unwrap();
        fs::write(dir.join("python").join("python312.dll"), b"").unwrap();
        assert_eq!(check_install_integrity(&dir), None);

        fs::write(
            dir.join("changes.json"),
            r#"{"maapetit_patch":1,"from_version":"0.1.10","to_version":"0.1.11"}"#,
        )
        .unwrap();
        assert_eq!(check_install_integrity(&dir), Some("patch_overlay"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolves_local_file_path_in_debug_repo_root() {
        let resolved = super::resolve_local_file_path("interface.json").unwrap();
        assert!(resolved.ends_with("interface.json"));
        assert!(super::resolve_local_file_path("../escape.json").is_err());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_requires_framework_library_only() {
        let dir = make_temp_dir("linux_incomplete");
        assert_eq!(check_install_integrity(&dir), Some("incomplete"));

        fs::create_dir_all(dir.join("maafw")).unwrap();
        fs::write(dir.join("maafw").join("libMaaFramework.so"), b"").unwrap();
        assert_eq!(check_install_integrity(&dir), None);

        fs::remove_file(dir.join("maafw").join("libMaaFramework.so")).unwrap();
        fs::write(dir.join("libMaaFramework.so"), b"").unwrap();
        assert_eq!(check_install_integrity(&dir), None);
        let _ = fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod config_redaction_tests {
    use super::{collect_sanitized_config, redact_sensitive_config};

    #[test]
    fn redacts_credentials_recursively_including_last4() {
        let mut value = serde_json::json!({
            "settings": {
                "mirrorChyan": {
                    "cdk": "cdk-secret",
                    "cdkEncrypted": "cdk-cipher",
                    "cdkLast4": "1234",
                    "githubPat": "ghp_secret",
                    "githubPatEncrypted": "pat-cipher",
                    "githubPatLast4": "7890",
                    "channel": "beta"
                },
                "proxy": {
                    "url": "http://127.0.0.1:7897"
                },
                "nested": [
                    {"access_token": "token-secret"},
                    {"apiKey": "key-secret"}
                ]
            }
        });

        redact_sensitive_config(&mut value);

        let mirror = &value["settings"]["mirrorChyan"];
        assert_eq!(mirror["cdk"], "[REDACTED]");
        assert_eq!(mirror["cdkEncrypted"], "[REDACTED]");
        assert_eq!(mirror["cdkLast4"], "[REDACTED]");
        assert_eq!(mirror["githubPat"], "[REDACTED]");
        assert_eq!(mirror["githubPatEncrypted"], "[REDACTED]");
        assert_eq!(mirror["githubPatLast4"], "[REDACTED]");
        assert_eq!(mirror["channel"], "beta");
        assert_eq!(value["settings"]["proxy"]["url"], "[REDACTED]");
        assert_eq!(value["settings"]["nested"][0]["access_token"], "[REDACTED]");
        assert_eq!(value["settings"]["nested"][1]["apiKey"], "[REDACTED]");
    }

    #[test]
    fn sanitized_export_does_not_touch_original_config() {
        use std::fs;

        let dir = std::env::temp_dir().join(format!(
            "mxu-config-redaction-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let original = dir.join("mxu-MaaPetit.json");
        let raw = r#"{
  "settings": {
    "mirrorChyan": {
      "githubPat": "ghp_plain_secret",
      "githubPatEncrypted": "cipher_secret",
      "githubPatLast4": "7890",
      "cdk": "cdk_secret",
      "cdkEncrypted": "cdk_cipher",
      "cdkLast4": "1234",
      "channel": "beta"
    },
    "proxy": { "url": "http://user:test-secret@proxy" },
    "externalNotification": {"configs":[{"body":"test-secret", "headers":"test-secret", "url":"test-secret"}]},
    "runResultWebhook": "test-secret",
    "encryptedValues": {"x":"test-secret"},
    "args": "test-secret"
  },
  "instances": []
}"#;
        fs::write(&original, raw).unwrap();
        fs::create_dir(dir.join("ai-backups")).unwrap();
        fs::write(dir.join("ai-backups/history.json"), raw).unwrap();

        let (entries, guard) = collect_sanitized_config(&dir, "config").unwrap();
        assert_eq!(entries.len(), 1);
        let temp_dir = entries[0].source_path.parent().unwrap().to_path_buf();
        let exported = fs::read_to_string(&entries[0].source_path).unwrap();
        assert!(!exported.contains("ghp_plain_secret"));
        assert!(!exported.contains("cipher_secret"));
        assert!(!exported.contains("7890"));
        assert!(!exported.contains("1234"));
        assert!(!exported.contains("cdk_secret"));
        assert!(!exported.contains("cdk_cipher"));
        assert!(exported.contains("[REDACTED]"));
        assert!(!exported.contains("test-secret"));
        assert_eq!(fs::read_to_string(&original).unwrap(), raw);

        drop(guard);
        assert!(!temp_dir.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn recognizes_maafw_logs_in_root_and_agent_subdir() {
        use std::path::Path;

        assert!(super::is_maafw_log_path(Path::new("debug/maafw.log")));
        assert!(super::is_maafw_log_path(Path::new(
            "debug/agent/maafw.bak.2026.12.09.log"
        )));
        assert!(!super::is_maafw_log_path(Path::new(
            "debug/2026-12-09-1.log"
        )));
        assert!(!super::is_maafw_log_path(Path::new(
            "debug/agent/maafw.json"
        )));
    }
}
