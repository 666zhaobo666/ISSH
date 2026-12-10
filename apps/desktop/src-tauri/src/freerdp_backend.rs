//! FreeRDP 3 native backend (UDP 3389 multitransport, EGFX H.264/AVC444, DISP hot resize,
//! RDPSND audio, and full bidirectional CLIPRDR text + file/folder copy & paste).

#![allow(dead_code)]

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::{mpsc, oneshot, Mutex, RwLock};
use uuid::Uuid;

// ============================================================================
// C FFI Declarations (matches issh_freerdp_bridge.h)
// ============================================================================

#[repr(C)]
struct IsshFrdpSession {
    _private: [u8; 0],
}

#[repr(C)]
struct IsshFrdpConnectConfig {
    host: *const c_char,
    port: u16,
    username: *const c_char,
    password: *const c_char,
    domain: *const c_char,
    width: u32,
    height: u32,
    scale_factor: u32,
    color_depth: u32,
    audio_mode: u32,
    clipboard: c_int,
    enable_h264: c_int,
    enable_udp: c_int,
    tls_only: c_int,
    standard_security: c_int,
    wallpaper: c_int,
    font_smoothing: c_int,
    composition: c_int,
    full_window_drag: c_int,
    menu_animations: c_int,
    theming: c_int,
    cursor_shadow: c_int,
    test_only: c_int,
}

#[repr(C)]
struct IsshFrdpCallbacks {
    user_data: *mut c_void,
    on_connected: Option<extern "C" fn(*mut c_void, u32, u32)>,
    on_frame: Option<extern "C" fn(*mut c_void, u32, u32, u32, u32, u32, u32, *const u8, u32)>,
    on_resize: Option<extern "C" fn(*mut c_void, u32, u32)>,
    on_transport: Option<extern "C" fn(*mut c_void, c_int)>,
    on_cursor: Option<
        extern "C" fn(*mut c_void, c_int, u32, u32, u32, u32, *const u8, u32),
    >,
    on_verify_cert: Option<
        extern "C" fn(
            *mut c_void,
            *const c_char,
            u16,
            *const c_char,
            *const c_char,
            *const c_char,
            *const c_char,
        ) -> c_int,
    >,
    on_disconnected: Option<extern "C" fn(*mut c_void, c_int, *const c_char)>,
    on_clip_remote_formats: Option<extern "C" fn(*mut c_void, c_int, u32, c_int, u32)>,
    on_clip_format_data_response: Option<extern "C" fn(*mut c_void, c_int, *const u8, u32)>,
    on_clip_format_data_request: Option<extern "C" fn(*mut c_void, u32)>,
    on_clip_file_contents_request: Option<extern "C" fn(*mut c_void, u32, u32, u32, u64, u32)>,
    on_clip_file_contents_response: Option<extern "C" fn(*mut c_void, u32, c_int, *const u8, u32)>,
}

extern "C" {
    fn issh_frdp_connect(
        cfg: *const IsshFrdpConnectConfig,
        cbs: *const IsshFrdpCallbacks,
        err_buf: *mut c_char,
        err_buf_len: usize,
    ) -> *mut IsshFrdpSession;
    fn issh_frdp_run_loop(s: *mut IsshFrdpSession);
    fn issh_frdp_disconnect(s: *mut IsshFrdpSession);
    fn issh_frdp_destroy(s: *mut IsshFrdpSession);

    fn issh_frdp_send_mouse(s: *mut IsshFrdpSession, flags: u16, x: u16, y: u16);
    fn issh_frdp_send_key(s: *mut IsshFrdpSession, scancode: u16, extended: c_int, down: c_int);
    fn issh_frdp_send_unicode(s: *mut IsshFrdpSession, codepoint: u16, down: c_int);
    fn issh_frdp_send_touch(s: *mut IsshFrdpSession, kind: c_int, contact_id: i32, x: i32, y: i32) -> c_int;
    fn issh_frdp_resize(s: *mut IsshFrdpSession, width: u32, height: u32, scale_factor: u32) -> c_int;

    fn issh_frdp_clip_announce_text(s: *mut IsshFrdpSession) -> c_int;
    fn issh_frdp_clip_announce_files(s: *mut IsshFrdpSession) -> c_int;
    fn issh_frdp_clip_request_format_data(s: *mut IsshFrdpSession, format_id: u32) -> c_int;
    fn issh_frdp_clip_send_format_data_response(
        s: *mut IsshFrdpSession,
        ok: c_int,
        data: *const u8,
        len: u32,
    ) -> c_int;
    fn issh_frdp_clip_request_file_contents(
        s: *mut IsshFrdpSession,
        stream_id: u32,
        list_index: u32,
        flags: u32,
        offset: u64,
        requested_len: u32,
    ) -> c_int;
    fn issh_frdp_clip_send_file_contents_response(
        s: *mut IsshFrdpSession,
        stream_id: u32,
        ok: c_int,
        data: *const u8,
        len: u32,
    ) -> c_int;
}

// FreeRDP mouse flags
const PTR_FLAGS_MOVE: u16 = 0x0800;
const PTR_FLAGS_DOWN: u16 = 0x8000;
const PTR_FLAGS_BUTTON1: u16 = 0x1000;
const PTR_FLAGS_BUTTON2: u16 = 0x2000;
const PTR_FLAGS_BUTTON3: u16 = 0x4000;
const PTR_FLAGS_WHEEL: u16 = 0x0200;
const PTR_FLAGS_WHEEL_NEGATIVE: u16 = 0x0100;

const CF_UNICODETEXT: u32 = 13;
const FILECONTENTS_SIZE: u32 = 0x00000001;
const FILECONTENTS_RANGE: u32 = 0x00000002;
const FD_ATTRIBUTES: u32 = 0x00000004;
const FD_FILESIZE: u32 = 0x00000040;
const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x00000010;
const FILE_ATTRIBUTE_NORMAL: u32 = 0x00000080;
const DOWNLOAD_CHUNK_SIZE: u32 = 256 * 1024;

// ============================================================================
// IPC Payloads (100% compatible with existing frontend rdpClient.ts)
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
    pub audio_playback: Option<String>,
    pub clipboard: Option<bool>,
    pub download_dir: Option<String>,
    pub active: Option<bool>,
    pub target_fps: Option<u16>,
    pub color_depth: Option<u16>,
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

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RdpUploadFileItem {
    pub name: String,
    pub path: Option<String>,
    pub data_b64: Option<String>,
    pub size: Option<u64>,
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
struct RdpResizePayload {
    session_id: String,
    width: u16,
    height: u16,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RdpTransportPayload {
    session_id: String,
    protocol: String,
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
struct RdpCertVerifyPayload {
    request_id: String,
    host: String,
    port: u16,
    subject: String,
    issuer: String,
    fingerprint: String,
}

// ============================================================================
// Session & Clipboard State
// ============================================================================

#[derive(Clone)]
enum UploadSource {
    Disk(PathBuf),
    Memory(Vec<u8>),
    Directory,
}

#[derive(Clone)]
struct UploadEntry {
    relative_name: String,
    size: u64,
    source: UploadSource,
}

#[derive(Clone)]
struct RemoteDownloadItem {
    list_index: u32,
    rel_path: String,
    is_dir: bool,
    size: u64,
}

struct ActiveDownload {
    items: Vec<RemoteDownloadItem>,
    current_idx: usize,
    current_offset: u64,
    total_bytes: u64,
    transferred_bytes: u64,
    saved_paths: Vec<String>,
    triggered_by_button: bool,
}

#[derive(PartialEq, Eq, Clone, Copy)]
enum PendingRemoteFormat {
    None,
    Text,
    FileList,
}

struct ClipState {
    local_text: String,
    upload_entries: Vec<UploadEntry>,
    pending_format: PendingRemoteFormat,
    download_dir: PathBuf,
    active_download: Option<ActiveDownload>,
    download_triggered_by_button: bool,
    next_stream_id: u32,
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

#[derive(Default)]
struct DirtyRectBatch {
    rects: Vec<DirtyRect>,
}

impl DirtyRectBatch {
    fn is_empty(&self) -> bool {
        self.rects.is_empty()
    }

    fn push(&mut self, rect: DirtyRect) {
        for existing in &mut self.rects {
            let combined = existing.union(&rect);
            let sum_area = existing.area() + rect.area();
            if combined.area() * 100 <= sum_area * 135 {
                *existing = combined;
                return;
            }
        }
        if self.rects.len() >= 10 {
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

#[derive(Default)]
struct ShadowFramebuffer {
    width: u16,
    height: u16,
    rgba: Vec<u8>,
    dirty: DirtyRectBatch,
}

struct SessionShared {
    session_id: String,
    app: AppHandle,
    hwnd: isize,
    fb: StdMutex<ShadowFramebuffer>,
    frame_notify: tokio::sync::Notify,
    frame_in_flight: AtomicBool,
    last_frame_sent_ms: AtomicU64,
    ws_tx: StdMutex<Option<mpsc::Sender<Vec<u8>>>>,
    ws_connected: Arc<AtomicBool>,
    stopped: AtomicBool,
    active: AtomicBool,
    target_fps: AtomicU32,
    connected_dims: StdMutex<(u16, u16)>,
    raw_session: StdMutex<usize>,
    clip: StdMutex<ClipState>,
    cert_waiters: Arc<Mutex<HashMap<String, oneshot::Sender<String>>>>,
}

#[cfg(target_os = "windows")]
fn window_hwnd(window: &tauri::WebviewWindow) -> isize {
    window.hwnd().map(|h| h.0 as isize).unwrap_or(0)
}

#[cfg(not(target_os = "windows"))]
fn window_hwnd(_window: &tauri::WebviewWindow) -> isize {
    0
}

impl SessionShared {
    fn raw_ptr(&self) -> *mut IsshFrdpSession {
        let addr = *self.raw_session.lock().unwrap();
        addr as *mut IsshFrdpSession
    }
}

struct SessionEntry {
    window_label: String,
    shared: Arc<SessionShared>,
}

#[derive(Default)]
pub struct RdpManager {
    sessions: RwLock<HashMap<String, SessionEntry>>,
    cert_waiters: Arc<Mutex<HashMap<String, oneshot::Sender<String>>>>,
}

impl RdpManager {
    pub async fn disconnect_by_window(&self, label: &str) {
        let mut map = self.sessions.write().await;
        let ids: Vec<String> = map
            .iter()
            .filter(|(_, e)| e.window_label == label)
            .map(|(id, _)| id.clone())
            .collect();
        for id in ids {
            if let Some(entry) = map.remove(&id) {
                crate::rdp_kbd_hook::unregister_window_hook(entry.shared.hwnd);
                let ptr = entry.shared.raw_ptr();
                if !ptr.is_null() {
                    unsafe { issh_frdp_disconnect(ptr) };
                }
            }
        }
    }

    pub async fn disconnect_all(&self) {
        let mut map = self.sessions.write().await;
        for (_, entry) in map.drain() {
            crate::rdp_kbd_hook::unregister_window_hook(entry.shared.hwnd);
            let ptr = entry.shared.raw_ptr();
            if !ptr.is_null() {
                unsafe { issh_frdp_disconnect(ptr) };
            }
        }
    }
}

// ============================================================================
// Helper Functions
// ============================================================================

fn default_download_dir() -> PathBuf {
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_else(|_| ".".to_string());
    let dir = PathBuf::from(home).join("Downloads").join("ISSH-RDP");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn split_user_domain(username: &str, explicit_domain: Option<&str>) -> (String, String) {
    if let Some(d) = explicit_domain {
        let trimmed = d.trim();
        if !trimmed.is_empty() {
            return (username.trim().to_string(), trimmed.to_string());
        }
    }
    if let Some((dom, usr)) = username.split_once('\\') {
        return (usr.trim().to_string(), dom.trim().to_string());
    }
    (username.trim().to_string(), String::new())
}

fn encode_utf16le_nul(s: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity((s.len() + 1) * 2);
    for u in s.encode_utf16() {
        out.extend_from_slice(&u.to_le_bytes());
    }
    out.extend_from_slice(&0u16.to_le_bytes());
    out
}

fn decode_utf16le_nul(bytes: &[u8]) -> String {
    let mut u16s = Vec::with_capacity(bytes.len() / 2);
    for chunk in bytes.chunks_exact(2) {
        let v = u16::from_le_bytes([chunk[0], chunk[1]]);
        if v == 0 {
            break;
        }
        u16s.push(v);
    }
    String::from_utf16_lossy(&u16s)
}

fn build_file_group_descriptor_w(entries: &[UploadEntry]) -> Vec<u8> {
    const DESC_LEN: usize = 592;
    let mut buf = Vec::with_capacity(4 + entries.len() * DESC_LEN);
    buf.extend_from_slice(&(entries.len() as u32).to_le_bytes());
    for entry in entries {
        let mut desc = [0u8; DESC_LEN];
        let is_dir = matches!(entry.source, UploadSource::Directory);
        let flags = FD_ATTRIBUTES | if is_dir { 0 } else { FD_FILESIZE };
        let attrs = if is_dir {
            FILE_ATTRIBUTE_DIRECTORY
        } else {
            FILE_ATTRIBUTE_NORMAL
        };
        desc[0..4].copy_from_slice(&flags.to_le_bytes());
        desc[36..40].copy_from_slice(&attrs.to_le_bytes());
        if !is_dir {
            let hi = (entry.size >> 32) as u32;
            let lo = (entry.size & 0xFFFF_FFFF) as u32;
            desc[64..68].copy_from_slice(&hi.to_le_bytes());
            desc[68..72].copy_from_slice(&lo.to_le_bytes());
        }
        let win_name = entry.relative_name.replace('/', "\\");
        let mut pos = 72usize;
        for u in win_name.encode_utf16().take(259) {
            desc[pos..pos + 2].copy_from_slice(&u.to_le_bytes());
            pos += 2;
        }
        buf.extend_from_slice(&desc);
    }
    buf
}

fn parse_file_group_descriptor_w(data: &[u8]) -> Vec<RemoteDownloadItem> {
    const DESC_LEN: usize = 592;
    if data.len() < 4 {
        return Vec::new();
    }
    let count = u32::from_le_bytes([data[0], data[1], data[2], data[3]]) as usize;
    let max_items = (data.len() - 4) / DESC_LEN;
    let n = count.min(max_items).min(2000);
    let mut out = Vec::with_capacity(n);
    for i in 0..n {
        let base = 4 + i * DESC_LEN;
        let desc = &data[base..base + DESC_LEN];
        let attrs = u32::from_le_bytes([desc[36], desc[37], desc[38], desc[39]]);
        let hi = u32::from_le_bytes([desc[64], desc[65], desc[66], desc[67]]) as u64;
        let lo = u32::from_le_bytes([desc[68], desc[69], desc[70], desc[71]]) as u64;
        let size = (hi << 32) | lo;
        let raw_name = decode_utf16le_nul(&desc[72..DESC_LEN]);
        let clean_rel = raw_name
            .replace('\\', "/")
            .split('/')
            .filter(|seg| !seg.is_empty() && *seg != "." && *seg != "..")
            .collect::<Vec<_>>()
            .join("/");
        if clean_rel.is_empty() {
            continue;
        }
        out.push(RemoteDownloadItem {
            list_index: i as u32,
            rel_path: clean_rel,
            is_dir: (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0,
            size,
        });
    }
    out
}

fn expand_upload_path(root: &Path, cur: &Path, out: &mut Vec<UploadEntry>) {
    if out.len() >= 1000 {
        return;
    }
    let rel = cur
        .strip_prefix(root)
        .ok()
        .map(|p| p.to_string_lossy().replace('/', "\\"))
        .unwrap_or_else(|| {
            cur.file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("file.bin")
                .to_string()
        });
    if cur.is_dir() {
        out.push(UploadEntry {
            relative_name: rel,
            size: 0,
            source: UploadSource::Directory,
        });
        if let Ok(rd) = std::fs::read_dir(cur) {
            for ent in rd.flatten() {
                expand_upload_path(root, &ent.path(), out);
            }
        }
    } else if cur.is_file() {
        let size = std::fs::metadata(cur).map(|m| m.len()).unwrap_or(0);
        out.push(UploadEntry {
            relative_name: rel,
            size,
            source: UploadSource::Disk(cur.to_path_buf()),
        });
    }
}

#[cfg(target_os = "windows")]
fn read_windows_hdrop_files() -> Option<Vec<PathBuf>> {
    use windows::Win32::Foundation::HANDLE;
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
        let mut files = Vec::new();
        if let Ok(hdata) = GetClipboardData(CF_HDROP) {
            let hdrop = HDROP(hdata.0 as *mut _);
            let count = DragQueryFileW(hdrop, 0xFFFF_FFFF, None);
            for i in 0..count {
                let len = DragQueryFileW(hdrop, i, None);
                if len > 0 {
                    let mut buf = vec![0u16; (len + 1) as usize];
                    DragQueryFileW(hdrop, i, Some(&mut buf));
                    if let Some(nul) = buf.iter().position(|&c| c == 0) {
                        buf.truncate(nul);
                    }
                    let p = PathBuf::from(String::from_utf16_lossy(&buf));
                    if p.exists() {
                        files.push(p);
                    }
                }
            }
        }
        let _ = CloseClipboard();
        let _ = HANDLE(std::ptr::null_mut());
        if files.is_empty() {
            None
        } else {
            Some(files)
        }
    }
}

#[cfg(not(target_os = "windows"))]
fn read_windows_hdrop_files() -> Option<Vec<PathBuf>> {
    None
}

#[cfg(target_os = "windows")]
fn write_windows_hdrop_files(paths: &[String]) {
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
    };
    use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};

    const CF_HDROP: u32 = 15;
    if paths.is_empty() {
        return;
    }
    let mut wide_list: Vec<u16> = Vec::new();
    for p in paths {
        wide_list.extend(p.encode_utf16());
        wide_list.push(0);
    }
    wide_list.push(0);

    let header_size = 20usize; // sizeof(DROPFILES)
    let total_bytes = header_size + wide_list.len() * 2;
    unsafe {
        if OpenClipboard(None).is_err() {
            return;
        }
        let _ = EmptyClipboard();
        if let Ok(hmem) = GlobalAlloc(GMEM_MOVEABLE, total_bytes) {
            let ptr = GlobalLock(hmem) as *mut u8;
            if !ptr.is_null() {
                std::ptr::write_bytes(ptr, 0, total_bytes);
                // DROPFILES: pFiles = 20, fWide = 1
                *(ptr as *mut u32) = header_size as u32;
                *(ptr.add(16) as *mut u32) = 1;
                std::ptr::copy_nonoverlapping(
                    wide_list.as_ptr() as *const u8,
                    ptr.add(header_size),
                    wide_list.len() * 2,
                );
                let _ = GlobalUnlock(hmem);
                let _ = SetClipboardData(CF_HDROP, Some(HANDLE(hmem.0)));
            }
        }
        let _ = CloseClipboard();
    }
}

#[cfg(not(target_os = "windows"))]
fn write_windows_hdrop_files(_paths: &[String]) {}

fn advance_download_locked(shared: &SessionShared, clip: &mut ClipState) {
    let ptr = shared.raw_ptr();
    if ptr.is_null() {
        clip.active_download = None;
        return;
    }

    let dl_dir = clip.download_dir.clone();
    let mut finished_payload: Option<RdpDownloadDonePayload> = None;

    if let Some(dl) = clip.active_download.as_mut() {
        while dl.current_idx < dl.items.len() {
            let item = &dl.items[dl.current_idx];
            let target = dl_dir.join(&item.rel_path);
            if item.is_dir {
                let _ = std::fs::create_dir_all(&target);
                dl.saved_paths.push(target.display().to_string());
                dl.current_idx += 1;
                dl.current_offset = 0;
                continue;
            }
            if let Some(parent) = target.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            if item.size == 0 {
                let _ = File::create(&target);
                dl.saved_paths.push(target.display().to_string());
                dl.current_idx += 1;
                dl.current_offset = 0;
                continue;
            }
            // Request next chunk
            let remaining = item.size.saturating_sub(dl.current_offset);
            let want = remaining.min(DOWNLOAD_CHUNK_SIZE as u64) as u32;
            let sid = clip.next_stream_id;
            clip.next_stream_id = clip.next_stream_id.wrapping_add(1).max(1);
            unsafe {
                issh_frdp_clip_request_file_contents(
                    ptr,
                    sid,
                    item.list_index,
                    FILECONTENTS_RANGE,
                    dl.current_offset,
                    want,
                );
            }
            return;
        }

        // All items completed!
        finished_payload = Some(RdpDownloadDonePayload {
            session_id: shared.session_id.clone(),
            files: dl.saved_paths.clone(),
            download_dir: dl_dir.display().to_string(),
            triggered_by_button: dl.triggered_by_button,
        });
    }

    if let Some(payload) = finished_payload {
        clip.active_download = None;
        write_windows_hdrop_files(&payload.files);
        let _ = shared.app.emit(
            "rdp-file-progress",
            RdpFileProgressPayload {
                session_id: shared.session_id.clone(),
                file_name: format!("已下载 {} 个项目", payload.files.len()),
                transferred: 100,
                total: 100,
                done: true,
            },
        );
        let _ = shared.app.emit("rdp-download-done", payload);
    }
}

// Minimal RFC 3174 SHA-1 for RFC 6455 Sec-WebSocket-Accept handshake
fn sha1_digest(data: &[u8]) -> [u8; 20] {
    let mut h0: u32 = 0x67452301;
    let mut h1: u32 = 0xEFCDAB89;
    let mut h2: u32 = 0x98BADCFE;
    let mut h3: u32 = 0x10325476;
    let mut h4: u32 = 0xC3D2E1F0;
    let bit_len = (data.len() as u64) * 8;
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
                0..=19 => ((b & c) | ((!b) & d), 0x5A827999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDCu32),
                _ => (b ^ c ^ d, 0xCA62C1D6u32),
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

/// Bidirectional zero-copy loopback binary WebSocket server on 127.0.0.1:0:
/// - Server -> Client: `RDPF` binary dirty-rect RGBA frames (>2 GB/s, zero Tauri IPC overhead)
/// - Client -> Server: 6-byte binary mouse-move packets (`[0x01, 0x00, x_lo, x_hi, y_lo, y_hi]`)
///   dispatched directly into FreeRDP in <0.1ms!
async fn spawn_freerdp_frame_ws(
    shared: Arc<SessionShared>,
) -> Option<(u16, String, mpsc::Sender<Vec<u8>>, Arc<AtomicBool>)> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.ok()?;
    let port = listener.local_addr().ok()?.port();
    let token = Uuid::new_v4().to_string();
    let expected_token = token.clone();
    let (tx, mut rx) = mpsc::channel::<Vec<u8>>(4);
    let connected = Arc::new(AtomicBool::new(false));
    let connected_task = connected.clone();

    tokio::spawn(async move {
        let accept_deadline = tokio::time::Instant::now() + Duration::from_secs(15);
        let mut ws_stream = None;
        while tokio::time::Instant::now() < accept_deadline {
            let remaining = accept_deadline.saturating_duration_since(tokio::time::Instant::now());
            let Ok(Ok((mut stream, _))) = tokio::time::timeout(remaining, listener.accept()).await
            else {
                break;
            };
            let _ = stream.set_nodelay(true);
            let mut req_buf = [0u8; 4096];
            let Ok(Ok(n)) =
                tokio::time::timeout(Duration::from_secs(3), stream.read(&mut req_buf)).await
            else {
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
            let accept_val = base64::engine::general_purpose::STANDARD
                .encode(sha1_digest(accept_in.as_bytes()));
            let resp = format!(
                "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept_val}\r\n\r\n"
            );
            if stream.write_all(resp.as_bytes()).await.is_ok() {
                ws_stream = Some(stream);
                break;
            }
        }
        drop(listener);
        let Some(stream) = ws_stream else {
            return;
        };
        let _ = stream.set_nodelay(true);

        let (mut reader, mut writer) = stream.into_split();
        let shared_mouse = shared.clone();

        // Direct binary mouse-move reader (<0.1ms, bypasses Tauri invoke IPC completely!)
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
                    break;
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
                if opcode == 0x02 && len >= 1 {
                    if payload[0] == 0x01 && len >= 6 {
                        let x = u16::from_le_bytes([payload[2], payload[3]]);
                        let y = u16::from_le_bytes([payload[4], payload[5]]);
                        let ptr = shared_mouse.raw_ptr();
                        if !ptr.is_null() {
                            unsafe { issh_frdp_send_mouse(ptr, PTR_FLAGS_MOVE, x, y) };
                        }
                    } else if payload[0] == 0x02 {
                        // Frame ACK from WebView: unlock next coalesced frame immediately!
                        shared_mouse.frame_in_flight.store(false, Ordering::Release);
                        shared_mouse.frame_notify.notify_one();
                    } else if payload[0] == 0x03 && len >= 10 {
                        // Direct binary RDPEI multi-touch packet (<0.1ms)
                        let kind = c_int::from(payload[1]);
                        let contact_id = i32::from_le_bytes([payload[2], payload[3], payload[4], payload[5]]);
                        let x = i32::from(u16::from_le_bytes([payload[6], payload[7]]));
                        let y = i32::from(u16::from_le_bytes([payload[8], payload[9]]));
                        let ptr = shared_mouse.raw_ptr();
                        if !ptr.is_null() {
                            unsafe { issh_frdp_send_touch(ptr, kind, contact_id, x, y) };
                        }
                    }
                }
            }
        });

        connected_task.store(true, Ordering::Release);
        let mut hdr = [0u8; 10];
        while let Some(payload) = rx.recv().await {
            let len = payload.len();
            let hdr_len = if len < 126 {
                hdr[0] = 0x82;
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
        let _ = writer.write_all(&[0x88, 0x00]).await;
    });

    Some((port, token, tx, connected))
}

// ============================================================================
// C -> Rust Callbacks
// ============================================================================

extern "C" fn cb_on_connected(user_data: *mut c_void, w: u32, h: u32) {
    let shared = unsafe { &*(user_data as *const SessionShared) };
    if let Ok(mut dims) = shared.connected_dims.lock() {
        *dims = (w as u16, h as u16);
    }
}

extern "C" fn cb_on_frame(
    user_data: *mut c_void,
    x: u32,
    y: u32,
    w: u32,
    h: u32,
    desktop_w: u32,
    desktop_h: u32,
    rgba_data: *const u8,
    stride: u32,
) {
    if rgba_data.is_null() || w == 0 || h == 0 || desktop_w == 0 || desktop_h == 0 {
        return;
    }
    let shared = unsafe { &*(user_data as *const SessionShared) };
    let dw = desktop_w as u16;
    let dh = desktop_h as u16;
    let rx = (x as u16).min(dw.saturating_sub(1));
    let ry = (y as u16).min(dh.saturating_sub(1));
    let rw = (w as u16).min(dw.saturating_sub(rx));
    let rh = (h as u16).min(dh.saturating_sub(ry));
    if rw == 0 || rh == 0 {
        return;
    }

    let Ok(mut fb) = shared.fb.lock() else {
        return;
    };
    let expected_len = usize::from(dw) * usize::from(dh) * 4;
    if fb.width != dw || fb.height != dh || fb.rgba.len() != expected_len {
        fb.width = dw;
        fb.height = dh;
        fb.rgba.resize(expected_len, 0);
        fb.dirty.rects.clear();
        // Copy entire framebuffer on resize so nothing is stale
        let dst_stride = usize::from(dw) * 4;
        let src_stride = stride as usize;
        for row in 0..usize::from(dh) {
            let src_slice = unsafe {
                std::slice::from_raw_parts(rgba_data.add(row * src_stride), dst_stride)
            };
            let dst_off = row * dst_stride;
            fb.rgba[dst_off..dst_off + dst_stride].copy_from_slice(src_slice);
        }
        fb.dirty.push(DirtyRect {
            left: 0,
            top: 0,
            right: dw.saturating_sub(1),
            bottom: dh.saturating_sub(1),
        });
        drop(fb);
        let _ = shared.app.emit(
            "rdp-resize",
            RdpResizePayload {
                session_id: shared.session_id.clone(),
                width: dw,
                height: dh,
            },
        );
        shared.frame_notify.notify_one();
        return;
    }

    let dst_stride = usize::from(dw) * 4;
    let src_stride = stride as usize;
    let row_bytes = usize::from(rw) * 4;
    for row in 0..usize::from(rh) {
        let src_off = (usize::from(ry) + row) * src_stride + usize::from(rx) * 4;
        let dst_off = (usize::from(ry) + row) * dst_stride + usize::from(rx) * 4;
        let src_slice = unsafe { std::slice::from_raw_parts(rgba_data.add(src_off), row_bytes) };
        fb.rgba[dst_off..dst_off + row_bytes].copy_from_slice(src_slice);
    }
    fb.dirty.push(DirtyRect {
        left: rx,
        top: ry,
        right: rx.saturating_add(rw).saturating_sub(1),
        bottom: ry.saturating_add(rh).saturating_sub(1),
    });
    drop(fb);
    shared.frame_notify.notify_one();
}

extern "C" fn cb_on_transport(user_data: *mut c_void, is_udp: c_int) {
    let shared = unsafe { &*(user_data as *const SessionShared) };
    let _ = shared.app.emit(
        "rdp-transport",
        RdpTransportPayload {
            session_id: shared.session_id.clone(),
            protocol: if is_udp != 0 {
                "UDP".to_string()
            } else {
                "TCP".to_string()
            },
        },
    );
}

extern "C" fn cb_on_cursor(
    user_data: *mut c_void,
    kind: c_int,
    width: u32,
    height: u32,
    hot_x: u32,
    hot_y: u32,
    rgba: *const u8,
    rgba_len: u32,
) {
    let shared = unsafe { &*(user_data as *const SessionShared) };
    let payload = if kind == 2 && !rgba.is_null() && rgba_len > 0 && width > 0 && height > 0 {
        let slice = unsafe { std::slice::from_raw_parts(rgba, rgba_len as usize) };
        RdpCursorPayload {
            session_id: shared.session_id.clone(),
            kind: "custom".to_string(),
            width: width as u16,
            height: height as u16,
            hot_x: hot_x as u16,
            hot_y: hot_y as u16,
            rgba_b64: Some(base64::engine::general_purpose::STANDARD.encode(slice)),
        }
    } else if kind == 1 {
        RdpCursorPayload {
            session_id: shared.session_id.clone(),
            kind: "hidden".to_string(),
            width: 0,
            height: 0,
            hot_x: 0,
            hot_y: 0,
            rgba_b64: None,
        }
    } else {
        RdpCursorPayload {
            session_id: shared.session_id.clone(),
            kind: "default".to_string(),
            width: 0,
            height: 0,
            hot_x: 0,
            hot_y: 0,
            rgba_b64: None,
        }
    };
    let _ = shared.app.emit("rdp-cursor", payload);
}

extern "C" fn cb_on_resize(user_data: *mut c_void, w: u32, h: u32) {
    let shared = unsafe { &*(user_data as *const SessionShared) };
    if let Ok(mut dims) = shared.connected_dims.lock() {
        *dims = (w as u16, h as u16);
    }
    let _ = shared.app.emit(
        "rdp-resize",
        RdpResizePayload {
            session_id: shared.session_id.clone(),
            width: w as u16,
            height: h as u16,
        },
    );
}

extern "C" fn cb_on_verify_cert(
    user_data: *mut c_void,
    host: *const c_char,
    port: u16,
    _common_name: *const c_char,
    subject: *const c_char,
    issuer: *const c_char,
    fingerprint: *const c_char,
) -> c_int {
    let shared = unsafe { &*(user_data as *const SessionShared) };
    let to_str = |p: *const c_char| -> String {
        if p.is_null() {
            String::new()
        } else {
            unsafe { CStr::from_ptr(p).to_string_lossy().into_owned() }
        }
    };

    let req_id = Uuid::new_v4().to_string();
    let (tx, rx) = oneshot::channel::<String>();
    let waiters = shared.cert_waiters.clone();
    let req_id_clone = req_id.clone();

    let decision = tauri::async_runtime::block_on(async move {
        waiters.lock().await.insert(req_id_clone.clone(), tx);
        let _ = shared.app.emit(
            "rdp-cert-verify",
            RdpCertVerifyPayload {
                request_id: req_id_clone.clone(),
                host: to_str(host),
                port,
                subject: to_str(subject),
                issuer: to_str(issuer),
                fingerprint: to_str(fingerprint),
            },
        );
        match tokio::time::timeout(Duration::from_secs(60), rx).await {
            Ok(Ok(d)) => d,
            _ => {
                waiters.lock().await.remove(&req_id_clone);
                "reject".to_string()
            }
        }
    });

    match decision.as_str() {
        "save" => 1,
        "once" => 2,
        _ => 0,
    }
}

extern "C" fn cb_on_disconnected(user_data: *mut c_void, is_error: c_int, msg: *const c_char) {
    let shared = unsafe { &*(user_data as *const SessionShared) };
    let error = if is_error != 0 && !msg.is_null() {
        Some(unsafe { CStr::from_ptr(msg).to_string_lossy().into_owned() })
    } else {
        None
    };
    let _ = shared.app.emit(
        "rdp-status",
        RdpStatusPayload {
            session_id: shared.session_id.clone(),
            status: if is_error != 0 {
                "error".to_string()
            } else {
                "disconnected".to_string()
            },
            error,
        },
    );
}

extern "C" fn cb_on_clip_remote_formats(
    user_data: *mut c_void,
    has_text: c_int,
    text_fmt_id: u32,
    has_files: c_int,
    files_fmt_id: u32,
) {
    let shared = unsafe { &*(user_data as *const SessionShared) };
    let ptr = shared.raw_ptr();
    if ptr.is_null() {
        return;
    }
    if let Ok(mut clip) = shared.clip.lock() {
        if has_files != 0 && files_fmt_id != 0 {
            clip.pending_format = PendingRemoteFormat::FileList;
            unsafe { issh_frdp_clip_request_format_data(ptr, files_fmt_id) };
        } else if has_text != 0 {
            clip.pending_format = PendingRemoteFormat::Text;
            unsafe { issh_frdp_clip_request_format_data(ptr, text_fmt_id) };
        }
    }
}

extern "C" fn cb_on_clip_format_data_response(
    user_data: *mut c_void,
    ok: c_int,
    data: *const u8,
    len: u32,
) {
    let shared = unsafe { &*(user_data as *const SessionShared) };
    if ok == 0 || data.is_null() || len == 0 {
        return;
    }
    let slice = unsafe { std::slice::from_raw_parts(data, len as usize) };
    let Ok(mut clip) = shared.clip.lock() else {
        return;
    };
    let kind = clip.pending_format;
    clip.pending_format = PendingRemoteFormat::None;

    match kind {
        PendingRemoteFormat::Text => {
            let text = decode_utf16le_nul(slice);
            if !text.is_empty() {
                #[cfg(not(mobile))]
                if let Ok(mut cb) = arboard::Clipboard::new() {
                    let _ = cb.set_text(text.clone());
                }
                let _ = shared.app.emit(
                    "rdp-clipboard",
                    RdpClipboardPayload {
                        session_id: shared.session_id.clone(),
                        text,
                    },
                );
            }
        }
        PendingRemoteFormat::FileList => {
            let items = parse_file_group_descriptor_w(slice);
            if items.is_empty() {
                return;
            }
            let total_bytes: u64 = items.iter().map(|i| i.size).sum();
            let triggered = clip.download_triggered_by_button;
            clip.download_triggered_by_button = false;
            clip.active_download = Some(ActiveDownload {
                items,
                current_idx: 0,
                current_offset: 0,
                total_bytes,
                transferred_bytes: 0,
                saved_paths: Vec::new(),
                triggered_by_button: triggered,
            });
            advance_download_locked(shared, &mut clip);
        }
        PendingRemoteFormat::None => {}
    }
}

extern "C" fn cb_on_clip_format_data_request(user_data: *mut c_void, format_id: u32) {
    let shared = unsafe { &*(user_data as *const SessionShared) };
    let ptr = shared.raw_ptr();
    if ptr.is_null() {
        return;
    }
    let Ok(clip) = shared.clip.lock() else {
        unsafe { issh_frdp_clip_send_format_data_response(ptr, 0, std::ptr::null(), 0) };
        return;
    };

    if format_id == CF_UNICODETEXT {
        let bytes = encode_utf16le_nul(&clip.local_text);
        unsafe {
            issh_frdp_clip_send_format_data_response(ptr, 1, bytes.as_ptr(), bytes.len() as u32);
        }
    } else if !clip.upload_entries.is_empty() {
        let bytes = build_file_group_descriptor_w(&clip.upload_entries);
        unsafe {
            issh_frdp_clip_send_format_data_response(ptr, 1, bytes.as_ptr(), bytes.len() as u32);
        }
    } else {
        unsafe { issh_frdp_clip_send_format_data_response(ptr, 0, std::ptr::null(), 0) };
    }
}

extern "C" fn cb_on_clip_file_contents_request(
    user_data: *mut c_void,
    stream_id: u32,
    list_index: u32,
    flags: u32,
    offset: u64,
    requested_len: u32,
) {
    let shared = unsafe { &*(user_data as *const SessionShared) };
    let ptr = shared.raw_ptr();
    if ptr.is_null() {
        return;
    }
    let entry_opt = shared
        .clip
        .lock()
        .ok()
        .and_then(|c| c.upload_entries.get(list_index as usize).cloned());

    let Some(entry) = entry_opt else {
        unsafe {
            issh_frdp_clip_send_file_contents_response(ptr, stream_id, 0, std::ptr::null(), 0);
        }
        return;
    };

    if (flags & FILECONTENTS_SIZE) != 0 {
        let size_bytes = entry.size.to_le_bytes();
        unsafe {
            issh_frdp_clip_send_file_contents_response(
                ptr,
                stream_id,
                1,
                size_bytes.as_ptr(),
                size_bytes.len() as u32,
            );
        }
        return;
    }

    if (flags & FILECONTENTS_RANGE) != 0 {
        let want = requested_len as usize;
        let data_res: Result<Vec<u8>, String> = match &entry.source {
            UploadSource::Memory(bytes) => {
                let start = (offset as usize).min(bytes.len());
                let end = start.saturating_add(want).min(bytes.len());
                Ok(bytes[start..end].to_vec())
            }
            UploadSource::Disk(path) => File::open(path)
                .and_then(|mut f| {
                    f.seek(SeekFrom::Start(offset))?;
                    let mut buf = vec![0u8; want];
                    let n = f.read(&mut buf)?;
                    buf.truncate(n);
                    Ok(buf)
                })
                .map_err(|e| e.to_string()),
            UploadSource::Directory => Ok(Vec::new()),
        };

        match data_res {
            Ok(chunk) => {
                let transferred = (offset + chunk.len() as u64).min(entry.size);
                let done = transferred >= entry.size;
                unsafe {
                    issh_frdp_clip_send_file_contents_response(
                        ptr,
                        stream_id,
                        1,
                        chunk.as_ptr(),
                        chunk.len() as u32,
                    );
                }
                let _ = shared.app.emit(
                    "rdp-file-progress",
                    RdpFileProgressPayload {
                        session_id: shared.session_id.clone(),
                        file_name: entry.relative_name.clone(),
                        transferred,
                        total: entry.size,
                        done,
                    },
                );
            }
            Err(_) => unsafe {
                issh_frdp_clip_send_file_contents_response(ptr, stream_id, 0, std::ptr::null(), 0);
            },
        }
        return;
    }

    unsafe { issh_frdp_clip_send_file_contents_response(ptr, stream_id, 0, std::ptr::null(), 0) };
}

extern "C" fn cb_on_clip_file_contents_response(
    user_data: *mut c_void,
    _stream_id: u32,
    ok: c_int,
    data: *const u8,
    len: u32,
) {
    let shared = unsafe { &*(user_data as *const SessionShared) };
    let Ok(mut clip) = shared.clip.lock() else {
        return;
    };
    let dl_dir = clip.download_dir.clone();
    if let Some(dl) = clip.active_download.as_mut() {
        if dl.current_idx < dl.items.len() {
            let item = &dl.items[dl.current_idx];
            if ok != 0 && !data.is_null() && len > 0 {
                let target = dl_dir.join(&item.rel_path);
                let slice = unsafe { std::slice::from_raw_parts(data, len as usize) };
                if let Ok(mut f) = OpenOptions::new().create(true).write(true).open(&target) {
                    let _ = f.seek(SeekFrom::Start(dl.current_offset));
                    let _ = f.write_all(slice);
                }
                dl.current_offset += len as u64;
                dl.transferred_bytes += len as u64;
                let _ = shared.app.emit(
                    "rdp-file-progress",
                    RdpFileProgressPayload {
                        session_id: shared.session_id.clone(),
                        file_name: item.rel_path.clone(),
                        transferred: dl.transferred_bytes,
                        total: dl.total_bytes.max(1),
                        done: false,
                    },
                );
                if dl.current_offset >= item.size {
                    dl.saved_paths.push(target.display().to_string());
                    dl.current_idx += 1;
                    dl.current_offset = 0;
                }
            } else {
                // Skip failed item and move to next
                dl.current_idx += 1;
                dl.current_offset = 0;
            }
        }
    }
    advance_download_locked(shared, &mut clip);
}

fn send_combo_raw(ptr: *mut IsshFrdpSession, combo: &str) {
    let tap = |sc: u16, ext: bool, down: bool| unsafe {
        issh_frdp_send_key(ptr, sc, if ext { 1 } else { 0 }, if down { 1 } else { 0 });
    };
    match combo {
        "ctrl_alt_del" => {
            tap(0x1D, false, true);
            tap(0x38, false, true);
            tap(0x53, true, true);
            tap(0x53, true, false);
            tap(0x38, false, false);
            tap(0x1D, false, false);
        }
        "win" => {
            tap(0x5B, true, true);
            tap(0x5B, true, false);
        }
        "win_d" => {
            tap(0x5B, true, true);
            tap(0x20, false, true);
            tap(0x20, false, false);
            tap(0x5B, true, false);
        }
        "win_r" => {
            tap(0x5B, true, true);
            tap(0x13, false, true);
            tap(0x13, false, false);
            tap(0x5B, true, false);
        }
        "alt_tab" => {
            tap(0x38, false, true);
            tap(0x0F, false, true);
            tap(0x0F, false, false);
            tap(0x38, false, false);
        }
        "alt_f4" => {
            tap(0x38, false, true);
            tap(0x3E, false, true);
            tap(0x3E, false, false);
            tap(0x38, false, false);
        }
        "ctrl_c" => {
            tap(0x1D, false, true);
            tap(0x2E, false, true);
            tap(0x2E, false, false);
            tap(0x1D, false, false);
        }
        "ctrl_v" => {
            tap(0x1D, false, true);
            tap(0x2F, false, true);
            tap(0x2F, false, false);
            tap(0x1D, false, false);
        }
        _ => {}
    }
}

// ============================================================================
// Tauri Commands (100% API compatible with ironrdp backend)
// ============================================================================

fn ensure_freerdp_home_env(app: Option<&AppHandle>) {
    let has_home = std::env::var("HOME")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false)
        || std::env::var("USERPROFILE")
            .map(|v| !v.trim().is_empty())
            .unwrap_or(false);
    if has_home {
        return;
    }
    let dir = app
        .and_then(|a| a.path().app_data_dir().ok().or_else(|| a.path().app_cache_dir().ok()))
        .unwrap_or_else(|| std::env::temp_dir().join("issh-freerdp"));
    let _ = std::fs::create_dir_all(&dir);
    let _ = std::fs::create_dir_all(dir.join(".config").join("freerdp"));
    std::env::set_var("HOME", &dir);
    std::env::set_var("XDG_CONFIG_HOME", dir.join(".config"));
    std::env::set_var("XDG_DATA_HOME", &dir);
}

#[tauri::command]
pub async fn rdp_test_connection(app: AppHandle, params: RdpConnectParams) -> Result<(), String> {
    ensure_freerdp_home_env(Some(&app));
    let host = crate::net_utils::sanitize_host(&params.host);
    let port = if params.port == 0 { 3389 } else { params.port };
    let (user, domain) = split_user_domain(&params.username, params.domain.as_deref());
    let password = params.password.clone();

    tokio::task::spawn_blocking(move || {
        #[cfg(target_os = "android")]
        let is_lan_host = crate::net_utils::is_private_lan_host(&host);
        let c_host = CString::new(host).map_err(|_| "主机名包含非法字符".to_string())?;
        let c_user = CString::new(user).map_err(|_| "用户名包含非法字符".to_string())?;
        let c_pass = CString::new(password).map_err(|_| "密码包含非法字符".to_string())?;
        let c_dom = CString::new(domain).map_err(|_| "域名包含非法字符".to_string())?;

        let cfg = IsshFrdpConnectConfig {
            host: c_host.as_ptr(),
            port,
            username: c_user.as_ptr(),
            password: c_pass.as_ptr(),
            domain: c_dom.as_ptr(),
            width: 800,
            height: 600,
            scale_factor: 100,
            color_depth: 32,
            audio_mode: 2,
            clipboard: 0,
            enable_h264: 0,
            enable_udp: 0,
            tls_only: if params.tls_only.unwrap_or(false) { 1 } else { 0 },
            standard_security: if params.standard_security.unwrap_or(false) { 1 } else { 0 },
            wallpaper: 0,
            font_smoothing: 0,
            composition: 0,
            full_window_drag: 0,
            menu_animations: 0,
            theming: 0,
            cursor_shadow: 0,
            test_only: 1,
        };
        let cbs = IsshFrdpCallbacks {
            user_data: std::ptr::null_mut(),
            on_connected: None,
            on_frame: None,
            on_resize: None,
            on_transport: None,
            on_cursor: None,
            on_verify_cert: None,
            on_disconnected: None,
            on_clip_remote_formats: None,
            on_clip_format_data_response: None,
            on_clip_format_data_request: None,
            on_clip_file_contents_request: None,
            on_clip_file_contents_response: None,
        };
        let mut err_buf = [0 as c_char; 512];
        #[cfg(target_os = "android")]
        let ptr: *mut IsshFrdpSession = {
            let mut p: *mut IsshFrdpSession = std::ptr::null_mut();
            if is_lan_host {
                for h in crate::net_utils::get_android_lan_network_handles() {
                    let _ = crate::net_utils::set_android_process_network(h);
                    p = unsafe { issh_frdp_connect(&cfg, &cbs, err_buf.as_mut_ptr(), err_buf.len()) };
                    if !p.is_null() {
                        break;
                    }
                }
            }
            if p.is_null() {
                let _ = crate::net_utils::set_android_process_network(0);
                p = unsafe { issh_frdp_connect(&cfg, &cbs, err_buf.as_mut_ptr(), err_buf.len()) };
            }
            let _ = crate::net_utils::set_android_process_network(0);
            p
        };
        #[cfg(not(target_os = "android"))]
        let ptr = unsafe { issh_frdp_connect(&cfg, &cbs, err_buf.as_mut_ptr(), err_buf.len()) };
        if ptr.is_null() {
            let msg = unsafe { CStr::from_ptr(err_buf.as_ptr()).to_string_lossy().into_owned() };
            return Err(msg);
        }
        unsafe {
            issh_frdp_disconnect(ptr);
            issh_frdp_destroy(ptr);
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn rdp_connect(
    app: AppHandle,
    window: tauri::WebviewWindow,
    state: State<'_, RdpManager>,
    params: RdpConnectParams,
    on_frame: Channel<InvokeResponseBody>,
    _on_audio: Channel<InvokeResponseBody>,
) -> Result<RdpConnectResult, String> {
    ensure_freerdp_home_env(Some(&app));
    let session_id = Uuid::new_v4().to_string();
    let host = crate::net_utils::sanitize_host(&params.host);
    let port = if params.port == 0 { 3389 } else { params.port };
    let (user, domain) = split_user_domain(&params.username, params.domain.as_deref());
    let password = params.password.clone();

    let dl_dir = params
        .download_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(default_download_dir);
    let _ = std::fs::create_dir_all(&dl_dir);

    let ws_connected = Arc::new(AtomicBool::new(false));
    let hwnd = window_hwnd(&window);
    let shared = Arc::new(SessionShared {
        session_id: session_id.clone(),
        app: app.clone(),
        hwnd,
        fb: StdMutex::new(ShadowFramebuffer::default()),
        frame_notify: tokio::sync::Notify::new(),
        frame_in_flight: AtomicBool::new(false),
        last_frame_sent_ms: AtomicU64::new(0),
        ws_tx: StdMutex::new(None),
        ws_connected: ws_connected.clone(),
        stopped: AtomicBool::new(false),
        active: AtomicBool::new(params.active.unwrap_or(true)),
        target_fps: AtomicU32::new(u32::from(params.target_fps.unwrap_or(60).clamp(15, 120))),
        connected_dims: StdMutex::new((params.width.max(480), params.height.max(480))),
        raw_session: StdMutex::new(0),
        clip: StdMutex::new(ClipState {
            local_text: String::new(),
            upload_entries: Vec::new(),
            pending_format: PendingRemoteFormat::None,
            download_dir: dl_dir,
            active_download: None,
            download_triggered_by_button: false,
            next_stream_id: 1,
        }),
        cert_waiters: state.cert_waiters.clone(),
    });

    let audio_mode = match params.audio_playback.as_deref() {
        Some("remote") => 1u32,
        Some("none") => 2u32,
        _ => 0u32,
    };

    let shared_connect = shared.clone();
    let raw_addr = tokio::task::spawn_blocking(move || -> Result<usize, String> {
        #[cfg(target_os = "android")]
        let is_lan_host = crate::net_utils::is_private_lan_host(&host);
        let c_host = CString::new(host).map_err(|_| "主机名包含非法字符".to_string())?;
        let c_user = CString::new(user).map_err(|_| "用户名包含非法字符".to_string())?;
        let c_pass = CString::new(password).map_err(|_| "密码包含非法字符".to_string())?;
        let c_dom = CString::new(domain).map_err(|_| "域名包含非法字符".to_string())?;

        let cfg = IsshFrdpConnectConfig {
            host: c_host.as_ptr(),
            port,
            username: c_user.as_ptr(),
            password: c_pass.as_ptr(),
            domain: c_dom.as_ptr(),
            width: u32::from(params.width),
            height: u32::from(params.height),
            scale_factor: params.scale_factor.unwrap_or(100),
            color_depth: u32::from(params.color_depth.unwrap_or(32)),
            audio_mode,
            clipboard: if params.clipboard.unwrap_or(true) { 1 } else { 0 },
            enable_h264: if params.enable_h264.unwrap_or(true) { 1 } else { 0 },
            enable_udp: 1,
            tls_only: if params.tls_only.unwrap_or(false) { 1 } else { 0 },
            standard_security: if params.standard_security.unwrap_or(false) { 1 } else { 0 },
            wallpaper: if params.wallpaper.unwrap_or(true) { 1 } else { 0 },
            font_smoothing: if params.font_smoothing.unwrap_or(true) { 1 } else { 0 },
            composition: if params.composition.unwrap_or(false) { 1 } else { 0 },
            full_window_drag: if params.full_window_drag.unwrap_or(false) { 1 } else { 0 },
            menu_animations: if params.menu_animations.unwrap_or(false) { 1 } else { 0 },
            theming: if params.theming.unwrap_or(true) { 1 } else { 0 },
            cursor_shadow: if params.cursor_shadow.unwrap_or(true) { 1 } else { 0 },
            test_only: 0,
        };

        let user_data = Arc::as_ptr(&shared_connect) as *mut c_void;
        let cbs = IsshFrdpCallbacks {
            user_data,
            on_connected: Some(cb_on_connected),
            on_frame: Some(cb_on_frame),
            on_resize: Some(cb_on_resize),
            on_transport: Some(cb_on_transport),
            on_cursor: Some(cb_on_cursor),
            on_verify_cert: Some(cb_on_verify_cert),
            on_disconnected: Some(cb_on_disconnected),
            on_clip_remote_formats: Some(cb_on_clip_remote_formats),
            on_clip_format_data_response: Some(cb_on_clip_format_data_response),
            on_clip_format_data_request: Some(cb_on_clip_format_data_request),
            on_clip_file_contents_request: Some(cb_on_clip_file_contents_request),
            on_clip_file_contents_response: Some(cb_on_clip_file_contents_response),
        };

        let mut err_buf = [0 as c_char; 512];
        #[cfg(target_os = "android")]
        let ptr: *mut IsshFrdpSession = {
            let mut p: *mut IsshFrdpSession = std::ptr::null_mut();
            if is_lan_host {
                for h in crate::net_utils::get_android_lan_network_handles() {
                    let _ = crate::net_utils::set_android_process_network(h);
                    p = unsafe { issh_frdp_connect(&cfg, &cbs, err_buf.as_mut_ptr(), err_buf.len()) };
                    if !p.is_null() {
                        break;
                    }
                }
            }
            if p.is_null() {
                let _ = crate::net_utils::set_android_process_network(0);
                p = unsafe { issh_frdp_connect(&cfg, &cbs, err_buf.as_mut_ptr(), err_buf.len()) };
            }
            p
        };
        #[cfg(not(target_os = "android"))]
        let ptr = unsafe { issh_frdp_connect(&cfg, &cbs, err_buf.as_mut_ptr(), err_buf.len()) };
        if ptr.is_null() {
            let msg = unsafe { CStr::from_ptr(err_buf.as_ptr()).to_string_lossy().into_owned() };
            #[cfg(target_os = "android")]
            let msg = format!(
                "{msg} (Wi-Fi/LAN网卡数: {})",
                crate::net_utils::get_android_lan_network_handles().len()
            );
            return Err(msg);
        }
        Ok(ptr as usize)
    })
    .await
    .map_err(|e| e.to_string())??;

    *shared.raw_session.lock().unwrap() = raw_addr;
    let (width, height) = *shared.connected_dims.lock().unwrap();

    // Start zero-copy bidirectional loopback binary WebSocket for >2 GB/s frames + <0.1ms mouse
    let (frame_ws_port, frame_ws_token) =
        if let Some((p, tok, tx, conn_flag)) = spawn_freerdp_frame_ws(shared.clone()).await {
            if let Ok(mut guard) = shared.ws_tx.lock() {
                *guard = Some(tx);
            }
            let ws_flag_mirror = shared.ws_connected.clone();
            tokio::spawn(async move {
                loop {
                    if conn_flag.load(Ordering::Acquire) {
                        ws_flag_mirror.store(true, Ordering::Release);
                    } else if ws_flag_mirror.load(Ordering::Acquire) {
                        ws_flag_mirror.store(false, Ordering::Release);
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            });
            (Some(p), Some(tok))
        } else {
            (None, None)
        };

    state.sessions.write().await.insert(
        session_id.clone(),
        SessionEntry {
            window_label: window.label().to_string(),
            shared: shared.clone(),
        },
    );

    // Register Windows low-level keyboard hook for standalone RDP windows so Win/Alt+Tab/etc. go to remote PC
    if window.label().starts_with("rdp-") && hwnd != 0 {
        let shared_kbd = shared.clone();
        crate::rdp_kbd_hook::register_window_hook(
            hwnd,
            Arc::new(move |scancode, extended, pressed| {
                let ptr = shared_kbd.raw_ptr();
                if !ptr.is_null() {
                    unsafe {
                        issh_frdp_send_key(
                            ptr,
                            u16::from(scancode),
                            if extended { 1 } else { 0 },
                            if pressed { 1 } else { 0 },
                        );
                    }
                }
            }),
        );
    }

    // Event-driven lossless frame pacer: wakes up immediately on new dirty rects (<1ms latency)
    // and coalesces rapid bursts while never dropping a single pixel on backpressure.
    let shared_pacer = shared.clone();
    tokio::spawn(async move {
        while !shared_pacer.stopped.load(Ordering::Relaxed) {
            let _ = tokio::time::timeout(
                Duration::from_millis(50),
                shared_pacer.frame_notify.notified(),
            )
            .await;
            if shared_pacer.stopped.load(Ordering::Relaxed) {
                break;
            }
            if !shared_pacer.active.load(Ordering::Relaxed) {
                continue;
            }
            let use_ws = shared_pacer.ws_connected.load(Ordering::Acquire);
            if use_ws {
                let tx_opt = shared_pacer.ws_tx.lock().ok().and_then(|g| g.clone());
                if let Some(tx) = tx_opt {
                    let now_ms = SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .map(|d| d.as_millis() as u64)
                        .unwrap_or(0);
                    // Zero-bufferbloat Frame ACK flow control:
                    // Wait for WebView to finish rendering the previous frame (max 150ms watchdog)
                    // while all incoming FreeRDP dirty rects coalesce into the single latest frame!
                    if shared_pacer.frame_in_flight.load(Ordering::Acquire) {
                        let sent_ms = shared_pacer.last_frame_sent_ms.load(Ordering::Relaxed);
                        if now_ms.saturating_sub(sent_ms) < 150 {
                            continue;
                        }
                        shared_pacer.frame_in_flight.store(false, Ordering::Release);
                    }
                    if tx.capacity() == 0 {
                        tokio::time::sleep(Duration::from_millis(8)).await;
                        shared_pacer.frame_notify.notify_one();
                        continue;
                    }
                    let packet_opt = {
                        let Ok(mut fb) = shared_pacer.fb.lock() else {
                            continue;
                        };
                        if fb.width == 0 || fb.height == 0 || fb.dirty.is_empty() {
                            None
                        } else {
                            let img_w = fb.width;
                            let img_h = fb.height;
                            let rects = fb.dirty.take_for_flush(img_w, img_h);
                            let stride = usize::from(img_w) * 4;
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
                                        valid.push((d.left, d.top, rw, rh));
                                        total_bytes += 8 + usize::from(rw) * usize::from(rh) * 4;
                                    }
                                }
                            }
                            if valid.is_empty() {
                                None
                            } else {
                                let mut packet = Vec::with_capacity(total_bytes);
                                packet.extend_from_slice(b"RDPF");
                                packet.extend_from_slice(&(valid.len() as u16).to_le_bytes());
                                packet.extend_from_slice(&img_w.to_le_bytes());
                                packet.extend_from_slice(&img_h.to_le_bytes());
                                for (rx, ry, rw, rh) in valid {
                                    packet.extend_from_slice(&rx.to_le_bytes());
                                    packet.extend_from_slice(&ry.to_le_bytes());
                                    packet.extend_from_slice(&rw.to_le_bytes());
                                    packet.extend_from_slice(&rh.to_le_bytes());
                                    let row_bytes = usize::from(rw) * 4;
                                    if rx == 0 && rw == img_w {
                                        let start = usize::from(ry) * stride;
                                        let end = start + row_bytes * usize::from(rh);
                                        if end <= fb.rgba.len() {
                                            packet.extend_from_slice(&fb.rgba[start..end]);
                                        }
                                    } else {
                                        for row in 0..usize::from(rh) {
                                            let start = (usize::from(ry) + row) * stride + usize::from(rx) * 4;
                                            let end = start + row_bytes;
                                            if end <= fb.rgba.len() {
                                                packet.extend_from_slice(&fb.rgba[start..end]);
                                            }
                                        }
                                    }
                                }
                                Some(packet)
                            }
                        }
                    };
                    if let Some(packet) = packet_opt {
                        let now_ms = SystemTime::now()
                            .duration_since(UNIX_EPOCH)
                            .map(|d| d.as_millis() as u64)
                            .unwrap_or(0);
                        shared_pacer.last_frame_sent_ms.store(now_ms, Ordering::Relaxed);
                        shared_pacer.frame_in_flight.store(true, Ordering::Release);
                        if tx.try_send(packet).is_err() {
                            shared_pacer.frame_in_flight.store(false, Ordering::Release);
                            if let Ok(mut fb) = shared_pacer.fb.lock() {
                                let w = fb.width;
                                let h = fb.height;
                                if w > 0 && h > 0 {
                                    fb.dirty.push(DirtyRect {
                                        left: 0,
                                        top: 0,
                                        right: w.saturating_sub(1),
                                        bottom: h.saturating_sub(1),
                                    });
                                }
                            }
                        }
                    }
                    continue;
                }
            }

            // Fallback before WS connects: Tauri Channel
            let fallback_packets = {
                let Ok(mut fb) = shared_pacer.fb.lock() else {
                    continue;
                };
                if fb.width == 0 || fb.height == 0 || fb.dirty.is_empty() {
                    Vec::new()
                } else {
                    let img_w = fb.width;
                    let img_h = fb.height;
                    let rects = fb.dirty.take_for_flush(img_w, img_h);
                    let stride = usize::from(img_w) * 4;
                    let mut out = Vec::with_capacity(rects.len());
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
                                let row_bytes = usize::from(rw) * 4;
                                let mut pkt = Vec::with_capacity(8 + row_bytes * usize::from(rh));
                                pkt.extend_from_slice(&d.left.to_le_bytes());
                                pkt.extend_from_slice(&d.top.to_le_bytes());
                                pkt.extend_from_slice(&rw.to_le_bytes());
                                pkt.extend_from_slice(&rh.to_le_bytes());
                                for row in 0..usize::from(rh) {
                                    let start = (usize::from(d.top) + row) * stride + usize::from(d.left) * 4;
                                    let end = start + row_bytes;
                                    if end <= fb.rgba.len() {
                                        pkt.extend_from_slice(&fb.rgba[start..end]);
                                    }
                                }
                                out.push(pkt);
                            }
                        }
                    }
                    out
                }
            };
            for pkt in fallback_packets {
                let _ = on_frame.send(InvokeResponseBody::Raw(pkt));
            }
        }
    });

    // Dedicated OS thread running the FreeRDP event loop (handles TCP + UDP 3389 + all virtual channels)
    let shared_loop = shared.clone();
    std::thread::Builder::new()
        .name(format!("freerdp-{}", &session_id[..8]))
        .spawn(move || {
            let ptr = raw_addr as *mut IsshFrdpSession;
            unsafe {
                issh_frdp_run_loop(ptr);
                #[cfg(target_os = "android")]
                {
                    let _ = crate::net_utils::set_android_process_network(0);
                }
                crate::rdp_kbd_hook::unregister_window_hook(shared_loop.hwnd);
                shared_loop.stopped.store(true, Ordering::Relaxed);
                shared_loop.frame_notify.notify_one();
                *shared_loop.raw_session.lock().unwrap() = 0;
                if let Ok(mut guard) = shared_loop.ws_tx.lock() {
                    *guard = None;
                }
                issh_frdp_destroy(ptr);
            }
        })
        .map_err(|e| format!("启动 FreeRDP 事件线程失败: {e}"))?;

    Ok(RdpConnectResult {
        session_id,
        width,
        height,
        frame_ws_port,
        frame_ws_token,
        transport: Some("UDP".to_string()),
    })
}

#[tauri::command]
pub async fn rdp_respond_cert_verify(
    state: State<'_, RdpManager>,
    request_id: String,
    decision: String,
) -> Result<(), String> {
    if let Some(tx) = state.cert_waiters.lock().await.remove(&request_id) {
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
    if let Some(entry) = state.sessions.read().await.get(&session_id) {
        entry.shared.active.store(active, Ordering::Relaxed);
    }
    Ok(())
}

#[tauri::command]
pub async fn rdp_set_target_fps(
    state: State<'_, RdpManager>,
    session_id: String,
    fps: u16,
) -> Result<(), String> {
    if let Some(entry) = state.sessions.read().await.get(&session_id) {
        entry
            .shared
            .target_fps
            .store(u32::from(fps.clamp(15, 120)), Ordering::Relaxed);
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
    if let Some(entry) = state.sessions.read().await.get(&session_id) {
        let ptr = entry.shared.raw_ptr();
        if !ptr.is_null() {
            unsafe { issh_frdp_resize(ptr, width, height, scale_factor.unwrap_or(100)) };
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn rdp_disconnect(
    state: State<'_, RdpManager>,
    session_id: String,
) -> Result<(), String> {
    if let Some(entry) = state.sessions.write().await.remove(&session_id) {
        crate::rdp_kbd_hook::unregister_window_hook(entry.shared.hwnd);
        let ptr = entry.shared.raw_ptr();
        if !ptr.is_null() {
            unsafe { issh_frdp_disconnect(ptr) };
        }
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
    if let Some(entry) = state.sessions.read().await.get(&session_id) {
        let ptr = entry.shared.raw_ptr();
        if ptr.is_null() {
            return Ok(());
        }
        let flags: u16 = match kind.as_str() {
            "move" => PTR_FLAGS_MOVE,
            "down" => {
                let b = match button.as_deref() {
                    Some("right") => PTR_FLAGS_BUTTON2,
                    Some("middle") => PTR_FLAGS_BUTTON3,
                    _ => PTR_FLAGS_BUTTON1,
                };
                PTR_FLAGS_DOWN | b
            }
            "up" => match button.as_deref() {
                Some("right") => PTR_FLAGS_BUTTON2,
                Some("middle") => PTR_FLAGS_BUTTON3,
                _ => PTR_FLAGS_BUTTON1,
            },
            "wheel" => {
                let d = wheel_delta.unwrap_or(120);
                let mag = (d.unsigned_abs().min(0x00FF)) & 0x00FF;
                if d < 0 {
                    PTR_FLAGS_WHEEL | PTR_FLAGS_WHEEL_NEGATIVE | mag
                } else {
                    PTR_FLAGS_WHEEL | mag
                }
            }
            _ => return Ok(()),
        };
        unsafe { issh_frdp_send_mouse(ptr, flags, x, y) };
    }
    Ok(())
}

#[tauri::command]
pub async fn rdp_send_touch(
    state: State<'_, RdpManager>,
    session_id: String,
    kind: String,
    contact_id: i32,
    x: i32,
    y: i32,
) -> Result<bool, String> {
    if let Some(entry) = state.sessions.read().await.get(&session_id) {
        let ptr = entry.shared.raw_ptr();
        if !ptr.is_null() {
            let k: c_int = match kind.as_str() {
                "begin" => 0,
                "update" => 1,
                "end" => 2,
                "cancel" => 3,
                _ => return Ok(false),
            };
            let ok = unsafe { issh_frdp_send_touch(ptr, k, contact_id, x, y) };
            return Ok(ok != 0);
        }
    }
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
    if let Some(entry) = state.sessions.read().await.get(&session_id) {
        let ptr = entry.shared.raw_ptr();
        if !ptr.is_null() {
            unsafe {
                issh_frdp_send_key(
                    ptr,
                    u16::from(scancode),
                    if extended { 1 } else { 0 },
                    if pressed { 1 } else { 0 },
                );
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn rdp_send_unicode(
    state: State<'_, RdpManager>,
    session_id: String,
    text: String,
) -> Result<(), String> {
    if let Some(entry) = state.sessions.read().await.get(&session_id) {
        let ptr = entry.shared.raw_ptr();
        if !ptr.is_null() {
            for u in text.encode_utf16() {
                unsafe {
                    issh_frdp_send_unicode(ptr, u, 1);
                    issh_frdp_send_unicode(ptr, u, 0);
                }
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn rdp_send_combo(
    state: State<'_, RdpManager>,
    session_id: String,
    combo: String,
) -> Result<(), String> {
    if let Some(entry) = state.sessions.read().await.get(&session_id) {
        let ptr = entry.shared.raw_ptr();
        if !ptr.is_null() {
            send_combo_raw(ptr, &combo);
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn rdp_set_clipboard_text(
    state: State<'_, RdpManager>,
    session_id: String,
    text: String,
) -> Result<(), String> {
    if let Some(entry) = state.sessions.read().await.get(&session_id) {
        let ptr = entry.shared.raw_ptr();
        if !ptr.is_null() {
            if let Ok(mut clip) = entry.shared.clip.lock() {
                clip.local_text = text;
                clip.upload_entries.clear();
            }
            unsafe { issh_frdp_clip_announce_text(ptr) };
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn rdp_sync_local_clipboard(
    state: State<'_, RdpManager>,
    session_id: String,
    auto_paste: Option<bool>,
) -> Result<(), String> {
    let shared = {
        let sessions = state.sessions.read().await;
        let Some(entry) = sessions.get(&session_id) else {
            return Ok(());
        };
        entry.shared.clone()
    };
    if shared.raw_ptr().is_null() {
        return Ok(());
    }

    if let Some(files) = read_windows_hdrop_files() {
        let mut expanded = Vec::new();
        for p in files {
            let root = p.parent().unwrap_or_else(|| Path::new(""));
            expand_upload_path(root, &p, &mut expanded);
        }
        if !expanded.is_empty() {
            if let Ok(mut clip) = shared.clip.lock() {
                clip.upload_entries = expanded;
            }
            {
                let ptr = shared.raw_ptr();
                if !ptr.is_null() {
                    unsafe { issh_frdp_clip_announce_files(ptr) };
                }
            }
            if auto_paste.unwrap_or(false) {
                tokio::time::sleep(Duration::from_millis(60)).await;
                let ptr = shared.raw_ptr();
                if !ptr.is_null() {
                    send_combo_raw(ptr, "ctrl_v");
                }
            }
            return Ok(());
        }
    }

    #[cfg(not(mobile))]
    if let Ok(mut cb) = arboard::Clipboard::new() {
        if let Ok(txt) = cb.get_text() {
            if !txt.is_empty() {
                if let Ok(mut clip) = shared.clip.lock() {
                    clip.local_text = txt;
                    clip.upload_entries.clear();
                }
                {
                    let ptr = shared.raw_ptr();
                    if !ptr.is_null() {
                        unsafe { issh_frdp_clip_announce_text(ptr) };
                    }
                }
                if auto_paste.unwrap_or(false) {
                    tokio::time::sleep(Duration::from_millis(40)).await;
                    let ptr = shared.raw_ptr();
                    if !ptr.is_null() {
                        send_combo_raw(ptr, "ctrl_v");
                    }
                }
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn rdp_upload_files(
    state: State<'_, RdpManager>,
    session_id: String,
    files: Vec<RdpUploadFileItem>,
    auto_paste: Option<bool>,
    upload_dir: Option<String>,
) -> Result<(), String> {
    let _ = upload_dir;
    let shared = {
        let sessions = state.sessions.read().await;
        let Some(entry) = sessions.get(&session_id) else {
            return Err("RDP 会话不存在".to_string());
        };
        entry.shared.clone()
    };
    if shared.raw_ptr().is_null() {
        return Err("RDP 会话已断开".to_string());
    }

    let mut entries = Vec::new();
    for item in files {
        if let Some(p_str) = item.path {
            let p = PathBuf::from(&p_str);
            if p.exists() {
                let root = p.parent().unwrap_or_else(|| Path::new(""));
                expand_upload_path(root, &p, &mut entries);
                continue;
            }
        }
        if let Some(b64) = item.data_b64 {
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(b64.trim())
                .map_err(|e| format!("文件解码失败: {e}"))?;
            let size = bytes.len() as u64;
            entries.push(UploadEntry {
                relative_name: item.name,
                size,
                source: UploadSource::Memory(bytes),
            });
        }
    }

    if entries.is_empty() {
        return Err("没有可上传的有效文件".to_string());
    }

    if let Ok(mut clip) = shared.clip.lock() {
        clip.upload_entries = entries;
    }
    {
        let ptr = shared.raw_ptr();
        if !ptr.is_null() {
            unsafe { issh_frdp_clip_announce_files(ptr) };
        }
    }

    if auto_paste.unwrap_or(true) {
        tokio::time::sleep(Duration::from_millis(80)).await;
        let ptr = shared.raw_ptr();
        if !ptr.is_null() {
            send_combo_raw(ptr, "ctrl_v");
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn rdp_download_selected_files(
    state: State<'_, RdpManager>,
    session_id: String,
    download_dir: Option<String>,
) -> Result<(), String> {
    let shared = {
        let sessions = state.sessions.read().await;
        let Some(entry) = sessions.get(&session_id) else {
            return Err("RDP 会话不存在".to_string());
        };
        entry.shared.clone()
    };
    let ptr = shared.raw_ptr();
    if ptr.is_null() {
        return Err("RDP 会话已断开".to_string());
    }
    if let Ok(mut clip) = shared.clip.lock() {
        if let Some(dir) = download_dir.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let p = PathBuf::from(dir);
            let _ = std::fs::create_dir_all(&p);
            clip.download_dir = p;
        }
        clip.download_triggered_by_button = true;
    }
    // Trigger Ctrl+C on remote desktop so Windows Explorer announces FileGroupDescriptorW
    send_combo_raw(ptr, "ctrl_c");
    Ok(())
}

#[tauri::command]
pub async fn rdp_set_download_dir(
    state: State<'_, RdpManager>,
    session_id: String,
    download_dir: String,
) -> Result<(), String> {
    if let Some(entry) = state.sessions.read().await.get(&session_id) {
        let trimmed = download_dir.trim();
        let next = if trimmed.is_empty() {
            default_download_dir()
        } else {
            let p = PathBuf::from(trimmed);
            let _ = std::fs::create_dir_all(&p);
            p
        };
        if let Ok(mut clip) = entry.shared.clip.lock() {
            clip.download_dir = next;
        }
    }
    Ok(())
}

#[tauri::command]
pub fn rdp_get_default_download_dir() -> String {
    default_download_dir().display().to_string()
}
