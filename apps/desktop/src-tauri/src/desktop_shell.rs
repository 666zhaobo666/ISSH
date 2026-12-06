//! Desktop shell integration: system tray, "close to tray" behaviour and launch-at-login.
//! All desktop-only code is gated so Android builds stay clean.

use std::sync::atomic::{AtomicBool, Ordering};

pub struct ShellPrefs {
    pub close_to_tray: AtomicBool,
}

impl Default for ShellPrefs {
    fn default() -> Self {
        Self {
            close_to_tray: AtomicBool::new(true),
        }
    }
}

impl ShellPrefs {
    pub fn close_to_tray(&self) -> bool {
        self.close_to_tray.load(Ordering::Relaxed)
    }
}

#[cfg(not(mobile))]
mod desktop {
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
    use tauri::{AppHandle, Manager};

    pub fn show_main_window(app: &AppHandle) {
        if let Some(win) = app.get_webview_window("main") {
            let _ = win.unminimize();
            let _ = win.show();
            let _ = win.set_focus();
        }
    }

    pub fn quit_app(app: &AppHandle) {
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            handle
                .state::<crate::rdp::RdpManager>()
                .disconnect_all()
                .await;
            handle
                .state::<crate::stream_host::StreamHostManager>()
                .stop_all()
                .await;
            handle.exit(0);
        });
    }

    pub fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
        let show = MenuItem::with_id(app, "tray-show", "显示 ISSH", true, None::<&str>)?;
        let quit = MenuItem::with_id(app, "tray-quit", "退出 ISSH", true, None::<&str>)?;
        let menu = Menu::with_items(app, &[&show, &quit])?;

        let mut builder = TrayIconBuilder::with_id("issh-main-tray")
            .tooltip("ISSH")
            .menu(&menu)
            .show_menu_on_left_click(false)
            .on_menu_event(|app, event| match event.id.as_ref() {
                "tray-show" => show_main_window(app),
                "tray-quit" => quit_app(app),
                _ => {}
            })
            .on_tray_icon_event(|tray, event| {
                if let TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } = event
                {
                    show_main_window(tray.app_handle());
                }
            });
        if let Some(icon) = app.default_window_icon() {
            builder = builder.icon(icon.clone());
        }
        builder.build(app)?;
        Ok(())
    }
}

#[cfg(not(mobile))]
pub use desktop::setup_tray;

#[tauri::command]
pub fn app_set_close_to_tray(prefs: tauri::State<'_, ShellPrefs>, enabled: bool) {
    prefs.close_to_tray.store(enabled, Ordering::Relaxed);
}

#[tauri::command]
pub fn app_get_autostart(app: tauri::AppHandle) -> Result<bool, String> {
    #[cfg(not(mobile))]
    {
        use tauri_plugin_autostart::ManagerExt;
        let mgr = app.autolaunch();
        let enabled = mgr.is_enabled().map_err(|e| e.to_string())?;
        // Refresh the Windows Run registry path to current_exe() so upgrades/reinstalls never leave a stale path
        if enabled {
            let _ = mgr.enable();
        }
        Ok(enabled)
    }
    #[cfg(mobile)]
    {
        let _ = app;
        Err("mobile".to_string())
    }
}

#[tauri::command]
pub fn app_set_autostart(app: tauri::AppHandle, enabled: bool) -> Result<bool, String> {
    #[cfg(not(mobile))]
    {
        use tauri_plugin_autostart::ManagerExt;
        let mgr = app.autolaunch();
        if enabled {
            mgr.enable().map_err(|e| e.to_string())?;
        } else {
            mgr.disable().map_err(|e| e.to_string())?;
        }
        mgr.is_enabled().map_err(|e| e.to_string())
    }
    #[cfg(mobile)]
    {
        let _ = (app, enabled);
        Err("mobile".to_string())
    }
}
