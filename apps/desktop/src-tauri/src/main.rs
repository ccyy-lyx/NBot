//! NBot Tauri 2 轻量桌面端主入口（apps/desktop，M6 S14；S24 接入系统通知窄桥；事项 74 M1/S3 接入桌面设备安全壳命令）
//! 职责：
//! 1. 复用共用前端界面（apps/web/dist）与官方 Logo 图标；
//! 2. 暴露异步 `pick_project_directory()` 系统原生文件夹选择器与桌面壳窄命令（仅主窗口本地来源可调用）；
//! 3. 注册系统托盘菜单并拦截窗口关闭事件改为最小化到托盘，同时监听 `RunEvent::Exit`，任意退出路径均回收本地 Worker；
//! 4. S24：注册系统通知插件并暴露 `main` 窗口的窄桥命令——真实 Windows 通知设置探测、固定中文摘要投递、
//!    仅含 `{ kind, targetRef }` 的点击暂存/取走回传（回调早于监听时暂存一次等待接收，绑定核验后只消费一次）；
//! 5. M1/S3：桌面子进程按当前用户 DPAPI 私密保存设备身份、Ed25519 配对与一次性短票私有管道；
//!    单实例互斥、会话同步（Rust 自行复核 `/auth/me`）、重启/显式配对/退出失效全部经看护器串行处理。
//! 6. M1/S5：setup 阶段把 `app.path().resource_dir()` 注入看护器，发布版只认随包 `worker/node.exe` 与 `worker/worker.mjs`。
//! 红线约束：Rust 壳仅做轻量系统桥接、安全存储与边车托管，严禁实现任何聊天、记忆或 ACP 业务逻辑，
//! 也不向 Web 返回私钥、设备凭证、access token 或一次性连接票。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod worker_job;
mod worker_maintenance;
mod worker_pairing;
mod worker_pipe;
mod worker_session;
mod worker_storage;
mod worker_supervisor;

use serde::Serialize;
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WindowEvent};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;
use worker_session::{BridgeToken, WorkerSessionEnvelope, WorkerSessionSnapshot};
use worker_supervisor::{WorkerSupervisor, WORKER_STATUS_EVENT};

/// 通知种类白名单：前端入参与插件点击回传都只允许审批或提问。
const NOTIFICATION_KINDS: [&str; 2] = ["approval", "question"];
/// 桌面壳事件仅作「有待取点击」信号：前端收到后调用取走命令原子读取，避免事件载荷被伪造或早于监听丢失。
const NOTIFICATION_ACTION_READY_EVENT: &str = "nbot:notification-action";

/// 桌面壳发送给前端的唯一点击载荷：仅固定种类与不透明引用两字段，零自由文本。
#[derive(Debug, Clone, Serialize)]
struct NotificationActionPayload {
    kind: String,
    #[serde(rename = "targetRef")]
    target_ref: String,
}

/// 壳内单槽点击暂存：回调早于前端监听/认证就绪时保留最近一次点击等待接收，取走即清空（只消费一次）。
#[derive(Default)]
struct NotificationActionState {
    pending: Mutex<Option<NotificationActionPayload>>,
}

fn is_notification_kind(value: &str) -> bool {
    NOTIFICATION_KINDS.contains(&value)
}

/// 不透明短引用校验：`nt_` 前缀 + 8~64 位 base64url 字符，与前端 `isOpaqueTargetRef` 同口径。
fn is_opaque_target_ref(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("nt_") else {
        return false;
    };
    (8..=64).contains(&rest.len())
        && rest
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

/// Rust 侧固定中文摘要：不拼接任何 DTO 标题、命令、路径、项目名、问题正文或会话标识。
fn fixed_notification_summary(kind: &str) -> Option<(&'static str, &'static str)> {
    match kind {
        "approval" => Some(("有新的审批等待处理", "请打开 NBot 查看并处理这条审批。")),
        "question" => Some(("有新的提问等待回答", "请打开 NBot 查看并回答这条提问。")),
        _ => None,
    }
}

/// Windows 上插件与壳共用同一 AppUserModelID 选择：开发构建（target\debug / target\release）沿用插件回退的
/// PowerShell AUMID，安装后的打包应用使用 Tauri identifier（与通知插件 build() 的判定保持一致）。
#[cfg(target_os = "windows")]
fn notification_app_id(identifier: &str) -> String {
    const POWERSHELL_APP_ID: &str =
        "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe";
    let in_dev_target = tauri::utils::platform::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|dir| dir.display().to_string()))
        .map(|dir| dir.ends_with("\\target\\debug") || dir.ends_with("\\target\\release"))
        .unwrap_or(false);
    if in_dev_target {
        POWERSHELL_APP_ID.to_string()
    } else {
        identifier.to_string()
    }
}

/// 权威有效判定：WinRT `ToastNotifier::Setting()` 覆盖全局开关、应用级禁用与组策略。
#[cfg(target_os = "windows")]
fn probe_toast_notifier_setting(app_id: &str) -> Option<String> {
    use windows::core::HSTRING;
    use windows::UI::Notifications::{NotificationSetting, ToastNotificationManager};
    let notifier =
        ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(app_id)).ok()?;
    let setting = notifier.Setting().ok()?;
    Some(match setting {
        NotificationSetting::Enabled => "granted".to_string(),
        // DisabledForApplication / DisabledForUser / DisabledByGroupPolicy / DisabledByManifest 及未知值一律不可用。
        _ => "denied".to_string(),
    })
}

/// 读取 HKCU 下 DWORD 注册表值；缺失或类型不符返回 None。
#[cfg(target_os = "windows")]
fn read_hkcu_dword(subkey: &str, value: &str) -> Option<u32> {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ, REG_DWORD,
        REG_VALUE_TYPE,
    };
    unsafe {
        let mut key = HKEY(std::ptr::null_mut());
        let subkey_wide: Vec<u16> = subkey.encode_utf16().chain(std::iter::once(0)).collect();
        if RegOpenKeyExW(
            HKEY_CURRENT_USER,
            PCWSTR(subkey_wide.as_ptr()),
            Some(0),
            KEY_READ,
            &mut key,
        ) != ERROR_SUCCESS
        {
            return None;
        }
        let value_wide: Vec<u16> = value.encode_utf16().chain(std::iter::once(0)).collect();
        let mut data: u32 = 0;
        let mut size = std::mem::size_of::<u32>() as u32;
        let mut value_type = REG_VALUE_TYPE::default();
        let result = RegQueryValueExW(
            key,
            PCWSTR(value_wide.as_ptr()),
            None,
            Some(&mut value_type),
            Some(&mut data as *mut u32 as *mut u8),
            Some(&mut size),
        );
        let _ = RegCloseKey(key);
        if result == ERROR_SUCCESS && value_type == REG_DWORD && size == 4 {
            Some(data)
        } else {
            None
        }
    }
}

/// WinRT 不可用时的保守注册表回退：只认显式全局/应用开关；两者都缺失按未知（不可用），绝不误判 granted。
#[cfg(target_os = "windows")]
fn probe_registry_toast_setting(app_id: &str) -> Option<String> {
    let global = read_hkcu_dword(
        "Software\\Microsoft\\Windows\\CurrentVersion\\PushNotifications",
        "ToastEnabled",
    );
    if global == Some(0) {
        return Some("denied".to_string());
    }
    let app_key = format!(
        "Software\\Microsoft\\Windows\\CurrentVersion\\Notifications\\Settings\\{}",
        app_id
    );
    let app_enabled = read_hkcu_dword(&app_key, "Enabled");
    if app_enabled == Some(0) {
        return Some("denied".to_string());
    }
    if global == Some(1) || app_enabled == Some(1) {
        return Some("granted".to_string());
    }
    None
}

/// 真实通知权限探测：插件桌面实现固定返回 granted 不足以证明可投递，Windows 必须核对系统/应用通知设置。
#[cfg(target_os = "windows")]
fn detect_notification_permission(app: &AppHandle) -> String {
    let app_id = notification_app_id(&app.config().identifier);
    if let Some(state) = probe_toast_notifier_setting(&app_id) {
        return state;
    }
    probe_registry_toast_setting(&app_id).unwrap_or_else(|| "unknown".to_string())
}

#[cfg(not(target_os = "windows"))]
fn detect_notification_permission(_app: &AppHandle) -> String {
    // 非 Windows 桌面环境没有系统通知开关可核对，按未知处理（不可用），不冒充已授权。
    "unknown".to_string()
}

/// 查询当前真实通知权限态：`granted` / `denied` / `unknown`（后台路径绝不主动弹系统权限窗）。
#[tauri::command]
async fn notification_permission_state(app: AppHandle) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || detect_notification_permission(&app))
        .await
        .map_err(|error| format!("通知权限探测异常：{error}"))
}

/// 发送固定摘要系统通知：入口严格校验 kind 与不透明引用，标题正文与 extra 完全由 Rust 侧生成。
#[tauri::command]
fn notification_notify(app: AppHandle, kind: String, target_ref: String) -> Result<(), String> {
    let (title, body) = fixed_notification_summary(&kind).ok_or_else(|| "通知种类不在白名单".to_string())?;
    if !is_opaque_target_ref(&target_ref) {
        return Err("通知引用格式不合法".to_string());
    }
    app.notification()
        .builder()
        .title(title)
        .body(body)
        // 扩展数据只允许固定种类与不透明引用，供点击回传时白名单提取。
        .extra("kind", kind)
        .extra("targetRef", target_ref)
        .show()
        .map_err(|error| format!("系统通知投递失败：{error}"))
}

/// 原子取走壳内暂存的单次点击；无待取点击返回 None。
#[tauri::command]
fn notification_take_pending_action(
    state: State<'_, NotificationActionState>,
) -> Option<NotificationActionPayload> {
    state.pending.lock().ok()?.take()
}

/// 从插件动作回调中按白名单提取 `{kind, targetRef}`；缺字段、越权字段或格式不符一律丢弃。
fn action_payload_from_plugin(
    performed: &tauri_plugin_notification::ActionPerformed,
) -> Option<NotificationActionPayload> {
    let extra = performed.notification()?.extra();
    let kind = extra.get("kind")?.as_str()?;
    let target_ref = extra.get("targetRef")?.as_str()?;
    if !is_notification_kind(kind) || !is_opaque_target_ref(target_ref) {
        return None;
    }
    Some(NotificationActionPayload {
        kind: kind.to_string(),
        target_ref: target_ref.to_string(),
    })
}

/// 异步弹出系统原生文件夹选择器（在后台工作线程等待结果，避免阻塞主 UI 事件循环导致死锁）
#[tauri::command]
async fn pick_project_directory(app: AppHandle) -> Result<Option<String>, String> {
    let (tx, rx) = mpsc::channel::<Option<String>>();
    app.dialog().file().pick_folder(move |picked| {
        let path_str = picked.and_then(|fp| {
            fp.into_path()
                .ok()
                .map(|p| p.to_string_lossy().into_owned())
        });
        let _ = tx.send(path_str);
    });
    tauri::async_runtime::spawn_blocking(move || rx.recv().unwrap_or(None))
        .await
        .map_err(|e| format!("文件夹选择对话框异常：{e}"))
}

/// 桌面壳窄命令信任边界：只接受主窗口，且窗口必须位于本地打包来源或开发本地来源。
fn ensure_trusted_main_window(window: &tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("仅允许主窗口访问本地代理控制".to_string());
    }
    let url = window
        .url()
        .map_err(|_| "无法确认窗口来源".to_string())?;
    let scheme = url.scheme();
    let host = url.host_str().unwrap_or("");
    let trusted = match scheme {
        "tauri" => host == "localhost",
        "https" => host == "tauri.localhost",
        "http" => {
            matches!(host, "tauri.localhost")
                || (matches!(host, "localhost" | "127.0.0.1") && url.port() == Some(5173))
        }
        _ => false,
    };
    if !trusted {
        return Err("窗口来源不受信任".to_string());
    }
    Ok(())
}

/// 同步当前登录快照：壳自行向选中 Hub `/auth/me` 复核主人身份与会话字段后，才允许启动托管 Worker。
/// 返回脱敏状态信封与当前窗口下一次调用需携带的句柄/序号；不返回任何明文凭证。
#[tauri::command]
async fn sync_worker_session(
    window: tauri::WebviewWindow,
    supervisor: State<'_, WorkerSupervisor>,
    snapshot: WorkerSessionSnapshot,
) -> Result<WorkerSessionEnvelope, String> {
    ensure_trusted_main_window(&window)?;
    let sup = supervisor.inner().clone();
    tauri::async_runtime::spawn_blocking(move || sup.sync_worker_session(snapshot))
        .await
        .map_err(|error| format!("同步本地代理会话异常：{error}"))?
}

/// 查询当前本地 Worker 托管脱敏状态（旧页面无参数调用视为未通过窗口握手的只读兼容探针）。
#[tauri::command]
async fn get_worker_runtime_status(
    window: tauri::WebviewWindow,
    supervisor: State<'_, WorkerSupervisor>,
    bridge: Option<BridgeToken>,
) -> Result<WorkerSessionEnvelope, String> {
    ensure_trusted_main_window(&window)?;
    let sup = supervisor.inner().clone();
    tauri::async_runtime::spawn_blocking(move || sup.get_worker_runtime_status(bridge))
        .await
        .map_err(|error| format!("查询本地代理状态异常：{error}"))?
}

/// 普通重启：回收旧 Job 后重新拉起同一身份托管 Worker；重复点击收敛到原进程，不双开。
#[tauri::command]
async fn restart_worker_runtime(
    window: tauri::WebviewWindow,
    supervisor: State<'_, WorkerSupervisor>,
    bridge: Option<BridgeToken>,
) -> Result<WorkerSessionEnvelope, String> {
    ensure_trusted_main_window(&window)?;
    let sup = supervisor.inner().clone();
    tauri::async_runtime::spawn_blocking(move || sup.restart_worker_runtime(bridge))
        .await
        .map_err(|error| format!("重启本地代理异常：{error}"))?
}

/// 主人显式确认后的重新配对/修复入口：仅在当前主窗口句柄有效且主人身份已核验时执行。
#[tauri::command]
async fn confirm_worker_pairing(
    window: tauri::WebviewWindow,
    supervisor: State<'_, WorkerSupervisor>,
    bridge: Option<BridgeToken>,
) -> Result<WorkerSessionEnvelope, String> {
    ensure_trusted_main_window(&window)?;
    let sup = supervisor.inner().clone();
    tauri::async_runtime::spawn_blocking(move || sup.confirm_worker_pairing(bridge))
        .await
        .map_err(|error| format!("重新配对本地代理异常：{error}"))?
}

/// 退出登录/切换账号/切换中枢时的同步失效通知：立即封旧代并回收托管进程树（断网也生效）。
#[tauri::command]
async fn invalidate_worker_session(
    window: tauri::WebviewWindow,
    supervisor: State<'_, WorkerSupervisor>,
    bridge: Option<BridgeToken>,
    reason: Option<String>,
) -> Result<WorkerSessionEnvelope, String> {
    ensure_trusted_main_window(&window)?;
    let sup = supervisor.inner().clone();
    tauri::async_runtime::spawn_blocking(move || sup.invalidate_worker_session(bridge, reason))
        .await
        .map_err(|error| format!("失效本地代理会话异常：{error}"))?
}

/// 单实例互斥守卫：句柄随主进程存活，Drop 时释放命名互斥。
#[cfg(target_os = "windows")]
struct SingleInstanceGuard {
    handle: Option<windows::Win32::Foundation::HANDLE>,
}

#[cfg(target_os = "windows")]
impl Drop for SingleInstanceGuard {
    fn drop(&mut self) {
        if let Some(handle) = self.handle.take() {
            unsafe {
                let _ = windows::Win32::Foundation::CloseHandle(handle);
            }
        }
    }
}

/// 当前 Windows 用户级单实例互斥：已存在实例时激活其主窗口并返回 None，避免第二条桌面壳重复托管。
#[cfg(target_os = "windows")]
fn acquire_single_instance() -> Option<SingleInstanceGuard> {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS};
    use windows::Win32::System::Threading::CreateMutexW;
    use windows::Win32::UI::WindowsAndMessaging::{
        FindWindowW, SetForegroundWindow, ShowWindow, SW_SHOW,
    };

    let user = worker_storage::current_user_sid_string().unwrap_or_else(|_| "user".to_string());
    let name = format!("Local\\NBot.Desktop.{user}");
    let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
    let handle = match unsafe { CreateMutexW(None, false, PCWSTR(wide.as_ptr())) } {
        Ok(handle) => handle,
        // 无法创建互斥时不阻断启动（安全存储与看护器仍按自身边界运行）。
        Err(_) => return Some(SingleInstanceGuard { handle: None }),
    };
    if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
        let title: Vec<u16> = "NBot".encode_utf16().chain(std::iter::once(0)).collect();
        if let Ok(hwnd) = unsafe { FindWindowW(PCWSTR::null(), PCWSTR(title.as_ptr())) } {
            if !hwnd.0.is_null() {
                unsafe {
                    let _ = ShowWindow(hwnd, SW_SHOW);
                    let _ = SetForegroundWindow(hwnd);
                }
            }
        }
        unsafe {
            let _ = CloseHandle(handle);
        }
        return None;
    }
    Some(SingleInstanceGuard {
        handle: Some(handle),
    })
}

#[cfg(not(target_os = "windows"))]
struct SingleInstanceGuard;

#[cfg(not(target_os = "windows"))]
fn acquire_single_instance() -> Option<SingleInstanceGuard> {
    Some(SingleInstanceGuard)
}

/// M3/S14 维护预停看护线程：安装器通过同用户维护目录写入预停请求后，这里串行停派托管 Worker、
/// 等待托管 Job 子孙归零并保存脱敏回执，然后请求壳退出；安装器核对回执与旧壳退出后才允许替换文件。
fn run_maintenance_prestop_watcher(supervisor: WorkerSupervisor, app: AppHandle) {
    use std::time::Duration;
    use worker_maintenance::{
        default_local_app_data, maintenance_lock_held, maintenance_root, read_prestop_request,
        write_prestop_receipt, PreStopReceipt,
    };
    let root = maintenance_root(&default_local_app_data());
    let mut handled: Option<String> = None;
    loop {
        match read_prestop_request(&root) {
            Ok(Some(request)) if handled.as_deref() != Some(request.maintenance_id.as_str()) => {
                // 只有安装器仍实际持有同用户维护锁时才响应预停，避免安装器异常退出后的残留请求让旧壳误退。
                if !maintenance_lock_held(&root) {
                    handled = Some(request.maintenance_id.clone());
                    std::thread::sleep(Duration::from_millis(200));
                    continue;
                }
                handled = Some(request.maintenance_id.clone());
                supervisor.shutdown();
                // 只采信 stop_taken_worker 在真实终止 Job 后核对的 active_processes 归零结果。
                let job_zero = supervisor.maintenance_job_zero();
                let hosted = if job_zero { 0 } else { 1 };
                let receipt = PreStopReceipt {
                    maintenance_id: request.maintenance_id.clone(),
                    mode: request.mode,
                    shell_pid: std::process::id(),
                    hosted_processes: hosted,
                    job_reaped: job_zero,
                    exit_dispatched: true,
                    manual_confirmation: false,
                    completed_at_ms: worker_session::now_unix_ms(),
                };
                let written = write_prestop_receipt(&root, &receipt).is_ok();
                if job_zero && written {
                    // 回执已落盘且托管子孙归零，主动请求正常退出，便于安装器核验旧壳 PID 已结束。
                    app.exit(0);
                    break;
                }
                // 子孙未归零或回执写入失败：保留壳运行与失败事实，安装器会因校验不通过而中止替换；
                // 看护线程继续运行，以便后续重试的安装器仍能收到真实回执。
            }
            _ => {
                std::thread::sleep(Duration::from_millis(200));
            }
        }
    }
}

/// 启动门禁被阻断时向用户显示通俗提示（仅抑制弹窗的环境变量不影响阻断与退出码）。
fn report_shell_startup_blocked(block: &worker_maintenance::ShellStartupBlock) {
    let message = block.user_message();
    eprintln!("[nbot-desktop] {message}");
    #[cfg(target_os = "windows")]
    if std::env::var_os("NBOT_MAINTENANCE_GATE_SILENT").is_none() {
        use windows::core::PCWSTR;
        use windows::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONWARNING, MB_OK};
        let text: Vec<u16> = message.encode_utf16().chain(std::iter::once(0)).collect();
        let caption: Vec<u16> = "NBot".encode_utf16().chain(std::iter::once(0)).collect();
        unsafe {
            let _ = MessageBoxW(
                None,
                PCWSTR(text.as_ptr()),
                PCWSTR(caption.as_ptr()),
                MB_OK | MB_ICONWARNING,
            );
        }
    }
}

fn main() {
    // M3/S14：安装/维护钩子调用的私有 CLI 入口必须在单实例/Tauri 初始化之前处理并退出。
    if let Some(exit_code) = worker_maintenance::try_run_cli() {
        std::process::exit(exit_code);
    }

    // 单实例互斥：第二个实例只唤出已有主窗口后退出，绝不并行托管第二个 Worker。
    let Some(_single_instance_guard) = acquire_single_instance() else {
        return;
    };

    // M3/S14：普通壳启动先参与同用户维护锁并校验切换记录：安装/恢复进行中、未完成记录
    // （prepared/replacing）或损坏记录时阻断启动看护器；持锁完成校验与 PID 登记后再释放维护锁。
    let startup_local_app_data = worker_maintenance::default_local_app_data();
    let startup_guard = match worker_maintenance::prepare_shell_startup(&startup_local_app_data) {
        Ok(guard) => guard,
        Err(blocked) => {
            report_shell_startup_blocked(&blocked);
            std::process::exit(2);
        }
    };
    drop(startup_guard);

    let supervisor = WorkerSupervisor::new();
    let supervisor_for_tray = supervisor.clone();
    let supervisor_for_setup = supervisor.clone();
    let supervisor_for_exit = supervisor.clone();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .manage(NotificationActionState::default())
        .manage(supervisor)
        .invoke_handler(tauri::generate_handler![
            pick_project_directory,
            sync_worker_session,
            get_worker_runtime_status,
            restart_worker_runtime,
            confirm_worker_pairing,
            invalidate_worker_session,
            notification_permission_state,
            notification_notify,
            notification_take_pending_action
        ])
        .setup(move |app| {
            // M1/S5：注入随包资源根目录；发布构建只从 `<resource_dir>/worker/` 解析固定随包组件并校验清单摘要。
            match app.path().resource_dir() {
                Ok(resource_dir) => supervisor_for_setup.set_resource_dir(resource_dir),
                Err(error) => {
                    eprintln!("[nbot-desktop] 无法解析随包资源目录：{error}");
                }
            }

            // 绑定插件动作回调：仅把白名单内的 {kind, targetRef} 暂存并发信号，由前端按认证绑定核验后只消费一次。
            let notification_handle = app.handle().clone();
            if let Err(error) = app.notification().on_action(move |performed| {
                let Some(payload) = action_payload_from_plugin(performed) else {
                    return;
                };
                if let Some(state) = notification_handle.try_state::<NotificationActionState>() {
                    if let Ok(mut pending) = state.pending.lock() {
                        // 单槽只留最近一次点击；前端取走即清空，避免重复消费或无限积压。
                        *pending = Some(payload);
                    }
                }
                if let Some(window) = notification_handle.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
                // 事件仅作“有待取点击”信号，不带任何载荷。
                let _ = notification_handle.emit(NOTIFICATION_ACTION_READY_EVENT, ());
            }) {
                // 注册失败只记录，不阻断主窗口启动；此时前端权限探针仍会如实回报不支持。
                eprintln!("[nbot-desktop] notification action listener unavailable: {error}");
            }

            // 桌面壳不再按环境变量自动启动 Worker：只把脱敏状态事件桥接给主窗口，
            // 等待主窗口完成登录同步并由 Rust 自行向中枢复核主人身份后再启动。
            let status_handle = app.handle().clone();
            supervisor_for_setup.set_status_sink(Arc::new(move |status| {
                let _ = status_handle.emit(WORKER_STATUS_EVENT, status);
            }));

            // M3/S14：启动预停看护线程，供安装器/更新钩子停派、收回托管 Job 并落盘回执。
            let maint_supervisor = supervisor_for_setup.clone();
            let maint_handle = app.handle().clone();
            std::thread::spawn(move || {
                run_maintenance_prestop_watcher(maint_supervisor, maint_handle);
            });

            // 构建系统托盘菜单：显示主窗口 / 彻底退出（同时停止本地 Worker）
            let show_item =
                MenuItem::with_id(app, "show", "显示 NBot 主窗口", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(
                app,
                "quit",
                "退出 NBot（同时断开本地代理）",
                true,
                None::<&str>,
            )?;
            let tray_menu = Menu::with_items(app, &[&show_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&tray_menu)
                .tooltip("NBot · 主力电脑本地代理")
                .on_menu_event(move |app_handle, event| match event.id.as_ref() {
                    "show" => {
                        if let Some(win) = app_handle.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                    }
                    "quit" => {
                        supervisor_for_tray.shutdown();
                        app_handle.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app_handle = tray.app_handle();
                        if let Some(win) = app_handle.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                    }
                });

            if let Some(default_icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(default_icon.clone());
            }
            tray_builder.build(app)?;

            Ok(())
        })
        .on_window_event(|window, event| {
            // 点击主窗口关闭按钮时隐藏至系统托盘，保持本地 Worker 在线不掉线
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("构建 NBot Tauri 2 桌面端失败");

    app.run(move |_app_handle, event| {
        // 兜底监听任意退出事件（含系统关机/任务栏关闭），确保终止 Job 回收托管进程树且保留安全存储分区
        if let RunEvent::Exit = event {
            supervisor_for_exit.shutdown();
            worker_maintenance::clear_shell_runtime_pid(&worker_maintenance::maintenance_root(
                &worker_maintenance::default_local_app_data(),
            ));
        }
    });
}
