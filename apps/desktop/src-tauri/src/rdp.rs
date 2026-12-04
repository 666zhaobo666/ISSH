use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use ironrdp_cliprdr::backend::CliprdrBackend;
use ironrdp_cliprdr::pdu::{
    ClipboardFormat, ClipboardFormatId, ClipboardGeneralCapabilityFlags, FileContentsFlags,
    FileContentsRequest, FileContentsResponse, FileDescriptor, FormatDataRequest,
    FormatDataResponse, LockDataId, OwnedFormatDataResponse,
};
use ironrdp_cliprdr::CliprdrClient;
use ironrdp_connector::{
    self, BitmapConfig, ClientConnector, Config, ConnectionOutcome, Credentials, DesktopSize,
    ServerName,
};
use ironrdp_graphics::image_processing::PixelFormat;
use ironrdp_input::{
    Database as InputDatabase, MouseButton, MousePosition, Operation, Scancode,
};
use ironrdp_pdu::gcc;
use ironrdp_pdu::input::fast_path::{FastPathInputEvent, KeyboardFlags};
use ironrdp_pdu::rdp::capability_sets::{self, BitmapCodecs};
use ironrdp_pdu::rdp::client_info::{PerformanceFlags, TimezoneInfo};
use ironrdp_session::image::DecodedImage;
use ironrdp_session::{ActiveStageBuilder, ActiveStageOutput};
use ironrdp_tokio::{
    connect_begin, connect_finalize, mark_as_upgraded, FramedWrite, NetworkClient, TokioFramed,
};
use serde::{Deserialize, Serialize};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, State};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, Mutex, RwLock};
use tokio::time::MissedTickBehavior;
use uuid::Uuid;

// ============================================================================
// IPC Payloads & State
// ============================================================================

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RdpConnectParams {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub password: String,
    pub domain: Option<String>,
    pub width: u16,
    pub height: u16,
    pub scale_factor: Option<u32>,
    pub clipboard: Option<bool>,
    pub active: Option<bool>,
    pub target_fps: Option<u16>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RdpConnectResult {
    pub session_id: String,
    pub width: u16,
    pub height: u16,
}

#[derive(Debug, Clone, Copy)]
struct DirtyRect {
    left: u16,
    top: u16,
    right: u16,
    bottom: u16,
}

impl DirtyRect {
    fn merge(&mut self, left: u16, top: u16, right: u16, bottom: u16) {
        self.left = self.left.min(left);
        self.top = self.top.min(top);
        self.right = self.right.max(right);
        self.bottom = self.bottom.max(bottom);
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RdpStatusPayload {
    session_id: String,
    status: String,
    error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RdpClipboardPayload {
    session_id: String,
    text: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RdpFileProgressPayload {
    session_id: String,
    file_name: String,
    transferred: u64,
    total: u64,
    done: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RdpUploadFileItem {
    pub name: String,
    pub path: Option<String>,
    pub data_b64: Option<String>,
    #[allow(dead_code)]
    pub size: Option<u64>,
}

#[derive(Debug, Clone)]
enum LocalFileSource {
    Path(PathBuf),
    Bytes(Vec<u8>),
}

#[derive(Debug, Clone)]
struct SharedUploadFile {
    name: String,
    size: u64,
    source: LocalFileSource,
}

enum RdpCmd {
    Mouse {
        kind: String,
        x: u16,
        y: u16,
        button: Option<String>,
        wheel_delta: i16,
    },
    Key {
        scancode: u8,
        extended: bool,
        pressed: bool,
    },
    Unicode(String),
    Combo(String),
    SetClipboardText(String),
    UploadFiles {
        files: Vec<RdpUploadFileItem>,
        auto_paste: bool,
    },
    SetActive(bool),
    SetTargetFps(u16),
    Disconnect,
}

enum ClipInternalEvent {
    RequestRemoteText(ClipboardFormatId),
    RespondFormatData(OwnedFormatDataResponse),
    RespondFileContents(FileContentsResponse<'static>),
    FormatListAccepted(bool),
}

pub struct RdpSessionHandle {
    cmd_tx: mpsc::UnboundedSender<RdpCmd>,
}

#[derive(Default)]
pub struct RdpManager {
    sessions: Arc<RwLock<HashMap<String, Arc<RdpSessionHandle>>>>,
}

impl RdpManager {
    async fn get_session(&self, id: &str) -> Result<Arc<RdpSessionHandle>, String> {
        self.sessions
            .read()
            .await
            .get(id)
            .cloned()
            .ok_or_else(|| format!("RDP 会话不存在: {id}"))
    }
}

// ============================================================================
// NoOp NetworkClient (NTLM CredSSP works directly over TLS without KDC proxy)
// ============================================================================

struct NoOpNetworkClient;

impl NetworkClient for NoOpNetworkClient {
    async fn send(
        &mut self,
        _network_request: &ironrdp_connector::sspi::generator::NetworkRequest,
    ) -> ironrdp_connector::ConnectorResult<Vec<u8>> {
        Err(ironrdp_connector::general_err!(
            "KDC proxy not configured for NTLM CredSSP"
        ))
    }
}

// ============================================================================
// Lean CLIPRDR Backend (Bidirectional Text + Drag-and-Drop File Upload)
// ============================================================================

#[derive(Debug)]
struct SharedClipState {
    local_text: Mutex<String>,
    upload_files: Mutex<Vec<SharedUploadFile>>,
}

#[derive(Debug)]
struct IsshCliprdrBackend {
    app: AppHandle,
    session_id: String,
    tmp_dir: String,
    shared: Arc<SharedClipState>,
    tx: mpsc::UnboundedSender<ClipInternalEvent>,
}

impl ironrdp_pdu::AsAny for IsshCliprdrBackend {
    fn as_any(&self) -> &dyn core::any::Any {
        self
    }
    fn as_any_mut(&mut self) -> &mut dyn core::any::Any {
        self
    }
}

impl CliprdrBackend for IsshCliprdrBackend {
    fn temporary_directory(&self) -> &str {
        &self.tmp_dir
    }

    fn client_capabilities(&self) -> ClipboardGeneralCapabilityFlags {
        ClipboardGeneralCapabilityFlags::USE_LONG_FORMAT_NAMES
            | ClipboardGeneralCapabilityFlags::STREAM_FILECLIP_ENABLED
            | ClipboardGeneralCapabilityFlags::FILECLIP_NO_FILE_PATHS
            | ClipboardGeneralCapabilityFlags::CAN_LOCK_CLIPDATA
    }

    fn on_ready(&mut self) {}

    fn on_request_format_list(&mut self) {}

    fn on_format_list_response(&mut self, ok: bool) {
        let _ = self.tx.send(ClipInternalEvent::FormatListAccepted(ok));
    }

    fn on_process_negotiated_capabilities(&mut self, _capabilities: ClipboardGeneralCapabilityFlags) {}

    fn on_remote_copy(&mut self, available_formats: &[ClipboardFormat]) {
        // Automatically pull remote UTF-16 text clipboard so user can paste locally
        if let Some(fmt) = available_formats
            .iter()
            .find(|f| f.id == ClipboardFormatId::CF_UNICODETEXT)
        {
            let _ = self
                .tx
                .send(ClipInternalEvent::RequestRemoteText(fmt.id));
        }
    }

    fn on_format_data_request(&mut self, request: FormatDataRequest) {
        if request.format == ClipboardFormatId::CF_UNICODETEXT {
            let text = self
                .shared
                .local_text
                .try_lock()
                .map(|g| g.clone())
                .unwrap_or_default();
            let mut utf16: Vec<u8> = text
                .encode_utf16()
                .flat_map(|u| u.to_le_bytes())
                .collect();
            utf16.extend_from_slice(&[0u8, 0u8]);
            let _ = self.tx.send(ClipInternalEvent::RespondFormatData(
                OwnedFormatDataResponse::new_data(utf16),
            ));
        } else {
            let _ = self.tx.send(ClipInternalEvent::RespondFormatData(
                OwnedFormatDataResponse::new_error(),
            ));
        }
    }

    fn on_format_data_response(&mut self, response: FormatDataResponse<'_>) {
        if response.is_error() {
            return;
        }
        let raw = response.data();
        if raw.len() >= 2 {
            let mut u16s = Vec::with_capacity(raw.len() / 2);
            for chunk in raw.chunks_exact(2) {
                let code = u16::from_le_bytes([chunk[0], chunk[1]]);
                if code == 0 {
                    break;
                }
                u16s.push(code);
            }
            let text = String::from_utf16_lossy(&u16s);
            if !text.is_empty() {
                let _ = self.app.emit(
                    "rdp-clipboard",
                    RdpClipboardPayload {
                        session_id: self.session_id.clone(),
                        text,
                    },
                );
            }
        }
    }

    fn on_file_contents_request(&mut self, request: FileContentsRequest) {
        let files_opt = self.shared.upload_files.try_lock().ok().map(|g| g.clone());
        let Some(files) = files_opt else {
            let _ = self.tx.send(ClipInternalEvent::RespondFileContents(
                FileContentsResponse::new_error(request.stream_id),
            ));
            return;
        };

        let idx = request.index as usize;
        let Some(file) = files.get(idx) else {
            let _ = self.tx.send(ClipInternalEvent::RespondFileContents(
                FileContentsResponse::new_error(request.stream_id),
            ));
            return;
        };

        if request.flags.contains(FileContentsFlags::SIZE) {
            let size_bytes = file.size.to_le_bytes().to_vec();
            let _ = self.tx.send(ClipInternalEvent::RespondFileContents(
                FileContentsResponse::new_data_response(request.stream_id, size_bytes),
            ));
            return;
        }

        if request.flags.contains(FileContentsFlags::RANGE) {
            let offset = request.position;
            let want = request.requested_size as usize;
            let data_res: Result<Vec<u8>, String> = match &file.source {
                LocalFileSource::Bytes(buf) => {
                    let start = (offset as usize).min(buf.len());
                    let end = start.saturating_add(want).min(buf.len());
                    Ok(buf[start..end].to_vec())
                }
                LocalFileSource::Path(p) => (|| -> std::io::Result<Vec<u8>> {
                    let mut f = std::fs::File::open(p)?;
                    f.seek(SeekFrom::Start(offset))?;
                    let mut out = vec![0u8; want];
                    let n = f.read(&mut out)?;
                    out.truncate(n);
                    Ok(out)
                })()
                .map_err(|e| e.to_string()),
            };

            match data_res {
                Ok(chunk) => {
                    let transferred = (offset + chunk.len() as u64).min(file.size);
                    let done = transferred >= file.size;
                    let _ = self.app.emit(
                        "rdp-file-progress",
                        RdpFileProgressPayload {
                            session_id: self.session_id.clone(),
                            file_name: file.name.clone(),
                            transferred,
                            total: file.size,
                            done,
                        },
                    );
                    let _ = self.tx.send(ClipInternalEvent::RespondFileContents(
                        FileContentsResponse::new_data_response(request.stream_id, chunk),
                    ));
                }
                Err(_) => {
                    let _ = self.tx.send(ClipInternalEvent::RespondFileContents(
                        FileContentsResponse::new_error(request.stream_id),
                    ));
                }
            }
            return;
        }

        let _ = self.tx.send(ClipInternalEvent::RespondFileContents(
            FileContentsResponse::new_error(request.stream_id),
        ));
    }

    fn on_file_contents_response(&mut self, _response: FileContentsResponse<'_>) {}
    fn on_lock(&mut self, _data_id: LockDataId) {}
    fn on_unlock(&mut self, _data_id: LockDataId) {}
}

// ============================================================================
// Helpers
// ============================================================================

fn fps_to_interval(fps: u16) -> Duration {
    let clamped = u64::from(fps.clamp(30, 360));
    Duration::from_micros((1_000_000 / clamped).max(2_500))
}

/// Packs an 8-byte little-endian header `[x: u16, y: u16, w: u16, h: u16]` followed
/// directly by the dirty RGBA pixels into a single raw binary buffer for zero-Base64 IPC.
fn pack_dirty_frame(image: &DecodedImage, x: u16, y: u16, w: u16, h: u16) -> Vec<u8> {
    let stride = usize::from(image.width()) * 4;
    let src = image.data();
    let row_bytes = usize::from(w) * 4;
    let mut out = Vec::with_capacity(8 + row_bytes * usize::from(h));
    out.extend_from_slice(&x.to_le_bytes());
    out.extend_from_slice(&y.to_le_bytes());
    out.extend_from_slice(&w.to_le_bytes());
    out.extend_from_slice(&h.to_le_bytes());
    for row in 0..usize::from(h) {
        let start = (usize::from(y) + row) * stride + usize::from(x) * 4;
        let end = start + row_bytes;
        if end <= src.len() {
            out.extend_from_slice(&src[start..end]);
        }
    }
    out
}

fn combo_to_operations(combo: &str) -> Vec<Operation> {
    let sc = |code: u8, ext: bool| Scancode::from_u8(ext, code);
    let press = |code: u8, ext: bool| Operation::KeyPressed(sc(code, ext));
    let release = |code: u8, ext: bool| Operation::KeyReleased(sc(code, ext));

    match combo {
        "ctrl_alt_del" => vec![
            press(0x1d, false),
            press(0x38, false),
            press(0x53, true),
            release(0x53, true),
            release(0x38, false),
            release(0x1d, false),
        ],
        "ctrl_shift_esc" => vec![
            press(0x1d, false),
            press(0x2a, false),
            press(0x01, false),
            release(0x01, false),
            release(0x2a, false),
            release(0x1d, false),
        ],
        "win" => vec![press(0x5b, true), release(0x5b, true)],
        "win_d" => vec![
            press(0x5b, true),
            press(0x20, false),
            release(0x20, false),
            release(0x5b, true),
        ],
        "win_r" => vec![
            press(0x5b, true),
            press(0x13, false),
            release(0x13, false),
            release(0x5b, true),
        ],
        "alt_tab" => vec![
            press(0x38, false),
            press(0x0f, false),
            release(0x0f, false),
            release(0x38, false),
        ],
        "alt_f4" => vec![
            press(0x38, false),
            press(0x3e, false),
            release(0x3e, false),
            release(0x38, false),
        ],
        "ctrl_c" => vec![
            press(0x1d, false),
            press(0x2e, false),
            release(0x2e, false),
            release(0x1d, false),
        ],
        "ctrl_v" => vec![
            press(0x1d, false),
            press(0x2f, false),
            release(0x2f, false),
            release(0x1d, false),
        ],
        _ => Vec::new(),
    }
}

// ============================================================================
// Tauri Commands
// ============================================================================

fn split_user_domain(raw_user: &str, raw_domain: Option<&str>) -> (String, Option<String>) {
    let explicit_domain = raw_domain.map(str::trim).filter(|d| !d.is_empty());
    let u = raw_user.trim();
    if explicit_domain.is_none() {
        if let Some((dom, name)) = u.split_once('\\') {
            let dom_clean = dom.trim();
            let name_clean = name.trim();
            if !name_clean.is_empty() {
                let d = if dom_clean.is_empty() || dom_clean == "." {
                    None
                } else {
                    Some(dom_clean.to_string())
                };
                return (name_clean.to_string(), d);
            }
        }
    }
    (u.to_string(), explicit_domain.map(str::to_string))
}

#[tauri::command]
pub async fn rdp_test_connection(params: RdpConnectParams) -> Result<(), String> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let (resolved_user, resolved_domain) =
        split_user_domain(&params.username, params.domain.as_deref());
    let port = if params.port == 0 { 3389 } else { params.port };
    let addr_str = format!("{}:{}", params.host.trim(), port);

    let tcp_stream = tokio::time::timeout(Duration::from_secs(10), TcpStream::connect(&addr_str))
        .await
        .map_err(|_| format!("连接 {addr_str} 超时"))?
        .map_err(|e| format!("TCP 连接失败: {e}"))?;
    let _ = tcp_stream.set_nodelay(true);
    let client_addr = tcp_stream
        .local_addr()
        .map_err(|e| format!("获取本地地址失败: {e}"))?;

    let mut framed = TokioFramed::new(tcp_stream);
    let config = Config {
        credentials: Credentials::UsernamePassword {
            username: resolved_user,
            password: params.password.clone(),
        },
        domain: resolved_domain,
        enable_tls: true,
        enable_credssp: true,
        enable_standard_rdp_security: false,
        keyboard_type: gcc::KeyboardType::IBM_ENHANCED,
        keyboard_subtype: 0,
        keyboard_functional_keys_count: 12,
        keyboard_layout: 0x0409,
        ime_file_name: String::new(),
        dig_product_id: String::new(),
        desktop_size: DesktopSize { width: 800, height: 600 },
        monitor_layout: None,
        desktop_scale_factor: 100,
        desktop_physical_size: None,
        desktop_orientation: None,
        device_scale_factor: Some(100),
        monitor_extended_layout: None,
        relative_mouse_input: false,
        bitmap: Some(BitmapConfig {
            lossy_compression: true,
            color_depth: 32,
            codecs: BitmapCodecs(Vec::new()),
        }),
        client_build: 0,
        client_name: "ISSH".to_string(),
        client_dir: "C:\\Windows\\System32\\mstscax.dll".to_string(),
        alternate_shell: String::new(),
        work_dir: String::new(),
        remote_application_mode: false,
        rail_support_level: capability_sets::RailSupportLevel::empty(),
        platform: capability_sets::MajorPlatformType::UNSPECIFIED,
        hardware_id: None,
        request_data: None,
        autologon: true,
        enable_audio_playback: false,
        enable_audio_capture: false,
        performance_flags: PerformanceFlags::default(),
        license_cache: None,
        timezone_info: TimezoneInfo::default(),
        compression_type: None,
        enable_server_pointer: false,
        pointer_software_rendering: false,
        multitransport_flags: None,
        support_dyn_vc_gfx_protocol: false,
        connection_type: gcc::ConnectionType::Lan,
    };

    let mut connector = ClientConnector::new(config, client_addr);
    let should_upgrade = tokio::time::timeout(
        Duration::from_secs(12),
        connect_begin(&mut framed, &mut connector),
    )
    .await
    .map_err(|_| "RDP 握手超时".to_string())?
    .map_err(|e| format!("RDP 握手失败: {e}"))?;

    let initial_stream = framed.into_inner_no_leftover();
    let (upgraded_stream, server_cert) = tokio::time::timeout(
        Duration::from_secs(12),
        ironrdp_tls::upgrade(initial_stream, params.host.trim()),
    )
    .await
    .map_err(|_| "RDP TLS 握手超时".to_string())?
    .map_err(|e| format!("RDP TLS 升级失败: {e}"))?;

    let server_public_key = ironrdp_tls::extract_tls_server_public_key(&server_cert)
        .ok_or_else(|| "无法提取 RDP 服务器公钥".to_string())?
        .to_vec();

    let upgraded = mark_as_upgraded(should_upgrade, &mut connector);
    let mut upgraded_framed = TokioFramed::new(upgraded_stream);
    let mut network_client = NoOpNetworkClient;
    let server_name = ServerName::new(params.host.trim());

    tokio::time::timeout(
        Duration::from_secs(15),
        connect_finalize(
            upgraded,
            connector,
            &mut upgraded_framed,
            &mut network_client,
            server_name,
            server_public_key,
            None,
        ),
    )
    .await
    .map_err(|_| "RDP 认证超时".to_string())?
    .map_err(|e| format!("RDP 认证失败: {e}"))?;

    Ok(())
}

#[tauri::command]
pub async fn rdp_connect(
    app: AppHandle,
    state: State<'_, RdpManager>,
    params: RdpConnectParams,
    on_frame: Channel<InvokeResponseBody>,
) -> Result<RdpConnectResult, String> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let (resolved_user, resolved_domain) =
        split_user_domain(&params.username, params.domain.as_deref());
    let port = if params.port == 0 { 3389 } else { params.port };
    let width = params.width.clamp(640, 3840) & !1; // even width required by some RDP servers
    let height = params.height.clamp(480, 2160) & !1;
    let session_id = format!("rdp-{}", Uuid::new_v4());

    let addr_str = format!("{}:{}", params.host.trim(), port);
    let tcp_stream = tokio::time::timeout(Duration::from_secs(12), TcpStream::connect(&addr_str))
        .await
        .map_err(|_| format!("连接 {addr_str} 超时"))?
        .map_err(|e| format!("TCP 连接失败: {e}"))?;
    let _ = tcp_stream.set_nodelay(true);
    let client_addr = tcp_stream
        .local_addr()
        .map_err(|e| format!("获取本地地址失败: {e}"))?;

    let mut framed = TokioFramed::new(tcp_stream);

    let config = Config {
        credentials: Credentials::UsernamePassword {
            username: resolved_user,
            password: params.password.clone(),
        },
        domain: resolved_domain,
        enable_tls: true,
        enable_credssp: true,
        enable_standard_rdp_security: false,
        keyboard_type: gcc::KeyboardType::IBM_ENHANCED,
        keyboard_subtype: 0,
        keyboard_functional_keys_count: 12,
        keyboard_layout: 0x0409,
        ime_file_name: String::new(),
        dig_product_id: String::new(),
        desktop_size: DesktopSize { width, height },
        monitor_layout: None,
        desktop_scale_factor: params.scale_factor.unwrap_or(100),
        desktop_physical_size: None,
        desktop_orientation: None,
        device_scale_factor: Some(100),
        monitor_extended_layout: None,
        relative_mouse_input: false,
        bitmap: Some(BitmapConfig {
            lossy_compression: true,
            color_depth: 32,
            codecs: BitmapCodecs(Vec::new()),
        }),
        client_build: 0,
        client_name: "ISSH".to_string(),
        client_dir: "C:\\Windows\\System32\\mstscax.dll".to_string(),
        alternate_shell: String::new(),
        work_dir: String::new(),
        remote_application_mode: false,
        rail_support_level: capability_sets::RailSupportLevel::empty(),
        platform: capability_sets::MajorPlatformType::UNSPECIFIED,
        hardware_id: None,
        request_data: None,
        autologon: true,
        enable_audio_playback: false,
        enable_audio_capture: false,
        performance_flags: PerformanceFlags::default(),
        license_cache: None,
        timezone_info: TimezoneInfo::default(),
        compression_type: None,
        enable_server_pointer: false,
        pointer_software_rendering: false,
        multitransport_flags: None,
        support_dyn_vc_gfx_protocol: false,
        connection_type: gcc::ConnectionType::Lan,
    };

    let shared_clip = Arc::new(SharedClipState {
        local_text: Mutex::new(String::new()),
        upload_files: Mutex::new(Vec::new()),
    });
    let (clip_tx, mut clip_rx) = mpsc::unbounded_channel::<ClipInternalEvent>();

    let mut connector = ClientConnector::new(config, client_addr);
    if params.clipboard.unwrap_or(true) {
        let tmp_dir = std::env::temp_dir().to_string_lossy().into_owned();
        let backend = IsshCliprdrBackend {
            app: app.clone(),
            session_id: session_id.clone(),
            tmp_dir,
            shared: shared_clip.clone(),
            tx: clip_tx.clone(),
        };
        connector = connector.with_static_channel(CliprdrClient::new(Box::new(backend)));
    }

    let should_upgrade = connect_begin(&mut framed, &mut connector)
        .await
        .map_err(|e| format!("RDP 握手初始化失败: {e}"))?;

    let initial_stream = framed.into_inner_no_leftover();
    let (upgraded_stream, server_cert) =
        ironrdp_tls::upgrade(initial_stream, params.host.trim())
            .await
            .map_err(|e| format!("RDP TLS 升级失败: {e}"))?;
    let server_public_key = ironrdp_tls::extract_tls_server_public_key(&server_cert)
        .ok_or_else(|| "无法提取 RDP 服务器公钥".to_string())?
        .to_vec();

    let upgraded = mark_as_upgraded(should_upgrade, &mut connector);
    let mut upgraded_framed = TokioFramed::new(upgraded_stream);
    let mut network_client = NoOpNetworkClient;
    let server_name = ServerName::new(params.host.trim());

    let outcome = connect_finalize(
        upgraded,
        connector,
        &mut upgraded_framed,
        &mut network_client,
        server_name,
        server_public_key,
        None,
    )
    .await
    .map_err(|e| format!("RDP 认证/连接失败: {e}"))?;

    let conn_result = match outcome {
        ConnectionOutcome::Connected(res) => res,
        _ => return Err("RDP 服务器返回了未预期的重定向状态".to_string()),
    };

    let final_w = conn_result.desktop_size.width;
    let final_h = conn_result.desktop_size.height;

    let mut active_stage = ActiveStageBuilder {
        static_channels: conn_result.static_channels,
        user_channel_id: conn_result.user_channel_id,
        io_channel_id: conn_result.io_channel_id,
        message_channel_id: conn_result.message_channel_id,
        share_id: conn_result.share_id,
        compression_type: conn_result.compression_type,
        enable_server_pointer: false,
        pointer_software_rendering: false,
    }
    .build();

    let mut image = DecodedImage::new(PixelFormat::RgbA32, final_w, final_h);
    let mut input_db = InputDatabase::new();

    let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<RdpCmd>();
    let handle = Arc::new(RdpSessionHandle { cmd_tx });
    state
        .sessions
        .write()
        .await
        .insert(session_id.clone(), handle);

    let sid = session_id.clone();
    let app_clone = app.clone();
    let sessions_arc = state.sessions.clone();
    let initial_active = params.active.unwrap_or(true);
    let initial_fps = params.target_fps.unwrap_or(60).clamp(30, 360);

    let _ = app.emit(
        "rdp-status",
        RdpStatusPayload {
            session_id: sid.clone(),
            status: "connected".to_string(),
            error: None,
        },
    );

    tokio::spawn(async move {
        let mut pending_auto_paste = false;
        let mut exit_err: Option<String> = None;
        let mut is_active = initial_active;
        let mut dirty_rect: Option<DirtyRect> = None;
        let mut frame_ticker = tokio::time::interval(fps_to_interval(initial_fps));
        frame_ticker.set_missed_tick_behavior(MissedTickBehavior::Skip);

        let flush_dirty = |dirty: &mut Option<DirtyRect>, img: &DecodedImage| {
            if let Some(d) = dirty.take() {
                let img_w = img.width();
                let img_h = img.height();
                if d.left < img_w && d.top < img_h {
                    let rw = d
                        .right
                        .saturating_sub(d.left)
                        .saturating_add(1)
                        .min(img_w.saturating_sub(d.left));
                    let rh = d
                        .bottom
                        .saturating_sub(d.top)
                        .saturating_add(1)
                        .min(img_h.saturating_sub(d.top));
                    if rw > 0 && rh > 0 {
                        let packet = pack_dirty_frame(img, d.left, d.top, rw, rh);
                        let _ = on_frame.send(InvokeResponseBody::Raw(packet));
                    }
                }
            }
        };

        loop {
            tokio::select! {
                _ = frame_ticker.tick(), if is_active && dirty_rect.is_some() => {
                    flush_dirty(&mut dirty_rect, &image);
                }
                pdu_res = upgraded_framed.read_pdu() => {
                    match pdu_res {
                        Ok((action, payload)) => {
                            match active_stage.process(&mut image, action, &payload, None) {
                                Ok(outputs) => {
                                    for out in outputs {
                                        match out {
                                            ActiveStageOutput::ResponseFrame(frame) => {
                                                if !frame.is_empty() {
                                                    if let Err(e) = upgraded_framed.write_all(&frame).await {
                                                        exit_err = Some(format!("写入 RDP 数据失败: {e}"));
                                                        break;
                                                    }
                                                }
                                            }
                                            ActiveStageOutput::GraphicsUpdate(region) => {
                                                let rx = region.left;
                                                let ry = region.top;
                                                let r_right = region.right.min(image.width().saturating_sub(1));
                                                let r_bottom = region.bottom.min(image.height().saturating_sub(1));
                                                if rx <= r_right && ry <= r_bottom {
                                                    match &mut dirty_rect {
                                                        Some(d) => d.merge(rx, ry, r_right, r_bottom),
                                                        None => {
                                                            dirty_rect = Some(DirtyRect {
                                                                left: rx,
                                                                top: ry,
                                                                right: r_right,
                                                                bottom: r_bottom,
                                                            });
                                                        }
                                                    }
                                                }
                                            }
                                            ActiveStageOutput::Terminate(_) => {
                                                exit_err = None;
                                                break;
                                            }
                                            _ => {}
                                        }
                                    }
                                    if exit_err.is_some() {
                                        break;
                                    }
                                }
                                Err(e) => {
                                    exit_err = Some(format!("RDP 解码错误: {e}"));
                                    break;
                                }
                            }
                        }
                        Err(e) => {
                            exit_err = Some(format!("RDP 连接中断: {e}"));
                            break;
                        }
                    }
                }
                Some(clip_ev) = clip_rx.recv() => {
                    let svc_res = match clip_ev {
                        ClipInternalEvent::RequestRemoteText(fmt_id) => {
                            active_stage
                                .get_svc_processor_mut::<CliprdrClient>()
                                .and_then(|c| c.initiate_paste(fmt_id).ok())
                        }
                        ClipInternalEvent::RespondFormatData(resp) => {
                            active_stage
                                .get_svc_processor_mut::<CliprdrClient>()
                                .and_then(|c| c.submit_format_data(resp).ok())
                        }
                        ClipInternalEvent::RespondFileContents(resp) => {
                            active_stage
                                .get_svc_processor_mut::<CliprdrClient>()
                                .and_then(|c| c.submit_file_contents(resp).ok())
                        }
                        ClipInternalEvent::FormatListAccepted(ok) => {
                            if ok && pending_auto_paste {
                                pending_auto_paste = false;
                                let ops = combo_to_operations("ctrl_v");
                                let events = input_db.apply(ops);
                                if let Ok(outputs) = active_stage.process_fastpath_input(&mut image, &events) {
                                    for out in outputs {
                                        if let ActiveStageOutput::ResponseFrame(frame) = out {
                                            let _ = upgraded_framed.write_all(&frame).await;
                                        }
                                    }
                                }
                            } else if !ok {
                                pending_auto_paste = false;
                            }
                            None
                        }
                    };
                    if let Some(msgs) = svc_res {
                        if let Ok(frame) = active_stage.process_svc_processor_messages(msgs) {
                            let _ = upgraded_framed.write_all(&frame).await;
                        }
                    }
                }
                Some(cmd) = cmd_rx.recv() => {
                    match cmd {
                        RdpCmd::Disconnect => break,
                        RdpCmd::SetActive(next_active) => {
                            let became_active = !is_active && next_active;
                            is_active = next_active;
                            if became_active && image.width() > 0 && image.height() > 0 {
                                dirty_rect = Some(DirtyRect {
                                    left: 0,
                                    top: 0,
                                    right: image.width().saturating_sub(1),
                                    bottom: image.height().saturating_sub(1),
                                });
                                flush_dirty(&mut dirty_rect, &image);
                            }
                        }
                        RdpCmd::SetTargetFps(fps) => {
                            frame_ticker = tokio::time::interval(fps_to_interval(fps));
                            frame_ticker.set_missed_tick_behavior(MissedTickBehavior::Skip);
                        }
                        RdpCmd::Mouse { kind, x, y, button, wheel_delta } => {
                            let mut ops = vec![Operation::MouseMove(MousePosition { x, y })];
                            match kind.as_str() {
                                "down" => {
                                    let btn = match button.as_deref() {
                                        Some("right") => MouseButton::Right,
                                        Some("middle") => MouseButton::Middle,
                                        Some("back") => MouseButton::X1,
                                        Some("forward") => MouseButton::X2,
                                        _ => MouseButton::Left,
                                    };
                                    ops.push(Operation::MouseButtonPressed(btn));
                                }
                                "up" => {
                                    let btn = match button.as_deref() {
                                        Some("right") => MouseButton::Right,
                                        Some("middle") => MouseButton::Middle,
                                        Some("back") => MouseButton::X1,
                                        Some("forward") => MouseButton::X2,
                                        _ => MouseButton::Left,
                                    };
                                    ops.push(Operation::MouseButtonReleased(btn));
                                }
                                "wheel" => {
                                    ops.push(Operation::WheelRotations(ironrdp_input::WheelRotations {
                                        is_vertical: true,
                                        rotation_units: wheel_delta,
                                    }));
                                }
                                _ => {}
                            }
                            let events = input_db.apply(ops);
                            if let Ok(outputs) = active_stage.process_fastpath_input(&mut image, &events) {
                                for out in outputs {
                                    if let ActiveStageOutput::ResponseFrame(frame) = out {
                                        let _ = upgraded_framed.write_all(&frame).await;
                                    }
                                }
                            }
                        }
                        RdpCmd::Key { scancode, extended, pressed } => {
                            let sc = Scancode::from_u8(extended, scancode);
                            let op = if pressed {
                                Operation::KeyPressed(sc)
                            } else {
                                Operation::KeyReleased(sc)
                            };
                            let events = input_db.apply([op]);
                            if let Ok(outputs) = active_stage.process_fastpath_input(&mut image, &events) {
                                for out in outputs {
                                    if let ActiveStageOutput::ResponseFrame(frame) = out {
                                        let _ = upgraded_framed.write_all(&frame).await;
                                    }
                                }
                            }
                        }
                        RdpCmd::Unicode(text) => {
                            let mut fp_events = Vec::new();
                            for ch in text.encode_utf16() {
                                fp_events.push(FastPathInputEvent::UnicodeKeyboardEvent(
                                    KeyboardFlags::empty(),
                                    ch,
                                ));
                                fp_events.push(FastPathInputEvent::UnicodeKeyboardEvent(
                                    KeyboardFlags::RELEASE,
                                    ch,
                                ));
                            }
                            if let Ok(outputs) = active_stage.process_fastpath_input(&mut image, &fp_events) {
                                for out in outputs {
                                    if let ActiveStageOutput::ResponseFrame(frame) = out {
                                        let _ = upgraded_framed.write_all(&frame).await;
                                    }
                                }
                            }
                        }
                        RdpCmd::Combo(combo) => {
                            let ops = combo_to_operations(&combo);
                            if !ops.is_empty() {
                                let events = input_db.apply(ops);
                                if let Ok(outputs) = active_stage.process_fastpath_input(&mut image, &events) {
                                    for out in outputs {
                                        if let ActiveStageOutput::ResponseFrame(frame) = out {
                                            let _ = upgraded_framed.write_all(&frame).await;
                                        }
                                    }
                                }
                            }
                        }
                        RdpCmd::SetClipboardText(text) => {
                            *shared_clip.local_text.lock().await = text;
                            let formats = [ClipboardFormat::new(ClipboardFormatId::CF_UNICODETEXT)];
                            if let Some(msgs) = active_stage
                                .get_svc_processor_mut::<CliprdrClient>()
                                .and_then(|c| c.initiate_copy(&formats).ok())
                            {
                                if let Ok(frame) = active_stage.process_svc_processor_messages(msgs) {
                                    let _ = upgraded_framed.write_all(&frame).await;
                                }
                            }
                        }
                        RdpCmd::UploadFiles { files, auto_paste } => {
                            let mut prepared = Vec::new();
                            let mut descriptors = Vec::new();
                            for item in files {
                                if let Some(p_str) = item.path {
                                    let path = PathBuf::from(&p_str);
                                    if let Ok(meta) = std::fs::metadata(&path) {
                                        if meta.is_file() {
                                            let size = meta.len();
                                            let clean_name = path
                                                .file_name()
                                                .map(|n| n.to_string_lossy().into_owned())
                                                .unwrap_or_else(|| item.name.clone());
                                            descriptors.push(
                                                FileDescriptor::new(clean_name.clone())
                                                    .with_file_size(size),
                                            );
                                            prepared.push(SharedUploadFile {
                                                name: clean_name,
                                                size,
                                                source: LocalFileSource::Path(path),
                                            });
                                        }
                                    }
                                } else if let Some(b64) = item.data_b64 {
                                    if let Ok(bytes) = B64.decode(&b64) {
                                        let size = bytes.len() as u64;
                                        descriptors.push(
                                            FileDescriptor::new(item.name.clone())
                                                .with_file_size(size),
                                        );
                                        prepared.push(SharedUploadFile {
                                            name: item.name,
                                            size,
                                            source: LocalFileSource::Bytes(bytes),
                                        });
                                    }
                                }
                            }

                            if !descriptors.is_empty() {
                                *shared_clip.upload_files.lock().await = prepared;
                                pending_auto_paste = auto_paste;
                                if let Some(msgs) = active_stage
                                    .get_svc_processor_mut::<CliprdrClient>()
                                    .and_then(|c| c.initiate_file_copy(descriptors).ok())
                                {
                                    if let Ok(frame) = active_stage.process_svc_processor_messages(msgs) {
                                        let _ = upgraded_framed.write_all(&frame).await;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        sessions_arc.write().await.remove(&sid);
        let _ = app_clone.emit(
            "rdp-status",
            RdpStatusPayload {
                session_id: sid,
                status: if exit_err.is_some() { "error" } else { "disconnected" }.to_string(),
                error: exit_err,
            },
        );
    });

    Ok(RdpConnectResult {
        session_id,
        width: final_w,
        height: final_h,
    })
}

#[tauri::command]
pub async fn rdp_set_active(
    state: State<'_, RdpManager>,
    session_id: String,
    active: bool,
) -> Result<(), String> {
    if let Ok(sess) = state.get_session(&session_id).await {
        let _ = sess.cmd_tx.send(RdpCmd::SetActive(active));
    }
    Ok(())
}

#[tauri::command]
pub async fn rdp_set_target_fps(
    state: State<'_, RdpManager>,
    session_id: String,
    fps: u16,
) -> Result<(), String> {
    if let Ok(sess) = state.get_session(&session_id).await {
        let _ = sess.cmd_tx.send(RdpCmd::SetTargetFps(fps.clamp(30, 360)));
    }
    Ok(())
}

#[tauri::command]
pub async fn rdp_disconnect(
    state: State<'_, RdpManager>,
    session_id: String,
) -> Result<(), String> {
    if let Some(sess) = state.sessions.write().await.remove(&session_id) {
        let _ = sess.cmd_tx.send(RdpCmd::Disconnect);
    }
    Ok(())
}

#[tauri::command]
pub async fn rdp_send_mouse(
    state: State<'_, RdpManager>,
    session_id: String,
    kind: String,
    x: u16,
    y: u16,
    button: Option<String>,
    wheel_delta: Option<i16>,
) -> Result<(), String> {
    let sess = state.get_session(&session_id).await?;
    let _ = sess.cmd_tx.send(RdpCmd::Mouse {
        kind,
        x,
        y,
        button,
        wheel_delta: wheel_delta.unwrap_or(0),
    });
    Ok(())
}

#[tauri::command]
pub async fn rdp_send_key(
    state: State<'_, RdpManager>,
    session_id: String,
    scancode: u8,
    extended: bool,
    pressed: bool,
) -> Result<(), String> {
    let sess = state.get_session(&session_id).await?;
    let _ = sess.cmd_tx.send(RdpCmd::Key {
        scancode,
        extended,
        pressed,
    });
    Ok(())
}

#[tauri::command]
pub async fn rdp_send_unicode(
    state: State<'_, RdpManager>,
    session_id: String,
    text: String,
) -> Result<(), String> {
    let sess = state.get_session(&session_id).await?;
    let _ = sess.cmd_tx.send(RdpCmd::Unicode(text));
    Ok(())
}

#[tauri::command]
pub async fn rdp_send_combo(
    state: State<'_, RdpManager>,
    session_id: String,
    combo: String,
) -> Result<(), String> {
    let sess = state.get_session(&session_id).await?;
    let _ = sess.cmd_tx.send(RdpCmd::Combo(combo));
    Ok(())
}

#[tauri::command]
pub async fn rdp_set_clipboard_text(
    state: State<'_, RdpManager>,
    session_id: String,
    text: String,
) -> Result<(), String> {
    let sess = state.get_session(&session_id).await?;
    let _ = sess.cmd_tx.send(RdpCmd::SetClipboardText(text));
    Ok(())
}

#[tauri::command]
pub async fn rdp_upload_files(
    state: State<'_, RdpManager>,
    session_id: String,
    files: Vec<RdpUploadFileItem>,
    auto_paste: Option<bool>,
) -> Result<(), String> {
    let sess = state.get_session(&session_id).await?;
    let _ = sess.cmd_tx.send(RdpCmd::UploadFiles {
        files,
        auto_paste: auto_paste.unwrap_or(true),
    });
    Ok(())
}
