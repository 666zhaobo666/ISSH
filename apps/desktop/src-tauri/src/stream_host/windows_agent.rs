#![cfg(target_os = "windows")]

use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::Emitter;
use tokio::sync::{mpsc, oneshot, Mutex};
use tokio_tungstenite::{connect_async, tungstenite::Message};

use super::moonlight_client;
use super::windows_service;
use super::{wol, StreamHostInfo, StreamHostStartRequest};

const CREATE_NO_WINDOW_FLAG: u32 = 0x08000000;

pub struct WindowsStreamHost {
    info: Arc<StdMutex<StreamHostInfo>>,
    stop_tx: Option<oneshot::Sender<()>>,
}

impl WindowsStreamHost {
    pub fn new() -> Self {
        let info = probe_local_host_info();
        Self {
            info: Arc::new(StdMutex::new(info)),
            stop_tx: None,
        }
    }

    pub fn info(&self) -> StreamHostInfo {
        let mut cur = self.info.lock().unwrap().clone();
        // Refresh display specs dynamically
        let caps = moonlight_client::get_local_display_capabilities();
        cur.width = caps.current_width;
        cur.height = caps.current_height;
        cur.refresh_rate = caps.max_refresh_rate;
        cur
    }

    pub async fn start(
        &mut self,
        app: tauri::AppHandle,
        req: StreamHostStartRequest,
    ) -> Result<StreamHostInfo, String> {
        self.stop().await;

        let (stop_tx, stop_rx) = oneshot::channel();
        self.stop_tx = Some(stop_tx);

        {
            let mut guard = self.info.lock().unwrap();
            if let Some(ref name) = req.name {
                if !name.trim().is_empty() {
                    guard.name = name.trim().to_string();
                }
            }
            guard.running = true;
            guard.connected = false;
            guard.last_error = None;
        }
        let snapshot = self.info();
        let _ = app.emit("stream-host-status", &snapshot);

        let info_arc = Arc::clone(&self.info);
        tokio::spawn(async move {
            // Auto-upgrade Apollo display config so virtual screen runs in exclusive 1:1 native resolution
            let _ = tokio::task::spawn_blocking(windows_service::ensure_optimal_display_config).await;
            run_host_control_loop(Some(app), info_arc, req, stop_rx).await;
        });

        Ok(snapshot)
    }

    pub async fn stop(&mut self) {
        if let Some(tx) = self.stop_tx.take() {
            let _ = tx.send(());
        }
        let mut guard = self.info.lock().unwrap();
        guard.running = false;
        guard.connected = false;
        guard.active_sessions = 0;
    }
}

pub async fn run_standalone_agent(
    server_url: String,
    token: String,
    name: Option<String>,
    access_code: Option<String>,
) -> Result<(), String> {
    let mut info = probe_local_host_info();
    if let Some(ref n) = name {
        if !n.trim().is_empty() {
            info.name = n.trim().to_string();
        }
    }
    info.running = true;
    let info_arc = Arc::new(StdMutex::new(info));
    let (_stop_tx, stop_rx) = oneshot::channel();
    let req = StreamHostStartRequest {
        server_url,
        token,
        name,
        access_code,
        ice_servers: None,
    };
    run_host_control_loop(None, info_arc, req, stop_rx).await;
    Ok(())
}

fn emit_status(app: &Option<tauri::AppHandle>, info: &Arc<StdMutex<StreamHostInfo>>) {
    if let Some(a) = app {
        let snap = info.lock().unwrap().clone();
        let _ = a.emit("stream-host-status", &snap);
    }
}

fn build_ws_url(server_url: &str, token: &str, device_id: &str) -> String {
    let base = server_url.trim().trim_end_matches('/');
    let ws_base = if let Some(rest) = base.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = base.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        base.to_string()
    };
    format!("{ws_base}/ws/stream?role=host&token={token}&deviceId={device_id}")
}

fn hash_text(s: &str) -> u64 {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    s.hash(&mut h);
    h.finish()
}

struct PendingUpload {
    filename: String,
    dest_dir: Option<String>,
    chunks: Vec<u8>,
}

async fn run_host_control_loop(
    app: Option<tauri::AppHandle>,
    info: Arc<StdMutex<StreamHostInfo>>,
    req: StreamHostStartRequest,
    mut stop_rx: oneshot::Receiver<()>,
) {
    let mut backoff_secs = 2u64;

    loop {
        if stop_rx.try_recv().is_ok() {
            break;
        }

        let dev_id = info.lock().unwrap().device_id.clone();
        let ws_url = build_ws_url(&req.server_url, &req.token, &dev_id);

        match connect_async(&ws_url).await {
            Ok((ws_stream, _)) => {
                backoff_secs = 2;
                let (mut ws_write, mut ws_read) = ws_stream.split();
                let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();

                let snap = info.lock().unwrap().clone();
                let local_ips = detect_local_ipv4_addresses();
                let reg = json!({
                    "type": "register",
                    "deviceId": snap.device_id,
                    "name": snap.name,
                    "osType": snap.os_type,
                    "gpuName": snap.gpu_name,
                    "width": snap.width,
                    "height": snap.height,
                    "refreshRate": snap.refresh_rate,
                    "monitorCount": snap.monitor_count,
                    "macAddress": snap.mac_address,
                    "localIps": local_ips,
                    "accessCode": req.access_code.as_deref().unwrap_or(""),
                });
                let _ = out_tx.send(reg.to_string());

                let writer_task = tokio::spawn(async move {
                    while let Some(txt) = out_rx.recv().await {
                        if ws_write.send(Message::Text(txt.into())).await.is_err() {
                            break;
                        }
                    }
                });

                // Active lightweight control sessions (sessionId set)
                let active_sessions: Arc<Mutex<HashSet<String>>> =
                    Arc::new(Mutex::new(HashSet::new()));
                let last_clip_hash: Arc<StdMutex<u64>> = Arc::new(StdMutex::new(0));
                let clip_stop = Arc::new(AtomicBool::new(false));
                let pending_uploads: Arc<Mutex<HashMap<String, PendingUpload>>> =
                    Arc::new(Mutex::new(HashMap::new()));

                // Clipboard watcher: when a viewer control session is open, push host clipboard changes
                let clip_sessions = Arc::clone(&active_sessions);
                let clip_tx = out_tx.clone();
                let clip_hash_arc = Arc::clone(&last_clip_hash);
                let clip_stop_clone = Arc::clone(&clip_stop);
                let clip_task = tokio::spawn(async move {
                    let mut interval = tokio::time::interval(Duration::from_millis(700));
                    while !clip_stop_clone.load(Ordering::Relaxed) {
                        interval.tick().await;
                        let sids: Vec<String> = {
                            let guard = clip_sessions.lock().await;
                            guard.iter().cloned().collect()
                        };
                        if sids.is_empty() {
                            continue;
                        }
                        let text_opt = tokio::task::spawn_blocking(|| {
                            let mut cb = arboard::Clipboard::new().ok()?;
                            cb.get_text().ok()
                        })
                        .await
                        .ok()
                        .flatten();

                        if let Some(text) = text_opt {
                            if text.is_empty() || text.len() > 256 * 1024 {
                                continue;
                            }
                            let h = hash_text(&text);
                            let changed = {
                                let mut last = clip_hash_arc.lock().unwrap();
                                if *last != h {
                                    *last = h;
                                    true
                                } else {
                                    false
                                }
                            };
                            if changed {
                                for sid in sids {
                                    let msg = json!({
                                        "type": "ice",
                                        "sessionId": sid,
                                        "candidate": {
                                            "kind": "clipboard_set",
                                            "text": text,
                                        }
                                    });
                                    let _ = clip_tx.send(msg.to_string());
                                }
                            }
                        }
                    }
                });

                let mut ping_interval = tokio::time::interval(Duration::from_secs(15));
                ping_interval.tick().await;

                loop {
                    tokio::select! {
                        _ = &mut stop_rx => {
                            clip_stop.store(true, Ordering::Relaxed);
                            writer_task.abort();
                            clip_task.abort();
                            return;
                        }
                        _ = ping_interval.tick() => {
                            let _ = out_tx.send(json!({ "type": "ping" }).to_string());
                        }
                        incoming = ws_read.next() => {
                            let Some(Ok(frame)) = incoming else {
                                break;
                            };
                            let Message::Text(text) = frame else {
                                continue;
                            };
                            let Ok(val) = serde_json::from_str::<Value>(&text) else {
                                continue;
                            };
                            let msg_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
                            match msg_type {
                                "registered" => {
                                    {
                                        let mut g = info.lock().unwrap();
                                        g.connected = true;
                                        g.last_error = None;
                                    }
                                    emit_status(&app, &info);
                                }
                                "wol" => {
                                    if let Some(mac) = val.get("macAddress").and_then(|v| v.as_str()) {
                                        let _ = wol::send_wol_magic_packet(mac);
                                    }
                                }
                                "offer" => {
                                    // Lightweight control-plane handshake (carries LAN IPs & service status)
                                    let Some(sid) = val.get("sessionId").and_then(|v| v.as_str()).map(String::from) else {
                                        continue;
                                    };
                                    {
                                        let mut set = active_sessions.lock().await;
                                        set.insert(sid.clone());
                                        info.lock().unwrap().active_sessions = set.len();
                                    }
                                    emit_status(&app, &info);

                                    let ips = detect_local_ipv4_addresses();
                                    let infra = windows_service::query_system_infra_status();
                                    let caps = moonlight_client::get_local_display_capabilities();
                                    let meta = json!({
                                        "mode": "issh-native-v2",
                                        "localIps": ips,
                                        "serviceInstalled": infra.service_installed,
                                        "serviceRunning": infra.service_running,
                                        "hostPort": infra.host_port,
                                        "maxWidth": caps.max_width,
                                        "maxHeight": caps.max_height,
                                        "maxRefreshRate": caps.max_refresh_rate,
                                    });
                                    let _ = out_tx.send(json!({
                                        "type": "answer",
                                        "sessionId": sid,
                                        "sdp": meta.to_string(),
                                    }).to_string());
                                }
                                "ice" => {
                                    let Some(sid) = val.get("sessionId").and_then(|v| v.as_str()).map(String::from) else {
                                        continue;
                                    };
                                    let Some(cand) = val.get("candidate") else {
                                        continue;
                                    };
                                    let kind = cand.get("kind").and_then(|v| v.as_str()).unwrap_or("");
                                    match kind {
                                        "pair_pin" => {
                                            let pin = cand.get("pin").and_then(|v| v.as_str()).unwrap_or("").to_string();
                                            let cname = cand.get("clientName").and_then(|v| v.as_str()).unwrap_or("ISSH").to_string();
                                            let tx = out_tx.clone();
                                            tokio::spawn(async move {
                                                let res = tokio::task::spawn_blocking(move || {
                                                    windows_service::submit_local_pair_pin(&pin, &cname)
                                                })
                                                .await
                                                .unwrap_or_else(|e| Err(e.to_string()));
                                                let reply = match res {
                                                    Ok(()) => json!({
                                                        "type": "ice",
                                                        "sessionId": sid,
                                                        "candidate": { "kind": "pair_ok" }
                                                    }),
                                                    Err(err) => json!({
                                                        "type": "ice",
                                                        "sessionId": sid,
                                                        "candidate": { "kind": "pair_err", "error": err }
                                                    }),
                                                };
                                                let _ = tx.send(reply.to_string());
                                            });
                                        }
                                        "set_display_privacy" => {
                                            let hide_physical = cand
                                                .get("hidePhysical")
                                                .and_then(|v| v.as_bool())
                                                .unwrap_or(true);
                                            let target_fps = cand
                                                .get("targetFps")
                                                .and_then(|v| v.as_u64())
                                                .unwrap_or(144) as u32;
                                            let tx = out_tx.clone();
                                            tokio::spawn(async move {
                                                let _ = tokio::task::spawn_blocking(move || {
                                                    windows_service::set_display_privacy_mode(
                                                        hide_physical,
                                                        target_fps,
                                                    )
                                                })
                                                .await;
                                                let _ = tx.send(
                                                    json!({
                                                        "type": "ice",
                                                        "sessionId": sid,
                                                        "candidate": { "kind": "privacy_ok" }
                                                    })
                                                    .to_string(),
                                                );
                                            });
                                        }
                                        "enforce_privacy_display" => {
                                            tokio::spawn(async move {
                                                tokio::time::sleep(Duration::from_millis(1600)).await;
                                                let _ = tokio::task::spawn_blocking(
                                                    windows_service::enforce_exclusive_virtual_display,
                                                )
                                                .await;
                                            });
                                        }
                                        "clipboard_set" => {
                                            if let Some(txt) = cand.get("text").and_then(|v| v.as_str()) {
                                                let h = hash_text(txt);
                                                *last_clip_hash.lock().unwrap() = h;
                                                let owned = txt.to_string();
                                                let _ = tokio::task::spawn_blocking(move || {
                                                    if let Ok(mut cb) = arboard::Clipboard::new() {
                                                        let _ = cb.set_text(owned);
                                                    }
                                                });
                                            }
                                        }
                                        "check_dir" => {
                                            let req_id = cand.get("reqId").and_then(|v| v.as_str()).unwrap_or("").to_string();
                                            let raw_path = cand.get("path").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
                                            let (exists, resolved) = if raw_path.is_empty() {
                                                let def = default_transfer_dir();
                                                let _ = std::fs::create_dir_all(&def);
                                                (true, def.display().to_string())
                                            } else {
                                                let p = PathBuf::from(&raw_path);
                                                (p.is_dir(), raw_path)
                                            };
                                            let _ = out_tx.send(
                                                json!({
                                                    "type": "ice",
                                                    "sessionId": sid,
                                                    "candidate": {
                                                        "kind": "dir_check_res",
                                                        "reqId": req_id,
                                                        "exists": exists,
                                                        "path": resolved,
                                                    }
                                                })
                                                .to_string(),
                                            );
                                        }
                                        "download_selected" => {
                                            let tx = out_tx.clone();
                                            tokio::spawn(async move {
                                                let files = tokio::task::spawn_blocking(read_windows_clipboard_hdrop_files)
                                                    .await
                                                    .unwrap_or_default();
                                                if files.is_empty() {
                                                    let _ = tx.send(
                                                        json!({
                                                            "type": "ice",
                                                            "sessionId": sid,
                                                            "candidate": {
                                                                "kind": "download_err",
                                                                "error": "未选择文件（请先在远程电脑中选中一个或多个文件/文件夹并按 Ctrl+C 复制）",
                                                            }
                                                        })
                                                        .to_string(),
                                                    );
                                                    return;
                                                }
                                                let total_files = files.len();
                                                for (idx, (path, rel_name)) in files.into_iter().enumerate() {
                                                    if !path.is_file() {
                                                        continue;
                                                    }
                                                    let fname = rel_name;
                                                    let Ok(bytes) = std::fs::read(&path) else {
                                                        continue;
                                                    };
                                                    if bytes.len() > 50 * 1024 * 1024 {
                                                        let _ = tx.send(
                                                            json!({
                                                                "type": "ice",
                                                                "sessionId": sid,
                                                                "candidate": {
                                                                    "kind": "download_err",
                                                                    "error": format!("文件 {} 超过 50MB 单文件上限", fname),
                                                                }
                                                            })
                                                            .to_string(),
                                                        );
                                                        continue;
                                                    }
                                                    let _ = tx.send(
                                                        json!({
                                                            "type": "ice",
                                                            "sessionId": sid,
                                                            "candidate": {
                                                                "kind": "dl_file_start",
                                                                "name": fname,
                                                                "size": bytes.len(),
                                                                "index": idx + 1,
                                                                "total": total_files,
                                                            }
                                                        })
                                                        .to_string(),
                                                    );
                                                    for chunk in bytes.chunks(48 * 1024) {
                                                        let b64 = base64::engine::general_purpose::STANDARD.encode(chunk);
                                                        let _ = tx.send(
                                                            json!({
                                                                "type": "ice",
                                                                "sessionId": sid,
                                                                "candidate": {
                                                                    "kind": "dl_file_chunk",
                                                                    "name": fname,
                                                                    "data": b64,
                                                                }
                                                            })
                                                            .to_string(),
                                                        );
                                                        tokio::time::sleep(Duration::from_millis(3)).await;
                                                    }
                                                    let _ = tx.send(
                                                        json!({
                                                            "type": "ice",
                                                            "sessionId": sid,
                                                            "candidate": {
                                                                "kind": "dl_file_end",
                                                                "name": fname,
                                                            }
                                                        })
                                                        .to_string(),
                                                    );
                                                }
                                                let _ = tx.send(
                                                    json!({
                                                        "type": "ice",
                                                        "sessionId": sid,
                                                        "candidate": { "kind": "dl_all_done" }
                                                    })
                                                    .to_string(),
                                                );
                                            });
                                        }
                                        "file_start" => {
                                            let tid = cand.get("transferId").and_then(|v| v.as_str()).unwrap_or("").to_string();
                                            let fname = cand.get("name").and_then(|v| v.as_str()).unwrap_or("file.bin").to_string();
                                            let dest_dir = cand
                                                .get("destDir")
                                                .and_then(|v| v.as_str())
                                                .map(|s| s.trim().to_string())
                                                .filter(|s| !s.is_empty());
                                            if !tid.is_empty() {
                                                pending_uploads.lock().await.insert(
                                                    tid,
                                                    PendingUpload {
                                                        filename: sanitize_filename(&fname),
                                                        dest_dir,
                                                        chunks: Vec::new(),
                                                    },
                                                );
                                            }
                                        }
                                        "file_chunk" => {
                                            let tid = cand.get("transferId").and_then(|v| v.as_str()).unwrap_or("");
                                            let b64 = cand.get("data").and_then(|v| v.as_str()).unwrap_or("");
                                            if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(b64) {
                                                if let Some(up) = pending_uploads.lock().await.get_mut(tid) {
                                                    // Guard against > 50MB memory usage
                                                    if up.chunks.len() + bytes.len() <= 50 * 1024 * 1024 {
                                                        up.chunks.extend_from_slice(&bytes);
                                                    }
                                                }
                                            }
                                        }
                                        "file_end" => {
                                            let tid = cand.get("transferId").and_then(|v| v.as_str()).unwrap_or("").to_string();
                                            if let Some(up) = pending_uploads.lock().await.remove(&tid) {
                                                let tx = out_tx.clone();
                                                tokio::spawn(async move {
                                                    let res = save_received_file(&up.filename, up.dest_dir.as_deref(), &up.chunks);
                                                    let reply = match res {
                                                        Ok(saved_path) => json!({
                                                            "type": "ice",
                                                            "sessionId": sid,
                                                            "candidate": {
                                                                "kind": "file_ok",
                                                                "transferId": tid,
                                                                "path": saved_path.display().to_string(),
                                                            }
                                                        }),
                                                        Err(err) => json!({
                                                            "type": "ice",
                                                            "sessionId": sid,
                                                            "candidate": {
                                                                "kind": "file_err",
                                                                "transferId": tid,
                                                                "error": err,
                                                            }
                                                        }),
                                                    };
                                                    let _ = tx.send(reply.to_string());
                                                });
                                            }
                                        }
                                        _ => {}
                                    }
                                }
                                "bye" => {
                                    if let Some(sid) = val.get("sessionId").and_then(|v| v.as_str()) {
                                        let mut set = active_sessions.lock().await;
                                        set.remove(sid);
                                        info.lock().unwrap().active_sessions = set.len();
                                        emit_status(&app, &info);
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                }

                clip_stop.store(true, Ordering::Relaxed);
                writer_task.abort();
                clip_task.abort();

                {
                    let mut g = info.lock().unwrap();
                    g.connected = false;
                    g.active_sessions = 0;
                }
                emit_status(&app, &info);
            }
            Err(err) => {
                {
                    let mut g = info.lock().unwrap();
                    g.connected = false;
                    g.last_error = Some(format!("信令连接失败: {err}"));
                }
                emit_status(&app, &info);
            }
        }

        tokio::select! {
            _ = &mut stop_rx => break,
            _ = tokio::time::sleep(Duration::from_secs(backoff_secs)) => {}
        }
        backoff_secs = (backoff_secs * 2).min(20);
    }
}

fn sanitize_filename(name: &str) -> String {
    // Support safe relative paths (e.g. "MyFolder/sub/file.txt") while blocking path traversal ("..")
    let mut parts: Vec<String> = Vec::new();
    for seg in name.split(['/', '\\']) {
        let trimmed = seg.trim();
        if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
            continue;
        }
        let cleaned: String = trimmed
            .chars()
            .map(|c| match c {
                '<' | '>' | ':' | '"' | '|' | '?' | '*' => '_',
                _ => c,
            })
            .collect();
        if !cleaned.is_empty() {
            parts.push(cleaned);
        }
    }
    if parts.is_empty() {
        "file.bin".to_string()
    } else {
        parts.join(std::path::MAIN_SEPARATOR_STR)
    }
}

fn default_transfer_dir() -> PathBuf {
    // When running under LocalSystem (ISSHPresenceService), USERPROFILE points to systemprofile;
    // detect the active logged-in interactive user's Desktop instead!
    if let Ok(home) = std::env::var("USERPROFILE") {
        let lower = home.to_lowercase();
        if !lower.contains("systemprofile") && !lower.contains("serviceprofiles") {
            return PathBuf::from(home).join("Desktop").join("ISSH-Transfers");
        }
    }
    if let Ok(out) = std::process::Command::new("powershell")
        .args([
            "-NoProfile",
            "-Command",
            "$u = (Get-CimInstance Win32_ComputerSystem).UserName; if ($u) { $n = $u.Split('\\')[-1]; $p = Join-Path 'C:\\Users' $n; if (Test-Path $p) { Write-Output $p } }",
        ])
        .creation_flags(CREATE_NO_WINDOW_FLAG)
        .output()
    {
        let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if !s.is_empty() {
            return PathBuf::from(s).join("Desktop").join("ISSH-Transfers");
        }
    }
    PathBuf::from(r"C:\Users\Public\Desktop\ISSH-Transfers")
}

fn save_received_file(filename: &str, dest_dir: Option<&str>, data: &[u8]) -> Result<PathBuf, String> {
    let dir = match dest_dir.map(str::trim).filter(|s| !s.is_empty()) {
        Some(custom) => {
            let p = PathBuf::from(custom);
            if !p.is_dir() {
                return Err(format!("目标上传路径不存在: {custom}"));
            }
            p
        }
        None => {
            let d = default_transfer_dir();
            std::fs::create_dir_all(&d).map_err(|e| format!("创建默认接收目录失败: {e}"))?;
            d
        }
    };
    let target = dir.join(filename);
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建子目录失败: {e}"))?;
    }
    std::fs::write(&target, data).map_err(|e| format!("写入文件失败: {e}"))?;
    Ok(target)
}

fn collect_files_recursive(
    base_root: &std::path::Path,
    cur: &std::path::Path,
    out: &mut Vec<(PathBuf, String)>,
) {
    if out.len() >= 500 {
        return;
    }
    if cur.is_file() {
        let rel = cur
            .strip_prefix(base_root)
            .ok()
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|| {
                cur.file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("file.bin")
                    .to_string()
            });
        out.push((cur.to_path_buf(), rel));
    } else if cur.is_dir() {
        if let Ok(entries) = std::fs::read_dir(cur) {
            for entry in entries.flatten() {
                collect_files_recursive(base_root, &entry.path(), out);
            }
        }
    }
}

/// Reads files AND folders copied to the Windows clipboard (`CF_HDROP`, format 15) on the controlled PC,
/// recursively expanding folders while preserving relative paths.
fn read_windows_clipboard_hdrop_files() -> Vec<(PathBuf, String)> {
    use windows::Win32::System::DataExchange::{CloseClipboard, GetClipboardData, OpenClipboard};
    use windows::Win32::UI::Shell::{DragQueryFileW, HDROP};

    let mut result = Vec::new();
    unsafe {
        if OpenClipboard(None).is_err() {
            return result;
        }
        if let Ok(h) = GetClipboardData(15) {
            if !h.0.is_null() {
                let hdrop = HDROP(h.0);
                let count = DragQueryFileW(hdrop, 0xFFFF_FFFF, None);
                for i in 0..count {
                    let len = DragQueryFileW(hdrop, i, None);
                    if len > 0 {
                        let mut buf = vec![0u16; (len + 1) as usize];
                        let written = DragQueryFileW(hdrop, i, Some(&mut buf));
                        if written > 0 {
                            let s = String::from_utf16_lossy(&buf[..written as usize]);
                            let p = PathBuf::from(s);
                            let root = p.parent().unwrap_or_else(|| std::path::Path::new(""));
                            collect_files_recursive(root, &p, &mut result);
                        }
                    }
                }
            }
        }
        let _ = CloseClipboard();
    }
    result
}

fn probe_local_host_info() -> StreamHostInfo {
    let host_name = std::env::var("COMPUTERNAME").unwrap_or_else(|_| "Windows-PC".to_string());
    let device_id = derive_stable_device_id(&host_name);
    let caps = moonlight_client::get_local_display_capabilities();
    let gpu_name = detect_primary_gpu_name();
    let mac_address = detect_primary_mac_address();

    StreamHostInfo {
        supported: true,
        device_id,
        name: host_name,
        os_type: "windows".to_string(),
        gpu_name,
        width: caps.current_width,
        height: caps.current_height,
        refresh_rate: caps.max_refresh_rate,
        monitor_count: 1,
        mac_address,
        running: false,
        connected: false,
        active_sessions: 0,
        last_error: None,
    }
}

fn derive_stable_device_id(host_name: &str) -> String {
    let seed = std::process::Command::new("reg")
        .args([
            "query",
            r"HKLM\SOFTWARE\Microsoft\Cryptography",
            "/v",
            "MachineGuid",
        ])
        .creation_flags(CREATE_NO_WINDOW_FLAG)
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
        .unwrap_or_else(|| host_name.to_string());
    let mut hasher = Sha256::new();
    hasher.update(b"issh-device-id-v1:");
    hasher.update(seed.as_bytes());
    let digest = hasher.finalize();
    format!(
        "ISSH-{:02X}{:02X}{:02X}{:02X}{:02X}",
        digest[0], digest[1], digest[2], digest[3], digest[4]
    )
}

fn detect_primary_gpu_name() -> String {
    if let Ok(out) = std::process::Command::new("powershell")
        .args([
            "-NoProfile",
            "-Command",
            "Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name",
        ])
        .creation_flags(CREATE_NO_WINDOW_FLAG)
        .output()
    {
        let text = String::from_utf8_lossy(&out.stdout);
        let mut fallback = String::new();
        for line in text.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let lower = trimmed.to_lowercase();
            if lower.contains("virtual") || lower.contains("basic display") {
                continue;
            }
            if lower.contains("nvidia") || lower.contains("radeon") || lower.contains("arc") {
                return trimmed.to_string();
            }
            if fallback.is_empty() {
                fallback = trimmed.to_string();
            }
        }
        if !fallback.is_empty() {
            return fallback;
        }
    }
    "GPU".to_string()
}

fn detect_primary_mac_address() -> String {
    if let Ok(out) = std::process::Command::new("powershell")
        .args([
            "-NoProfile",
            "-Command",
            "Get-NetAdapter | Where-Object { $_.Status -eq 'Up' -and $_.MacAddress } | Select-Object -First 1 -ExpandProperty MacAddress",
        ])
        .creation_flags(CREATE_NO_WINDOW_FLAG)
        .output()
    {
        let s = String::from_utf8_lossy(&out.stdout).trim().replace('-', ":");
        if s.len() >= 17 {
            return s;
        }
    }
    String::new()
}

pub fn detect_local_ipv4_addresses() -> Vec<String> {
    let mut ips: Vec<String> = Vec::new();
    // Primary outbound LAN IP via UDP route probe
    if let Ok(sock) = std::net::UdpSocket::bind("0.0.0.0:0") {
        if sock.connect("8.8.8.8:80").is_ok() {
            if let Ok(addr) = sock.local_addr() {
                let ip = addr.ip().to_string();
                if !ip.starts_with("127.") && !ip.starts_with("169.254.") {
                    ips.push(ip);
                }
            }
        }
    }
    if let Ok(out) = std::process::Command::new("powershell")
        .args([
            "-NoProfile",
            "-Command",
            "Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } | Select-Object -ExpandProperty IPAddress",
        ])
        .creation_flags(CREATE_NO_WINDOW_FLAG)
        .output()
    {
        for line in String::from_utf8_lossy(&out.stdout).lines() {
            let ip = line.trim().to_string();
            if !ip.is_empty() && !ips.contains(&ip) {
                ips.push(ip);
            }
        }
    }
    ips
}
