//! Process identity checks shared by the host and automation actions.
use log::info;
#[cfg(windows)]
use log::warn;

/// 检查指定程序是否正在运行（通过完整路径比较，避免同名程序误判）
/// 公共工具函数，可被其他模块调用
pub fn check_process_running(program: &str) -> bool {
    use std::path::PathBuf;

    let resolved_path = PathBuf::from(program);

    // 尝试规范化路径用于精确比较
    let canonical_target = resolved_path
        .canonicalize()
        .unwrap_or_else(|_| resolved_path.clone());

    // 提取文件名用于 Windows 下的初步筛选
    #[cfg(windows)]
    let file_name = match resolved_path.file_name() {
        Some(name) => name.to_string_lossy().to_string(),
        None => {
            warn!(
                "check_process_running: cannot extract filename from '{}'",
                program
            );
            return false;
        }
    };

    #[cfg(windows)]
    {
        use winsafe::co::{PROCESS, PROCESS_NAME, TH32CS};
        use winsafe::{HPROCESS, HPROCESSLIST};

        let file_name_lower = file_name.to_lowercase();
        let target_lower = canonical_target.to_string_lossy().to_lowercase();

        let mut snapshot = match HPROCESSLIST::CreateToolhelp32Snapshot(TH32CS::SNAPPROCESS, None) {
            Ok(h) => h,
            Err(e) => {
                log::error!(
                    "check_process_running: CreateToolhelp32Snapshot failed: {}",
                    e
                );
                return false;
            }
        };
        for process_result in snapshot.iter_processes() {
            if let Ok(entry) = process_result {
                if entry.szExeFile().to_lowercase() == file_name_lower {
                    if let Ok(process) = HPROCESS::OpenProcess(
                        PROCESS::QUERY_LIMITED_INFORMATION,
                        false,
                        entry.th32ProcessID,
                    ) {
                        if let Ok(running_path) =
                            process.QueryFullProcessImageName(PROCESS_NAME::WIN32)
                        {
                            let running_canonical = PathBuf::from(&running_path)
                                .canonicalize()
                                .map(|p| p.to_string_lossy().to_lowercase())
                                .unwrap_or_else(|_| running_path.to_lowercase());

                            if running_canonical == target_lower {
                                info!(
                                    "check_process_running: '{}' -> true (matched: {})",
                                    program, running_path
                                );
                                return true;
                            }
                        }
                    }
                }
            } else {
                break;
            }
        }

        info!("check_process_running: '{}' -> false", program);
        false
    }

    #[cfg(target_os = "linux")]
    {
        // 遍历 /proc/<pid>/exe 读取真实可执行路径进行比较
        if let Ok(proc_dir) = std::fs::read_dir("/proc") {
            for entry in proc_dir.flatten() {
                let name = entry.file_name();
                let name_str = name.to_string_lossy();
                if !name_str.chars().all(|c| c.is_ascii_digit()) {
                    continue;
                }

                let exe_link = entry.path().join("exe");
                if let Ok(resolved) = std::fs::read_link(&exe_link) {
                    let canonical = resolved.canonicalize().unwrap_or(resolved);
                    if canonical == canonical_target {
                        info!(
                            "check_process_running: '{}' -> true (pid: {})",
                            program, name_str
                        );
                        return true;
                    }
                }
            }
        }

        info!("check_process_running: '{}' -> false", program);
        false
    }

    #[cfg(target_os = "macos")]
    {
        // macOS 没有 /proc，通过 libproc API 获取每个进程的可执行路径进行比较
        extern "C" {
            fn proc_listallpids(buffer: *mut i32, buffersize: i32) -> i32;
            fn proc_pidpath(pid: i32, buffer: *mut u8, buffersize: u32) -> i32;
        }

        unsafe {
            // proc_listallpids 返回填入的 PID 数量。
            // 从合理初始容量开始，若缓冲区不足则扩容重试，避免多余的探测调用。
            let mut capacity = 1024usize;
            let num_pids;
            let mut pids;
            loop {
                pids = vec![0i32; capacity];
                let buf_size = (capacity * std::mem::size_of::<i32>()) as i32;
                let actual = proc_listallpids(pids.as_mut_ptr(), buf_size);
                if actual <= 0 {
                    info!(
                        "check_process_running: '{}' -> false (list failed)",
                        program
                    );
                    return false;
                }
                if actual as usize >= capacity {
                    // 缓冲区已满，可能被截断，扩容后重试
                    capacity *= 2;
                    continue;
                }
                num_pids = actual as usize;
                break;
            }

            // PROC_PIDPATHINFO_MAXSIZE = 4096
            let mut path_buf = [0u8; 4096];

            for &pid in &pids[..num_pids] {
                if pid == 0 {
                    continue;
                }

                let ret = proc_pidpath(pid, path_buf.as_mut_ptr(), path_buf.len() as u32);
                if ret <= 0 {
                    continue;
                }

                if let Ok(path_str) = std::str::from_utf8(&path_buf[..ret as usize]) {
                    let pid_path = PathBuf::from(path_str);
                    let canonical = pid_path.canonicalize().unwrap_or(pid_path);
                    if canonical == canonical_target {
                        info!(
                            "check_process_running: '{}' -> true (pid: {})",
                            program, pid
                        );
                        return true;
                    }
                }
            }
        }

        info!("check_process_running: '{}' -> false", program);
        false
    }
}
