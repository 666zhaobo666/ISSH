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

use super::windows_capture::{probe_display_hardware, DxgiCapturer};
use super::windows_encoder::MfH264Encoder;
use super::windows_input::{apply_input_command, ControlCommand};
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

struct SharedState {
    device_id: String,
    name: Mutex<String>,
    gpu_name: String,
    width: u32,
    height: u32,
    refresh_rate: u32,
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
        let hw = probe_display_hardware();
        let device_id = load_or_create_device_id();
        let default_name = std::env::var("COMPUTERNAME")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "Windows-PC".to_string());
        Self {
            shared: Arc::new(SharedState {
                device_id,
                name: Mutex::new(default_name),
                gpu_name: hw.gpu_name,
                width: hw.width,
                height: hw.height,
                refresh_rate: hw.refresh_rate,
                running: AtomicBool::new(false),
                connected: AtomicBool::new(false),
                active_sessions: AtomicUsize::new(0),
                last_error: Mutex::new(None),
            }),
            stop_tx: None,
            task: None,
        }
    }

    pub fn info(&self) -> StreamHostInfo {
        let name = self
            .shared
            .name
            .try_lock()
            .map(|g| g.clone())
            .unwrap_or_else(|_| "Windows-PC".to_string());
        let last_error = self
            .shared
            .last_error
            .try_lock()
            .ok()
            .and_then(|g| g.clone());
        StreamHostInfo {
            supported: true,
            device_id: self.shared.device_id.clone(),
            name,
            os_type: "windows".to_string(),
            gpu_name: self.shared.gpu_name.clone(),
            width: self.shared.width,
            height: self.shared.height,
            refresh_rate: self.shared.refresh_rate,
            running: self.shared.running.load(Ordering::Relaxed),
            connected: self.shared.connected.load(Ordering::Relaxed),
            active_sessions: self.shared.active_sessions.load(Ordering::Relaxed),
            last_error,
        }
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
            run_host_loop(app, shared, server_url, token, access_code, ice_servers, stop_rx).await;
        });
        self.task = Some(handle);
        Ok(self.info())
    }

    pub async fn stop(&mut self) {
        if let Some(tx) = self.stop_tx.take() {
            let _ = tx.send(true);
        }
        if let Some(handle) = self.task.take() {
            let _ = handle.await;
        }
        self.shared.running.store(false, Ordering::Relaxed);
        self.shared.connected.store(false, Ordering::Relaxed);
        self.shared.active_sessions.store(0, Ordering::Relaxed);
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

fn emit_status(app: &AppHandle, shared: &SharedState) {
    let name = shared
        .name
        .try_lock()
        .map(|g| g.clone())
        .unwrap_or_else(|_| "Windows-PC".to_string());
    let last_error = shared.last_error.try_lock().ok().and_then(|g| g.clone());
    let info = StreamHostInfo {
        supported: true,
        device_id: shared.device_id.clone(),
        name,
        os_type: "windows".to_string(),
        gpu_name: shared.gpu_name.clone(),
        width: shared.width,
        height: shared.height,
        refresh_rate: shared.refresh_rate,
        running: shared.running.load(Ordering::Relaxed),
        connected: shared.connected.load(Ordering::Relaxed),
        active_sessions: shared.active_sessions.load(Ordering::Relaxed),
        last_error,
    };
    let _ = app.emit("stream-host-status", info);
}

async fn run_host_loop(
    app: AppHandle,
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

                // Register device immediately
                let name = shared.name.lock().await.clone();
                let reg = SignalEnvelope {
                    msg_type: "register".to_string(),
                    session_id: None,
                    device_id: Some(shared.device_id.clone()),
                    name: Some(name),
                    os_type: Some("windows".to_string()),
                    gpu_name: Some(shared.gpu_name.clone()),
                    width: Some(shared.width),
                    height: Some(shared.height),
                    refresh_rate: Some(shared.refresh_rate),
                    local_ips: Some(detect_local_ips()),
                    access_code: access_code.clone(),
                    sdp: None,
                    candidate: None,
                    target_fps: None,
                    max_bitrate_mbps: None,
                    code: None,
                    message: None,
                };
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

                // Tear down all active peers on disconnect/stop
                {
                    let mut map = peers.lock().await;
                    for (_, peer) in map.drain() {
                        peer.stop_flag.store(true, Ordering::Relaxed);
                        let _ = peer.pc.close().await;
                    }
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
    app: &AppHandle,
    shared: &Arc<SharedState>,
    peers: &Arc<Mutex<HashMap<String, ActivePeer>>>,
    out_tx: &mpsc::UnboundedSender<String>,
    ice_servers: &[StreamIceServerConfig],
    env: SignalEnvelope,
) {
    match env.msg_type.as_str() {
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
                    let reply = SignalEnvelope {
                        msg_type: "answer".to_string(),
                        session_id: Some(session_id),
                        device_id: Some(shared.device_id.clone()),
                        name: None,
                        os_type: None,
                        gpu_name: None,
                        width: None,
                        height: None,
                        refresh_rate: None,
                        local_ips: None,
                        access_code: None,
                        sdp: Some(answer_sdp),
                        candidate: None,
                        target_fps: None,
                        max_bitrate_mbps: None,
                        code: None,
                        message: None,
                    };
                    if let Ok(json) = serde_json::to_string(&reply) {
                        let _ = out_tx.send(json);
                    }
                }
                Err(err) => {
                    let reply = SignalEnvelope {
                        msg_type: "error".to_string(),
                        session_id: Some(session_id),
                        device_id: Some(shared.device_id.clone()),
                        name: None,
                        os_type: None,
                        gpu_name: None,
                        width: None,
                        height: None,
                        refresh_rate: None,
                        local_ips: None,
                        access_code: None,
                        sdp: None,
                        candidate: None,
                        target_fps: None,
                        max_bitrate_mbps: None,
                        code: Some("PEER_INIT_FAILED".to_string()),
                        message: Some(err),
                    };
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
                if let Some(peer) = peers.lock().await.remove(&sid) {
                    peer.stop_flag.store(true, Ordering::Relaxed);
                    let _ = peer.pc.close().await;
                    let count = peers.lock().await.len();
                    shared.active_sessions.store(count, Ordering::Relaxed);
                    emit_status(app, shared);
                }
            }
        }
        _ => {}
    }
}

#[allow(clippy::too_many_arguments)]
async fn create_peer_session(
    app: AppHandle,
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
            ..Default::default()
        },
        "video".to_owned(),
        "issh-screen".to_owned(),
    ));

    pc.add_track(Arc::clone(&video_track) as Arc<dyn TrackLocal + Send + Sync>)
        .await
        .map_err(|e| format!("add_track: {e}"))?;

    // Relay local ICE candidates to signaling server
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
                    let msg = SignalEnvelope {
                        msg_type: "ice".to_string(),
                        session_id: Some(sid_ice),
                        device_id: Some(dev_ice),
                        name: None,
                        os_type: None,
                        gpu_name: None,
                        width: None,
                        height: None,
                        refresh_rate: None,
                        local_ips: None,
                        access_code: None,
                        sdp: None,
                        candidate: Some(init),
                        target_fps: None,
                        max_bitrate_mbps: None,
                        code: None,
                        message: None,
                    };
                    if let Ok(json) = serde_json::to_string(&msg) {
                        let _ = out_tx_ice.send(json);
                    }
                }
            }
        })
    }));

    let stop_flag = Arc::new(AtomicBool::new(false));
    let desired_fps = Arc::new(AtomicU32::new(target_fps));
    let desired_bitrate = Arc::new(AtomicU32::new(bitrate_mbps));

    // Handle control DataChannel for mouse/keyboard/quality updates
    let fps_ctrl = desired_fps.clone();
    let br_ctrl = desired_bitrate.clone();
    pc.on_data_channel(Box::new(move |dc| {
        let fps_ctrl = fps_ctrl.clone();
        let br_ctrl = br_ctrl.clone();
        Box::pin(async move {
            dc.on_message(Box::new(move |msg: DataChannelMessage| {
                let fps_ctrl = fps_ctrl.clone();
                let br_ctrl = br_ctrl.clone();
                Box::pin(async move {
                    if let Ok(text) = std::str::from_utf8(&msg.data) {
                        if let Ok(cmd) = serde_json::from_str::<ControlCommand>(text) {
                            match &cmd {
                                ControlCommand::SetQuality { fps, bitrate_mbps } => {
                                    if let Some(f) = fps {
                                        fps_ctrl.store((*f).clamp(15, 240), Ordering::Relaxed);
                                    }
                                    if let Some(b) = bitrate_mbps {
                                        br_ctrl.store((*b).clamp(2, 80), Ordering::Relaxed);
                                    }
                                }
                                _ => apply_input_command(&cmd),
                            }
                        }
                    }
                })
            }));
        })
    }));

    // Clean up on peer disconnect/failure
    let stop_state = stop_flag.clone();
    let peers_state = peers.clone();
    let shared_state = shared.clone();
    let sid_state = session_id.clone();
    let app_state = app.clone();
    pc.on_peer_connection_state_change(Box::new(move |state: RTCPeerConnectionState| {
        let stop_state = stop_state.clone();
        let peers_state = peers_state.clone();
        let shared_state = shared_state.clone();
        let sid_state = sid_state.clone();
        let app_state = app_state.clone();
        Box::pin(async move {
            if matches!(
                state,
                RTCPeerConnectionState::Failed
                    | RTCPeerConnectionState::Disconnected
                    | RTCPeerConnectionState::Closed
            ) {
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

    // Register peer and spawn dedicated DXGI capture + H.264 encode thread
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
    std::thread::Builder::new()
        .name("issh-stream-capture".into())
        .spawn(move || {
            capture_and_encode_loop(
                rt_handle,
                track_worker,
                stop_worker,
                desired_fps,
                desired_bitrate,
            );
        })
        .map_err(|e| format!("spawn capture thread: {e}"))?;

    Ok(answer_sdp)
}

fn capture_and_encode_loop(
    rt: tokio::runtime::Handle,
    track: Arc<TrackLocalStaticSample>,
    stop: Arc<AtomicBool>,
    desired_fps: Arc<AtomicU32>,
    desired_bitrate_mbps: Arc<AtomicU32>,
) {
    let mut capturer = match DxgiCapturer::new() {
        Ok(c) => c,
        Err(_) => return,
    };

    let mut cur_w = capturer.width & !1;
    let mut cur_h = capturer.height & !1;
    let mut cur_fps = desired_fps.load(Ordering::Relaxed).clamp(15, 240);
    let mut cur_br = desired_bitrate_mbps.load(Ordering::Relaxed).clamp(2, 80);

    let mut encoder = match MfH264Encoder::new(cur_w, cur_h, cur_fps, cur_br * 1_000_000) {
        Ok(e) => e,
        Err(_) => return,
    };

    while !stop.load(Ordering::Relaxed) {
        let target_fps = desired_fps.load(Ordering::Relaxed).clamp(15, 240);
        let target_br = desired_bitrate_mbps.load(Ordering::Relaxed).clamp(2, 80);
        let frame_interval = Duration::from_micros(1_000_000 / target_fps as u64);
        let started = Instant::now();

        match capturer.capture_bgra(frame_interval.as_millis().clamp(4, 33) as u32) {
            Ok(Some((bgra, w, h))) => {
                let ew = w & !1;
                let eh = h & !1;
                if ew != cur_w || eh != cur_h || target_fps != cur_fps || target_br != cur_br {
                    if let Ok(new_enc) =
                        MfH264Encoder::new(ew, eh, target_fps, target_br * 1_000_000)
                    {
                        encoder = new_enc;
                        cur_w = ew;
                        cur_h = eh;
                        cur_fps = target_fps;
                        cur_br = target_br;
                    }
                }
                if let Ok(Some(annexb)) = encoder.encode_bgra(bgra, w, h) {
                    let sample = Sample {
                        data: Bytes::from(annexb),
                        duration: frame_interval,
                        ..Default::default()
                    };
                    let t = track.clone();
                    let _ = rt.block_on(async move { t.write_sample(&sample).await });
                }
            }
            Ok(None) => {
                // Static desktop — no frame change
            }
            Err(e) if e == "DXGI_ACCESS_LOST" => {
                std::thread::sleep(Duration::from_millis(120));
                if let Ok(c) = DxgiCapturer::new() {
                    capturer = c;
                }
            }
            Err(_) => {
                std::thread::sleep(Duration::from_millis(50));
            }
        }

        let elapsed = started.elapsed();
        if elapsed < frame_interval {
            std::thread::sleep(frame_interval - elapsed);
        }
    }
}

fn load_or_create_device_id() -> String {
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
