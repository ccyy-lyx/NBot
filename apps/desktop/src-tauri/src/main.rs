//! NBot Tauri 2 轻量桌面端主入口（apps/desktop，M6 S14；S24 第 28 轮接入系统通知窄桥）
//! 职责：
//! 1. 复用共用前端界面（apps/web/dist）与官方 Logo 图标；
//! 2. 暴露异步 `pick_project_directory()` 系统原生文件夹选择器与 `get_worker_runtime_status()` 状态查询；
//! 3. 注册系统托盘菜单并拦截窗口关闭事件改为最小化到托盘，同时监听 `RunEvent::Exit` 确保任意退出路径均回收本地 Worker；
//! 4. S24：注册系统通知插件并暴露 `main` 窗口的窄桥命令——真实 Windows 通知设置探测、固定中文摘要投递、
//!    仅含 `{ kind, targetRef }` 的点击暂存/取走回传（回调早于监听时暂存一次等待接收，绑定核验后只消费一次）。
//! 红线约束：Rust 壳仅做轻量系统桥接与边车保活，严禁实现任何聊天、记忆或 ACP 业务逻辑，也不接收前端自由文本通知内容。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod worker_supervisor;

use serde::Serialize;
use std::sync::mpsc;
use std::sync::Mutex;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WindowEvent};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;
use worker_supervisor::{WorkerRuntimeStatus, WorkerSupervisor};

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

/// 查询当前本地 Node Worker 边车托管状态
#[tauri::command]
fn get_worker_runtime_status(supervisor: State<'_, WorkerSupervisor>) -> WorkerRuntimeStatus {
    supervisor.status()
}

/// 手动触发重启本地 Node Worker 边车（异步执行以防 join 阻塞主 UI 线程）
#[tauri::command]
async fn restart_worker_runtime(
    supervisor: State<'_, WorkerSupervisor>,
) -> Result<WorkerRuntimeStatus, String> {
    let sup = supervisor.inner().clone();
    tauri::async_runtime::spawn_blocking(move || sup.restart())
        .await
        .map_err(|e| format!("重启本地代理异常：{e}"))
}

fn main() {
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
            get_worker_runtime_status,
            restart_worker_runtime,
            notification_permission_state,
            notification_notify,
            notification_take_pending_action
        ])
        .setup(move |app| {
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

            // 启动本地 Worker 边车看护（已配置连接参数时自动拉起）
            supervisor_for_setup.start();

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
                .tooltip("NBot · 主力电脑本地代理运行中")
                .on_menu_event(move |app_handle, event| match event.id.as_ref() {
                    "show" => {
                        if let Some(win) = app_handle.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                    }
                    "quit" => {
                        supervisor_for_tray.stop();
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
        // 兜底监听任意退出事件（含系统关机/任务栏关闭），确保回收本地 Node Worker 不留孤儿进程
        if let RunEvent::Exit = event {
            supervisor_for_exit.stop();
        }
    });
}
