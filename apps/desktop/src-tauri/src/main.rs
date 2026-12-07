//! NBot Tauri 2 轻量桌面端主入口（apps/desktop，M6 S14）
//! 职责：
//! 1. 复用共用前端界面（apps/web/dist）与官方 Logo 图标；
//! 2. 暴露异步 `pick_project_directory()` 系统原生文件夹选择器与 `get_worker_runtime_status()` 状态查询；
//! 3. 注册系统托盘菜单并拦截窗口关闭事件改为最小化到托盘，同时监听 `RunEvent::Exit` 确保任意退出路径均回收本地 Worker。
//! 红线约束：Rust 壳仅做轻量系统桥接与边车保活，严禁实现任何聊天、记忆或 ACP 业务逻辑。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod worker_supervisor;

use std::sync::mpsc;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, RunEvent, State, WindowEvent};
use tauri_plugin_dialog::DialogExt;
use worker_supervisor::{WorkerRuntimeStatus, WorkerSupervisor};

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
        .manage(supervisor)
        .invoke_handler(tauri::generate_handler![
            pick_project_directory,
            get_worker_runtime_status,
            restart_worker_runtime
        ])
        .setup(move |app| {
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
