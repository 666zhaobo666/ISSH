#[cfg(any(target_os = "android", target_os = "ios"))]
use std::borrow::Cow;
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use ironrdp_cliprdr::backend::CliprdrBackend;
use ironrdp_cliprdr::pdu::{
    ClipboardFileAttributes, ClipboardFormat, ClipboardFormatId, ClipboardGeneralCapabilityFlags,
    FileContentsFlags, FileContentsRequest, FileContentsResponse, FileDescriptor,
    FormatDataRequest, FormatDataResponse, LockDataId, OwnedFormatDataResponse,
};
use ironrdp_cliprdr::CliprdrClient;
use ironrdp_connector::{
    self, BitmapConfig, ClientConnector, Config, ConnectionOutcome, Credentials, DesktopSize,
    ServerName,
};
use ironrdp_displaycontrol::client::DisplayControlClient;
use ironrdp_dvc::DrdynvcClient;
use ironrdp_egfx::client::{GraphicsPipelineClient, GraphicsPipelineHandler};
use ironrdp_graphics::image_processing::PixelFormat;
use ironrdp_input::{
    Database as InputDatabase, MouseButton, MousePosition, Operation, Scancode,
};
use ironrdp_pdu::gcc;
use ironrdp_pdu::input::fast_path::{FastPathInputEvent, KeyboardFlags};
use ironrdp_pdu::rdp::capability_sets::{self, BitmapCodecs};
use ironrdp_pdu::rdp::client_info::{PerformanceFlags, TimezoneInfo};
use ironrdp_rdpsnd::client::{
    Rdpsnd, RdpsndClientHandler, RdpsndDvcState, DVC_CHANNEL_NAME as RDPSND_DVC_NAME,
    LOSSY_DVC_CHANNEL_NAME as RDPSND_LOSSY_DVC_NAME,
};
#[cfg(any(target_os = "android", target_os = "ios"))]
use ironrdp_rdpsnd::codec::AudioDecoder;
#[cfg(any(target_os = "android", target_os = "ios"))]
use ironrdp_rdpsnd::pdu::{AudioFormat, AudioFormatFlags, PitchPdu, VolumePdu, WaveFormat};
use ironrdp_rdpsnd::pdu::QualityMode;
use ironrdp_session::image::DecodedImage;
use ironrdp_session::{ActiveStageBuilder, ActiveStageOutput};
use ironrdp_tokio::{
    connect_begin, connect_finalize, mark_as_upgraded, FramedWrite, NetworkClient, TokioFramed,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot, Mutex, RwLock};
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
    /// "local" (play here via RDPSND), "remote" (leave on remote PC), or "none" (mute)
    pub audio_playback: Option<String>,
    pub clipboard: Option<bool>,
    pub download_dir: Option<String>,
    pub active: Option<bool>,
    pub target_fps: Option<u16>,
    /// Color depth: 32 (default, EGFX enabled), 24, or 16 (disables EGFX like motty)
    pub color_depth: Option<u16>,
    /// Visual effects & bandwidth switches (matching motty defaults)
    pub wallpaper: Option<bool>,
    pub font_smoothing: Option<bool>,
    pub composition: Option<bool>,
    pub full_window_drag: Option<bool>,
    pub menu_animations: Option<bool>,
    pub theming: Option<bool>,
    pub cursor_shadow: Option<bool>,
    pub enable_h264: Option<bool>,
    pub tls_only: Option<bool>,
    pub standard_security: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RdpConnectResult {
    pub session_id: String,
    pub width: u16,
    pub height: u16,
    pub frame_ws_port: Option<u16>,
    pub frame_ws_token: Option<String>,
    pub transport: Option<String>,
}

#[derive(Debug, Clone, Copy)]
struct DirtyRect {
    left: u16,
    top: u16,
    right: u16,
    bottom: u16,
}

impl DirtyRect {
    fn area(&self) -> u64 {
        let w = u64::from(self.right.saturating_sub(self.left).saturating_add(1));
        let h = u64::from(self.bottom.saturating_sub(self.top).saturating_add(1));
        w * h
    }

    fn union(&self, other: &DirtyRect) -> DirtyRect {
        DirtyRect {
            left: self.left.min(other.left),
            top: self.top.min(other.top),
            right: self.right.max(other.right),
            bottom: self.bottom.max(other.bottom),
        }
    }
}

/// Keeps a small batch of disjoint dirty rectangles instead of collapsing two distant
/// small updates (e.g. cursor + taskbar clock) into a single 14 MB full-screen transfer.
#[derive(Default)]
struct DirtyRectBatch {
    rects: Vec<DirtyRect>,
}

impl DirtyRectBatch {
    fn is_empty(&self) -> bool {
        self.rects.is_empty()
    }

    fn push(&mut self, rect: DirtyRect) {
        // Try to merge with an existing rect if the combined area doesn't bloat wastefully
        for existing in &mut self.rects {
            let combined = existing.union(&rect);
            let sum_area = existing.area() + rect.area();
            if combined.area() * 100 <= sum_area * 135 {
                *existing = combined;
                return;
            }
        }
        if self.rects.len() >= 10 {
            // Merge with the existing rect that adds the least wasted area
            let mut best_idx = 0;
            let mut best_bloat = u64::MAX;
            for (i, existing) in self.rects.iter().enumerate() {
                let bloat = existing
                    .union(&rect)
                    .area()
                    .saturating_sub(existing.area() + rect.area());
                if bloat < best_bloat {
                    best_bloat = bloat;
                    best_idx = i;
                }
            }
            self.rects[best_idx] = self.rects[best_idx].union(&rect);
        } else {
            self.rects.push(rect);
        }
    }

    fn take_for_flush(&mut self, img_w: u16, img_h: u16) -> Vec<DirtyRect> {
        if self.rects.is_empty() {
            return Vec::new();
        }
        let total_screen = u64::from(img_w) * u64::from(img_h);
        let sum_area: u64 = self.rects.iter().map(DirtyRect::area).sum();
        if self.rects.len() > 1 && total_screen > 0 && sum_area * 100 >= total_screen * 65 {
            let mut all = self.rects[0];
            for r in &self.rects[1..] {
                all = all.union(r);
            }
            self.rects.clear();
            return vec![all];
        }
        std::mem::take(&mut self.rects)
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

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RdpDownloadDonePayload {
    session_id: String,
    files: Vec<String>,
    download_dir: String,
    triggered_by_button: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RdpResizePayload {
    session_id: String,
    width: u16,
    height: u16,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RdpCursorPayload {
    session_id: String,
    kind: String,
    width: u16,
    height: u16,
    hot_x: u16,
    hot_y: u16,
    rgba_b64: Option<String>,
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
    SyncLocalClipboard {
        auto_paste: bool,
    },
    UploadFiles {
        files: Vec<RdpUploadFileItem>,
        auto_paste: bool,
        upload_dir: Option<String>,
    },
    DownloadSelectedFiles {
        download_dir: Option<String>,
    },
    SetDownloadDir(String),
    SetActive(bool),
    SetTargetFps(u16),
    Resize {
        width: u32,
        height: u32,
        scale_factor: Option<u32>,
    },
    Disconnect,
}

enum ClipInternalEvent {
    SendInitialFormatList,
    Ready,
    RequestRemoteText(ClipboardFormatId),
    RemoteFilesAvailable(ClipboardFormatId),
    StartRemoteDownload {
        files: Vec<FileDescriptor>,
        clip_data_id: Option<u32>,
    },
    RemoteFileChunk {
        stream_id: u32,
        is_error: bool,
        data: Vec<u8>,
    },
    RespondFormatData(OwnedFormatDataResponse),
    RespondFileContents(FileContentsResponse<'static>),
    FormatListAccepted(bool),
}

pub struct RdpSessionHandle {
    target_key: String,
    window_label: String,
    hwnd: isize,
    cmd_tx: mpsc::UnboundedSender<RdpCmd>,
}

#[cfg(target_os = "windows")]
fn window_hwnd(window: &tauri::WebviewWindow) -> isize {
    window.hwnd().map(|h| h.0 as isize).unwrap_or(0)
}

#[cfg(not(target_os = "windows"))]
fn window_hwnd(_window: &tauri::WebviewWindow) -> isize {
    0
}

struct InFlightEntry {
    token: u64,
    cancel_tx: oneshot::Sender<()>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RdpCertVerifyPayload {
    request_id: String,
    host: String,
    port: u16,
    subject: String,
    issuer: String,
    fingerprint: String,
    changed: bool,
    previous_fingerprint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct KnownRdpCertEntry {
    host_key: String,
    subject: String,
    issuer: String,
    fingerprint: String,
    trusted_at: u64,
}

#[derive(Default)]
struct KnownRdpCertStore {
    entries: RwLock<Option<HashMap<String, KnownRdpCertEntry>>>,
    pending: Mutex<HashMap<String, oneshot::Sender<String>>>,
}

impl KnownRdpCertStore {
    fn storage_path(app: &AppHandle) -> Option<PathBuf> {
        app.path()
            .app_data_dir()
            .ok()
            .map(|dir| dir.join("known_rdp_certs.json"))
    }

    async fn ensure_loaded(&self, app: &AppHandle) {
        if self.entries.read().await.is_some() {
            return;
        }
        let mut map = HashMap::new();
        if let Some(path) = Self::storage_path(app) {
            if let Ok(raw) = std::fs::read_to_string(&path) {
                if let Ok(list) = serde_json::from_str::<Vec<KnownRdpCertEntry>>(&raw) {
                    for item in list {
                        map.insert(item.host_key.clone(), item);
                    }
                }
            }
        }
        *self.entries.write().await = Some(map);
    }

    async fn save_to_disk(&self, app: &AppHandle) {
        let Some(path) = Self::storage_path(app) else {
            return;
        };
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let guard = self.entries.read().await;
        if let Some(map) = guard.as_ref() {
            let list: Vec<&KnownRdpCertEntry> = map.values().collect();
            if let Ok(json) = serde_json::to_string_pretty(&list) {
                let _ = std::fs::write(&path, json);
            }
        }
    }

    async fn verify_or_prompt(
        &self,
        app: &AppHandle,
        host: &str,
        port: u16,
        subject: String,
        issuer: String,
        fingerprint: String,
        cancel_rx: &mut oneshot::Receiver<()>,
    ) -> Result<(), String> {
        self.ensure_loaded(app).await;
        let host_key = format!("{host}:{port}");
        let previous = {
            let guard = self.entries.read().await;
            guard.as_ref().and_then(|m| m.get(&host_key).cloned())
        };

        if let Some(ref existing) = previous {
            if existing.fingerprint == fingerprint {
                return Ok(());
            }
        }

        let request_id = Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel::<String>();
        self.pending.lock().await.insert(request_id.clone(), tx);

        let _ = app.emit(
            "rdp-cert-verify",
            RdpCertVerifyPayload {
                request_id: request_id.clone(),
                host: host.to_string(),
                port,
                subject: subject.clone(),
                issuer: issuer.clone(),
                fingerprint: fingerprint.clone(),
                changed: previous.is_some(),
                previous_fingerprint: previous.map(|p| p.fingerprint),
            },
        );

        let decision = tokio::select! {
            _ = cancel_rx => {
                self.pending.lock().await.remove(&request_id);
                return Err("__PREEMPTED__".to_string());
            }
            res = tokio::time::timeout(Duration::from_secs(120), rx) => match res {
                Ok(Ok(d)) => d,
                _ => {
                    self.pending.lock().await.remove(&request_id);
                    "reject".to_string()
                }
            }
        };

        if decision == "save" {
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            {
                let mut guard = self.entries.write().await;
                if let Some(map) = guard.as_mut() {
                    map.insert(
                        host_key.clone(),
                        KnownRdpCertEntry {
                            host_key,
                            subject,
                            issuer,
                            fingerprint,
                            trusted_at: now,
                        },
                    );
                }
            }
            self.save_to_disk(app).await;
            return Ok(());
        }

        if decision == "once" {
            return Ok(());
        }

        Err("已拒绝不受信任的 RDP 服务器证书".to_string())
    }
}

fn format_sha256_thumbprint(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest
        .iter()
        .map(|b| format!("{b:02X}"))
        .collect::<Vec<_>>()
        .join(":")
}

/// MS-RDPEGFX handler: advertises full 100 MB bitmap cache (no SMALL_CACHE) + V10.7..V8
/// matching Microsoft Windows App so RemoteFX / ClearCodec / Cache / AVC444 all run at full speed.
struct IsshEgfxHandler;

impl GraphicsPipelineHandler for IsshEgfxHandler {
    fn capabilities(&self) -> Vec<ironrdp_egfx::pdu::CapabilitySet> {
        use ironrdp_egfx::pdu::{
            CapabilitiesV103Flags, CapabilitiesV104Flags, CapabilitiesV107Flags,
            CapabilitiesV10Flags, CapabilitiesV81Flags, CapabilitiesV8Flags, CapabilitySet,
        };
        vec![
            CapabilitySet::V10_7 {
                flags: CapabilitiesV107Flags::empty(),
            },
            CapabilitySet::V10_6 {
                flags: CapabilitiesV104Flags::empty(),
            },
            CapabilitySet::V10_5 {
                flags: CapabilitiesV104Flags::empty(),
            },
            CapabilitySet::V10_4 {
                flags: CapabilitiesV104Flags::empty(),
            },
            CapabilitySet::V10_3 {
                flags: CapabilitiesV103Flags::empty(),
            },
            CapabilitySet::V10_2 {
                flags: CapabilitiesV10Flags::empty(),
            },
            CapabilitySet::V10_1,
            CapabilitySet::V10 {
                flags: CapabilitiesV10Flags::empty(),
            },
            CapabilitySet::V8_1 {
                flags: CapabilitiesV81Flags::AVC420_ENABLED,
            },
            CapabilitySet::V8 {
                flags: CapabilitiesV8Flags::empty(),
            },
        ]
    }
}

/// Single-stream H.264 AVC420 wrapper around OpenH264.
/// Disabling AVC444 (`supports_yuv420() -> false`) avoids decoding TWO full 2K/4K H.264
/// streams plus CPU chroma recombination per frame, cutting decode latency by ~2.5-3x.
struct Avc420FastDecoder(ironrdp_egfx::decode::OpenH264Decoder);

impl ironrdp_egfx::decode::H264Decoder for Avc420FastDecoder {
    fn decode(
        &mut self,
        data: &[u8],
    ) -> ironrdp_egfx::decode::DecoderResult<ironrdp_egfx::decode::DecodedFrame> {
        self.0.decode(data)
    }

    fn supports_yuv420(&self) -> bool {
        false
    }

    fn reset(&mut self) {
        self.0.reset();
    }
}

/// Minimal RFC 3174 SHA-1 for RFC 6455 Sec-WebSocket-Accept handshake (zero extra crates).
fn sha1_digest(data: &[u8]) -> [u8; 20] {
    let mut h0: u32 = 0x6745_2301;
    let mut h1: u32 = 0xEFCD_AB89;
    let mut h2: u32 = 0x98BA_DCFE;
    let mut h3: u32 = 0x1032_5476;
    let mut h4: u32 = 0xC3D2_E1F0;

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = data.to_vec();
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let (mut a, mut b, mut c, mut d, mut e) = (h0, h1, h2, h3, h4);
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A82_7999),
                20..=39 => (b ^ c ^ d, 0x6ED9_EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1B_BCDC),
                _ => (b ^ c ^ d, 0xCA62_C1D6),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h0 = h0.wrapping_add(a);
        h1 = h1.wrapping_add(b);
        h2 = h2.wrapping_add(c);
        h3 = h3.wrapping_add(d);
        h4 = h4.wrapping_add(e);
    }

    let mut out = [0u8; 20];
    out[0..4].copy_from_slice(&h0.to_be_bytes());
    out[4..8].copy_from_slice(&h1.to_be_bytes());
    out[8..12].copy_from_slice(&h2.to_be_bytes());
    out[12..16].copy_from_slice(&h3.to_be_bytes());
    out[16..20].copy_from_slice(&h4.to_be_bytes());
    out
}

/// Starts a single-session bidirectional loopback binary WebSocket server on 127.0.0.1:0:
/// - Server -> Client: batched `RDPF` dirty-rect RGBA frames (>2 GB/s, zero eval+fetch IPC)
/// - Client -> Server: 6-byte binary mouse-move packets (`[0x01, 0x00, x_lo, x_hi, y_lo, y_hi]`)
///   bypassing Tauri's `invoke()` IPC for <0.1ms cursor responsiveness.
async fn spawn_frame_ws_server(
    cmd_tx: mpsc::UnboundedSender<RdpCmd>,
) -> Option<(u16, String, mpsc::Sender<Vec<u8>>, Arc<AtomicBool>)> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.ok()?;
    let port = listener.local_addr().ok()?.port();
    let token = Uuid::new_v4().to_string();
    let expected_token = token.clone();
    let (tx, mut rx) = mpsc::channel::<Vec<u8>>(2);
    let connected = Arc::new(AtomicBool::new(false));
    let connected_task = connected.clone();

    tokio::spawn(async move {
        // Wait up to 15s for the frontend WebView to connect with the matching one-time token.
        let accept_deadline = tokio::time::Instant::now() + Duration::from_secs(15);
        let mut ws_stream = None;
        while tokio::time::Instant::now() < accept_deadline {
            let remaining = accept_deadline.saturating_duration_since(tokio::time::Instant::now());
            let Ok(Ok((mut stream, _))) = tokio::time::timeout(remaining, listener.accept()).await else {
                break;
            };
            let _ = stream.set_nodelay(true);
            let mut req_buf = [0u8; 4096];
            let Ok(Ok(n)) = tokio::time::timeout(Duration::from_secs(3), stream.read(&mut req_buf)).await else {
                continue;
            };
            if n == 0 {
                continue;
            }
            let req = String::from_utf8_lossy(&req_buf[..n]);
            let first_line = req.lines().next().unwrap_or("");
            if !first_line.contains(&format!("token={expected_token}")) {
                let _ = stream.write_all(b"HTTP/1.1 403 Forbidden\r\n\r\n").await;
                continue;
            }
            let ws_key = req.lines().find_map(|line| {
                let (k, v) = line.split_once(':')?;
                if k.trim().eq_ignore_ascii_case("sec-websocket-key") {
                    Some(v.trim().to_string())
                } else {
                    None
                }
            });
            let Some(key) = ws_key else {
                let _ = stream.write_all(b"HTTP/1.1 400 Bad Request\r\n\r\n").await;
                continue;
            };
            let mut accept_in = key;
            accept_in.push_str("258EAFA5-E914-47DA-95CA-C5AB0DC85B11");
            let accept_val = base64::engine::general_purpose::STANDARD.encode(sha1_digest(accept_in.as_bytes()));
            let resp = format!(
                "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept_val}\r\n\r\n"
            );
            if stream.write_all(resp.as_bytes()).await.is_ok() {
                ws_stream = Some(stream);
                break;
            }
        }

        // Stop listening for any further connections once accepted (or timed out)
        drop(listener);
        let Some(stream) = ws_stream else {
            return;
        };

        let (mut reader, mut writer) = stream.into_split();

        // Reader subtask: parse masked RFC 6455 client frames (6-byte mouse-move packets)
        let reader_task = tokio::spawn(async move {
            let mut hdr2 = [0u8; 2];
            let mut mask = [0u8; 4];
            let mut payload = vec![0u8; 64];
            loop {
                if reader.read_exact(&mut hdr2).await.is_err() {
                    break;
                }
                let opcode = hdr2[0] & 0x0F;
                if opcode == 0x08 {
                    break; // Close frame
                }
                let masked = (hdr2[1] & 0x80) != 0;
                let mut len = usize::from(hdr2[1] & 0x7F);
                if len == 126 {
                    let mut b2 = [0u8; 2];
                    if reader.read_exact(&mut b2).await.is_err() {
                        break;
                    }
                    len = usize::from(u16::from_be_bytes(b2));
                } else if len == 127 {
                    let mut b8 = [0u8; 8];
                    if reader.read_exact(&mut b8).await.is_err() {
                        break;
                    }
                    len = u64::from_be_bytes(b8) as usize;
                }
                if len > 4096 {
                    break;
                }
                if masked && reader.read_exact(&mut mask).await.is_err() {
                    break;
                }
                if payload.len() < len {
                    payload.resize(len, 0);
                }
                if len > 0 && reader.read_exact(&mut payload[..len]).await.is_err() {
                    break;
                }
                if masked {
                    for i in 0..len {
                        payload[i] ^= mask[i & 3];
                    }
                }
                // Binary mouse-move packet: [0x01, 0x00, x_lo, x_hi, y_lo, y_hi]
                if opcode == 0x02 && len >= 6 && payload[0] == 0x01 {
                    let x = u16::from_le_bytes([payload[2], payload[3]]);
                    let y = u16::from_le_bytes([payload[4], payload[5]]);
                    let _ = cmd_tx.send(RdpCmd::Mouse {
                        kind: "move".to_string(),
                        x,
                        y,
                        button: None,
                        wheel_delta: 0,
                    });
                }
            }
        });

        connected_task.store(true, Ordering::Release);
        let mut hdr = [0u8; 10];
        while let Some(payload) = rx.recv().await {
            let len = payload.len();
            let hdr_len = if len < 126 {
                hdr[0] = 0x82; // FIN + Binary frame
                hdr[1] = len as u8;
                2
            } else if len <= 65535 {
                hdr[0] = 0x82;
                hdr[1] = 126;
                hdr[2..4].copy_from_slice(&(len as u16).to_be_bytes());
                4
            } else {
                hdr[0] = 0x82;
                hdr[1] = 127;
                hdr[2..10].copy_from_slice(&(len as u64).to_be_bytes());
                10
            };
            if writer.write_all(&hdr[..hdr_len]).await.is_err()
                || writer.write_all(&payload).await.is_err()
            {
                break;
            }
        }
        connected_task.store(false, Ordering::Release);
        reader_task.abort();
        // Send WebSocket Close frame cleanly
        let _ = writer.write_all(&[0x88, 0x00]).await;
    });

    Some((port, token, tx, connected))
}

#[derive(Default)]
pub struct RdpManager {
    sessions: Arc<RwLock<HashMap<String, Arc<RdpSessionHandle>>>>,
    /// Tracks active handshakes per host:port so a new connect immediately preempts
    /// (cancels) any stale/aborted handshake cleanly, matching Windows RDP behavior.
    in_flight: Arc<std::sync::Mutex<HashMap<String, InFlightEntry>>>,
    next_token: AtomicU64,
    known_certs: Arc<KnownRdpCertStore>,
}

struct InFlightGuard {
    map: Arc<std::sync::Mutex<HashMap<String, InFlightEntry>>>,
    key: String,
    token: u64,
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.map.lock() {
            if guard.get(&self.key).is_some_and(|e| e.token == self.token) {
                guard.remove(&self.key);
            }
        }
    }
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

    /// Preempts any previous in-flight handshake or active session to the same host:port.
    async fn preempt_and_acquire(
        &self,
        key: String,
    ) -> Result<(InFlightGuard, oneshot::Receiver<()>), String> {
        // 1. Cancel any previous in-flight handshake to the same host:port
        let token = self.next_token.fetch_add(1, Ordering::Relaxed) + 1;
        let (cancel_tx, cancel_rx) = oneshot::channel();
        {
            let mut guard = self
                .in_flight
                .lock()
                .map_err(|_| "RDP 连接状态锁异常".to_string())?;
            if let Some(prev) = guard.insert(key.clone(), InFlightEntry { token, cancel_tx }) {
                let _ = prev.cancel_tx.send(());
            }
        }

        // 2. Gracefully disconnect any existing local ISSH session to the same host:port
        let stale_sessions: Vec<Arc<RdpSessionHandle>> = {
            let mut sessions = self.sessions.write().await;
            let matching_ids: Vec<String> = sessions
                .iter()
                .filter(|(_, h)| h.target_key == key)
                .map(|(id, _)| id.clone())
                .collect();
            matching_ids
                .into_iter()
                .filter_map(|id| sessions.remove(&id))
                .collect()
        };
        if !stale_sessions.is_empty() {
            for s in stale_sessions {
                let _ = s.cmd_tx.send(RdpCmd::Disconnect);
            }
            // Give Windows TermService a brief moment to process the graceful shutdown PDU
            tokio::time::sleep(Duration::from_millis(120)).await;
        }

        Ok((
            InFlightGuard {
                map: self.in_flight.clone(),
                key,
                token,
            },
            cancel_rx,
        ))
    }

    /// Gracefully disconnects all active RDP sessions and cancels any in-flight handshakes
    /// (called when the main window closes / app exits).
    pub async fn disconnect_by_window(&self, label: &str) {
        let matched: Vec<Arc<RdpSessionHandle>> = {
            let mut sessions = self.sessions.write().await;
            let ids: Vec<String> = sessions
                .iter()
                .filter(|(_, h)| h.window_label == label)
                .map(|(id, _)| id.clone())
                .collect();
            ids.into_iter()
                .filter_map(|id| sessions.remove(&id))
                .collect()
        };
        for s in matched {
            crate::rdp_kbd_hook::unregister_window_hook(s.hwnd);
            let _ = s.cmd_tx.send(RdpCmd::Disconnect);
        }
    }

    pub async fn disconnect_all(&self) {
        if let Ok(mut guard) = self.in_flight.lock() {
            for (_, entry) in guard.drain() {
                let _ = entry.cancel_tx.send(());
            }
        }
        let active: Vec<Arc<RdpSessionHandle>> = {
            let mut sessions = self.sessions.write().await;
            sessions.drain().map(|(_, h)| h).collect()
        };
        if !active.is_empty() {
            for s in active {
                crate::rdp_kbd_hook::unregister_window_hook(s.hwnd);
                let _ = s.cmd_tx.send(RdpCmd::Disconnect);
            }
            // Allow spawned tasks brief time to transmit RDP Shutdown Request PDU cleanly
            tokio::time::sleep(Duration::from_millis(220)).await;
        }
    }
}

// ============================================================================
// Minimal zero-device RDPDR (MS-RDPEFS) Static Virtual Channel
// ============================================================================
// Windows 10/11 TermService & rdpendp.dll couple audio redirection (AUDIO_PLAYBACK_DVC)
// with the presence of the `rdpdr` static channel. Without `rdpdr` completing its core
// zero-device announce handshake, Windows 11 never sends CreateRequest("AUDIO_PLAYBACK_DVC").

#[derive(Debug)]
struct RawSvcBytes(Vec<u8>);

impl ironrdp_pdu::ironrdp_core::Encode for RawSvcBytes {
    fn encode(
        &self,
        dst: &mut ironrdp_pdu::ironrdp_core::WriteCursor<'_>,
    ) -> ironrdp_pdu::ironrdp_core::EncodeResult<()> {
        dst.write_slice(&self.0);
        Ok(())
    }

    fn name(&self) -> &'static str {
        "RawSvcBytes"
    }

    fn size(&self) -> usize {
        self.0.len()
    }
}

impl ironrdp_svc::SvcEncode for RawSvcBytes {}

#[derive(Debug)]
struct IsshRdpdrSvc;

ironrdp_pdu::ironrdp_core::impl_as_any!(IsshRdpdrSvc);

impl ironrdp_svc::SvcProcessor for IsshRdpdrSvc {
    fn channel_name(&self) -> ironrdp_pdu::gcc::ChannelName {
        ironrdp_pdu::gcc::ChannelName::from_static(b"rdpdr\0\0\0")
    }

    fn compression_condition(&self) -> ironrdp_svc::CompressionCondition {
        ironrdp_svc::CompressionCondition::Never
    }

    fn channel_options(&self) -> ironrdp_pdu::gcc::ChannelOptions {
        ironrdp_pdu::gcc::ChannelOptions::INITIALIZED
            | ironrdp_pdu::gcc::ChannelOptions::ENCRYPT_RDP
    }

    fn process(&mut self, payload: &[u8]) -> ironrdp_pdu::PduResult<Vec<ironrdp_svc::SvcMessage>> {
        if payload.len() < 4 {
            return Ok(Vec::new());
        }
        let component = u16::from_le_bytes([payload[0], payload[1]]);
        let packet_id = u16::from_le_bytes([payload[2], payload[3]]);
        let mut replies: Vec<ironrdp_svc::SvcMessage> = Vec::new();
        // RDPDR_CTYP_CORE = 0x4472 ("rD")
        if component == 0x4472 {
            match packet_id {
                // PAKID_CORE_SERVER_ANNOUNCE = 0x496E ("nI")
                0x496E if payload.len() >= 12 => {
                    let major = u16::from_le_bytes([payload[4], payload[5]]);
                    let minor = u16::from_le_bytes([payload[6], payload[7]]);
                    let client_id =
                        u32::from_le_bytes([payload[8], payload[9], payload[10], payload[11]]);

                    // 1) Client Announce Reply (PAKID_CORE_CLIENTID_CONFIRM = 0x4343 "CC")
                    let mut confirm = Vec::with_capacity(12);
                    confirm.extend_from_slice(&0x4472u16.to_le_bytes());
                    confirm.extend_from_slice(&0x4343u16.to_le_bytes());
                    confirm.extend_from_slice(&major.to_le_bytes());
                    confirm.extend_from_slice(&minor.to_le_bytes());
                    confirm.extend_from_slice(&client_id.to_le_bytes());
                    replies.push(ironrdp_svc::SvcMessage::from(RawSvcBytes(confirm)));

                    // 2) Client Name Request (PAKID_CORE_CLIENT_NAME = 0x4E43 "CN")
                    let name_utf16: Vec<u8> = "ISSH\0"
                        .encode_utf16()
                        .flat_map(|c| c.to_le_bytes())
                        .collect();
                    let mut cname = Vec::with_capacity(16 + name_utf16.len());
                    cname.extend_from_slice(&0x4472u16.to_le_bytes());
                    cname.extend_from_slice(&0x4E43u16.to_le_bytes());
                    cname.extend_from_slice(&1u32.to_le_bytes()); // unicodeFlag = 1
                    cname.extend_from_slice(&0u32.to_le_bytes()); // codePage = 0
                    cname.extend_from_slice(&(name_utf16.len() as u32).to_le_bytes());
                    cname.extend_from_slice(&name_utf16);
                    replies.push(ironrdp_svc::SvcMessage::from(RawSvcBytes(cname)));
                }
                // PAKID_CORE_SERVER_CAPABILITY = 0x5350 ("PS")
                0x5350 => {
                    // Client Core Capability Response (PAKID_CORE_CLIENT_CAPABILITY = 0x4350 "PC")
                    let mut caps = Vec::with_capacity(52);
                    caps.extend_from_slice(&0x4472u16.to_le_bytes());
                    caps.extend_from_slice(&0x4350u16.to_le_bytes());
                    caps.extend_from_slice(&1u16.to_le_bytes()); // numCapabilities = 1
                    caps.extend_from_slice(&0u16.to_le_bytes()); // padding
                    // CAP_GENERAL_TYPE (0x0001), len = 44, version = 2
                    caps.extend_from_slice(&0x0001u16.to_le_bytes());
                    caps.extend_from_slice(&44u16.to_le_bytes());
                    caps.extend_from_slice(&2u32.to_le_bytes()); // GENERAL_CAPABILITY_VERSION_02
                    caps.extend_from_slice(&2u32.to_le_bytes()); // osType
                    caps.extend_from_slice(&0u32.to_le_bytes()); // osVersion
                    caps.extend_from_slice(&1u16.to_le_bytes()); // protocolMajorVersion
                    caps.extend_from_slice(&13u16.to_le_bytes()); // protocolMinorVersion
                    caps.extend_from_slice(&0xFFFFu32.to_le_bytes()); // ioCode1
                    caps.extend_from_slice(&0u32.to_le_bytes()); // ioCode2
                    caps.extend_from_slice(&0x0007u32.to_le_bytes()); // extendedPDU
                    caps.extend_from_slice(&0u32.to_le_bytes()); // extraFlags1
                    caps.extend_from_slice(&0u32.to_le_bytes()); // extraFlags2
                    caps.extend_from_slice(&0u32.to_le_bytes()); // specialTypeDeviceCap
                    replies.push(ironrdp_svc::SvcMessage::from(RawSvcBytes(caps)));
                }
                // PAKID_CORE_CLIENTID_CONFIRM = 0x4343 ("CC")
                0x4343 => {
                    // Client Device List Announce (PAKID_CORE_DEVICELIST_ANNOUNCE = 0x4144 "DA") with 0 devices
                    let mut devlist = Vec::with_capacity(8);
                    devlist.extend_from_slice(&0x4472u16.to_le_bytes());
                    devlist.extend_from_slice(&0x4144u16.to_le_bytes());
                    devlist.extend_from_slice(&0u32.to_le_bytes()); // deviceCount = 0
                    replies.push(ironrdp_svc::SvcMessage::from(RawSvcBytes(devlist)));
                }
                _ => {}
            }
        }
        Ok(replies)
    }
}

impl ironrdp_svc::SvcClientProcessor for IsshRdpdrSvc {}

// ============================================================================
// RDPSND Audio Redirection Backend (streams raw PCM over binary Tauri Channel)
// ============================================================================

#[cfg(any(target_os = "android", target_os = "ios"))]
struct IsshRdpsndBackend {
    formats: Vec<AudioFormat>,
    on_audio: Channel<InvokeResponseBody>,
    active: Arc<AtomicBool>,
    decoder: Option<(AudioFormat, AudioDecoder)>,
    logged_first_wave: bool,
}

#[cfg(any(target_os = "android", target_os = "ios"))]
impl std::fmt::Debug for IsshRdpsndBackend {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("IsshRdpsndBackend")
            .field("formats", &self.formats.len())
            .finish()
    }
}

#[cfg(any(target_os = "android", target_os = "ios"))]
impl IsshRdpsndBackend {
    fn new(on_audio: Channel<InvokeResponseBody>, active: Arc<AtomicBool>) -> Self {
        let pcm = |rate: u32, ch: u16, bits: u16| -> AudioFormat {
            let block_align = ch * (bits / 8);
            AudioFormat {
                format: WaveFormat::PCM,
                n_channels: ch,
                n_samples_per_sec: rate,
                n_avg_bytes_per_sec: rate * u32::from(block_align),
                n_block_align: block_align,
                bits_per_sample: bits,
                data: None,
            }
        };
        Self {
            formats: vec![
                pcm(48000, 2, 16),
                pcm(44100, 2, 16),
                pcm(48000, 1, 16),
                pcm(44100, 1, 16),
            ],
            on_audio,
            active,
            decoder: None,
            logged_first_wave: false,
        }
    }
}

#[cfg(any(target_os = "android", target_os = "ios"))]
impl RdpsndClientHandler for IsshRdpsndBackend {
    fn get_flags(&self) -> AudioFormatFlags {
        AudioFormatFlags::ALIVE
    }

    fn get_formats(&self) -> &[AudioFormat] {
        &self.formats
    }

    fn choose_formats(&self, server_formats: &[AudioFormat]) -> Vec<AudioFormat> {
        // Pick all formats supported by AudioDecoder (PCM 8/16, IMA/MS ADPCM, G.711 A-law/u-law),
        // preferring 16-bit stereo 48kHz/44.1kHz PCM first.
        let mut matched: Vec<AudioFormat> = server_formats
            .iter()
            .filter(|f| {
                AudioDecoder::supports(f)
                    && (f.n_channels == 1 || f.n_channels == 2)
                    && (8000..=192_000).contains(&f.n_samples_per_sec)
            })
            .cloned()
            .collect();
        matched.sort_by_key(|f| {
            let codec_rank = if f.format == WaveFormat::PCM { 0u8 } else { 1u8 };
            let stereo_rank = if f.n_channels == 2 { 0u8 } else { 1u8 };
            let bits_rank = if f.bits_per_sample == 16 { 0u8 } else { 1u8 };
            let rate_rank = match f.n_samples_per_sec {
                48000 => 0u8,
                44100 => 1u8,
                _ => 2u8,
            };
            (codec_rank, bits_rank, stereo_rank, rate_rank)
        });
        eprintln!(
            "[ISSH-RDPSND] server offered {} formats, matched {} formats",
            server_formats.len(),
            matched.len()
        );
        if matched.is_empty() {
            self.formats.clone()
        } else {
            matched
        }
    }

    fn wave(&mut self, format: &AudioFormat, _ts: u32, data: Cow<'_, [u8]>) {
        if !self.active.load(Ordering::Relaxed) || data.is_empty() {
            return;
        }
        if !self.logged_first_wave {
            self.logged_first_wave = true;
            eprintln!(
                "[ISSH-RDPSND] first wave: {:?} {}Hz {}ch {}bit {} bytes",
                format.format,
                format.n_samples_per_sec,
                format.n_channels,
                format.bits_per_sample,
                data.len()
            );
        }

        // Fast path: already 16-bit PCM
        if format.format == WaveFormat::PCM && format.bits_per_sample == 16 {
            let mut packet = Vec::with_capacity(8 + data.len());
            packet.extend_from_slice(&format.n_samples_per_sec.to_le_bytes());
            packet.extend_from_slice(&format.n_channels.to_le_bytes());
            packet.extend_from_slice(&16u16.to_le_bytes());
            packet.extend_from_slice(&data);
            let _ = self.on_audio.send(InvokeResponseBody::Raw(packet));
            return;
        }

        // Decode PCM8 / ADPCM / G.711 to 16-bit signed LE PCM
        let need_new = self
            .decoder
            .as_ref()
            .map(|(fmt, _)| fmt != format)
            .unwrap_or(true);
        if need_new {
            match AudioDecoder::new(format) {
                Ok(dec) => self.decoder = Some((format.clone(), dec)),
                Err(_) => return,
            }
        }
        if let Some((_, ref mut dec)) = self.decoder {
            let mut pcm_samples: Vec<i16> = Vec::with_capacity(data.len() * 2);
            if dec.decode(&data, &mut pcm_samples).is_ok() && !pcm_samples.is_empty() {
                let mut packet = Vec::with_capacity(8 + pcm_samples.len() * 2);
                packet.extend_from_slice(&format.n_samples_per_sec.to_le_bytes());
                packet.extend_from_slice(&format.n_channels.to_le_bytes());
                packet.extend_from_slice(&16u16.to_le_bytes());
                for s in pcm_samples {
                    packet.extend_from_slice(&s.to_le_bytes());
                }
                let _ = self.on_audio.send(InvokeResponseBody::Raw(packet));
            }
        }
    }

    fn set_volume(&mut self, _volume: VolumePdu) {}
    fn set_pitch(&mut self, _pitch: PitchPdu) {}
    fn close(&mut self) {
        self.decoder = None;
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

    fn on_ready(&mut self) {
        let _ = self.tx.send(ClipInternalEvent::Ready);
    }

    fn on_request_format_list(&mut self) {
        let _ = self.tx.send(ClipInternalEvent::SendInitialFormatList);
    }

    fn on_format_list_response(&mut self, ok: bool) {
        let _ = self.tx.send(ClipInternalEvent::FormatListAccepted(ok));
    }

    fn on_process_negotiated_capabilities(&mut self, _capabilities: ClipboardGeneralCapabilityFlags) {}

    fn on_remote_copy(&mut self, available_formats: &[ClipboardFormat]) {
        // 1. Prefer FileGroupDescriptorW when user copied file(s) on remote Windows
        if let Some(file_fmt) = available_formats.iter().find(|f| {
            f.name
                .as_ref()
                .map(|n| n.value().eq_ignore_ascii_case("FileGroupDescriptorW"))
                .unwrap_or(false)
        }) {
            let _ = self
                .tx
                .send(ClipInternalEvent::RemoteFilesAvailable(file_fmt.id));
            return;
        }
        // 2. Otherwise pull remote UTF-16 text clipboard so user can paste locally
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

    fn on_remote_file_list(&mut self, files: &[FileDescriptor], clip_data_id: Option<u32>) {
        if !files.is_empty() {
            let _ = self.tx.send(ClipInternalEvent::StartRemoteDownload {
                files: files.to_vec(),
                clip_data_id,
            });
        }
    }

    fn on_file_contents_response(&mut self, response: FileContentsResponse<'_>) {
        let _ = self.tx.send(ClipInternalEvent::RemoteFileChunk {
            stream_id: response.stream_id(),
            is_error: response.is_error(),
            data: response.data().to_vec(),
        });
    }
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
        "enter" => vec![press(0x1c, false), release(0x1c, false)],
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

fn sanitize_host(raw: &str) -> String {
    raw.chars()
        .filter(|c| !c.is_whitespace() && !c.is_control() && !matches!(*c, '\u{200B}' | '\u{FEFF}'))
        .collect()
}

async fn connect_rdp_tcp(
    raw_host: &str,
    port: u16,
    timeout_secs: u64,
) -> Result<(TcpStream, String), String> {
    crate::net_utils::connect_tcp_smart(raw_host, port, timeout_secs).await
}

#[tauri::command]
pub async fn rdp_test_connection(params: RdpConnectParams) -> Result<(), String> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let (resolved_user, resolved_domain) =
        split_user_domain(&params.username, params.domain.as_deref());
    let port = if params.port == 0 { 3389 } else { params.port };

    let (tcp_stream, clean_host) = connect_rdp_tcp(&params.host, port, 10).await?;
    let client_addr = tcp_stream
        .local_addr()
        .map_err(|e| format!("获取本地地址失败: {e}"))?;

    let mut framed = TokioFramed::new(tcp_stream);
    let standard_security = params.standard_security.unwrap_or(false);
    let tls_only = params.tls_only.unwrap_or(false);
    let enable_tls = !standard_security;
    let enable_credssp = !standard_security && !tls_only;

    let config = Config {
        credentials: Credentials::UsernamePassword {
            username: resolved_user,
            password: params.password.clone(),
        },
        domain: resolved_domain,
        enable_tls,
        enable_credssp,
        enable_standard_rdp_security: standard_security,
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
        client_build: 22621,
        client_name: "ISSH".to_string(),
        client_dir: "C:\\Windows\\System32\\mstscax.dll".to_string(),
        alternate_shell: String::new(),
        work_dir: String::new(),
        remote_application_mode: false,
        rail_support_level: capability_sets::RailSupportLevel::empty(),
        platform: capability_sets::MajorPlatformType::WINDOWS,
        hardware_id: None,
        request_data: None,
        autologon: true,
        enable_audio_playback: false,
        enable_audio_capture: false,
        performance_flags: PerformanceFlags::default(),
        license_cache: None,
        timezone_info: TimezoneInfo::default(),
        compression_type: None,
        enable_server_pointer: true,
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
        ironrdp_tls::upgrade(initial_stream, &clean_host),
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
    let server_name = ServerName::new(&clean_host);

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
    window: tauri::WebviewWindow,
    state: State<'_, RdpManager>,
    params: RdpConnectParams,
    on_frame: Channel<InvokeResponseBody>,
    on_audio: Channel<InvokeResponseBody>,
) -> Result<RdpConnectResult, String> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let (resolved_user, resolved_domain) =
        split_user_domain(&params.username, params.domain.as_deref());
    let port = if params.port == 0 { 3389 } else { params.port };
    let width = params.width.clamp(480, 3840) & !1; // even width required by some RDP servers
    let height = params.height.clamp(480, 3840) & !1;
    let session_id = format!("rdp-{}", Uuid::new_v4());

    let flight_key = crate::net_utils::format_host_port(&params.host, port);
    let (_flight_guard, mut cancel_rx) = state.preempt_and_acquire(flight_key.clone()).await?;

    let (tcp_stream, clean_host) = tokio::select! {
        _ = &mut cancel_rx => return Err("__PREEMPTED__".to_string()),
        res = connect_rdp_tcp(&params.host, port, 12) => res?,
    };
    let client_addr = tcp_stream
        .local_addr()
        .map_err(|e| format!("获取本地地址失败: {e}"))?;

    let mut framed = TokioFramed::new(tcp_stream);

    // Enable RemoteFX (RLGR3) + RDP 6.1 bulk compression so Windows sends fast modern frames
    // instead of slow legacy 64x64 RLE tiles ("e-ink" painting).
    let codecs = capability_sets::client_codecs_capabilities(&[])
        .unwrap_or_else(|_| BitmapCodecs(Vec::new()));
    let audio_mode = params
        .audio_playback
        .as_deref()
        .unwrap_or("local")
        .to_ascii_lowercase();
    let enable_audio_playback = audio_mode != "none";

    // Color depth & visual effects (motty-style quality profile)
    let color_depth = match params.color_depth.unwrap_or(32) {
        16 => 16u16,
        24 => 24u16,
        _ => 32u16,
    };
    let use_egfx = color_depth == 32;

    let mut perf_flags = PerformanceFlags::empty();
    if !params.wallpaper.unwrap_or(false) {
        perf_flags |= PerformanceFlags::DISABLE_WALLPAPER;
    }
    if params.font_smoothing.unwrap_or(true) {
        perf_flags |= PerformanceFlags::ENABLE_FONT_SMOOTHING;
    }
    if params.composition.unwrap_or(false) {
        perf_flags |= PerformanceFlags::ENABLE_DESKTOP_COMPOSITION;
    }
    if !params.full_window_drag.unwrap_or(false) {
        perf_flags |= PerformanceFlags::DISABLE_FULLWINDOWDRAG;
    }
    if !params.menu_animations.unwrap_or(false) {
        perf_flags |= PerformanceFlags::DISABLE_MENUANIMATIONS;
    }
    if !params.theming.unwrap_or(true) {
        perf_flags |= PerformanceFlags::DISABLE_THEMING;
    }
    if !params.cursor_shadow.unwrap_or(true) {
        perf_flags |= PerformanceFlags::DISABLE_CURSOR_SHADOW;
    }

    let standard_security = params.standard_security.unwrap_or(false);
    let tls_only = params.tls_only.unwrap_or(false);
    let enable_tls = !standard_security;
    let enable_credssp = !standard_security && !tls_only;

    let config = Config {
        credentials: Credentials::UsernamePassword {
            username: resolved_user,
            password: params.password.clone(),
        },
        domain: resolved_domain,
        enable_tls,
        enable_credssp,
        enable_standard_rdp_security: standard_security,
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
            color_depth: u32::from(color_depth),
            codecs,
        }),
        client_build: 22621,
        client_name: "ISSH".to_string(),
        client_dir: "C:\\Windows\\System32\\mstscax.dll".to_string(),
        alternate_shell: String::new(),
        work_dir: String::new(),
        remote_application_mode: false,
        rail_support_level: capability_sets::RailSupportLevel::empty(),
        platform: capability_sets::MajorPlatformType::WINDOWS,
        hardware_id: None,
        request_data: None,
        autologon: true,
        enable_audio_playback,
        enable_audio_capture: false,
        performance_flags: perf_flags,
        license_cache: None,
        timezone_info: TimezoneInfo::default(),
        compression_type: None,
        enable_server_pointer: true,
        pointer_software_rendering: false,
        multitransport_flags: None,
        support_dyn_vc_gfx_protocol: use_egfx,
        connection_type: gcc::ConnectionType::Lan,
    };

    let shared_clip = Arc::new(SharedClipState {
        local_text: Mutex::new(String::new()),
        upload_files: Mutex::new(Vec::new()),
    });
    let (clip_tx, mut clip_rx) = mpsc::unbounded_channel::<ClipInternalEvent>();
    let initial_active = params.active.unwrap_or(true);
    let active_atomic = Arc::new(AtomicBool::new(initial_active));

    let mut connector = ClientConnector::new(config, client_addr);
    // Attach DisplayControl (MS-RDPEDISP) for hot window-follow resolution without reconnecting,
    // plus MS-RDPEGFX when colorDepth == 32.
    let mut dvc_client =
        DrdynvcClient::new().with_dynamic_channel(DisplayControlClient::new(|_| Ok(Vec::new())));
    if use_egfx {
        // - On Windows: Microsoft's native Media Foundation H.264 MFT (multi-threaded SIMD + MF_LOW_LATENCY)
        // - Fallback / Android / macOS / Linux: OpenH264 AVC420 fast wrapper
        let h264_decoder: Option<Box<dyn ironrdp_egfx::decode::H264Decoder>> =
            if params.enable_h264.unwrap_or(true) {
                #[cfg(target_os = "windows")]
                {
                    match crate::mf_h264::MfH264Decoder::new() {
                        Ok(mf) => Some(Box::new(mf)),
                        Err(_) => ironrdp_egfx::decode::OpenH264Decoder::new().ok().map(|d| {
                            Box::new(Avc420FastDecoder(d))
                                as Box<dyn ironrdp_egfx::decode::H264Decoder>
                        }),
                    }
                }
                #[cfg(not(target_os = "windows"))]
                {
                    ironrdp_egfx::decode::OpenH264Decoder::new().ok().map(|d| {
                        Box::new(Avc420FastDecoder(d)) as Box<dyn ironrdp_egfx::decode::H264Decoder>
                    })
                }
            } else {
                None
            };
        dvc_client = dvc_client
            .with_dynamic_channel(GraphicsPipelineClient::new(Box::new(IsshEgfxHandler), h264_decoder));
    }
    if audio_mode == "local" {
        // On Windows/macOS/Linux desktop, use IronRDP's official native WASAPI/CoreAudio/ALSA
        // backend (ironrdp-rdpsnd-native with MediaFoundation AAC + PCM/ADPCM/G.711) directly
        // to the host speaker — zero WebView2 AudioContext restrictions or IPC overhead.
        // On Android/iOS, stream decoded 16-bit PCM over binary Tauri Channel to Web Audio API.
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        let make_audio_backend = || -> Box<dyn RdpsndClientHandler> {
            let _ = (&on_audio, &active_atomic);
            Box::new(ironrdp_rdpsnd_native::cpal::RdpsndBackend::with_config(
                ironrdp_rdpsnd_native::cpal::PlaybackConfig::default(),
            ))
        };
        #[cfg(any(target_os = "android", target_os = "ios"))]
        let make_audio_backend = || -> Box<dyn RdpsndClientHandler> {
            Box::new(IsshRdpsndBackend::new(
                on_audio.clone(),
                active_atomic.clone(),
            ))
        };

        let audio_epoch = std::time::Instant::now();
        let dvc_audio_state = RdpsndDvcState::new(make_audio_backend())
            .with_quality_mode(QualityMode::High)
            .with_clock(Box::new(move || audio_epoch.elapsed()));
        let reliable_state = dvc_audio_state.clone();
        let lossy_state = dvc_audio_state.clone();
        dvc_client = dvc_client
            .with_dynamic_channel_factory(RDPSND_DVC_NAME, move || reliable_state.channel())
            .with_dynamic_channel_factory(RDPSND_LOSSY_DVC_NAME, move || lossy_state.lossy_channel());
        connector = connector.with_static_channel(IsshRdpdrSvc);
        connector = connector.with_static_channel(
            Rdpsnd::new(make_audio_backend())
                .with_quality_mode(QualityMode::High)
                .with_clock(Box::new(move || audio_epoch.elapsed())),
        );
    }
    connector = connector.with_static_channel(dvc_client);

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

    let should_upgrade = tokio::select! {
        _ = &mut cancel_rx => return Err("__PREEMPTED__".to_string()),
        res = tokio::time::timeout(
            Duration::from_secs(12),
            connect_begin(&mut framed, &mut connector),
        ) => res
            .map_err(|_| "RDP 握手初始化超时".to_string())?
            .map_err(|e| format!("RDP 握手初始化失败: {e}"))?,
    };

    let initial_stream = framed.into_inner_no_leftover();
    let (upgraded_stream, server_cert) = tokio::select! {
        _ = &mut cancel_rx => return Err("__PREEMPTED__".to_string()),
        res = tokio::time::timeout(
            Duration::from_secs(12),
            ironrdp_tls::upgrade(initial_stream, &clean_host),
        ) => res
            .map_err(|_| "RDP TLS 握手超时".to_string())?
            .map_err(|e| format!("RDP TLS 升级失败: {e}"))?,
    };
    let server_public_key = ironrdp_tls::extract_tls_server_public_key(&server_cert)
        .ok_or_else(|| "无法提取 RDP 服务器公钥".to_string())?
        .to_vec();

    // Verify server TLS certificate fingerprint on first connect or cert change (Windows App style)
    let cert_subject = server_cert.tbs_certificate().subject().to_string();
    let cert_issuer = server_cert.tbs_certificate().issuer().to_string();
    let cert_fingerprint = format_sha256_thumbprint(&server_public_key);
    state
        .known_certs
        .verify_or_prompt(
            &app,
            &clean_host,
            port,
            cert_subject,
            cert_issuer,
            cert_fingerprint,
            &mut cancel_rx,
        )
        .await?;

    let upgraded = mark_as_upgraded(should_upgrade, &mut connector);
    let mut upgraded_framed = TokioFramed::new(upgraded_stream);
    let mut network_client = NoOpNetworkClient;
    let server_name = ServerName::new(&clean_host);

    let outcome = tokio::select! {
        _ = &mut cancel_rx => return Err("__PREEMPTED__".to_string()),
        res = tokio::time::timeout(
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
        ) => res
            .map_err(|_| "RDP 认证/连接超时".to_string())?
            .map_err(|e| format!("RDP 认证/连接失败: {e}"))?,
    };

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
        enable_server_pointer: true,
        pointer_software_rendering: false,
    }
    .build();

    let mut image = DecodedImage::new(PixelFormat::RgbA32, final_w, final_h);
    let mut input_db = InputDatabase::new();

    let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<RdpCmd>();
    let ws_cmd_tx = cmd_tx.clone();
    let kbd_cmd_tx = cmd_tx.clone();
    let hwnd = window_hwnd(&window);
    if window.label().starts_with("rdp-") && hwnd != 0 {
        crate::rdp_kbd_hook::register_window_hook(
            hwnd,
            Arc::new(move |scancode, extended, pressed| {
                let _ = kbd_cmd_tx.send(RdpCmd::Key {
                    scancode,
                    extended,
                    pressed,
                });
            }),
        );
    }
    let handle = Arc::new(RdpSessionHandle {
        target_key: flight_key,
        window_label: window.label().to_string(),
        hwnd,
        cmd_tx,
    });
    state
        .sessions
        .write()
        .await
        .insert(session_id.clone(), handle);

    let sid = session_id.clone();
    let app_clone = app.clone();
    let sessions_arc = state.sessions.clone();
    let initial_fps = params.target_fps.unwrap_or(60).clamp(30, 360);
    let initial_download_dir = params
        .download_dir
        .clone()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(default_rdp_download_dir);

    let _ = app.emit(
        "rdp-status",
        RdpStatusPayload {
            session_id: sid.clone(),
            status: "connected".to_string(),
            error: None,
        },
    );

    let ws_server = spawn_frame_ws_server(ws_cmd_tx).await;
    let (frame_ws_port, frame_ws_token, ws_tx_opt, ws_connected_opt) = match ws_server {
        Some((p, t, tx, conn)) => (Some(p), Some(t), Some(tx), Some(conn)),
        None => (None, None, None, None),
    };

    tokio::spawn(async move {
        let mut pending_auto_paste = false;
        let mut pending_upload_dir: Option<String> = None;
        let mut clip_ready = false;
        let mut pending_upload_descriptors: Option<Vec<FileDescriptor>> = None;
        let mut last_synced_files: Vec<String> = Vec::new();
        let mut last_synced_text = String::new();
        let mut active_download_dir = initial_download_dir;
        let mut download_triggered_by_button = false;
        let mut next_dl_stream_id: u32 = 1;
        let mut active_download: Option<RemoteDownloadJob> = None;
        let mut pending_resize: Option<(u32, u32, Option<u32>)> = None;
        let mut exit_err: Option<String> = None;
        let mut is_active = initial_active;
        let mut dirty_batch = DirtyRectBatch::default();
        let mut frame_ticker = tokio::time::interval(fps_to_interval(initial_fps));
        frame_ticker.set_missed_tick_behavior(MissedTickBehavior::Skip);

        let flush_dirty = |batch: &mut DirtyRectBatch, img: &DecodedImage| {
            let img_w = img.width();
            let img_h = img.height();
            let use_ws = ws_connected_opt
                .as_ref()
                .is_some_and(|flag| flag.load(Ordering::Acquire));
            if use_ws {
                if let Some(ref tx) = ws_tx_opt {
                    // Backpressure without EVER dropping dirty rects:
                    // If the loopback WS already has 2 frames in flight, keep dirty_batch intact
                    // so the next tick packs the latest framebuffer with zero lag and zero tearing/artifacts!
                    if tx.capacity() == 0 {
                        return;
                    }
                    let rects = batch.take_for_flush(img_w, img_h);
                    if rects.is_empty() {
                        return;
                    }
                    // Pack ALL dirty rects of this frame into ONE single `RDPF` binary packet:
                    // [b"RDPF", count: u16, img_w: u16, img_h: u16, (x: u16, y: u16, w: u16, h: u16, rgba...) * count]
                    let stride = usize::from(img_w) * 4;
                    let src = img.data();
                    let mut valid: Vec<(u16, u16, u16, u16)> = Vec::with_capacity(rects.len());
                    let mut total_bytes = 10usize;
                    for d in rects {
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
                                total_bytes += 8 + usize::from(rw) * usize::from(rh) * 4;
                                valid.push((d.left, d.top, rw, rh));
                            }
                        }
                    }
                    if valid.is_empty() {
                        return;
                    }
                    let mut packet = Vec::with_capacity(total_bytes);
                    packet.extend_from_slice(b"RDPF");
                    packet.extend_from_slice(&(valid.len() as u16).to_le_bytes());
                    packet.extend_from_slice(&img_w.to_le_bytes());
                    packet.extend_from_slice(&img_h.to_le_bytes());
                    for (x, y, rw, rh) in valid {
                        packet.extend_from_slice(&x.to_le_bytes());
                        packet.extend_from_slice(&y.to_le_bytes());
                        packet.extend_from_slice(&rw.to_le_bytes());
                        packet.extend_from_slice(&rh.to_le_bytes());
                        let row_bytes = usize::from(rw) * 4;
                        if x == 0 && rw == img_w {
                            let start = usize::from(y) * stride;
                            let end = start + row_bytes * usize::from(rh);
                            if end <= src.len() {
                                packet.extend_from_slice(&src[start..end]);
                            }
                        } else {
                            for row in 0..usize::from(rh) {
                                let start = (usize::from(y) + row) * stride + usize::from(x) * 4;
                                let end = start + row_bytes;
                                if end <= src.len() {
                                    packet.extend_from_slice(&src[start..end]);
                                }
                            }
                        }
                    }
                    if tx.try_send(packet).is_err() {
                        // In the rare race where the slot filled concurrently, schedule a full refresh
                        // so no partial dirty rect is ever lost.
                        batch.push(DirtyRect {
                            left: 0,
                            top: 0,
                            right: img_w.saturating_sub(1),
                            bottom: img_h.saturating_sub(1),
                        });
                    }
                    return;
                }
            }

            let rects = batch.take_for_flush(img_w, img_h);
            if rects.is_empty() {
                return;
            }

            for d in rects {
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
                biased;
                Some(cmd) = cmd_rx.recv() => {
                    // Coalesce bursty mouse-move commands so cursor never lags behind video frames
                    let mut current_cmd = Some(cmd);
                    while let Some(cmd) = current_cmd.take() {
                        match cmd {
                            RdpCmd::Mouse { kind, mut x, mut y, .. } if kind == "move" => {
                                while let Ok(next) = cmd_rx.try_recv() {
                                    match next {
                                        RdpCmd::Mouse { kind: nk, x: nx, y: ny, .. } if nk == "move" => {
                                            x = nx;
                                            y = ny;
                                        }
                                        other => {
                                            current_cmd = Some(other);
                                            break;
                                        }
                                    }
                                }
                                let events = input_db.apply([Operation::MouseMove(MousePosition { x, y })]);
                                if let Ok(outputs) = active_stage.process_fastpath_input(&mut image, &events) {
                                    for out in outputs {
                                        if let ActiveStageOutput::ResponseFrame(frame) = out {
                                            let _ = upgraded_framed.write_all(&frame).await;
                                        }
                                    }
                                }
                            }
                            RdpCmd::Disconnect => {
                                // Send official RDP Shutdown Request PDU so Windows TermService releases the session cleanly.
                                if let Ok(outputs) = active_stage.graceful_shutdown() {
                                    for out in outputs {
                                        if let ActiveStageOutput::ResponseFrame(frame) = out {
                                            if !frame.is_empty() {
                                                let _ = tokio::time::timeout(
                                                    Duration::from_secs(2),
                                                    upgraded_framed.write_all(&frame),
                                                )
                                                .await;
                                            }
                                        }
                                    }
                                }
                                sessions_arc.write().await.remove(&sid);
                                let _ = app_clone.emit(
                                    "rdp-status",
                                    RdpStatusPayload {
                                        session_id: sid.clone(),
                                        status: "disconnected".to_string(),
                                        error: None,
                                    },
                                );
                                return;
                            }
                            RdpCmd::SetActive(next_active) => {
                                let became_active = !is_active && next_active;
                                is_active = next_active;
                                active_atomic.store(next_active, Ordering::Relaxed);
                                if became_active && image.width() > 0 && image.height() > 0 {
                                    dirty_batch.push(DirtyRect {
                                        left: 0,
                                        top: 0,
                                        right: image.width().saturating_sub(1),
                                        bottom: image.height().saturating_sub(1),
                                    });
                                    flush_dirty(&mut dirty_batch, &image);
                                }
                            }
                            RdpCmd::SetTargetFps(fps) => {
                                frame_ticker = tokio::time::interval(fps_to_interval(fps));
                                frame_ticker.set_missed_tick_behavior(MissedTickBehavior::Skip);
                            }
                            RdpCmd::Resize {
                                width: req_w,
                                height: req_h,
                                scale_factor,
                            } => {
                                let w = req_w.clamp(200, 8192) & !1;
                                let h = req_h.clamp(200, 8192) & !1;
                                let sf = scale_factor.filter(|&s| (100..=500).contains(&s));
                                match active_stage.encode_resize(w, h, sf, None) {
                                    Some(Ok(frame)) if !frame.is_empty() => {
                                        pending_resize = None;
                                        let _ = upgraded_framed.write_all(&frame).await;
                                    }
                                    None => {
                                        // DisplayControl DVC capabilities not yet received; retry once ready
                                        pending_resize = Some((w, h, sf));
                                    }
                                    _ => {}
                                }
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
                                last_synced_text = text.clone();
                                last_synced_files.clear();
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
                            RdpCmd::SyncLocalClipboard { auto_paste } => {
                                pending_upload_dir = None;
                                // 1. Prefer native Windows CF_HDROP files copied in local Explorer
                                if let Some(file_paths) = read_local_clipboard_files() {
                                    let changed = file_paths != last_synced_files;
                                    if changed {
                                        let mut prepared = Vec::new();
                                        let mut descriptors = Vec::new();
                                        for p_str in &file_paths {
                                            let path = PathBuf::from(p_str);
                                            if let Ok(meta) = std::fs::metadata(&path) {
                                                if meta.is_file() {
                                                    let size = meta.len();
                                                    let clean_name = path
                                                        .file_name()
                                                        .map(|n| n.to_string_lossy().into_owned())
                                                        .unwrap_or_else(|| p_str.clone());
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
                                        }
                                        if !descriptors.is_empty() {
                                            last_synced_files = file_paths;
                                            last_synced_text.clear();
                                            *shared_clip.upload_files.lock().await = prepared;
                                            pending_auto_paste = auto_paste;
                                            if clip_ready {
                                                if let Some(msgs) = active_stage
                                                    .get_svc_processor_mut::<CliprdrClient>()
                                                    .and_then(|c| c.initiate_file_copy(descriptors).ok())
                                                {
                                                    if let Ok(frame) = active_stage.process_svc_processor_messages(msgs) {
                                                        let _ = upgraded_framed.write_all(&frame).await;
                                                    }
                                                }
                                            } else {
                                                pending_upload_descriptors = Some(descriptors);
                                                if let Some(msgs) = active_stage
                                                    .get_svc_processor_mut::<CliprdrClient>()
                                                    .and_then(|c| c.initiate_copy(&[]).ok())
                                                {
                                                    if let Ok(frame) = active_stage.process_svc_processor_messages(msgs) {
                                                        let _ = upgraded_framed.write_all(&frame).await;
                                                    }
                                                }
                                            }
                                            continue;
                                        }
                                    } else if auto_paste {
                                        let ops = combo_to_operations("ctrl_v");
                                        let events = input_db.apply(ops);
                                        if let Ok(outputs) = active_stage.process_fastpath_input(&mut image, &events) {
                                            for out in outputs {
                                                if let ActiveStageOutput::ResponseFrame(frame) = out {
                                                    let _ = upgraded_framed.write_all(&frame).await;
                                                }
                                            }
                                        }
                                        continue;
                                    }
                                } else if let Some(txt) = read_local_clipboard_text() {
                                    if txt != last_synced_text {
                                        last_synced_text = txt.clone();
                                        last_synced_files.clear();
                                        *shared_clip.local_text.lock().await = txt;
                                        pending_auto_paste = auto_paste;
                                        let formats = [ClipboardFormat::new(ClipboardFormatId::CF_UNICODETEXT)];
                                        if let Some(msgs) = active_stage
                                            .get_svc_processor_mut::<CliprdrClient>()
                                            .and_then(|c| c.initiate_copy(&formats).ok())
                                        {
                                            if let Ok(frame) = active_stage.process_svc_processor_messages(msgs) {
                                                let _ = upgraded_framed.write_all(&frame).await;
                                            }
                                        }
                                        continue;
                                    } else if auto_paste {
                                        let ops = combo_to_operations("ctrl_v");
                                        let events = input_db.apply(ops);
                                        if let Ok(outputs) = active_stage.process_fastpath_input(&mut image, &events) {
                                            for out in outputs {
                                                if let ActiveStageOutput::ResponseFrame(frame) = out {
                                                    let _ = upgraded_framed.write_all(&frame).await;
                                                }
                                            }
                                        }
                                        continue;
                                    }
                                } else if auto_paste {
                                    let ops = combo_to_operations("ctrl_v");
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
                            RdpCmd::UploadFiles { files, auto_paste, upload_dir } => {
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
                                    last_synced_files.clear();
                                    pending_upload_dir = upload_dir
                                        .map(|s| s.trim().to_string())
                                        .filter(|s| !s.is_empty());
                                    *shared_clip.upload_files.lock().await = prepared;
                                    pending_auto_paste = auto_paste;
                                    if clip_ready {
                                        if let Some(msgs) = active_stage
                                            .get_svc_processor_mut::<CliprdrClient>()
                                            .and_then(|c| c.initiate_file_copy(descriptors).ok())
                                        {
                                            if let Ok(frame) = active_stage.process_svc_processor_messages(msgs) {
                                                let _ = upgraded_framed.write_all(&frame).await;
                                            }
                                        }
                                    } else {
                                        pending_upload_descriptors = Some(descriptors);
                                        if let Some(msgs) = active_stage
                                            .get_svc_processor_mut::<CliprdrClient>()
                                            .and_then(|c| c.initiate_copy(&[]).ok())
                                        {
                                            if let Ok(frame) = active_stage.process_svc_processor_messages(msgs) {
                                                let _ = upgraded_framed.write_all(&frame).await;
                                            }
                                        }
                                    }
                                }
                            }
                            RdpCmd::DownloadSelectedFiles { download_dir } => {
                                if let Some(d) = download_dir
                                    .map(|s| s.trim().to_string())
                                    .filter(|s| !s.is_empty())
                                {
                                    active_download_dir = d;
                                }
                                download_triggered_by_button = true;
                                // Send Ctrl+C to remote Windows so selected file(s) trigger FileGroupDescriptorW
                                let ops = combo_to_operations("ctrl_c");
                                let events = input_db.apply(ops);
                                if let Ok(outputs) = active_stage.process_fastpath_input(&mut image, &events) {
                                    for out in outputs {
                                        if let ActiveStageOutput::ResponseFrame(frame) = out {
                                            let _ = upgraded_framed.write_all(&frame).await;
                                        }
                                    }
                                }
                            }
                            RdpCmd::SetDownloadDir(dir) => {
                                let trimmed = dir.trim().to_string();
                                active_download_dir = if trimmed.is_empty() {
                                    default_rdp_download_dir()
                                } else {
                                    trimmed
                                };
                            }
                        }
                    }
                }
                _ = frame_ticker.tick(), if is_active && !dirty_batch.is_empty() => {
                    flush_dirty(&mut dirty_batch, &image);
                }
                pdu_res = upgraded_framed.read_pdu() => {
                    match pdu_res {
                        Ok((action, payload)) => {
                            let is_x224 = matches!(action, ironrdp_pdu::Action::X224);
                            let prev_w = image.width();
                            let prev_h = image.height();
                            match active_stage.process(
                                &mut image,
                                action,
                                &payload,
                                upgraded_framed.last_read_at(),
                            ) {
                                Ok(outputs) => {
                                    if image.width() != prev_w || image.height() != prev_h {
                                        let _ = app_clone.emit(
                                            "rdp-resize",
                                            RdpResizePayload {
                                                session_id: sid.clone(),
                                                width: image.width(),
                                                height: image.height(),
                                            },
                                        );
                                    }
                                    let damage_regions = active_stage.take_damage_regions();
                                    let mut got_gfx = false;
                                    let mut pushed_damage = false;
                                    if !damage_regions.is_empty() {
                                        let max_x = image.width().saturating_sub(1);
                                        let max_y = image.height().saturating_sub(1);
                                        for region in damage_regions {
                                            let rx = region.left;
                                            let ry = region.top;
                                            let r_right = region.right.min(max_x);
                                            let r_bottom = region.bottom.min(max_y);
                                            if rx <= r_right && ry <= r_bottom {
                                                dirty_batch.push(DirtyRect {
                                                    left: rx,
                                                    top: ry,
                                                    right: r_right,
                                                    bottom: r_bottom,
                                                });
                                                got_gfx = true;
                                                pushed_damage = true;
                                            }
                                        }
                                    }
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
                                                if !pushed_damage {
                                                    let rx = region.left;
                                                    let ry = region.top;
                                                    let r_right = region.right.min(image.width().saturating_sub(1));
                                                    let r_bottom = region.bottom.min(image.height().saturating_sub(1));
                                                    if rx <= r_right && ry <= r_bottom {
                                                        dirty_batch.push(DirtyRect {
                                                            left: rx,
                                                            top: ry,
                                                            right: r_right,
                                                            bottom: r_bottom,
                                                        });
                                                        got_gfx = true;
                                                    }
                                                }
                                            }
                                            ActiveStageOutput::PointerBitmap(ptr) => {
                                                let _ = app_clone.emit(
                                                    "rdp-cursor",
                                                    RdpCursorPayload {
                                                        session_id: sid.clone(),
                                                        kind: "custom".to_string(),
                                                        width: ptr.width,
                                                        height: ptr.height,
                                                        hot_x: ptr.hotspot_x,
                                                        hot_y: ptr.hotspot_y,
                                                        rgba_b64: Some(
                                                            base64::engine::general_purpose::STANDARD
                                                                .encode(&ptr.bitmap_data),
                                                        ),
                                                    },
                                                );
                                            }
                                            ActiveStageOutput::PointerDefault => {
                                                let _ = app_clone.emit(
                                                    "rdp-cursor",
                                                    RdpCursorPayload {
                                                        session_id: sid.clone(),
                                                        kind: "default".to_string(),
                                                        width: 0,
                                                        height: 0,
                                                        hot_x: 0,
                                                        hot_y: 0,
                                                        rgba_b64: None,
                                                    },
                                                );
                                            }
                                            ActiveStageOutput::PointerHidden => {
                                                let _ = app_clone.emit(
                                                    "rdp-cursor",
                                                    RdpCursorPayload {
                                                        session_id: sid.clone(),
                                                        kind: "hidden".to_string(),
                                                        width: 0,
                                                        height: 0,
                                                        hot_x: 0,
                                                        hot_y: 0,
                                                        rgba_b64: None,
                                                    },
                                                );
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
                                    // Flush any deferred DisplayControl resize as soon as DVC caps arrive
                                    if let Some((pw, ph, psf)) = pending_resize {
                                        if let Some(Ok(frame)) = active_stage.encode_resize(pw, ph, psf, None) {
                                            pending_resize = None;
                                            if !frame.is_empty() {
                                                let _ = upgraded_framed.write_all(&frame).await;
                                            }
                                        }
                                    }
                                    // Flush completed MS-RDPEGFX EndFrame immediately (zero extra ticker latency!)
                                    if is_x224 && got_gfx && is_active && !dirty_batch.is_empty() {
                                        flush_dirty(&mut dirty_batch, &image);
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
                        ClipInternalEvent::SendInitialFormatList => {
                            active_stage
                                .get_svc_processor_mut::<CliprdrClient>()
                                .and_then(|c| c.initiate_copy(&[]).ok())
                        }
                        ClipInternalEvent::Ready => {
                            clip_ready = true;
                            if let Some(descs) = pending_upload_descriptors.take() {
                                active_stage
                                    .get_svc_processor_mut::<CliprdrClient>()
                                    .and_then(|c| c.initiate_file_copy(descs).ok())
                            } else {
                                None
                            }
                        }
                        ClipInternalEvent::RequestRemoteText(fmt_id) => {
                            active_stage
                                .get_svc_processor_mut::<CliprdrClient>()
                                .and_then(|c| c.initiate_paste(fmt_id).ok())
                        }
                        ClipInternalEvent::RemoteFilesAvailable(fmt_id) => {
                            active_stage
                                .get_svc_processor_mut::<CliprdrClient>()
                                .and_then(|c| c.initiate_paste(fmt_id).ok())
                        }
                        ClipInternalEvent::StartRemoteDownload { files, clip_data_id } => {
                            let triggered = download_triggered_by_button;
                            download_triggered_by_button = false;
                            let mut job = RemoteDownloadJob::new(
                                active_download_dir.clone(),
                                clip_data_id,
                                triggered,
                                files,
                            );
                            let req_opt = job.next_request(&mut next_dl_stream_id);
                            if let Some(req) = req_opt {
                                active_download = Some(job);
                                active_stage
                                    .get_svc_processor_mut::<CliprdrClient>()
                                    .and_then(|c| c.request_file_contents(req).ok())
                            } else {
                                // All files were 0-byte or directories and already created
                                if !job.completed_paths.is_empty() {
                                    write_local_clipboard_files(&job.completed_paths);
                                    last_synced_files = job.completed_paths.clone();
                                    let _ = app_clone.emit(
                                        "rdp-download-done",
                                        RdpDownloadDonePayload {
                                            session_id: sid.clone(),
                                            files: job.completed_paths,
                                            download_dir: job.download_dir,
                                            triggered_by_button: job.triggered_by_button,
                                        },
                                    );
                                }
                                None
                            }
                        }
                        ClipInternalEvent::RemoteFileChunk {
                            stream_id,
                            is_error,
                            data,
                        } => {
                            if let Some(mut job) = active_download.take() {
                                if let Some(progress) = job.handle_response(stream_id, is_error, &data) {
                                    let _ = app_clone.emit(
                                        "rdp-file-progress",
                                        RdpFileProgressPayload {
                                            session_id: sid.clone(),
                                            file_name: progress.0,
                                            transferred: progress.1,
                                            total: progress.2,
                                            done: progress.3,
                                        },
                                    );
                                }
                                if let Some(req) = job.next_request(&mut next_dl_stream_id) {
                                    active_download = Some(job);
                                    active_stage
                                        .get_svc_processor_mut::<CliprdrClient>()
                                        .and_then(|c| c.request_file_contents(req).ok())
                                } else {
                                    if !job.completed_paths.is_empty() {
                                        write_local_clipboard_files(&job.completed_paths);
                                        last_synced_files = job.completed_paths.clone();
                                        let _ = app_clone.emit(
                                            "rdp-download-done",
                                            RdpDownloadDonePayload {
                                                session_id: sid.clone(),
                                                files: job.completed_paths,
                                                download_dir: job.download_dir,
                                                triggered_by_button: job.triggered_by_button,
                                            },
                                        );
                                    }
                                    None
                                }
                            } else {
                                None
                            }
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
                                // Optional: open the configured remote upload folder first (Win+R -> path -> Enter)
                                if let Some(dir) = pending_upload_dir.take() {
                                    let uni: Vec<FastPathInputEvent> = dir
                                        .encode_utf16()
                                        .flat_map(|ch| {
                                            [
                                                FastPathInputEvent::UnicodeKeyboardEvent(KeyboardFlags::empty(), ch),
                                                FastPathInputEvent::UnicodeKeyboardEvent(KeyboardFlags::RELEASE, ch),
                                            ]
                                        })
                                        .collect();
                                    let steps: Vec<(Vec<FastPathInputEvent>, u64)> = vec![
                                        (input_db.apply(combo_to_operations("win_r")).to_vec(), 800),
                                        (uni, 300),
                                        (input_db.apply(combo_to_operations("enter")).to_vec(), 1600),
                                    ];
                                    for (events, wait_ms) in steps {
                                        if let Ok(outputs) = active_stage.process_fastpath_input(&mut image, &events) {
                                            for out in outputs {
                                                if let ActiveStageOutput::ResponseFrame(frame) = out {
                                                    let _ = upgraded_framed.write_all(&frame).await;
                                                }
                                            }
                                        }
                                        tokio::time::sleep(Duration::from_millis(wait_ms)).await;
                                    }
                                }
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
        frame_ws_port,
        frame_ws_token,
        transport: Some("TCP".to_string()),
    })
}

#[tauri::command]
pub async fn rdp_respond_cert_verify(
    state: State<'_, RdpManager>,
    request_id: String,
    decision: String,
) -> Result<(), String> {
    if let Some(tx) = state.known_certs.pending.lock().await.remove(&request_id) {
        let _ = tx.send(decision);
    }
    Ok(())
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
pub async fn rdp_resize(
    state: State<'_, RdpManager>,
    session_id: String,
    width: u32,
    height: u32,
    scale_factor: Option<u32>,
) -> Result<(), String> {
    if let Ok(sess) = state.get_session(&session_id).await {
        let _ = sess.cmd_tx.send(RdpCmd::Resize {
            width,
            height,
            scale_factor,
        });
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
pub async fn rdp_send_touch(
    _state: State<'_, RdpManager>,
    _session_id: String,
    _kind: String,
    _contact_id: i32,
    _x: i32,
    _y: i32,
) -> Result<bool, String> {
    Ok(false)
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
pub async fn rdp_sync_local_clipboard(
    state: State<'_, RdpManager>,
    session_id: String,
    auto_paste: Option<bool>,
) -> Result<(), String> {
    let sess = state.get_session(&session_id).await?;
    let _ = sess.cmd_tx.send(RdpCmd::SyncLocalClipboard {
        auto_paste: auto_paste.unwrap_or(false),
    });
    Ok(())
}

/// Reads Windows `CF_HDROP` (copied files in Explorer) directly from the local OS clipboard.
fn read_local_clipboard_files() -> Option<Vec<String>> {
    #[cfg(target_os = "windows")]
    {
        use windows::Win32::System::DataExchange::{
            CloseClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard,
        };
        use windows::Win32::UI::Shell::{DragQueryFileW, HDROP};

        const CF_HDROP: u32 = 15;
        unsafe {
            if IsClipboardFormatAvailable(CF_HDROP).is_err() {
                return None;
            }
            if OpenClipboard(None).is_err() {
                return None;
            }
            let result = (|| {
                let handle = GetClipboardData(CF_HDROP).ok()?;
                if handle.0.is_null() {
                    return None;
                }
                let hdrop = HDROP(handle.0);
                let count = DragQueryFileW(hdrop, 0xFFFF_FFFF, None);
                if count == 0 {
                    return None;
                }
                let mut paths = Vec::with_capacity(count as usize);
                for i in 0..count {
                    let len = DragQueryFileW(hdrop, i, None);
                    if len == 0 {
                        continue;
                    }
                    let mut buf = vec![0u16; (len + 1) as usize];
                    let written = DragQueryFileW(hdrop, i, Some(&mut buf));
                    if written > 0 {
                        let s = String::from_utf16_lossy(&buf[..written as usize]);
                        if !s.is_empty() {
                            paths.push(s);
                        }
                    }
                }
                if paths.is_empty() {
                    None
                } else {
                    Some(paths)
                }
            })();
            let _ = CloseClipboard();
            result
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        None
    }
}

fn read_local_clipboard_text() -> Option<String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        arboard::Clipboard::new()
            .ok()
            .and_then(|mut cb| cb.get_text().ok())
            .filter(|s| !s.is_empty())
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        None
    }
}

#[tauri::command]
pub async fn rdp_upload_files(
    state: State<'_, RdpManager>,
    session_id: String,
    files: Vec<RdpUploadFileItem>,
    auto_paste: Option<bool>,
    upload_dir: Option<String>,
) -> Result<(), String> {
    let sess = state.get_session(&session_id).await?;
    let _ = sess.cmd_tx.send(RdpCmd::UploadFiles {
        files,
        auto_paste: auto_paste.unwrap_or(true),
        upload_dir,
    });
    Ok(())
}

#[tauri::command]
pub async fn rdp_download_selected_files(
    state: State<'_, RdpManager>,
    session_id: String,
    download_dir: Option<String>,
) -> Result<(), String> {
    let sess = state.get_session(&session_id).await?;
    let _ = sess.cmd_tx.send(RdpCmd::DownloadSelectedFiles { download_dir });
    Ok(())
}

#[tauri::command]
pub async fn rdp_set_download_dir(
    state: State<'_, RdpManager>,
    session_id: String,
    download_dir: String,
) -> Result<(), String> {
    let sess = state.get_session(&session_id).await?;
    let _ = sess.cmd_tx.send(RdpCmd::SetDownloadDir(download_dir));
    Ok(())
}

#[tauri::command]
pub fn rdp_get_default_download_dir() -> String {
    default_rdp_download_dir()
}

fn default_rdp_download_dir() -> String {
    let base = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_else(|_| ".".to_string());
    PathBuf::from(base)
        .join("Downloads")
        .join("ISSH-RDP")
        .to_string_lossy()
        .into_owned()
}

/// Writes downloaded local file paths to the Windows OS clipboard as `CF_HDROP`
/// so the user can immediately press Ctrl+V in local Explorer / Desktop / apps.
fn write_local_clipboard_files(paths: &[String]) {
    #[cfg(target_os = "windows")]
    {
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::System::DataExchange::{
            CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
        };
        use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GHND};
        use windows::Win32::UI::Shell::DROPFILES;

        const CF_HDROP: u32 = 15;
        if paths.is_empty() {
            return;
        }
        let mut wide: Vec<u16> = Vec::new();
        for p in paths {
            wide.extend(p.encode_utf16());
            wide.push(0);
        }
        wide.push(0); // double-NUL terminator

        let header_size = std::mem::size_of::<DROPFILES>();
        let total_bytes = header_size + wide.len() * 2;
        unsafe {
            if OpenClipboard(None).is_err() {
                return;
            }
            let _ = EmptyClipboard();
            if let Ok(hmem) = GlobalAlloc(GHND, total_bytes) {
                let ptr = GlobalLock(hmem);
                if !ptr.is_null() {
                    let df = DROPFILES {
                        pFiles: header_size as u32,
                        pt: windows::Win32::Foundation::POINT { x: 0, y: 0 },
                        fNC: false.into(),
                        fWide: true.into(),
                    };
                    std::ptr::write(ptr as *mut DROPFILES, df);
                    let dst = (ptr as *mut u8).add(header_size) as *mut u16;
                    std::ptr::copy_nonoverlapping(wide.as_ptr(), dst, wide.len());
                    let _ = GlobalUnlock(hmem);
                    let _ = SetClipboardData(CF_HDROP, Some(HANDLE(hmem.0)));
                }
            }
            let _ = CloseClipboard();
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = paths;
    }
}

struct DownloadEntry {
    index: i32,
    name: String,
    local_path: PathBuf,
    size: Option<u64>,
}

enum DownloadStage {
    NeedSize { stream_id: u32 },
    Downloading {
        stream_id: u32,
        file: std::fs::File,
        offset: u64,
        total: u64,
    },
}

struct RemoteDownloadJob {
    download_dir: String,
    clip_data_id: Option<u32>,
    triggered_by_button: bool,
    queue: Vec<DownloadEntry>,
    cursor: usize,
    stage: Option<DownloadStage>,
    completed_paths: Vec<String>,
}

impl RemoteDownloadJob {
    const CHUNK_SIZE: u32 = 256 * 1024;

    fn new(
        download_dir: String,
        clip_data_id: Option<u32>,
        triggered_by_button: bool,
        files: Vec<FileDescriptor>,
    ) -> Self {
        let base = PathBuf::from(&download_dir);
        let _ = std::fs::create_dir_all(&base);
        let mut queue = Vec::new();
        let mut completed_paths = Vec::new();

        for (i, fd) in files.into_iter().enumerate() {
            let safe_name = fd
                .name
                .replace([':', '*', '?', '"', '<', '>', '|'], "_")
                .trim()
                .to_string();
            if safe_name.is_empty() || ironrdp_cliprdr::is_windows_device_name(&safe_name) {
                continue;
            }
            let mut target = base.clone();
            if let Some(rel) = &fd.relative_path {
                for seg in rel.split(['\\', '/']) {
                    let s = seg.trim();
                    if !s.is_empty() && s != "." && s != ".." {
                        target.push(s);
                    }
                }
            }
            let is_dir = fd
                .attributes
                .map(|a| a.contains(ClipboardFileAttributes::DIRECTORY))
                .unwrap_or(false);
            target.push(&safe_name);
            if is_dir {
                let _ = std::fs::create_dir_all(&target);
                continue;
            }
            if let Some(parent) = target.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            if fd.file_size == Some(0) {
                if std::fs::File::create(&target).is_ok() {
                    completed_paths.push(target.to_string_lossy().into_owned());
                }
                continue;
            }
            queue.push(DownloadEntry {
                index: i as i32,
                name: safe_name,
                local_path: target,
                size: fd.file_size,
            });
        }

        Self {
            download_dir,
            clip_data_id,
            triggered_by_button,
            queue,
            cursor: 0,
            stage: None,
            completed_paths,
        }
    }

    fn next_request(&mut self, stream_id_gen: &mut u32) -> Option<FileContentsRequest> {
        loop {
            if self.cursor >= self.queue.len() {
                return None;
            }
            if let Some(stage) = &mut self.stage {
                if let DownloadStage::Downloading {
                    stream_id,
                    offset,
                    total,
                    ..
                } = stage
                {
                    if *offset >= *total {
                        let entry = &self.queue[self.cursor];
                        self.completed_paths
                            .push(entry.local_path.to_string_lossy().into_owned());
                        self.stage = None;
                        self.cursor += 1;
                        continue;
                    }
                    let remain = (*total - *offset).min(Self::CHUNK_SIZE as u64) as u32;
                    let sid = *stream_id_gen;
                    *stream_id_gen = stream_id_gen.wrapping_add(1).max(1);
                    *stream_id = sid;
                    return Some(FileContentsRequest {
                        stream_id: sid,
                        index: self.queue[self.cursor].index,
                        flags: FileContentsFlags::RANGE,
                        position: *offset,
                        requested_size: remain,
                        data_id: self.clip_data_id,
                    });
                }
                return None;
            }

            let entry = &self.queue[self.cursor];
            if let Some(total) = entry.size {
                match std::fs::File::create(&entry.local_path) {
                    Ok(file) => {
                        let sid = *stream_id_gen;
                        *stream_id_gen = stream_id_gen.wrapping_add(1).max(1);
                        let chunk = total.min(Self::CHUNK_SIZE as u64) as u32;
                        let index = entry.index;
                        self.stage = Some(DownloadStage::Downloading {
                            stream_id: sid,
                            file,
                            offset: 0,
                            total,
                        });
                        return Some(FileContentsRequest {
                            stream_id: sid,
                            index,
                            flags: FileContentsFlags::RANGE,
                            position: 0,
                            requested_size: chunk,
                            data_id: self.clip_data_id,
                        });
                    }
                    Err(_) => {
                        self.cursor += 1;
                        continue;
                    }
                }
            } else {
                let sid = *stream_id_gen;
                *stream_id_gen = stream_id_gen.wrapping_add(1).max(1);
                let index = entry.index;
                self.stage = Some(DownloadStage::NeedSize { stream_id: sid });
                return Some(FileContentsRequest {
                    stream_id: sid,
                    index,
                    flags: FileContentsFlags::SIZE,
                    position: 0,
                    requested_size: 8,
                    data_id: self.clip_data_id,
                });
            }
        }
    }

    fn handle_response(
        &mut self,
        resp_stream_id: u32,
        is_error: bool,
        data: &[u8],
    ) -> Option<(String, u64, u64, bool)> {
        let entry = self.queue.get(self.cursor)?;
        match self.stage.take()? {
            DownloadStage::NeedSize { stream_id } if stream_id == resp_stream_id => {
                if is_error || data.len() < 8 {
                    self.cursor += 1;
                    return None;
                }
                let total = u64::from_le_bytes(data[0..8].try_into().ok()?);
                if total == 0 {
                    if std::fs::File::create(&entry.local_path).is_ok() {
                        self.completed_paths
                            .push(entry.local_path.to_string_lossy().into_owned());
                    }
                    self.cursor += 1;
                    return Some((format!("↓ {}", entry.name), 0, 0, true));
                }
                if let Ok(file) = std::fs::File::create(&entry.local_path) {
                    self.stage = Some(DownloadStage::Downloading {
                        stream_id: 0,
                        file,
                        offset: 0,
                        total,
                    });
                } else {
                    self.cursor += 1;
                }
                None
            }
            DownloadStage::Downloading {
                stream_id,
                mut file,
                mut offset,
                total,
            } if stream_id == resp_stream_id => {
                if is_error || data.is_empty() {
                    let _ = file.flush();
                    self.cursor += 1;
                    return None;
                }
                if file.write_all(data).is_err() {
                    self.cursor += 1;
                    return None;
                }
                offset = offset.saturating_add(data.len() as u64);
                let done = offset >= total;
                let name = format!("↓ {}", entry.name);
                if done {
                    let _ = file.flush();
                    self.completed_paths
                        .push(entry.local_path.to_string_lossy().into_owned());
                    self.cursor += 1;
                } else {
                    self.stage = Some(DownloadStage::Downloading {
                        stream_id,
                        file,
                        offset,
                        total,
                    });
                }
                Some((name, offset.min(total), total, done))
            }
            other => {
                self.stage = Some(other);
                None
            }
        }
    }
}

