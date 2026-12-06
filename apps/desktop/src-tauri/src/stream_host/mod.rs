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

#[cfg(target_os = "windows")]
pub async fn run_standalone_agent(
    server_url: String,
    token: String,
    name: Option<String>,
    access_code: Option<String>,
) -> Result<(), String> {
    windows_agent::run_standalone(server_url, token, name, access_code).await
}
