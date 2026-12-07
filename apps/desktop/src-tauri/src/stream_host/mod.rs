use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tokio::sync::Mutex;

#[cfg(target_os = "windows")]
pub mod moonlight_client;
#[cfg(target_os = "windows")]
mod windows_agent;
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayResolutionDto {
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalDisplayCapabilitiesDto {
    pub current_width: u32,
    pub current_height: u32,
    pub current_refresh_rate: u32,
    pub max_width: u32,
    pub max_height: u32,
    pub max_refresh_rate: u32,
    pub supported_refresh_rates: Vec<u32>,
    pub supported_resolutions: Vec<DisplayResolutionDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamSystemInfraDto {
    pub supported: bool,
    pub service_installed: bool,
    pub service_running: bool,
    pub presence_service_running: bool,
    pub vdd_installed: bool,
    pub vdd_name: String,
    pub has_service_config: bool,
    pub host_port: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamPairCheckDto {
    pub paired: bool,
    pub apps: Vec<String>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamEmbedBoundsDto {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub visible: bool,
    #[serde(default)]
    pub show_pill: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamLaunchDto {
    pub host_ip: String,
    pub app_name: Option<String>,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bitrate_kbps: u32,
    pub display_mode: String,
    pub enable_audio: bool,
    pub mute_host_audio: bool,
    pub enable_gamepad: bool,
    #[serde(default)]
    pub enable_yuv444: bool,
    #[serde(default)]
    pub show_perf_overlay: bool,
    pub video_codec: Option<String>,
    pub embed_bounds: Option<StreamEmbedBoundsDto>,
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
            moonlight_client::stop_active_client();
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
        Err("当前平台暂不支持作为串流被控端".to_string())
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

#[tauri::command]
pub async fn stream_get_system_infra() -> Result<StreamSystemInfraDto, String> {
    #[cfg(target_os = "windows")]
    {
        let st = tokio::task::spawn_blocking(windows_service::query_system_infra_status)
            .await
            .map_err(|e| e.to_string())?;
        Ok(StreamSystemInfraDto {
            supported: st.supported,
            service_installed: st.service_installed,
            service_running: st.service_running,
            presence_service_running: st.presence_service_running,
            vdd_installed: st.vdd_installed,
            vdd_name: st.vdd_name,
            has_service_config: st.has_service_config,
            host_port: st.host_port,
        })
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(StreamSystemInfraDto {
            supported: false,
            service_installed: false,
            service_running: false,
            presence_service_running: false,
            vdd_installed: false,
            vdd_name: String::new(),
            has_service_config: false,
            host_port: 47989,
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
) -> Result<StreamSystemInfraDto, String> {
    #[cfg(target_os = "windows")]
    {
        let device_id = {
            let guard = mgr.inner.lock().await;
            guard.info().device_id
        };
        let cfg = windows_service::ServiceConfig {
            server_url,
            token,
            device_id,
            name,
            access_code,
        };
        let st = tokio::task::spawn_blocking(move || windows_service::install_system_service(&cfg))
            .await
            .map_err(|e| e.to_string())??;
        Ok(StreamSystemInfraDto {
            supported: st.supported,
            service_installed: st.service_installed,
            service_running: st.service_running,
            presence_service_running: st.presence_service_running,
            vdd_installed: st.vdd_installed,
            vdd_name: st.vdd_name,
            has_service_config: st.has_service_config,
            host_port: st.host_port,
        })
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (mgr, server_url, token, name, access_code);
        Err("仅 Windows 桌面端支持安装被控服务".to_string())
    }
}

#[tauri::command]
pub async fn stream_uninstall_service() -> Result<StreamSystemInfraDto, String> {
    #[cfg(target_os = "windows")]
    {
        let st = tokio::task::spawn_blocking(windows_service::uninstall_system_service)
            .await
            .map_err(|e| e.to_string())??;
        Ok(StreamSystemInfraDto {
            supported: st.supported,
            service_installed: st.service_installed,
            service_running: st.service_running,
            presence_service_running: st.presence_service_running,
            vdd_installed: st.vdd_installed,
            vdd_name: st.vdd_name,
            has_service_config: st.has_service_config,
            host_port: st.host_port,
        })
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err("仅 Windows 桌面端支持卸载被控服务".to_string())
    }
}

#[tauri::command]
pub async fn stream_get_display_capabilities() -> Result<LocalDisplayCapabilitiesDto, String> {
    #[cfg(target_os = "windows")]
    {
        let caps = tokio::task::spawn_blocking(moonlight_client::get_local_display_capabilities)
            .await
            .map_err(|e| e.to_string())?;
        Ok(LocalDisplayCapabilitiesDto {
            current_width: caps.current_width,
            current_height: caps.current_height,
            current_refresh_rate: caps.current_refresh_rate,
            max_width: caps.max_width,
            max_height: caps.max_height,
            max_refresh_rate: caps.max_refresh_rate,
            supported_refresh_rates: caps.supported_refresh_rates,
            supported_resolutions: caps
                .supported_resolutions
                .into_iter()
                .map(|r| DisplayResolutionDto {
                    width: r.width,
                    height: r.height,
                })
                .collect(),
        })
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(LocalDisplayCapabilitiesDto {
            current_width: 1920,
            current_height: 1080,
            current_refresh_rate: 60,
            max_width: 1920,
            max_height: 1080,
            max_refresh_rate: 60,
            supported_refresh_rates: vec![60],
            supported_resolutions: vec![DisplayResolutionDto {
                width: 1920,
                height: 1080,
            }],
        })
    }
}

#[tauri::command]
pub async fn stream_client_ensure_ready(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        tokio::task::spawn_blocking(move || {
            moonlight_client::ensure_client_engine_ready(&app).map(|_| ())
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
        Err("当前平台不支持桌面原生串流引擎".to_string())
    }
}

#[tauri::command]
pub async fn stream_client_check_pair(
    app: tauri::AppHandle,
    host_ip: String,
) -> Result<StreamPairCheckDto, String> {
    #[cfg(target_os = "windows")]
    {
        let res = tokio::task::spawn_blocking(move || {
            moonlight_client::check_host_paired(&app, &host_ip)
        })
        .await
        .map_err(|e| e.to_string())??;
        Ok(StreamPairCheckDto {
            paired: res.paired,
            apps: res.apps,
            message: res.message,
        })
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, host_ip);
        Err("当前平台不支持".to_string())
    }
}

#[tauri::command]
pub async fn stream_client_start_pair(
    app: tauri::AppHandle,
    host_ip: String,
) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        tokio::task::spawn_blocking(move || moonlight_client::run_auto_pair(&app, &host_ip))
            .await
            .map_err(|e| e.to_string())?
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, host_ip);
        Err("当前平台不支持".to_string())
    }
}

#[tauri::command]
pub async fn stream_client_launch(
    app: tauri::AppHandle,
    req: StreamLaunchDto,
) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let launch_req = moonlight_client::StreamLaunchRequest {
            host_ip: req.host_ip,
            app_name: req.app_name,
            width: req.width,
            height: req.height,
            fps: req.fps,
            bitrate_kbps: req.bitrate_kbps,
            display_mode: req.display_mode,
            enable_audio: req.enable_audio,
            mute_host_audio: req.mute_host_audio,
            enable_gamepad: req.enable_gamepad,
            enable_yuv444: req.enable_yuv444,
            show_perf_overlay: req.show_perf_overlay,
            video_codec: req.video_codec,
            embed_bounds: req.embed_bounds.map(|b| moonlight_client::EmbedBounds {
                x: b.x,
                y: b.y,
                width: b.width,
                height: b.height,
                visible: b.visible,
                show_pill: b.show_pill,
            }),
        };
        tokio::task::spawn_blocking(move || {
            moonlight_client::launch_stream_session(&app, launch_req)
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, req);
        Err("当前平台不支持桌面原生串流引擎".to_string())
    }
}

#[tauri::command]
pub async fn stream_client_set_bounds(bounds: StreamEmbedBoundsDto) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        moonlight_client::set_embedded_bounds(moonlight_client::EmbedBounds {
            x: bounds.x,
            y: bounds.y,
            width: bounds.width,
            height: bounds.height,
            visible: bounds.visible,
            show_pill: bounds.show_pill,
        });
    }
    #[cfg(not(target_os = "windows"))]
    let _ = bounds;
    Ok(())
}

#[tauri::command]
pub async fn stream_client_focus() -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        moonlight_client::focus_embedded_window();
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalExpandedFileDto {
    pub full_path: String,
    pub relative_path: String,
    pub size: u64,
}

fn expand_local_path_recursive(
    root: &std::path::Path,
    cur: &std::path::Path,
    out: &mut Vec<LocalExpandedFileDto>,
) {
    if out.len() >= 500 {
        return;
    }
    if cur.is_file() {
        let size = std::fs::metadata(cur).map(|m| m.len()).unwrap_or(0);
        let rel = cur
            .strip_prefix(root)
            .ok()
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|| {
                cur.file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("file.bin")
                    .to_string()
            });
        out.push(LocalExpandedFileDto {
            full_path: cur.display().to_string(),
            relative_path: rel,
            size,
        });
    } else if cur.is_dir() {
        if let Ok(entries) = std::fs::read_dir(cur) {
            for entry in entries.flatten() {
                expand_local_path_recursive(root, &entry.path(), out);
            }
        }
    }
}

#[tauri::command]
pub fn stream_get_default_download_dir() -> Result<String, String> {
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_else(|_| ".".to_string());
    let dir = std::path::PathBuf::from(home)
        .join("Downloads")
        .join("ISSH-Stream");
    let _ = std::fs::create_dir_all(&dir);
    Ok(dir.display().to_string())
}

#[tauri::command]
pub fn local_expand_paths(paths: Vec<String>) -> Result<Vec<LocalExpandedFileDto>, String> {
    let mut out = Vec::new();
    for raw in paths {
        let p = std::path::PathBuf::from(raw.trim());
        if !p.exists() {
            continue;
        }
        let root = p.parent().unwrap_or_else(|| std::path::Path::new(""));
        expand_local_path_recursive(root, &p, &mut out);
    }
    Ok(out)
}

#[tauri::command]
pub fn local_read_file_base64(path: String) -> Result<String, String> {
    use base64::Engine as _;
    let meta = std::fs::metadata(&path).map_err(|e| format!("无法读取文件: {e}"))?;
    if meta.len() > 50 * 1024 * 1024 {
        return Err("单文件不能超过 50MB".to_string());
    }
    let bytes = std::fs::read(&path).map_err(|e| format!("读取文件失败: {e}"))?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

#[tauri::command]
pub fn local_check_dir_exists(path: String) -> Result<bool, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Ok(false);
    }
    Ok(std::path::Path::new(trimmed).is_dir())
}

#[tauri::command]
pub fn local_save_downloaded_file(
    dir: String,
    filename: String,
    data_base64: String,
) -> Result<String, String> {
    use base64::Engine as _;
    let target_dir = std::path::PathBuf::from(dir.trim());
    if !target_dir.is_dir() {
        return Err(format!("本地保存路径不存在: {}", dir.trim()));
    }
    let mut parts: Vec<String> = Vec::new();
    for seg in filename.split(['/', '\\']) {
        let t = seg.trim();
        if t.is_empty() || t == "." || t == ".." {
            continue;
        }
        parts.push(t.to_string());
    }
    let rel = if parts.is_empty() {
        std::path::PathBuf::from("file.bin")
    } else {
        parts.iter().collect::<std::path::PathBuf>()
    };
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data_base64.as_bytes())
        .map_err(|e| format!("解码下载数据失败: {e}"))?;
    let out_path = target_dir.join(rel);
    if let Some(parent) = out_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建子目录失败: {e}"))?;
    }
    std::fs::write(&out_path, bytes).map_err(|e| format!("保存下载文件失败: {e}"))?;
    Ok(out_path.display().to_string())
}

#[tauri::command]
pub async fn stream_client_stop() -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        moonlight_client::stop_active_client();
    }
    Ok(())
}

#[cfg(target_os = "windows")]
pub async fn run_standalone_agent(
    server_url: String,
    token: String,
    name: Option<String>,
    access_code: Option<String>,
) -> Result<(), String> {
    windows_agent::run_standalone_agent(server_url, token, name, access_code).await
}

#[cfg(target_os = "windows")]
pub fn run_service_entrypoint() {
    windows_service::run_windows_service_main();
}

#[cfg(target_os = "windows")]
pub fn run_host_worker_entrypoint() {}
