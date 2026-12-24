mod local_pty;
mod local_utils;
mod mosh;
mod net_utils;
mod desktop_shell;
mod metrics;
#[cfg(target_os = "windows")]
mod mf_h264;
mod protocols;
mod rdp_kbd_hook;
#[cfg(not(issh_freerdp))]
mod rdp;
#[cfg(issh_freerdp)]
#[path = "freerdp_backend.rs"]
mod rdp;
mod sftp;
mod ssh;

use local_pty::LocalPtyManager;
use protocols::ProtocolManager;
use ssh::SshManager;
use tauri::Manager;

#[tauri::command]
fn read_clipboard_text() -> Result<String, String> {
    #[cfg(not(mobile))]
    {
        let mut cb = arboard::Clipboard::new().map_err(|e| e.to_string())?;
        return cb.get_text().map_err(|e| e.to_string());
    }
    #[cfg(mobile)]
    {
        Err("mobile uses browser clipboard".to_string())
    }
}

#[tauri::command]
fn write_clipboard_text(text: String) -> Result<(), String> {
    #[cfg(not(mobile))]
    {
        let mut cb = arboard::Clipboard::new().map_err(|e| e.to_string())?;
        return cb.set_text(text).map_err(|e| e.to_string());
    }
    #[cfg(mobile)]
    {
        let _ = text;
        Err("mobile uses browser clipboard".to_string())
    }
}

#[tauri::command]
fn read_local_text_file(path: String) -> Result<String, String> {
    let meta = std::fs::metadata(&path).map_err(|e| format!("无法读取文件: {e}"))?;
    if meta.len() > 256 * 1024 {
        return Err("密钥文件过大（超过 256KB）".to_string());
    }
    std::fs::read_to_string(&path).map_err(|e| format!("读取密钥内容失败: {e}"))
}

#[tauri::command]
fn read_default_ssh_config() -> Result<String, String> {
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .map_err(|_| "无法定位用户主目录".to_string())?;
    let path = std::path::PathBuf::from(home).join(".ssh").join("config");
    if !path.exists() {
        return Err(format!("未找到默认 SSH 配置文件: {}", path.display()));
    }
    std::fs::read_to_string(&path).map_err(|e| format!("读取 ~/.ssh/config 失败: {e}"))
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return Err("仅支持打开 http:// 或 https:// 链接".to_string());
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        std::process::Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", trimmed])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("打开浏览器失败: {e}"))?;
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| format!("打开浏览器失败: {e}"))?;
        return Ok(());
    }

    #[cfg(all(unix, not(any(target_os = "macos", target_os = "android"))))]
    {
        std::process::Command::new("xdg-open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| format!("打开浏览器失败: {e}"))?;
        return Ok(());
    }

    #[cfg(target_os = "android")]
    {
        Err("android_fallback".to_string())
    }
}

#[tauri::command]
async fn open_ai_window(app: tauri::AppHandle, dark: Option<bool>) -> Result<(), String> {
    #[cfg(mobile)]
    {
        let _ = (app, dark);
        return Ok(());
    }
    #[cfg(not(mobile))]
    {
        if let Some(existing) = app.get_webview_window("ai-workbench") {
            let _ = existing.unminimize();
            let _ = existing.show();
            let _ = existing.set_focus();
            return Ok(());
        }

        let is_dark = dark.unwrap_or(true);
        let bg = if is_dark {
            tauri::window::Color(12, 16, 24, 255)
        } else {
            tauri::window::Color(248, 250, 252, 255)
        };
        let theme = if is_dark {
            tauri::Theme::Dark
        } else {
            tauri::Theme::Light
        };

        let _window = tauri::WebviewWindowBuilder::new(
            &app,
            "ai-workbench",
            tauri::WebviewUrl::App("index.html?window=ai".into()),
        )
        .title("ISSH — AI 工作台")
        .inner_size(520.0, 760.0)
        .min_inner_size(360.0, 480.0)
        .center()
        .resizable(true)
        .decorations(true)
        .visible(false)
        .theme(Some(theme))
        .background_color(bg)
        .build()
        .map_err(|e| format!("创建 AI 独立窗口失败: {e}"))?;

        Ok(())
    }
}

#[tauri::command]
async fn show_ai_window(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(not(mobile))]
    if let Some(win) = app.get_webview_window("ai-workbench") {
        let _ = win.show();
        let _ = win.set_focus();
    }
    #[cfg(mobile)]
    let _ = app;
    Ok(())
}

#[tauri::command]
async fn close_ai_window(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(not(mobile))]
    {
        if let Some(win) = app.get_webview_window("ai-workbench") {
            let _ = win.close();
        }
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.unminimize();
            let _ = main.set_focus();
        }
    }
    #[cfg(mobile)]
    let _ = app;
    Ok(())
}

#[tauri::command]
async fn open_rdp_window(
    app: tauri::AppHandle,
    host_id: String,
    title: String,
) -> Result<String, String> {
    #[cfg(mobile)]
    {
        let _ = (app, host_id, title);
        return Err("mobile uses fullscreen overlay".to_string());
    }
    #[cfg(not(mobile))]
    {
        let sanitized: String = host_id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
            .take(48)
            .collect();
        let label = if sanitized.is_empty() {
            format!("rdp-{}", uuid::Uuid::new_v4().simple())
        } else {
            format!("rdp-{sanitized}")
        };

        if let Some(existing) = app.get_webview_window(&label) {
            let _ = existing.unminimize();
            let _ = existing.show();
            let _ = existing.set_focus();
            return Ok(label);
        }

        let display_title = if title.trim().is_empty() {
            "ISSH RDP".to_string()
        } else {
            title.trim().to_string()
        };
        let url_path = format!(
            "index.html?window=rdp&hostId={}&label={}",
            host_id, label
        );

        let _window = tauri::WebviewWindowBuilder::new(
            &app,
            &label,
            tauri::WebviewUrl::App(url_path.into()),
        )
        .title(&display_title)
        .inner_size(1280.0, 760.0)
        .min_inner_size(640.0, 480.0)
        .center()
        .resizable(true)
        .decorations(true)
        .visible(false)
        .theme(Some(tauri::Theme::Dark))
        .background_color(tauri::window::Color(0, 0, 0, 255))
        .build()
        .map_err(|e| format!("创建独立 RDP 窗口失败: {e}"))?;

        Ok(label)
    }
}

#[tauri::command]
async fn show_rdp_window(app: tauri::AppHandle, label: String) -> Result<(), String> {
    #[cfg(not(mobile))]
    if let Some(win) = app.get_webview_window(&label) {
        let _ = win.show();
        let _ = win.set_focus();
    }
    #[cfg(mobile)]
    let _ = (app, label);
    Ok(())
}

fn shutdown_background_services(app: &tauri::AppHandle) {
    let app = app.clone();
    let rdp_mgr = app.state::<rdp::RdpManager>();
    tauri::async_runtime::block_on(rdp_mgr.disconnect_all());
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _ = rustls::crypto::ring::default_provider().install_default();

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_process::init())
        .manage(SshManager::default())
        .manage(rdp::RdpManager::default())
        .manage(LocalPtyManager::default())
        .manage(ProtocolManager::default())
        .manage(desktop_shell::ShellPrefs::default());

    #[cfg(not(mobile))]
    let builder = builder
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--minimized"]),
        ))
        .plugin(tauri_plugin_updater::Builder::new().build());

    builder
        .on_window_event(|window, event| {
            let label = window.label().to_string();
            if label.starts_with("rdp-") {
                #[cfg(target_os = "windows")]
                if matches!(event, tauri::WindowEvent::Focused(false)) {
                    if let Ok(hwnd) = window.hwnd() {
                        rdp_kbd_hook::release_modifiers_for_window(hwnd.0 as isize);
                    }
                }
                if matches!(
                    event,
                    tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed
                ) {
                    #[cfg(target_os = "windows")]
                    if let Ok(hwnd) = window.hwnd() {
                        rdp_kbd_hook::unregister_window_hook(hwnd.0 as isize);
                    }
                    let app = window.app_handle().clone();
                    tauri::async_runtime::spawn(async move {
                        let rdp_mgr = app.state::<rdp::RdpManager>();
                        rdp_mgr.disconnect_by_window(&label).await;
                    });
                }
                return;
            }
            if label != "main" {
                return;
            }
            match event {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    #[cfg(not(mobile))]
                    {
                        let prefs = window.app_handle().state::<desktop_shell::ShellPrefs>();
                        if prefs.close_to_tray() {
                            // Keep sessions + stream host alive: hide to system tray instead of quitting
                            api.prevent_close();
                            let _ = window.hide();
                            return;
                        }
                    }
                    #[cfg(mobile)]
                    let _ = api;
                    shutdown_background_services(window.app_handle());
                }
                tauri::WindowEvent::Destroyed => {
                    shutdown_background_services(window.app_handle());
                }
                _ => {}
            }
        })
        .setup(|app| {
            #[cfg(target_os = "windows")]
            if let Some(window) = app.get_webview_window("main") {
                let _ = window_vibrancy::apply_mica(&window, Some(true));
            }
            #[cfg(not(mobile))]
            {
                desktop_shell::setup_tray(app)?;
                // Refresh autostart path if already enabled so upgrades never leave a stale exe path in HKCU\Run
                {
                    use tauri_plugin_autostart::ManagerExt;
                    let mgr = app.autolaunch();
                    if mgr.is_enabled().unwrap_or(false) {
                        let _ = mgr.enable();
                    }
                }
                // Launched by "start with system": stay in tray without flashing a window
                if std::env::args().any(|a| a == "--minimized") {
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.hide();
                    }
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            ssh::ssh_connect,
            ssh::ssh_write_pty,
            ssh::ssh_resize_pty,
            ssh::ssh_disconnect,
            ssh::ssh_exec,
            ssh::ssh_exec_stream,
            ssh::ssh_exec_stream_cancel,
            ssh::ssh_fetch_metrics,
            ssh::ssh_start_reverse_forward,
            ssh::ssh_stop_reverse_forward,
            ssh::ssh_start_local_forward,
            ssh::ssh_stop_local_forward,
            ssh::ssh_start_socks5_proxy,
            ssh::ssh_stop_socks5_proxy,
            ssh::ssh_respond_host_key,
            ssh::ssh_respond_auth_prompt,
            ssh::ssh_list_known_hosts,
            ssh::ssh_remove_known_host,
            local_pty::local_list_shells,
            local_pty::local_pty_spawn,
            local_pty::local_pty_write,
            local_pty::local_pty_resize,
            local_pty::local_pty_close,
            protocols::telnet_connect,
            protocols::telnet_write,
            protocols::telnet_resize,
            protocols::telnet_close,
            protocols::serial_list_ports,
            protocols::serial_connect,
            protocols::serial_write,
            protocols::serial_close,
            rdp::rdp_connect,
            rdp::rdp_test_connection,
            rdp::rdp_respond_cert_verify,
            rdp::rdp_set_active,
            rdp::rdp_set_target_fps,
            rdp::rdp_resize,
            rdp::rdp_disconnect,
            rdp::rdp_send_mouse,
            rdp::rdp_send_touch,
            rdp::rdp_send_key,
            rdp::rdp_send_unicode,
            rdp::rdp_send_combo,
            rdp::rdp_set_clipboard_text,
            rdp::rdp_sync_local_clipboard,
            rdp::rdp_upload_files,
            rdp::rdp_download_selected_files,
            rdp::rdp_set_download_dir,
            rdp::rdp_get_default_download_dir,
            local_utils::local_get_display_capabilities,
            local_utils::local_expand_paths,
            local_utils::local_read_file_base64,
            local_utils::local_check_dir_exists,
            net_utils::set_android_lan_network_handles,
            net_utils::resolve_best_endpoint,
            desktop_shell::app_set_close_to_tray,
            desktop_shell::app_get_autostart,
            desktop_shell::app_set_autostart,
            sftp::sftp_realpath,
            sftp::sftp_list,
            sftp::sftp_read,
            sftp::sftp_download_to_local,
            sftp::sftp_write,
            sftp::sftp_mkdir,
            sftp::sftp_remove,
            sftp::sftp_rename,
            sftp::sftp_upload_local_file,
            sftp::sftp_open_external_editor,
            read_clipboard_text,
            write_clipboard_text,
            read_local_text_file,
            read_default_ssh_config,
            open_external_url,
            open_ai_window,
            show_ai_window,
            close_ai_window,
            open_rdp_window,
            show_rdp_window,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
