#![cfg(target_os = "windows")]

use std::collections::HashMap;
use std::net::UdpSocket;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use tokio::sync::{mpsc, Mutex};
use tokio_tungstenite::tungstenite::Message as WsMessage;
use webrtc::api::interceptor_registry::register_default_interceptors;
use webrtc::api::media_engine::{MediaEngine, MIME_TYPE_H264};
use webrtc::api::APIBuilder;
use webrtc::data_channel::data_channel_message::DataChannelMessage;
use webrtc::ice_transport::ice_candidate::{RTCIceCandidate, RTCIceCandidateInit};
use webrtc::ice_transport::ice_server::RTCIceServer;
use webrtc::interceptor::registry::Registry;
use webrtc::media::Sample;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::peer_connection_state::RTCPeerConnectionState;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::peer_connection::RTCPeerConnection;
use webrtc::rtp_transceiver::rtp_codec::RTCRtpCodecCapability;
use webrtc::track::track_local::track_local_static_sample::TrackLocalStaticSample;
use webrtc::track::track_local::TrackLocal;

use super::windows_audio::run_wasapi_loopback_loop;
use super::windows_capture::{
    probe_display_hardware, restore_display_resolution, set_display_resolution, DxgiCapturer,
    GdiCapturer,
};
use super::windows_encoder::MfH264Encoder;
use super::windows_input::{apply_input_command, ControlCommand};
use super::windows_service::{attach_thread_to_active_input_desktop, load_service_config};
use super::wol::{detect_primary_mac_address, send_wol_magic_packet};
use super::{StreamHostInfo, StreamHostStartRequest, StreamIceServerConfig};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SignalEnvelope {
    #[serde(rename = "type")]
    msg_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    device_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    os_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    gpu_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    height: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    refresh_rate: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    monitor_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mac_address: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    local_ips: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    access_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sdp: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    candidate: Option<RTCIceCandidateInit>,
    #[serde(skip_serializing_if = "Option::is_none")]
    target_fps: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_bitrate_mbps: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
}

impl SignalEnvelope {
    fn new(msg_type: &str) -> Self {
        Self {
            msg_type: msg_type.to_string(),
            session_id: None,
            device_id: None,
            name: None,
            os_type: None,
            gpu_name: None,
            width: None,
            height: None,
            refresh_rate: None,
            monitor_count: None,
            mac_address: None,
            local_ips: None,
            access_code: None,
            sdp: None,
            candidate: None,
            target_fps: None,
            max_bitrate_mbps: None,
            code: None,
            message: None,
        }
    }
}

struct SharedState {
    device_id: String,
    name: Mutex<String>,
    gpu_name: String,
    width: u32,
    height: u32,
    refresh_rate: u32,
    monitor_count: u32,
    mac_address: String,
    running: AtomicBool,
    connected: AtomicBool,
    active_sessions: AtomicUsize,
    last_error: Mutex<Option<String>>,
}

struct ActivePeer {
    pc: Arc<RTCPeerConnection>,
    stop_flag: Arc<AtomicBool>,
}

pub struct WindowsStreamHost {
    shared: Arc<SharedState>,
    stop_tx: Option<tokio::sync::watch::Sender<bool>>,
    task: Option<tauri::async_runtime::JoinHandle<()>>,
}

impl WindowsStreamHost {
    pub fn new() -> Self {
        Self {
            shared: Arc::new(build_shared_state(None)),
            stop_tx: None,
            task: None,
        }
    }

    pub fn info(&self) -> StreamHostInfo {
        snapshot_info(&self.shared)
    }

    pub async fn start(
        &mut self,
        app: AppHandle,
        req: StreamHostStartRequest,
    ) -> Result<StreamHostInfo, String> {
        self.stop().await;

        let server_url = req.server_url.trim().trim_end_matches('/').to_string();
        if server_url.is_empty() || req.token.trim().is_empty() {
            return Err("请先登录 ISSH 云端账号后再开启串流被控端".to_string());
        }

        if let Some(custom_name) = req.name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            *self.shared.name.lock().await = custom_name.to_string();
        }
        *self.shared.last_error.lock().await = None;
        self.shared.running.store(true, Ordering::Relaxed);
        self.shared.connected.store(false, Ordering::Relaxed);

        let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
        self.stop_tx = Some(stop_tx);

        let shared = self.shared.clone();
        let token = req.token.clone();
        let access_code = req.access_code.clone();
        let ice_servers = req.ice_servers.unwrap_or_default();

        let handle = tauri::async_runtime::spawn(async move {
            run_host_loop(
                Some(app),
                shared,
                server_url,
                token,
                access_code,
                ice_servers,
                stop_rx,
            )
            .await;
        });
        self.task = Some(handle);
        Ok(self.info())
    }

    pub async fn stop(&mut self) {
        if let Some(tx) = self.stop_tx.take() {
            let _ = tx.send(true);
        }
        if let Some(handle) = self.task.take() {
            let _ = tokio::time::timeout(Duration::from_secs(2), handle).await;
        }
        self.shared.running.store(false, Ordering::Relaxed);
        self.shared.connected.store(false, Ordering::Relaxed);
        self.shared.active_sessions.store(0, Ordering::Relaxed);
    }
}

/// Entrypoint for standalone headless `issh-agent.exe` binary.
pub async fn run_standalone(
    server_url: String,
    token: String,
    name: Option<String>,
    access_code: Option<String>,
) -> Result<(), String> {
    let server_url = server_url.trim().trim_end_matches('/').to_string();
    if server_url.is_empty() || token.trim().is_empty() {
        return Err("必须提供 --server 和 --token 参数".to_string());
    }
    let shared = Arc::new(build_shared_state(name));
    shared.running.store(true, Ordering::Relaxed);
    let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);

    println!(
        "[ISSH-Agent] Starting host: deviceId={} gpu={} ({}x{}@{}Hz, {} monitor(s)) mac={}",
        shared.device_id,
        shared.gpu_name,
        shared.width,
        shared.height,
        shared.refresh_rate,
        shared.monitor_count,
        shared.mac_address
    );

    let ctrl_c = tokio::spawn(async move {
        let _ = tokio::signal::ctrl_c().await;
        let _ = stop_tx.send(true);
    });

    run_host_loop(None, shared, server_url, token, access_code, Vec::new(), stop_rx).await;
    ctrl_c.abort();
    Ok(())
}

fn build_shared_state(custom_name: Option<String>) -> SharedState {
    let hw = probe_display_hardware();
    let device_id = load_or_create_device_id();
    let default_name = custom_name
        .filter(|s| !s.trim().is_empty())
        .or_else(|| std::env::var("COMPUTERNAME").ok().filter(|s| !s.trim().is_empty()))
        .unwrap_or_else(|| "Windows-PC".to_string());
    SharedState {
        device_id,
        name: Mutex::new(default_name),
        gpu_name: hw.gpu_name,
        width: hw.width,
        height: hw.height,
        refresh_rate: hw.refresh_rate,
        monitor_count: hw.monitor_count,
        mac_address: detect_primary_mac_address(),
        running: AtomicBool::new(false),
        connected: AtomicBool::new(false),
        active_sessions: AtomicUsize::new(0),
        last_error: Mutex::new(None),
    }
}

fn snapshot_info(shared: &SharedState) -> StreamHostInfo {
    let name = shared
        .name
        .try_lock()
        .map(|g| g.clone())
        .unwrap_or_else(|_| "Windows-PC".to_string());
    let last_error = shared.last_error.try_lock().ok().and_then(|g| g.clone());
    StreamHostInfo {
        supported: true,
        device_id: shared.device_id.clone(),
        name,
        os_type: "windows".to_string(),
        gpu_name: shared.gpu_name.clone(),
        width: shared.width,
        height: shared.height,
        refresh_rate: shared.refresh_rate,
        monitor_count: shared.monitor_count,
        mac_address: shared.mac_address.clone(),
        running: shared.running.load(Ordering::Relaxed),
        connected: shared.connected.load(Ordering::Relaxed),
        active_sessions: shared.active_sessions.load(Ordering::Relaxed),
        last_error,
    }
}

fn build_ws_url(server_url: &str, token: &str, device_id: &str) -> String {
    let ws_base = if let Some(rest) = server_url.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = server_url.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        server_url.to_string()
    };
    format!(
        "{}/ws/stream?role=host&deviceId={}&token={}",
        ws_base.trim_end_matches('/'),
        device_id,
        token
    )
}

fn emit_status(app: &Option<AppHandle>, shared: &SharedState) {
    if let Some(a) = app {
        let _ = a.emit("stream-host-status", snapshot_info(shared));
    }
}

async fn run_host_loop(
    app: Option<AppHandle>,
    shared: Arc<SharedState>,
    server_url: String,
    token: String,
    access_code: Option<String>,
    ice_servers: Vec<StreamIceServerConfig>,
    mut stop_rx: tokio::sync::watch::Receiver<bool>,
) {
    let ws_url = build_ws_url(&server_url, &token, &shared.device_id);

    while !*stop_rx.borrow() {
        match tokio_tungstenite::connect_async(&ws_url).await {
            Ok((ws_stream, _)) => {
                *shared.last_error.lock().await = None;
                shared.connected.store(true, Ordering::Relaxed);
                emit_status(&app, &shared);

                let (mut ws_sink, mut ws_read) = ws_stream.split();
                let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();

                let name = shared.name.lock().await.clone();
                let mut reg = SignalEnvelope::new("register");
                reg.device_id = Some(shared.device_id.clone());
                reg.name = Some(name);
                reg.os_type = Some("windows".to_string());
                reg.gpu_name = Some(shared.gpu_name.clone());
                reg.width = Some(shared.width);
                reg.height = Some(shared.height);
                reg.refresh_rate = Some(shared.refresh_rate);
                reg.monitor_count = Some(shared.monitor_count);
                if !shared.mac_address.is_empty() {
                    reg.mac_address = Some(shared.mac_address.clone());
                }
                reg.local_ips = Some(detect_local_ips());
                reg.access_code = access_code.clone();
                if let Ok(json) = serde_json::to_string(&reg) {
                    let _ = out_tx.send(json);
                }

                let writer_task = tokio::spawn(async move {
                    while let Some(txt) = out_rx.recv().await {
                        if ws_sink.send(WsMessage::Text(txt.into())).await.is_err() {
                            break;
                        }
                    }
                });

                let peers: Arc<Mutex<HashMap<String, ActivePeer>>> =
                    Arc::new(Mutex::new(HashMap::new()));
                let mut ping_interval = tokio::time::interval(Duration::from_secs(15));

                loop {
                    tokio::select! {
                        _ = stop_rx.changed() => {
                            if *stop_rx.borrow() {
                                break;
                            }
                        }
                        _ = ping_interval.tick() => {
                            let _ = out_tx.send(r#"{"type":"ping"}"#.to_string());
                        }
                        msg_opt = ws_read.next() => {
                            match msg_opt {
                                Some(Ok(WsMessage::Text(text))) => {
                                    if let Ok(env) = serde_json::from_str::<SignalEnvelope>(&text) {
                                        handle_signal_message(
                                            &app,
                                            &shared,
                                            &peers,
                                            &out_tx,
                                            &ice_servers,
                                            env,
                                        ).await;
                                    }
                                }
                                Some(Ok(WsMessage::Ping(_))) => {}
                                Some(Ok(WsMessage::Close(_))) | None => break,
                                Some(Err(e)) => {
                                    *shared.last_error.lock().await = Some(format!("信令连接中断: {e}"));
                                    break;
                                }
                                _ => {}
                            }
                        }
                    }
                }

                let drained: Vec<ActivePeer> = {
                    let mut map = peers.lock().await;
                    map.drain().map(|(_, p)| p).collect()
                };
                for peer in drained {
                    peer.stop_flag.store(true, Ordering::Relaxed);
                    tokio::spawn(async move {
                        let _ = tokio::time::timeout(Duration::from_secs(2), peer.pc.close()).await;
                    });
                }
                shared.active_sessions.store(0, Ordering::Relaxed);
                shared.connected.store(false, Ordering::Relaxed);
                writer_task.abort();
                emit_status(&app, &shared);
            }
            Err(e) => {
                *shared.last_error.lock().await = Some(format!("连接信令服务器失败: {e}"));
                shared.connected.store(false, Ordering::Relaxed);
                emit_status(&app, &shared);
            }
        }

        if *stop_rx.borrow() {
            break;
        }
        tokio::select! {
            _ = stop_rx.changed() => {}
            _ = tokio::time::sleep(Duration::from_secs(5)) => {}
        }
    }

    shared.running.store(false, Ordering::Relaxed);
    shared.connected.store(false, Ordering::Relaxed);
    emit_status(&app, &shared);
}

async fn handle_signal_message(
    app: &Option<AppHandle>,
    shared: &Arc<SharedState>,
    peers: &Arc<Mutex<HashMap<String, ActivePeer>>>,
    out_tx: &mpsc::UnboundedSender<String>,
    ice_servers: &[StreamIceServerConfig],
    env: SignalEnvelope,
) {
    match env.msg_type.as_str() {
        "wol" => {
            if let Some(mac) = env.mac_address {
                let _ = send_wol_magic_packet(&mac);
            }
        }
        "offer" => {
            let Some(session_id) = env.session_id.clone() else {
                return;
            };
            let Some(sdp) = env.sdp.clone() else {
                return;
            };
            let target_fps = env.target_fps.unwrap_or(60).clamp(15, 240);
            let bitrate_mbps = env.max_bitrate_mbps.unwrap_or(15).clamp(2, 80);

            match create_peer_session(
                app.clone(),
                shared.clone(),
                peers.clone(),
                out_tx.clone(),
                ice_servers,
                session_id.clone(),
                sdp,
                target_fps,
                bitrate_mbps,
            )
            .await
            {
                Ok(answer_sdp) => {
                    let mut reply = SignalEnvelope::new("answer");
                    reply.session_id = Some(session_id);
                    reply.device_id = Some(shared.device_id.clone());
                    reply.sdp = Some(answer_sdp);
                    if let Ok(json) = serde_json::to_string(&reply) {
                        let _ = out_tx.send(json);
                    }
                }
                Err(err) => {
                    let mut reply = SignalEnvelope::new("error");
                    reply.session_id = Some(session_id);
                    reply.device_id = Some(shared.device_id.clone());
                    reply.code = Some("PEER_INIT_FAILED".to_string());
                    reply.message = Some(err);
                    if let Ok(json) = serde_json::to_string(&reply) {
                        let _ = out_tx.send(json);
                    }
                }
            }
        }
        "ice" => {
            if let (Some(sid), Some(cand)) = (env.session_id, env.candidate) {
                let pc_opt = peers.lock().await.get(&sid).map(|p| p.pc.clone());
                if let Some(pc) = pc_opt {
                    let _ = pc.add_ice_candidate(cand).await;
                }
            }
        }
        "bye" => {
            if let Some(sid) = env.session_id {
                let removed = {
                    let mut map = peers.lock().await;
                    let p = map.remove(&sid);
                    shared.active_sessions.store(map.len(), Ordering::Relaxed);
                    p
                };
                if let Some(peer) = removed {
                    peer.stop_flag.store(true, Ordering::Relaxed);
                    tokio::spawn(async move {
                        let _ = tokio::time::timeout(Duration::from_secs(2), peer.pc.close()).await;
                    });
                    emit_status(app, shared);
                }
            }
        }
        _ => {}
    }
}

#[allow(clippy::too_many_arguments)]
async fn create_peer_session(
    app: Option<AppHandle>,
    shared: Arc<SharedState>,
    peers: Arc<Mutex<HashMap<String, ActivePeer>>>,
    out_tx: mpsc::UnboundedSender<String>,
    ice_servers: &[StreamIceServerConfig],
    session_id: String,
    offer_sdp: String,
    target_fps: u32,
    bitrate_mbps: u32,
) -> Result<String, String> {
    let mut media_engine = MediaEngine::default();
    media_engine
        .register_default_codecs()
        .map_err(|e| format!("register_default_codecs: {e}"))?;

    let mut registry = Registry::new();
    registry = register_default_interceptors(registry, &mut media_engine)
        .map_err(|e| format!("register_default_interceptors: {e}"))?;

    let api = APIBuilder::new()
        .with_media_engine(media_engine)
        .with_interceptor_registry(registry)
        .build();

    let mut rtc_ice_servers = Vec::new();
    if ice_servers.is_empty() {
        rtc_ice_servers.push(RTCIceServer {
            urls: vec![
                "stun:stun.miwifi.com:3478".to_string(),
                "stun:stun.qq.com:3478".to_string(),
                "stun:stun.cloudflare.com:3478".to_string(),
                "stun:stun.l.google.com:19302".to_string(),
            ],
            ..Default::default()
        });
    } else {
        for s in ice_servers {
            rtc_ice_servers.push(RTCIceServer {
                urls: s.urls.clone(),
                username: s.username.clone().unwrap_or_default(),
                credential: s.credential.clone().unwrap_or_default(),
                ..Default::default()
            });
        }
    }

    let config = RTCConfiguration {
        ice_servers: rtc_ice_servers,
        ..Default::default()
    };

    let pc = Arc::new(
        api.new_peer_connection(config)
            .await
            .map_err(|e| format!("new_peer_connection: {e}"))?,
    );

    let video_track = Arc::new(TrackLocalStaticSample::new(
        RTCRtpCodecCapability {
            mime_type: MIME_TYPE_H264.to_owned(),
            clock_rate: 90000,
            ..Default::default()
        },
        "video".to_owned(),
        "issh-screen".to_owned(),
    ));

    let rtp_sender = pc
        .add_track(Arc::clone(&video_track) as Arc<dyn TrackLocal + Send + Sync>)
        .await
        .map_err(|e| format!("add_track: {e}"))?;

    let out_tx_ice = out_tx.clone();
    let sid_ice = session_id.clone();
    let dev_ice = shared.device_id.clone();
    pc.on_ice_candidate(Box::new(move |cand: Option<RTCIceCandidate>| {
        let out_tx_ice = out_tx_ice.clone();
        let sid_ice = sid_ice.clone();
        let dev_ice = dev_ice.clone();
        Box::pin(async move {
            if let Some(c) = cand {
                if let Ok(init) = c.to_json() {
                    let mut msg = SignalEnvelope::new("ice");
                    msg.session_id = Some(sid_ice);
                    msg.device_id = Some(dev_ice);
                    msg.candidate = Some(init);
                    if let Ok(json) = serde_json::to_string(&msg) {
                        let _ = out_tx_ice.send(json);
                    }
                }
            }
        })
    }));

    let stop_flag = Arc::new(AtomicBool::new(false));
    let peer_connected = Arc::new(AtomicBool::new(false));
    let desired_fps = Arc::new(AtomicU32::new(target_fps));
    let desired_bitrate = Arc::new(AtomicU32::new(bitrate_mbps));
    let desired_monitor = Arc::new(AtomicU32::new(0));
    let resolution_changed = Arc::new(AtomicBool::new(false));
    let force_keyframe = Arc::new(AtomicBool::new(true));

    // Listen for RTCP PLI / feedback from the viewer so keyframes are sent on demand
    let kf_rtcp = force_keyframe.clone();
    let stop_rtcp = stop_flag.clone();
    tokio::spawn(async move {
        while !stop_rtcp.load(Ordering::Relaxed) {
            match rtp_sender.read_rtcp().await {
                Ok((pkts, _)) => {
                    for pkt in pkts {
                        let dbg = format!("{pkt:?}");
                        if dbg.contains("PictureLossIndication") || dbg.contains("FullIntraRequest") {
                            kf_rtcp.store(true, Ordering::Relaxed);
                        }
                    }
                }
                Err(_) => break,
            }
        }
    });
    let audio_enabled = Arc::new(AtomicBool::new(true));
    let last_clipboard = Arc::new(std::sync::Mutex::new(String::new()));
    let (diag_tx, diag_rx) = mpsc::unbounded_channel::<String>();
    let diag_rx_holder = Arc::new(Mutex::new(Some(diag_rx)));

    // Handle both `control` and `audio` DataChannels
    let fps_ctrl = desired_fps.clone();
    let br_ctrl = desired_bitrate.clone();
    let mon_ctrl = desired_monitor.clone();
    let kf_ctrl = force_keyframe.clone();
    let aud_ctrl = audio_enabled.clone();
    let stop_dc = stop_flag.clone();
    let shared_dc = shared.clone();
    let clip_dc = last_clipboard.clone();
    let diag_rx_dc = diag_rx_holder.clone();
    let diag_tx_dc = diag_tx.clone();
    let res_changed_dc = resolution_changed.clone();
    let rt_dc = tokio::runtime::Handle::current();

    pc.on_data_channel(Box::new(move |dc| {
        let label = dc.label().to_string();
        let fps_ctrl = fps_ctrl.clone();
        let br_ctrl = br_ctrl.clone();
        let mon_ctrl = mon_ctrl.clone();
        let kf_ctrl = kf_ctrl.clone();
        let aud_ctrl = aud_ctrl.clone();
        let stop_dc = stop_dc.clone();
        let shared_dc = shared_dc.clone();
        let clip_dc = clip_dc.clone();
        let diag_rx_dc = diag_rx_dc.clone();
        let diag_tx_dc = diag_tx_dc.clone();
        let res_changed_dc = res_changed_dc.clone();
        let rt_dc = rt_dc.clone();

        Box::pin(async move {
            if label == "audio" {
                let dc_audio = dc.clone();
                let stop_audio = stop_dc.clone();
                let aud_flag = aud_ctrl.clone();
                let rt_audio = rt_dc.clone();
                dc.on_open(Box::new(move || {
                    let dc_audio = dc_audio.clone();
                    let stop_audio = stop_audio.clone();
                    let aud_flag = aud_flag.clone();
                    let rt_audio = rt_audio.clone();
                    Box::pin(async move {
                        let _ = std::thread::Builder::new()
                            .name("issh-stream-audio".into())
                            .spawn(move || {
                                run_wasapi_loopback_loop(stop_audio, aud_flag, |chunk| {
                                    let dc_send = dc_audio.clone();
                                    let _ = rt_audio.block_on(async move {
                                        let _ = dc_send.send(&Bytes::from(chunk)).await;
                                    });
                                });
                            });
                    })
                }));
                return;
            }

            // `control` DataChannel: send host_meta + forward host_diag + watch clipboard on open
            let dc_open = dc.clone();
            let dc_diag = dc.clone();
            let stop_clip = stop_dc.clone();
            let clip_watch = clip_dc.clone();
            let mon_count = shared_dc.monitor_count;
            let host_w = shared_dc.width;
            let host_h = shared_dc.height;
            let host_hz = shared_dc.refresh_rate;
            let diag_rx_opt = diag_rx_dc.lock().await.take();
            dc.on_open(Box::new(move || {
                let dc_open = dc_open.clone();
                let dc_diag = dc_diag.clone();
                let stop_clip = stop_clip.clone();
                let clip_watch = clip_watch.clone();
                Box::pin(async move {
                    let meta = serde_json::json!({
                        "type": "host_meta",
                        "monitorCount": mon_count,
                        "width": host_w,
                        "height": host_h,
                        "refreshRate": host_hz,
                    });
                    let _ = dc_open.send_text(meta.to_string()).await;

                    if let Some(mut rx) = diag_rx_opt {
                        tokio::spawn(async move {
                            while let Some(txt) = rx.recv().await {
                                if dc_diag.send_text(txt).await.is_err() {
                                    break;
                                }
                            }
                        });
                    }

                    // Lightweight host -> viewer clipboard sync loop
                    tokio::spawn(async move {
                        let mut interval = tokio::time::interval(Duration::from_millis(700));
                        while !stop_clip.load(Ordering::Relaxed) {
                            interval.tick().await;
                            let current = tokio::task::spawn_blocking(|| {
                                arboard::Clipboard::new()
                                    .ok()
                                    .and_then(|mut cb| cb.get_text().ok())
                            })
                            .await
                            .ok()
                            .flatten();

                            if let Some(txt) = current {
                                if !txt.is_empty() && txt.len() <= 64 * 1024 {
                                    let changed = {
                                        let mut guard = clip_watch.lock().unwrap();
                                        if *guard != txt {
                                            *guard = txt.clone();
                                            true
                                        } else {
                                            false
                                        }
                                    };
                                    if changed {
                                        let payload = serde_json::json!({
                                            "type": "clipboard_update",
                                            "text": txt,
                                        });
                                        if dc_open.send_text(payload.to_string()).await.is_err() {
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                    });
                })
            }));

            let clip_in = clip_dc.clone();
            let diag_tx_in = diag_tx_dc.clone();
            let res_changed_in = res_changed_dc.clone();
            dc.on_message(Box::new(move |msg: DataChannelMessage| {
                let fps_ctrl = fps_ctrl.clone();
                let br_ctrl = br_ctrl.clone();
                let mon_ctrl = mon_ctrl.clone();
                let kf_ctrl = kf_ctrl.clone();
                let aud_ctrl = aud_ctrl.clone();
                let clip_in = clip_in.clone();
                let diag_tx_in = diag_tx_in.clone();
                let res_changed_in = res_changed_in.clone();
                Box::pin(async move {
                    if let Ok(text) = std::str::from_utf8(&msg.data) {
                        if let Ok(cmd) = serde_json::from_str::<ControlCommand>(text) {
                            match &cmd {
                                ControlCommand::RequestKeyframe => {
                                    kf_ctrl.store(true, Ordering::Relaxed);
                                }
                                ControlCommand::SetQuality { fps, bitrate_mbps } => {
                                    if let Some(f) = fps {
                                        fps_ctrl.store((*f).clamp(15, 240), Ordering::Relaxed);
                                    }
                                    if let Some(b) = bitrate_mbps {
                                        br_ctrl.store((*b).clamp(2, 80), Ordering::Relaxed);
                                    }
                                    kf_ctrl.store(true, Ordering::Relaxed);
                                }
                                ControlCommand::SwitchMonitor { index } => {
                                    mon_ctrl.store(*index, Ordering::Relaxed);
                                    kf_ctrl.store(true, Ordering::Relaxed);
                                }
                                ControlCommand::SetResolution {
                                    width,
                                    height,
                                    refresh_rate,
                                } => {
                                    let mon = mon_ctrl.load(Ordering::Relaxed);
                                    match set_display_resolution(mon, *width, *height, *refresh_rate) {
                                        Ok(()) => {
                                            res_changed_in.store(true, Ordering::Relaxed);
                                            kf_ctrl.store(true, Ordering::Relaxed);
                                            send_diag(&diag_tx_in, "dxgi", *width, *height, 1, None);
                                        }
                                        Err(e) => {
                                            send_diag(&diag_tx_in, "dxgi", 0, 0, 0, Some(e));
                                        }
                                    }
                                }
                                ControlCommand::SetAudio { enabled } => {
                                    aud_ctrl.store(*enabled, Ordering::Relaxed);
                                }
                                ControlCommand::ClipboardSet { text } => {
                                    if let Ok(mut guard) = clip_in.lock() {
                                        *guard = text.clone();
                                    }
                                    let t = text.clone();
                                    let _ = tokio::task::spawn_blocking(move || {
                                        if let Ok(mut cb) = arboard::Clipboard::new() {
                                            let _ = cb.set_text(t);
                                        }
                                    });
                                }
                                _ => apply_input_command(&cmd),
                            }
                        }
                    }
                })
            }));
        })
    }));

    let stop_state = stop_flag.clone();
    let connected_state = peer_connected.clone();
    let kf_state = force_keyframe.clone();
    let peers_state = peers.clone();
    let shared_state = shared.clone();
    let sid_state = session_id.clone();
    let app_state = app.clone();
    pc.on_peer_connection_state_change(Box::new(move |state: RTCPeerConnectionState| {
        let stop_state = stop_state.clone();
        let connected_state = connected_state.clone();
        let kf_state = kf_state.clone();
        let peers_state = peers_state.clone();
        let shared_state = shared_state.clone();
        let sid_state = sid_state.clone();
        let app_state = app_state.clone();
        Box::pin(async move {
            if state == RTCPeerConnectionState::Connected {
                connected_state.store(true, Ordering::Relaxed);
                kf_state.store(true, Ordering::Relaxed);
            } else if matches!(
                state,
                RTCPeerConnectionState::Failed
                    | RTCPeerConnectionState::Disconnected
                    | RTCPeerConnectionState::Closed
            ) {
                connected_state.store(false, Ordering::Relaxed);
                stop_state.store(true, Ordering::Relaxed);
                let mut map = peers_state.lock().await;
                map.remove(&sid_state);
                shared_state.active_sessions.store(map.len(), Ordering::Relaxed);
                drop(map);
                emit_status(&app_state, &shared_state);
            }
        })
    }));

    let offer = RTCSessionDescription::offer(offer_sdp).map_err(|e| format!("parse offer: {e}"))?;
    pc.set_remote_description(offer)
        .await
        .map_err(|e| format!("set_remote_description: {e}"))?;

    let answer = pc
        .create_answer(None)
        .await
        .map_err(|e| format!("create_answer: {e}"))?;
    let answer_sdp = answer.sdp.clone();
    pc.set_local_description(answer)
        .await
        .map_err(|e| format!("set_local_description: {e}"))?;

    {
        let mut map = peers.lock().await;
        map.insert(
            session_id,
            ActivePeer {
                pc: pc.clone(),
                stop_flag: stop_flag.clone(),
            },
        );
        shared.active_sessions.store(map.len(), Ordering::Relaxed);
    }
    emit_status(&app, &shared);

    let rt_handle = tokio::runtime::Handle::current();
    let track_worker = video_track.clone();
    let stop_worker = stop_flag.clone();
    let connected_worker = peer_connected.clone();
    std::thread::Builder::new()
        .name("issh-stream-capture".into())
        .spawn(move || {
            capture_and_encode_loop(
                rt_handle,
                track_worker,
                stop_worker,
                connected_worker,
                desired_fps,
                desired_bitrate,
                desired_monitor,
                resolution_changed,
                force_keyframe,
                diag_tx,
            );
        })
        .map_err(|e| format!("spawn capture thread: {e}"))?;

    Ok(answer_sdp)
}

enum ActiveCapturer {
    Dxgi(DxgiCapturer),
    Gdi(GdiCapturer),
}

fn send_diag(
    diag_tx: &mpsc::UnboundedSender<String>,
    mode: &str,
    w: u32,
    h: u32,
    frames: u64,
    err: Option<String>,
) {
    let payload = serde_json::json!({
        "type": "host_diag",
        "captureMode": mode,
        "width": w,
        "height": h,
        "framesSent": frames,
        "error": err,
    });
    let _ = diag_tx.send(payload.to_string());
}

#[allow(clippy::too_many_arguments)]
fn capture_and_encode_loop(
    rt: tokio::runtime::Handle,
    track: Arc<TrackLocalStaticSample>,
    stop: Arc<AtomicBool>,
    peer_connected: Arc<AtomicBool>,
    desired_fps: Arc<AtomicU32>,
    desired_bitrate_mbps: Arc<AtomicU32>,
    desired_monitor: Arc<AtomicU32>,
    resolution_changed: Arc<AtomicBool>,
    force_keyframe: Arc<AtomicBool>,
    diag_tx: mpsc::UnboundedSender<String>,
) {
    // Wait up to 2s for DTLS/ICE Connected so the initial IDR keyframe is not dropped.
    let wait_start = Instant::now();
    while !stop.load(Ordering::Relaxed)
        && !peer_connected.load(Ordering::Relaxed)
        && wait_start.elapsed() < Duration::from_secs(2)
    {
        std::thread::sleep(Duration::from_millis(20));
    }
    if stop.load(Ordering::Relaxed) {
        return;
    }

    let mut cur_mon = desired_monitor.load(Ordering::Relaxed);
    attach_thread_to_active_input_desktop();
    let mut capturer = match DxgiCapturer::new_for_output(cur_mon) {
        Ok(c) => ActiveCapturer::Dxgi(c),
        Err(dxgi_err) => match GdiCapturer::new() {
            Ok(g) => {
                send_diag(
                    &diag_tx,
                    "gdi",
                    g.width,
                    g.height,
                    0,
                    Some(format!("DXGI 不可用，已切换 GDI: {dxgi_err}")),
                );
                ActiveCapturer::Gdi(g)
            }
            Err(gdi_err) => {
                send_diag(
                    &diag_tx,
                    "none",
                    0,
                    0,
                    0,
                    Some(format!("抓屏初始化失败: DXGI({dxgi_err}) / GDI({gdi_err})")),
                );
                return;
            }
        },
    };

    let (init_w, init_h, init_mode) = match &capturer {
        ActiveCapturer::Dxgi(c) => (c.width, c.height, "dxgi"),
        ActiveCapturer::Gdi(g) => (g.width, g.height, "gdi"),
    };
    let mut cur_w = (init_w & !1).max(2);
    let mut cur_h = (init_h & !1).max(2);
    let mut cur_fps = desired_fps.load(Ordering::Relaxed).clamp(15, 240);
    let mut cur_br = desired_bitrate_mbps.load(Ordering::Relaxed).clamp(2, 80);

    let mut encoder = match MfH264Encoder::new(cur_w, cur_h, cur_fps, cur_br * 1_000_000) {
        Ok(e) => e,
        Err(e) => {
            send_diag(
                &diag_tx,
                init_mode,
                cur_w,
                cur_h,
                0,
                Some(format!("H.264 编码器初始化失败: {e}")),
            );
            return;
        }
    };

    let mut last_bgra: Vec<u8> = Vec::new();
    let mut last_w: u32 = cur_w;
    let mut last_h: u32 = cur_h;
    let mut last_sent_at = Instant::now() - Duration::from_secs(1);
    let mut frames_sent: u64 = 0;

    while !stop.load(Ordering::Relaxed) {
        let target_mon = desired_monitor.load(Ordering::Relaxed);
        if target_mon != cur_mon {
            if let Ok(new_cap) = DxgiCapturer::new_for_output(target_mon) {
                capturer = ActiveCapturer::Dxgi(new_cap);
                cur_mon = target_mon;
                last_bgra.clear();
                force_keyframe.store(true, Ordering::Relaxed);
            }
        }

        let target_fps = desired_fps.load(Ordering::Relaxed).clamp(15, 240);
        let target_br = desired_bitrate_mbps.load(Ordering::Relaxed).clamp(2, 80);
        let frame_interval = Duration::from_micros(1_000_000 / target_fps as u64);
        let started = Instant::now();

        let mut encode_frame: Option<(u32, u32)> = None;
        match &mut capturer {
            ActiveCapturer::Dxgi(dxgi) => {
                match dxgi.capture_bgra(frame_interval.as_millis().clamp(4, 33) as u32) {
                    Ok(Some((bgra, w, h))) => {
                        last_bgra.resize(bgra.len(), 0);
                        last_bgra.copy_from_slice(bgra);
                        last_w = w;
                        last_h = h;
                        encode_frame = Some((w, h));
                    }
                    Ok(None) => {
                        if last_bgra.is_empty() {
                            if let Ok((bgra, w, h)) = dxgi.capture_gdi_bgra() {
                                last_bgra.resize(bgra.len(), 0);
                                last_bgra.copy_from_slice(bgra);
                                last_w = w;
                                last_h = h;
                                encode_frame = Some((w, h));
                            }
                        } else if force_keyframe.load(Ordering::Relaxed)
                            || last_sent_at.elapsed() >= Duration::from_millis(500)
                        {
                            encode_frame = Some((last_w, last_h));
                        }
                    }
                    Err(e) if e == "DXGI_ACCESS_LOST" => {
                        attach_thread_to_active_input_desktop();
                        std::thread::sleep(Duration::from_millis(120));
                        if let Ok(c) = DxgiCapturer::new_for_output(cur_mon) {
                            capturer = ActiveCapturer::Dxgi(c);
                            force_keyframe.store(true, Ordering::Relaxed);
                        } else if let Ok(g) = GdiCapturer::new() {
                            capturer = ActiveCapturer::Gdi(g);
                            force_keyframe.store(true, Ordering::Relaxed);
                        }
                    }
                    Err(_) => {
                        if let Ok(g) = GdiCapturer::new() {
                            capturer = ActiveCapturer::Gdi(g);
                            force_keyframe.store(true, Ordering::Relaxed);
                        } else {
                            std::thread::sleep(Duration::from_millis(50));
                        }
                    }
                }
            }
            ActiveCapturer::Gdi(gdi) => {
                attach_thread_to_active_input_desktop();
                if let Ok((bgra, w, h)) = gdi.capture_bgra() {
                    last_bgra.resize(bgra.len(), 0);
                    last_bgra.copy_from_slice(bgra);
                    last_w = w;
                    last_h = h;
                    encode_frame = Some((w, h));
                } else {
                    std::thread::sleep(Duration::from_millis(33));
                }
            }
        }

        if let Some((w, h)) = encode_frame {
            let ew = (w & !1).max(2);
            let eh = (h & !1).max(2);
            if ew != cur_w || eh != cur_h || target_fps != cur_fps || target_br != cur_br {
                if let Ok(new_enc) =
                    MfH264Encoder::new(ew, eh, target_fps, target_br * 1_000_000)
                {
                    encoder = new_enc;
                    cur_w = ew;
                    cur_h = eh;
                    cur_fps = target_fps;
                    cur_br = target_br;
                    force_keyframe.store(true, Ordering::Relaxed);
                }
            }
            if force_keyframe.swap(false, Ordering::Relaxed) {
                encoder.force_keyframe();
            }
            match encoder.encode_bgra(&last_bgra, w, h) {
                Ok(Some(annexb)) => {
                    let sample = Sample {
                        data: Bytes::from(annexb),
                        duration: frame_interval,
                        ..Default::default()
                    };
                    let t = track.clone();
                    match rt.block_on(async move { t.write_sample(&sample).await }) {
                        Ok(()) => {
                            frames_sent += 1;
                            last_sent_at = Instant::now();
                            if frames_sent == 1 {
                                let mode = match &capturer {
                                    ActiveCapturer::Dxgi(_) => "dxgi",
                                    ActiveCapturer::Gdi(_) => "gdi",
                                };
                                send_diag(&diag_tx, mode, ew, eh, frames_sent, None);
                            }
                        }
                        Err(e) => {
                            if frames_sent == 0 {
                                send_diag(
                                    &diag_tx,
                                    init_mode,
                                    ew,
                                    eh,
                                    0,
                                    Some(format!("RTP 发送失败: {e}")),
                                );
                            }
                        }
                    }
                }
                Ok(None) => {}
                Err(e) => {
                    if frames_sent == 0 {
                        send_diag(
                            &diag_tx,
                            init_mode,
                            ew,
                            eh,
                            0,
                            Some(format!("H.264 编码失败: {e}")),
                        );
                    }
                }
            }
        }

        let elapsed = started.elapsed();
        if elapsed < frame_interval {
            let rem = frame_interval - elapsed;
            // Avoid Windows 15.6ms default sleep quantization on high-refresh (>60Hz) streams
            if rem >= Duration::from_millis(16) {
                std::thread::sleep(rem);
            }
        }
    }

    if resolution_changed.swap(false, Ordering::Relaxed) {
        restore_display_resolution(cur_mon);
    }
}

fn load_or_create_device_id() -> String {
    if let Some(cfg) = load_service_config() {
        let trimmed = cfg.device_id.trim();
        if trimmed.len() >= 8 {
            return trimmed.to_string();
        }
    }
    let dir = std::env::var("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("ISSH");
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join("stream_device_id");
    if let Ok(existing) = std::fs::read_to_string(&path) {
        let trimmed = existing.trim();
        if trimmed.len() >= 8 {
            return trimmed.to_string();
        }
    }
    let id = format!(
        "ISSH-{}",
        uuid::Uuid::new_v4()
            .simple()
            .to_string()
            .chars()
            .take(10)
            .collect::<String>()
            .to_uppercase()
    );
    let _ = std::fs::write(&path, &id);
    id
}

fn detect_local_ips() -> Vec<String> {
    let mut ips = Vec::new();
    if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
        if sock.connect("8.8.8.8:80").is_ok() {
            if let Ok(addr) = sock.local_addr() {
                ips.push(addr.ip().to_string());
            }
        }
    }
    ips
}
