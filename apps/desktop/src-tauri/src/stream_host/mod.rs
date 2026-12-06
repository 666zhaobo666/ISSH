use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tokio::sync::Mutex;

#[cfg(target_os = "windows")]
mod windows_agent;
#[cfg(target_os = "windows")]
mod windows_audio;
#[cfg(target_os = "windows")]
mod windows_capture;
#[cfg(target_os = "windows")]
mod windows_encoder;
#[cfg(target_os = "windows")]
mod windows_input;
#[cfg(target_os = "windows")]
pub mod windows_service;
pub mod wol;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamHostInfo {
    pub supported: bool,
    pub device_id: String,
    pub name: String,
    pub os_type: String,
    pub gpu_name: String,
    pub width: u32,
    pub height: u32,
    pub refresh_rate: u32,
    pub monitor_count: u32,
    pub mac_address: String,
    pub running: bool,
    pub connected: bool,
    pub active_sessions: usize,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamHostStartRequest {
    pub server_url: String,
    pub token: String,
    pub name: Option<String>,
    pub access_code: Option<String>,
    pub ice_servers: Option<Vec<StreamIceServerConfig>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamIceServerConfig {
    pub urls: Vec<String>,
    pub username: Option<String>,
    pub credential: Option<String>,
}

pub struct StreamHostManager {
    #[cfg(target_os = "windows")]
    inner: Arc<Mutex<windows_agent::WindowsStreamHost>>,
    #[cfg(not(target_os = "windows"))]
    _dummy: Arc<Mutex<()>>,
}

impl StreamHostManager {
    pub fn new() -> Self {
        #[cfg(target_os = "windows")]
        {
            Self {
                inner: Arc::new(Mutex::new(windows_agent::WindowsStreamHost::new())),
            }
        }
        #[cfg(not(target_os = "windows"))]
        {
            Self {
                _dummy: Arc::new(Mutex::new(())),
            }
        }
    }

    pub async fn stop_all(&self) {
        #[cfg(target_os = "windows")]
        {
            let mut guard = self.inner.lock().await;
            guard.stop().await;
        }
    }
}

#[tauri::command]
pub async fn stream_host_get_info(
    mgr: tauri::State<'_, StreamHostManager>,
) -> Result<StreamHostInfo, String> {
    #[cfg(target_os = "windows")]
    {
        let guard = mgr.inner.lock().await;
        Ok(guard.info())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = mgr;
        Ok(StreamHostInfo {
            supported: false,
            device_id: String::new(),
            name: String::new(),
            os_type: std::env::consts::OS.to_string(),
            gpu_name: String::new(),
            width: 0,
            height: 0,
            refresh_rate: 0,
            monitor_count: 0,
            mac_address: String::new(),
            running: false,
            connected: false,
            active_sessions: 0,
            last_error: None,
        })
    }
}

#[tauri::command]
pub async fn stream_host_start(
    app: tauri::AppHandle,
    mgr: tauri::State<'_, StreamHostManager>,
    req: StreamHostStartRequest,
) -> Result<StreamHostInfo, String> {
    #[cfg(target_os = "windows")]
    {
        let mut guard = mgr.inner.lock().await;
        guard.start(app, req).await
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, mgr, req);
        Err("当前平台暂不支持作为串流被控端（仅支持作为主控端连接）".to_string())
    }
}

#[tauri::command]
pub async fn stream_host_stop(
    mgr: tauri::State<'_, StreamHostManager>,
) -> Result<StreamHostInfo, String> {
    #[cfg(target_os = "windows")]
    {
        let mut guard = mgr.inner.lock().await;
        guard.stop().await;
        Ok(guard.info())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = mgr;
        Err("当前平台不支持被控端".to_string())
    }
}

#[tauri::command]
pub fn stream_send_wol(mac_address: String) -> Result<(), String> {
    wol::send_wol_magic_packet(&mac_address)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemInfraStatusDto {
    pub supported: bool,
    pub service_installed: bool,
    pub service_running: bool,
    pub vdd_installed: bool,
    pub vdd_name: String,
    pub has_service_config: bool,
}

#[tauri::command]
pub async fn stream_get_system_infra() -> Result<SystemInfraStatusDto, String> {
    #[cfg(target_os = "windows")]
    {
        let st = tokio::task::spawn_blocking(windows_service::query_system_infra_status)
            .await
            .map_err(|e| e.to_string())?;
        Ok(SystemInfraStatusDto {
            supported: st.supported,
            service_installed: st.service_installed,
            service_running: st.service_running,
            vdd_installed: st.vdd_installed,
            vdd_name: st.vdd_name,
            has_service_config: st.has_service_config,
        })
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(SystemInfraStatusDto {
            supported: false,
            service_installed: false,
            service_running: false,
            vdd_installed: false,
            vdd_name: String::new(),
            has_service_config: false,
        })
    }
}

#[tauri::command]
pub async fn stream_install_service(
    mgr: tauri::State<'_, StreamHostManager>,
    server_url: String,
    token: String,
    name: Option<String>,
    access_code: Option<String>,
) -> Result<SystemInfraStatusDto, String> {
    #[cfg(target_os = "windows")]
    {
        if server_url.trim().is_empty() || token.trim().is_empty() {
            return Err("请先登录 ISSH 云端账号后再安装系统服务".to_string());
        }
        let device_id = {
            let mut guard = mgr.inner.lock().await;
            // Stop in-process user host if running so the SYSTEM service owns the deviceId cleanly
            guard.stop().await;
            guard.info().device_id
        };
        let cfg = windows_service::ServiceConfig {
            server_url: server_url.trim().trim_end_matches('/').to_string(),
            token,
            device_id,
            name: name.filter(|s| !s.trim().is_empty()),
            access_code: access_code.filter(|s| !s.trim().is_empty()),
        };
        let st = tokio::task::spawn_blocking(move || windows_service::install_system_service(&cfg))
            .await
            .map_err(|e| e.to_string())??;
        Ok(SystemInfraStatusDto {
            supported: st.supported,
            service_installed: st.service_installed,
            service_running: st.service_running,
            vdd_installed: st.vdd_installed,
            vdd_name: st.vdd_name,
            has_service_config: st.has_service_config,
        })
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (mgr, server_url, token, name, access_code);
        Err("仅 Windows 支持系统服务安装".to_string())
    }
}

#[tauri::command]
pub async fn stream_uninstall_service() -> Result<SystemInfraStatusDto, String> {
    #[cfg(target_os = "windows")]
    {
        let st = tokio::task::spawn_blocking(windows_service::uninstall_system_service)
            .await
            .map_err(|e| e.to_string())??;
        Ok(SystemInfraStatusDto {
            supported: st.supported,
            service_installed: st.service_installed,
            service_running: st.service_running,
            vdd_installed: st.vdd_installed,
            vdd_name: st.vdd_name,
            has_service_config: st.has_service_config,
        })
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("仅 Windows 支持".to_string())
    }
}

#[tauri::command]
pub async fn stream_install_vdd() -> Result<SystemInfraStatusDto, String> {
    #[cfg(target_os = "windows")]
    {
        let st = tokio::task::spawn_blocking(windows_service::install_virtual_display_driver)
            .await
            .map_err(|e| e.to_string())??;
        Ok(SystemInfraStatusDto {
            supported: st.supported,
            service_installed: st.service_installed,
            service_running: st.service_running,
            vdd_installed: st.vdd_installed,
            vdd_name: st.vdd_name,
            has_service_config: st.has_service_config,
        })
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("仅 Windows 支持虚拟显示器驱动".to_string())
    }
}

#[cfg(target_os = "windows")]
pub fn run_service_entrypoint() {
    windows_service::run_windows_service_main();
}

#[cfg(target_os = "windows")]
pub fn run_host_worker_entrypoint() {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let Some(cfg) = windows_service::load_service_config() else {
        return;
    };
    let Ok(rt) = tokio::runtime::Runtime::new() else {
        return;
    };
    rt.block_on(async move {
        let _ = windows_agent::run_standalone(
            cfg.server_url,
            cfg.token,
            cfg.name,
            cfg.access_code,
        )
        .await;
    });
}

#[cfg(target_os = "windows")]
pub async fn run_standalone_agent(
    server_url: String,
    token: String,
    name: Option<String>,
    access_code: Option<String>,
) -> Result<(), String> {
    windows_agent::run_standalone(server_url, token, name, access_code).await
}
