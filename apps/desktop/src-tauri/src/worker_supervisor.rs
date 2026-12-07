//! 本地 Node Worker 边车进程托管器（apps/desktop，M6 S14）
//! 边界声明：本模块仅负责拉起、健康看护、指数退避重启与优雅停止 `packages/worker` Node 进程；
//! 严禁在 Rust 层重写任何聊天、三层记忆、工作流或 ACP 协议业务逻辑（全部收口于 TypeScript 层）。

use serde::Serialize;
use std::env;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

/// 向前端暴露的本地 Worker 边车运行状态（与 03 切片计划 S14 契约一致）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerRuntimeStatus {
    /// starting | running | stopped | error
    pub state: String,
    pub restart_count: u32,
    pub pid: Option<u32>,
    pub last_error: Option<String>,
}

impl Default for WorkerRuntimeStatus {
    fn default() -> Self {
        Self {
            state: "stopped".to_string(),
            restart_count: 0,
            pid: None,
            last_error: None,
        }
    }
}

/// 进程托管器内部共享状态
struct InnerState {
    status: WorkerRuntimeStatus,
    child: Option<Child>,
}

/// 线程安全的本地 Node Worker 托管器（使用 lifecycle_lock + JoinHandle + Condvar 彻底消除重启竞态与孤儿进程）
#[derive(Clone)]
pub struct WorkerSupervisor {
    inner: Arc<Mutex<InnerState>>,
    stop_signal: Arc<(Mutex<bool>, Condvar)>,
    thread_handle: Arc<Mutex<Option<JoinHandle<()>>>>,
    lifecycle_lock: Arc<Mutex<()>>,
}

impl WorkerSupervisor {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(InnerState {
                status: WorkerRuntimeStatus::default(),
                child: None,
            })),
            stop_signal: Arc::new((Mutex::new(false), Condvar::new())),
            thread_handle: Arc::new(Mutex::new(None)),
            lifecycle_lock: Arc::new(Mutex::new(())),
        }
    }

    /// 读取当前边车运行态快照
    pub fn status(&self) -> WorkerRuntimeStatus {
        self.inner
            .lock()
            .map(|guard| guard.status.clone())
            .unwrap_or_default()
    }

    /// 解析 Node 入口脚本路径（支持环境变量覆盖、tauri dev 三级相对路径与打包可执行文件旁资源目录）
    fn resolve_worker_entry() -> Option<PathBuf> {
        if let Ok(explicit) = env::var("NBOT_WORKER_ENTRY") {
            let candidate = PathBuf::from(explicit);
            if candidate.exists() {
                return Some(candidate);
            }
        }

        let mut candidates = vec![
            // tauri dev 默认工作目录位于 apps/desktop/src-tauri/
            PathBuf::from("../../../packages/worker/dist/cli.js"),
            PathBuf::from("../../packages/worker/dist/cli.js"),
            PathBuf::from("packages/worker/dist/cli.js"),
            PathBuf::from("resources/worker/cli.js"),
        ];

        if let Ok(exe_path) = env::current_exe() {
            if let Some(exe_dir) = exe_path.parent() {
                candidates.push(exe_dir.join("resources").join("worker").join("cli.js"));
                candidates.push(exe_dir.join("worker").join("cli.js"));
            }
        }

        candidates.into_iter().find(|p| p.exists())
    }

    /// 检查停止信号是否已置位
    fn is_stopped(stop_signal: &(Mutex<bool>, Condvar)) -> bool {
        stop_signal.0.lock().map(|g| *g).unwrap_or(true)
    }

    /// 阻塞等待指定时长，一旦收到 stop 信号立即唤醒返回 true
    fn wait_or_stop(stop_signal: &(Mutex<bool>, Condvar), dur: Duration) -> bool {
        let (lock, cvar) = stop_signal;
        let Ok(guard) = lock.lock() else {
            return true;
        };
        if *guard {
            return true;
        }
        let Ok((guard_after, _)) = cvar.wait_timeout(guard, dur) else {
            return true;
        };
        *guard_after
    }

    /// 启动后台看护线程，拉起并按退避策略保活本地 Node Worker
    pub fn start(&self) {
        let _lifecycle = self.lifecycle_lock.lock();
        self.start_locked();
    }

    fn start_locked(&self) {
        let Ok(mut handle_slot) = self.thread_handle.lock() else {
            return;
        };
        if handle_slot.is_some() {
            return;
        }

        // 未配置远端云端地址或配对密钥时，保持 stopped 避免无意义循环报错（空串 NBOT_WORKER_TOKEN 兼容回退 WORKER_TOKEN）
        let has_hub_url = env::var("NBOT_HUB_WS_URL")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .is_some();
        let has_token = env::var("NBOT_WORKER_TOKEN")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .or_else(|| env::var("WORKER_TOKEN").ok().filter(|v| !v.trim().is_empty()))
            .is_some();
        if !has_hub_url || !has_token {
            if let Ok(mut guard) = self.inner.lock() {
                guard.status.state = "stopped".to_string();
                guard.status.last_error = Some(
                    "等待配置云端中枢连接参数（NBOT_HUB_WS_URL / NBOT_WORKER_TOKEN）".to_string(),
                );
            }
            return;
        }

        if let Ok(mut stop_guard) = self.stop_signal.0.lock() {
            *stop_guard = false;
        }

        let inner = Arc::clone(&self.inner);
        let stop_signal = Arc::clone(&self.stop_signal);

        let join_handle = thread::spawn(move || {
            let mut backoff_secs: u64 = 2;

            while !Self::is_stopped(&stop_signal) {
                let Some(entry_path) = Self::resolve_worker_entry() else {
                    if let Ok(mut guard) = inner.lock() {
                        guard.status.state = "error".to_string();
                        guard.status.pid = None;
                        guard.status.last_error = Some(
                            "未找到本地 Worker 构建入口（packages/worker/dist/cli.js）".to_string(),
                        );
                    }
                    break;
                };

                if let Ok(mut guard) = inner.lock() {
                    guard.status.state = "starting".to_string();
                    guard.status.last_error = None;
                }

                let run_started = Instant::now();
                let node_bin = env::var("NBOT_NODE_BIN").unwrap_or_else(|_| "node".to_string());
                match Command::new(&node_bin)
                    .arg(&entry_path)
                    .stdin(Stdio::null())
                    .stdout(Stdio::inherit())
                    .stderr(Stdio::inherit())
                    .spawn()
                {
                    Ok(child) => {
                        let pid = child.id();
                        if let Ok(mut guard) = inner.lock() {
                            guard.status.state = "running".to_string();
                            guard.status.pid = Some(pid);
                            guard.child = Some(child);
                        }

                        // 监控子进程退出，同时可通过 Condvar 毫秒级响应桌面端停机指令
                        let mut exit_summary = String::new();
                        loop {
                            if Self::is_stopped(&stop_signal) {
                                break;
                            }
                            let maybe_status = {
                                let mut guard = match inner.lock() {
                                    Ok(g) => g,
                                    Err(_) => break,
                                };
                                match guard.child.as_mut() {
                                    Some(c) => match c.try_wait() {
                                        Ok(Some(st)) => {
                                            guard.child = None;
                                            Some(Ok(st))
                                        }
                                        Ok(None) => None,
                                        Err(e) => {
                                            guard.child = None;
                                            Some(Err(e))
                                        }
                                    },
                                    None => break,
                                }
                            };

                            if let Some(res) = maybe_status {
                                exit_summary = match res {
                                    Ok(st) => format!("本地 Worker 异常退出（状态：{st}）"),
                                    Err(e) => format!("监控本地 Worker 进程异常：{e}"),
                                };
                                break;
                            }
                            if Self::wait_or_stop(&stop_signal, Duration::from_millis(200)) {
                                break;
                            }
                        }

                        if Self::is_stopped(&stop_signal) {
                            break;
                        }

                        // 若本次稳定运行超过 60 秒后才退出，重置退避时长回 2 秒以加速恢复
                        if run_started.elapsed() >= Duration::from_secs(60) {
                            backoff_secs = 2;
                        }

                        if let Ok(mut guard) = inner.lock() {
                            guard.status.state = "error".to_string();
                            guard.status.pid = None;
                            guard.status.restart_count =
                                guard.status.restart_count.saturating_add(1);
                            guard.status.last_error = Some(exit_summary);
                        }
                    }
                    Err(e) => {
                        if let Ok(mut guard) = inner.lock() {
                            guard.status.state = "error".to_string();
                            guard.status.pid = None;
                            guard.status.restart_count =
                                guard.status.restart_count.saturating_add(1);
                            guard.status.last_error =
                                Some(format!("拉起 Node Worker 失败：{e}"));
                        }
                    }
                }

                // 指数退避等待（2s -> 4s -> 8s -> 16s -> 上限 30s），stop 立即唤醒退出
                if Self::wait_or_stop(&stop_signal, Duration::from_secs(backoff_secs)) {
                    break;
                }
                backoff_secs = (backoff_secs * 2).min(30);
            }

            if let Ok(mut guard) = inner.lock() {
                if let Some(mut c) = guard.child.take() {
                    let _ = c.kill();
                    let _ = c.wait();
                }
                guard.status.pid = None;
                if Self::is_stopped(&stop_signal) {
                    guard.status.state = "stopped".to_string();
                }
            }
        });

        *handle_slot = Some(join_handle);
    }

    /// 优雅停止边车：在串行生命周期锁内唤醒看护线程、终止子进程并 join() 等待旧线程彻底退出
    pub fn stop(&self) {
        let _lifecycle = self.lifecycle_lock.lock();
        self.stop_locked();
    }

    fn stop_locked(&self) {
        if let Ok(mut stop_guard) = self.stop_signal.0.lock() {
            *stop_guard = true;
            self.stop_signal.1.notify_all();
        }
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(mut c) = guard.child.take() {
                let _ = c.kill();
                let _ = c.wait();
            }
            guard.status.pid = None;
            guard.status.state = "stopped".to_string();
        }
        let handle = self
            .thread_handle
            .lock()
            .ok()
            .and_then(|mut slot| slot.take());
        if let Some(h) = handle {
            let _ = h.join();
        }
    }

    /// 手动触发重启本地 Worker（在串行生命周期锁内先完整 join 旧线程再重新拉起，彻底杜绝并发启停竞态）
    pub fn restart(&self) -> WorkerRuntimeStatus {
        let _lifecycle = self.lifecycle_lock.lock();
        self.stop_locked();
        self.start_locked();
        self.status()
    }
}
