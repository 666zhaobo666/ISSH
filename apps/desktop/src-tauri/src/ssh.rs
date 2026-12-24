use crate::metrics::{MetricsTracker, SystemMetrics, METRICS_PROBE_CMD};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use russh::client::{self, AuthResult, Config, Handle, KeyboardInteractiveAuthResponse};
use russh::keys::{decode_secret_key, HashAlg, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::ChannelMsg;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::{mpsc, oneshot, Mutex, RwLock};
use uuid::Uuid;

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AuthMethodInput {
    Auto {
        password: Option<String>,
    },
    Password {
        password: String,
    },
    PrivateKey {
        #[serde(rename = "privateKey")]
        private_key: String,
        passphrase: Option<String>,
    },
    Agent,
    KeyboardInteractive,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AuthPromptItemPayload {
    prompt: String,
    echo: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AuthPromptPayload {
    request_id: String,
    host: String,
    username: String,
    name: String,
    instructions: String,
    prompts: Vec<AuthPromptItemPayload>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectConfigInput {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth: AuthMethodInput,
    pub jump_host: Option<Box<ConnectConfigInput>>,
    #[serde(default)]
    pub enable_mosh: bool,
    pub mosh_port_range: Option<String>,
    pub mosh_server_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnownHostEntry {
    pub host_key: String,
    pub key_type: String,
    pub fingerprint: String,
    pub trusted_at: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct HostKeyVerifyPayload {
    request_id: String,
    host: String,
    port: u16,
    key_type: String,
    fingerprint: String,
    changed: bool,
    previous_fingerprint: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: Option<u32>,
    pub timed_out: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PtyDataPayload {
    pub(crate) session_id: String,
    pub(crate) data_b64: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StatusPayload {
    pub(crate) session_id: String,
    pub(crate) status: String,
    pub(crate) error: Option<String>,
}

pub(crate) enum PtyCmd {
    Write(Vec<u8>),
    Resize(u32, u32),
    Close,
}

struct KnownHostStore {
    entries: RwLock<Option<HashMap<String, KnownHostEntry>>>,
    pending: Mutex<HashMap<String, oneshot::Sender<String>>>,
}

impl Default for KnownHostStore {
    fn default() -> Self {
        Self {
            entries: RwLock::new(None),
            pending: Mutex::new(HashMap::new()),
        }
    }
}

impl KnownHostStore {
    fn storage_path(app: &AppHandle) -> Option<PathBuf> {
        app.path()
            .app_data_dir()
            .ok()
            .map(|dir| dir.join("known_hosts.json"))
    }

    async fn ensure_loaded(&self, app: &AppHandle) {
        if self.entries.read().await.is_some() {
            return;
        }
        let mut map = HashMap::new();
        if let Some(path) = Self::storage_path(app) {
            if let Ok(raw) = std::fs::read_to_string(&path) {
                if let Ok(list) = serde_json::from_str::<Vec<KnownHostEntry>>(&raw) {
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
            let list: Vec<&KnownHostEntry> = map.values().collect();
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
        key_type: String,
        fingerprint: String,
    ) -> bool {
        self.ensure_loaded(app).await;
        let host_key = crate::net_utils::format_host_port(host, port);
        let previous = {
            let guard = self.entries.read().await;
            guard.as_ref().and_then(|m| m.get(&host_key).cloned())
        };

        if let Some(ref existing) = previous {
            if existing.fingerprint == fingerprint {
                return true;
            }
        }

        let request_id = Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel::<String>();
        self.pending.lock().await.insert(request_id.clone(), tx);

        let _ = app.emit(
            "ssh-host-key-verify",
            HostKeyVerifyPayload {
                request_id: request_id.clone(),
                host: host.to_string(),
                port,
                key_type: key_type.clone(),
                fingerprint: fingerprint.clone(),
                changed: previous.is_some(),
                previous_fingerprint: previous.map(|p| p.fingerprint),
            },
        );

        let decision = match tokio::time::timeout(Duration::from_secs(120), rx).await {
            Ok(Ok(d)) => d,
            _ => {
                self.pending.lock().await.remove(&request_id);
                "reject".to_string()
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
                        KnownHostEntry {
                            host_key,
                            key_type,
                            fingerprint,
                            trusted_at: now,
                        },
                    );
                }
            }
            self.save_to_disk(app).await;
            return true;
        }

        decision == "once"
    }
}

struct ClientHandler {
    app: AppHandle,
    host: String,
    port: u16,
    known_hosts: Arc<KnownHostStore>,
    reverse_targets: Arc<RwLock<HashMap<u32, String>>>,
}

impl client::Handler for ClientHandler {
    type Error = russh::Error;

    fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> impl std::future::Future<Output = Result<bool, Self::Error>> + Send {
        let pub_key = server_public_key.public_key();
        let key_type = pub_key.algorithm().as_str().to_string();
        let fingerprint = pub_key.fingerprint(HashAlg::Sha256).to_string();
        let app = self.app.clone();
        let host = self.host.clone();
        let port = self.port;
        let known_hosts = self.known_hosts.clone();
        async move {
            Ok(known_hosts
                .verify_or_prompt(&app, &host, port, key_type, fingerprint)
                .await)
        }
    }

    fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: russh::Channel<russh::client::Msg>,
        _connected_address: &str,
        connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: russh::client::ChannelOpenHandle,
        _session: &mut russh::client::Session,
    ) -> impl std::future::Future<Output = Result<(), Self::Error>> + Send {
        let targets = self.reverse_targets.clone();
        async move {
            reply.accept().await;
            let local_target = {
                let guard = targets.read().await;
                guard.get(&connected_port).cloned()
            };
            if let Some(target_addr) = local_target {
                tokio::spawn(async move {
                    if let Ok(mut tcp) = tokio::net::TcpStream::connect(&target_addr).await {
                        let mut ssh_stream = channel.into_stream();
                        let _ = tokio::io::copy_bidirectional(&mut ssh_stream, &mut tcp).await;
                    }
                });
            }
            Ok(())
        }
    }
}

pub struct SshSession {
    handle: Arc<Mutex<Handle<ClientHandler>>>,
    _jump_handle: Option<Arc<Mutex<Handle<ClientHandler>>>>,
    pty_tx: mpsc::UnboundedSender<PtyCmd>,
    metrics_tracker: Mutex<MetricsTracker>,
    sftp: Mutex<Option<Arc<russh_sftp::client::SftpSession>>>,
    reverse_targets: Arc<RwLock<HashMap<u32, String>>>,
    local_forwards: Mutex<HashMap<u16, tokio::task::JoinHandle<()>>>,
}

#[derive(Default)]
pub struct SshManager {
    sessions: RwLock<HashMap<String, Arc<SshSession>>>,
    known_hosts: Arc<KnownHostStore>,
    pending_auth_prompts: Arc<Mutex<HashMap<String, oneshot::Sender<Option<Vec<String>>>>>>,
    active_streams: Arc<Mutex<HashMap<String, oneshot::Sender<()>>>>,
}

impl SshManager {
    pub async fn get_session(&self, session_id: &str) -> Result<Arc<SshSession>, String> {
        self.sessions
            .read()
            .await
            .get(session_id)
            .cloned()
            .ok_or_else(|| format!("Session not found: {session_id}"))
    }
}

impl SshSession {
    pub async fn get_sftp(&self) -> Result<Arc<russh_sftp::client::SftpSession>, String> {
        let mut guard = self.sftp.lock().await;
        if let Some(existing) = guard.as_ref() {
            return Ok(existing.clone());
        }

        let channel = {
            let handle = self.handle.lock().await;
            handle
                .channel_open_session()
                .await
                .map_err(|e| format!("Failed to open SFTP session channel: {e}"))?
        };
        channel
            .request_subsystem(true, "sftp")
            .await
            .map_err(|e| format!("Failed to request SFTP subsystem: {e}"))?;

        let sftp = russh_sftp::client::SftpSession::new(channel.into_stream())
            .await
            .map_err(|e| format!("Failed to initialize SFTP session: {e}"))?;
        let arc = Arc::new(sftp);
        *guard = Some(arc.clone());
        Ok(arc)
    }
}

async fn try_auth_agent(
    handle: &mut Handle<ClientHandler>,
    username: &str,
) -> Result<bool, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (handle, username);
        return Err("SSH Agent 仅在桌面端（Windows / macOS / Linux）可用".to_string());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        use russh::keys::agent::client::AgentClient;

        let best_hash = handle
            .best_supported_rsa_hash()
            .await
            .map_err(|e| format!("Key hash negotiation error: {e}"))?
            .flatten();

        #[cfg(target_os = "windows")]
        {
            // 1. Windows OpenSSH Authentication Agent (Named Pipe)
            if let Ok(mut agent) =
                AgentClient::connect_named_pipe(r"\\.\pipe\openssh-ssh-agent").await
            {
                if let Ok(identities) = agent.request_identities().await {
                    for key in identities {
                        if let Ok(AuthResult::Success) = handle
                            .authenticate_publickey_with(
                                username,
                                key.public_key().into_owned(),
                                best_hash,
                                &mut agent,
                            )
                            .await
                        {
                            return Ok(true);
                        }
                    }
                }
            }
            // 2. Fallback: PuTTY Pageant
            if let Ok(mut agent) = AgentClient::connect_pageant().await {
                if let Ok(identities) = agent.request_identities().await {
                    for key in identities {
                        if let Ok(AuthResult::Success) = handle
                            .authenticate_publickey_with(
                                username,
                                key.public_key().into_owned(),
                                best_hash,
                                &mut agent,
                            )
                            .await
                        {
                            return Ok(true);
                        }
                    }
                }
            }
            return Ok(false);
        }

        #[cfg(not(target_os = "windows"))]
        {
            if let Ok(mut agent) = AgentClient::connect_env().await {
                if let Ok(identities) = agent.request_identities().await {
                    for key in identities {
                        if let Ok(AuthResult::Success) = handle
                            .authenticate_publickey_with(
                                username,
                                key.public_key().into_owned(),
                                best_hash,
                                &mut agent,
                            )
                            .await
                        {
                            return Ok(true);
                        }
                    }
                }
            }
            return Ok(false);
        }
    }
}

async fn try_auth_local_default_keys(
    handle: &mut Handle<ClientHandler>,
    username: &str,
) -> bool {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (handle, username);
        return false;
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let Ok(home) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) else {
            return false;
        };
        let ssh_dir = PathBuf::from(home).join(".ssh");
        let best_hash = handle
            .best_supported_rsa_hash()
            .await
            .ok()
            .flatten()
            .flatten();
        for fname in ["id_ed25519", "id_ecdsa", "id_rsa"] {
            let p = ssh_dir.join(fname);
            if let Ok(raw) = std::fs::read_to_string(&p) {
                if let Ok(key_pair) = decode_secret_key(&raw, None) {
                    if let Ok(AuthResult::Success) = handle
                        .authenticate_publickey(
                            username.to_string(),
                            PrivateKeyWithHashAlg::new(Arc::new(key_pair), best_hash),
                        )
                        .await
                    {
                        return true;
                    }
                }
            }
        }
        false
    }
}

async fn try_auth_keyboard_interactive(
    app: &AppHandle,
    pending_prompts: &Arc<Mutex<HashMap<String, oneshot::Sender<Option<Vec<String>>>>>>,
    handle: &mut Handle<ClientHandler>,
    host: &str,
    username: &str,
) -> Result<bool, String> {
    let mut resp = handle
        .authenticate_keyboard_interactive_start(username.to_string(), None)
        .await
        .map_err(|e| format!("Keyboard-interactive auth error: {e}"))?;

    loop {
        match resp {
            KeyboardInteractiveAuthResponse::Success => return Ok(true),
            KeyboardInteractiveAuthResponse::Failure { .. } => return Ok(false),
            KeyboardInteractiveAuthResponse::InfoRequest {
                name,
                instructions,
                prompts,
            } => {
                if prompts.is_empty() {
                    resp = handle
                        .authenticate_keyboard_interactive_respond(vec![])
                        .await
                        .map_err(|e| format!("Keyboard-interactive respond error: {e}"))?;
                    continue;
                }
                let request_id = Uuid::new_v4().to_string();
                let (tx, rx) = oneshot::channel::<Option<Vec<String>>>();
                pending_prompts.lock().await.insert(request_id.clone(), tx);

                let _ = app.emit(
                    "ssh-auth-prompt",
                    AuthPromptPayload {
                        request_id: request_id.clone(),
                        host: host.to_string(),
                        username: username.to_string(),
                        name,
                        instructions,
                        prompts: prompts
                            .into_iter()
                            .map(|p| AuthPromptItemPayload {
                                prompt: p.prompt,
                                echo: p.echo,
                            })
                            .collect(),
                    },
                );

                let answers_opt = match tokio::time::timeout(Duration::from_secs(120), rx).await {
                    Ok(Ok(ans)) => ans,
                    _ => {
                        pending_prompts.lock().await.remove(&request_id);
                        return Err("交互式认证已超时或取消".to_string());
                    }
                };
                let Some(answers) = answers_opt else {
                    return Err("已取消交互式认证".to_string());
                };
                resp = handle
                    .authenticate_keyboard_interactive_respond(answers)
                    .await
                    .map_err(|e| format!("Keyboard-interactive respond error: {e}"))?;
            }
        }
    }
}

async fn authenticate_handle(
    app: &AppHandle,
    pending_prompts: &Arc<Mutex<HashMap<String, oneshot::Sender<Option<Vec<String>>>>>>,
    handle: &mut Handle<ClientHandler>,
    host: &str,
    username: &str,
    auth: AuthMethodInput,
) -> Result<(), String> {
    match auth {
        AuthMethodInput::Auto { password } => {
            if matches!(try_auth_agent(handle, username).await, Ok(true)) {
                return Ok(());
            }
            if try_auth_local_default_keys(handle, username).await {
                return Ok(());
            }
            if let Some(pw) = password {
                if !pw.is_empty() {
                    if let Ok(res) = handle.authenticate_password(username.to_string(), pw).await {
                        match res {
                            AuthResult::Success => return Ok(()),
                            AuthResult::Failure {
                                partial_success: true,
                                ..
                            } => {
                                if try_auth_keyboard_interactive(
                                    app,
                                    pending_prompts,
                                    handle,
                                    host,
                                    username,
                                )
                                .await?
                                {
                                    return Ok(());
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }
            if try_auth_keyboard_interactive(app, pending_prompts, handle, host, username).await? {
                return Ok(());
            }
            Err("自动认证失败（Agent / 本地默认密钥 / 密码 / 交互式认证均未通过）".to_string())
        }
        AuthMethodInput::Password { password } => {
            let res = handle
                .authenticate_password(username.to_string(), password)
                .await
                .map_err(|e| format!("Password auth error: {e}"))?;
            match res {
                AuthResult::Success => Ok(()),
                AuthResult::Failure {
                    partial_success: true,
                    ..
                } => {
                    if try_auth_keyboard_interactive(app, pending_prompts, handle, host, username)
                        .await?
                    {
                        Ok(())
                    } else {
                        Err("二次验证（2FA）失败".to_string())
                    }
                }
                _ => {
                    // Fallback to keyboard-interactive for PAM-only servers
                    if try_auth_keyboard_interactive(app, pending_prompts, handle, host, username)
                        .await
                        .unwrap_or(false)
                    {
                        Ok(())
                    } else {
                        Err("Authentication failed".to_string())
                    }
                }
            }
        }
        AuthMethodInput::PrivateKey {
            private_key,
            passphrase,
        } => {
            let key_pair = decode_secret_key(&private_key, passphrase.as_deref())
                .map_err(|e| format!("Invalid private key: {e}"))?;
            let best_hash = handle
                .best_supported_rsa_hash()
                .await
                .map_err(|e| format!("Key hash negotiation error: {e}"))?
                .flatten();
            let res = handle
                .authenticate_publickey(
                    username.to_string(),
                    PrivateKeyWithHashAlg::new(Arc::new(key_pair), best_hash),
                )
                .await
                .map_err(|e| format!("Public key auth error: {e}"))?;
            match res {
                AuthResult::Success => Ok(()),
                AuthResult::Failure {
                    partial_success: true,
                    ..
                } => {
                    if try_auth_keyboard_interactive(app, pending_prompts, handle, host, username)
                        .await?
                    {
                        Ok(())
                    } else {
                        Err("私钥通过但二次验证（2FA）失败".to_string())
                    }
                }
                _ => Err("Authentication failed".to_string()),
            }
        }
        AuthMethodInput::Agent => {
            if try_auth_agent(handle, username).await? {
                Ok(())
            } else {
                Err("SSH Agent 认证失败（请确认本机 OpenSSH Agent / Pageant 已启动并加载了对应密钥）".to_string())
            }
        }
        AuthMethodInput::KeyboardInteractive => {
            if try_auth_keyboard_interactive(app, pending_prompts, handle, host, username).await? {
                Ok(())
            } else {
                Err("交互式认证失败".to_string())
            }
        }
    }
}

#[tauri::command]
pub async fn ssh_connect(
    app: AppHandle,
    state: State<'_, SshManager>,
    config: ConnectConfigInput,
    cols: u32,
    rows: u32,
) -> Result<String, String> {
    let session_id = Uuid::new_v4().to_string();

    let russh_cfg = Arc::new(Config {
        inactivity_timeout: None,
        keepalive_interval: Some(Duration::from_secs(15)),
        keepalive_max: 8,
        ..Default::default()
    });

    let reverse_targets = Arc::new(RwLock::new(HashMap::new()));
    let target_handler = ClientHandler {
        app: app.clone(),
        host: config.host.clone(),
        port: config.port,
        known_hosts: state.known_hosts.clone(),
        reverse_targets: reverse_targets.clone(),
    };

    let (mut handle, jump_handle_opt) = if let Some(jump) = config.jump_host {
        let jump_handler = ClientHandler {
            app: app.clone(),
            host: jump.host.clone(),
            port: jump.port,
            known_hosts: state.known_hosts.clone(),
            reverse_targets: Arc::new(RwLock::new(HashMap::new())),
        };
        let (jump_tcp, _) = crate::net_utils::connect_tcp_smart(&jump.host, jump.port, 15).await?;
        let mut jump_handle = tokio::time::timeout(
            Duration::from_secs(130),
            client::connect_stream(russh_cfg.clone(), jump_tcp, jump_handler),
        )
        .await
        .map_err(|_| "Jump host SSH connection timed out".to_string())?
        .map_err(|e| format!("Jump host connect failed: {e}"))?;

        authenticate_handle(
            &app,
            &state.pending_auth_prompts,
            &mut jump_handle,
            &jump.host,
            &jump.username,
            jump.auth,
        )
        .await
        .map_err(|e| format!("Jump host auth failed: {e}"))?;

        let tunnel_channel = jump_handle
            .channel_open_direct_tcpip(
                crate::net_utils::sanitize_host(&config.host),
                config.port as u32,
                "127.0.0.1",
                0,
            )
            .await
            .map_err(|e| format!("Jump host tunnel channel failed: {e}"))?;

        let target_handle = tokio::time::timeout(
            Duration::from_secs(130),
            client::connect_stream(russh_cfg, tunnel_channel.into_stream(), target_handler),
        )
        .await
        .map_err(|_| "Target SSH connection via jump host timed out".to_string())?
        .map_err(|e| format!("Target SSH connect via jump host failed: {e}"))?;

        (target_handle, Some(Arc::new(Mutex::new(jump_handle))))
    } else {
        let (target_tcp, _) = crate::net_utils::connect_tcp_smart(&config.host, config.port, 15).await?;
        let target_handle = tokio::time::timeout(
            Duration::from_secs(130),
            client::connect_stream(russh_cfg, target_tcp, target_handler),
        )
        .await
        .map_err(|_| "SSH connection timed out".to_string())?
        .map_err(|e| format!("SSH connect failed: {e}"))?;
        (target_handle, None)
    };

    authenticate_handle(
        &app,
        &state.pending_auth_prompts,
        &mut handle,
        &config.host,
        &config.username,
        config.auth,
    )
    .await?;

    let (pty_tx, pty_rx) = mpsc::unbounded_channel::<PtyCmd>();
    let mut pty_rx_opt = Some(pty_rx);
    let mut mosh_active = false;
    let mut mosh_status_event: Option<crate::mosh::MoshStatusPayload> = None;

    if config.enable_mosh {
        match crate::mosh::mosh_ssh_handshake(
            &handle,
            config.mosh_port_range.as_deref(),
            config.mosh_server_path.as_deref(),
        )
        .await
        {
            Ok(params) => {
                let rx = pty_rx_opt.take().expect("pty_rx available");
                match crate::mosh::spawn_mosh_udp_session(
                    app.clone(),
                    session_id.clone(),
                    config.host.clone(),
                    params,
                    cols,
                    rows,
                    rx,
                )
                .await
                {
                    Ok(()) => {
                        mosh_active = true;
                        mosh_status_event = Some(crate::mosh::MoshStatusPayload {
                            session_id: session_id.clone(),
                            active: true,
                            fallback_reason: None,
                            log_message: None,
                        });
                    }
                    Err((udp_err, returned_rx)) => {
                        pty_rx_opt = Some(returned_rx);
                        eprintln!("[issh][mosh] {udp_err}");
                        mosh_status_event = Some(crate::mosh::MoshStatusPayload {
                            session_id: session_id.clone(),
                            active: false,
                            fallback_reason: Some("udp_timeout".to_string()),
                            log_message: Some(udp_err),
                        });
                    }
                }
            }
            Err(raw_out) => {
                eprintln!(
                    "[issh][mosh] {} (remote: {})",
                    crate::mosh::MOSH_NO_CONNECT_LOG,
                    raw_out.trim()
                );
                mosh_status_event = Some(crate::mosh::MoshStatusPayload {
                    session_id: session_id.clone(),
                    active: false,
                    fallback_reason: Some("not_installed".to_string()),
                    log_message: Some(crate::mosh::MOSH_NO_CONNECT_LOG.to_string()),
                });
            }
        }
    }

    let ssh_channel_opt = if !mosh_active {
        let channel = handle
            .channel_open_session()
            .await
            .map_err(|e| format!("Failed to open session channel: {e}"))?;

        channel
            .request_pty(
                true,
                "xterm-256color",
                cols,
                rows,
                0,
                0,
                &[],
            )
            .await
            .map_err(|e| format!("Failed to request PTY: {e}"))?;

        channel
            .request_shell(true)
            .await
            .map_err(|e| format!("Failed to start shell: {e}"))?;

        Some(channel)
    } else {
        None
    };

    let handle_arc = Arc::new(Mutex::new(handle));

    let session = Arc::new(SshSession {
        handle: handle_arc,
        _jump_handle: jump_handle_opt,
        pty_tx,
        metrics_tracker: Mutex::new(MetricsTracker::default()),
        sftp: Mutex::new(None),
        reverse_targets,
        local_forwards: Mutex::new(HashMap::new()),
    });

    let prewarm_session = session.clone();
    state
        .sessions
        .write()
        .await
        .insert(session_id.clone(), session);

    // Pre-warm SFTP subsystem in background so file read/upload/download has zero initial handshake wait
    tokio::spawn(async move {
        let _ = prewarm_session.get_sftp().await;
    });

    if let Err(e) = app.emit(
        "ssh-status",
        StatusPayload {
            session_id: session_id.clone(),
            status: "connected".to_string(),
            error: None,
        },
    ) {
        eprintln!("[issh] emit ssh-status failed: {e}");
    }

    if let Some(mosh_ev) = mosh_status_event {
        let _ = app.emit("ssh-mosh-status", mosh_ev);
    }

    if let Some(mut channel) = ssh_channel_opt {
        let mut pty_rx = pty_rx_opt.expect("pty_rx available for SSH fallback");
        let sid = session_id.clone();
        let app_clone = app.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    cmd = pty_rx.recv() => {
                        match cmd {
                            Some(PtyCmd::Write(bytes)) => {
                                if channel.data(&bytes[..]).await.is_err() {
                                    break;
                                }
                            }
                            Some(PtyCmd::Resize(c, r)) => {
                                let _ = channel.window_change(c, r, 0, 0).await;
                            }
                            Some(PtyCmd::Close) | None => {
                                let _ = channel.eof().await;
                                let _ = channel.close().await;
                                break;
                            }
                        }
                    }
                    msg = channel.wait() => {
                        match msg {
                            Some(ChannelMsg::Data { data }) => {
                                if let Err(e) = app_clone.emit(
                                    "ssh-pty-data",
                                    PtyDataPayload {
                                        session_id: sid.clone(),
                                        data_b64: B64.encode(&data),
                                    },
                                ) {
                                    eprintln!("[issh] emit ssh-pty-data failed: {e}");
                                }
                            }
                            Some(ChannelMsg::ExtendedData { data, .. }) => {
                                if let Err(e) = app_clone.emit(
                                    "ssh-pty-data",
                                    PtyDataPayload {
                                        session_id: sid.clone(),
                                        data_b64: B64.encode(&data),
                                    },
                                ) {
                                    eprintln!("[issh] emit ssh-pty-data ext failed: {e}");
                                }
                            }
                            Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) | None => {
                                let _ = app_clone.emit(
                                    "ssh-status",
                                    StatusPayload {
                                        session_id: sid.clone(),
                                        status: "disconnected".to_string(),
                                        error: None,
                                    },
                                );
                                break;
                            }
                            _ => {}
                        }
                    }
                }
            }
        });
    }

    Ok(session_id)
}

#[tauri::command]
pub async fn ssh_write_pty(
    state: State<'_, SshManager>,
    session_id: String,
    data_b64: String,
) -> Result<(), String> {
    let session = state.get_session(&session_id).await?;
    let bytes = B64
        .decode(data_b64)
        .map_err(|e| format!("Invalid base64 payload: {e}"))?;
    session
        .pty_tx
        .send(PtyCmd::Write(bytes))
        .map_err(|_| "PTY channel closed".to_string())
}

#[tauri::command]
pub async fn ssh_resize_pty(
    state: State<'_, SshManager>,
    session_id: String,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    let session = state.get_session(&session_id).await?;
    session
        .pty_tx
        .send(PtyCmd::Resize(cols, rows))
        .map_err(|_| "PTY channel closed".to_string())
}

#[tauri::command]
pub async fn ssh_disconnect(
    state: State<'_, SshManager>,
    session_id: String,
) -> Result<(), String> {
    if let Some(session) = state.sessions.write().await.remove(&session_id) {
        let _ = session.pty_tx.send(PtyCmd::Close);
    }
    Ok(())
}

async fn run_exec_internal(
    session: &SshSession,
    command: &str,
    timeout_ms: u64,
) -> Result<ExecResult, String> {
    let mut channel = {
        let handle = session.handle.lock().await;
        handle
            .channel_open_session()
            .await
            .map_err(|e| format!("Failed to open exec channel: {e}"))?
    };

    channel
        .exec(true, command)
        .await
        .map_err(|e| format!("Exec failed: {e}"))?;

    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut exit_code = None;
    let mut timed_out = false;

    let fut = async {
        while let Some(msg) = channel.wait().await {
            match msg {
                ChannelMsg::Data { data } => stdout.extend_from_slice(&data),
                ChannelMsg::ExtendedData { data, ext } if ext == 1 => {
                    stderr.extend_from_slice(&data);
                }
                ChannelMsg::ExitStatus { exit_status } => {
                    exit_code = Some(exit_status);
                }
                ChannelMsg::Close => break,
                _ => {}
            }
        }
    };

    if tokio::time::timeout(Duration::from_millis(timeout_ms), fut)
        .await
        .is_err()
    {
        timed_out = true;
        let _ = channel.close().await;
    }

    Ok(ExecResult {
        stdout: String::from_utf8_lossy(&stdout).into_owned(),
        stderr: String::from_utf8_lossy(&stderr).into_owned(),
        exit_code,
        timed_out,
    })
}

#[tauri::command]
pub async fn ssh_exec(
    state: State<'_, SshManager>,
    session_id: String,
    command: String,
    timeout_ms: Option<u64>,
) -> Result<ExecResult, String> {
    let session = state.get_session(&session_id).await?;
    run_exec_internal(&session, &command, timeout_ms.unwrap_or(30_000)).await
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExecStreamDataPayload {
    stream_id: String,
    chunk: String,
    is_stderr: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExecStreamDonePayload {
    stream_id: String,
    exit_code: Option<u32>,
    error: Option<String>,
}

#[tauri::command]
pub async fn ssh_exec_stream(
    app: AppHandle,
    state: State<'_, SshManager>,
    session_id: String,
    stream_id: String,
    command: String,
) -> Result<(), String> {
    let session = state.get_session(&session_id).await?;
    let mut channel = {
        let handle = session.handle.lock().await;
        handle
            .channel_open_session()
            .await
            .map_err(|e| format!("Failed to open stream exec channel: {e}"))?
    };

    channel
        .exec(true, command)
        .await
        .map_err(|e| format!("Stream exec failed: {e}"))?;

    let (cancel_tx, mut cancel_rx) = oneshot::channel::<()>();
    let streams_map = state.active_streams.clone();
    {
        let mut guard = streams_map.lock().await;
        if let Some(prev) = guard.insert(stream_id.clone(), cancel_tx) {
            let _ = prev.send(());
        }
    }

    tokio::spawn(async move {
        let mut exit_code = None;
        loop {
            tokio::select! {
                _ = &mut cancel_rx => {
                    let _ = channel.eof().await;
                    let _ = channel.close().await;
                    break;
                }
                msg = channel.wait() => {
                    match msg {
                        Some(ChannelMsg::Data { data }) => {
                            let chunk = String::from_utf8_lossy(&data).into_owned();
                            let _ = app.emit(
                                "ssh-exec-stream-data",
                                ExecStreamDataPayload {
                                    stream_id: stream_id.clone(),
                                    chunk,
                                    is_stderr: false,
                                },
                            );
                        }
                        Some(ChannelMsg::ExtendedData { data, ext }) if ext == 1 => {
                            let chunk = String::from_utf8_lossy(&data).into_owned();
                            let _ = app.emit(
                                "ssh-exec-stream-data",
                                ExecStreamDataPayload {
                                    stream_id: stream_id.clone(),
                                    chunk,
                                    is_stderr: true,
                                },
                            );
                        }
                        Some(ChannelMsg::ExitStatus { exit_status }) => {
                            exit_code = Some(exit_status);
                        }
                        Some(ChannelMsg::Close) | None => break,
                        _ => {}
                    }
                }
            }
        }
        streams_map.lock().await.remove(&stream_id);
        let _ = app.emit(
            "ssh-exec-stream-done",
            ExecStreamDonePayload {
                stream_id,
                exit_code,
                error: None,
            },
        );
    });

    Ok(())
}

#[tauri::command]
pub async fn ssh_exec_stream_cancel(
    state: State<'_, SshManager>,
    stream_id: String,
) -> Result<(), String> {
    if let Some(tx) = state.active_streams.lock().await.remove(&stream_id) {
        let _ = tx.send(());
    }
    Ok(())
}

#[tauri::command]
pub async fn ssh_fetch_metrics(
    state: State<'_, SshManager>,
    session_id: String,
) -> Result<SystemMetrics, String> {
    let session = state.get_session(&session_id).await?;
    let res = run_exec_internal(&session, METRICS_PROBE_CMD, 5_000).await?;
    let mut tracker = session.metrics_tracker.lock().await;
    Ok(tracker.parse(&res.stdout))
}

#[tauri::command]
pub async fn ssh_start_reverse_forward(
    state: State<'_, SshManager>,
    session_id: String,
    remote_port: u32,
    local_host: String,
    local_port: u16,
) -> Result<(), String> {
    let session = state.get_session(&session_id).await?;
    let target = crate::net_utils::format_host_port(&local_host, local_port);
    session
        .reverse_targets
        .write()
        .await
        .insert(remote_port, target);

    let handle = session.handle.lock().await;
    handle
        .tcpip_forward("127.0.0.1", remote_port)
        .await
        .map_err(|e| format!("SSH reverse tunnel (-R {remote_port}) failed: {e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn ssh_stop_reverse_forward(
    state: State<'_, SshManager>,
    session_id: String,
    remote_port: u32,
) -> Result<(), String> {
    let session = state.get_session(&session_id).await?;
    session.reverse_targets.write().await.remove(&remote_port);
    let handle = session.handle.lock().await;
    handle
        .cancel_tcpip_forward("127.0.0.1", remote_port)
        .await
        .map_err(|e| format!("Failed to cancel reverse tunnel: {e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn ssh_start_local_forward(
    state: State<'_, SshManager>,
    session_id: String,
    local_port: u16,
    remote_host: String,
    remote_port: u32,
) -> Result<(), String> {
    let session = state.get_session(&session_id).await?;
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", local_port))
        .await
        .map_err(|e| format!("Failed to bind local port 127.0.0.1:{local_port}: {e}"))?;

    let handle_arc = session.handle.clone();
    let clean_remote_host = crate::net_utils::sanitize_host(&remote_host);
    let task = tokio::spawn(async move {
        loop {
            let Ok((mut tcp, peer)) = listener.accept().await else {
                break;
            };
            let h = handle_arc.clone();
            let r_host = clean_remote_host.clone();
            tokio::spawn(async move {
                let channel_res = {
                    let guard = h.lock().await;
                    guard
                        .channel_open_direct_tcpip(
                            r_host,
                            remote_port,
                            peer.ip().to_string(),
                            peer.port() as u32,
                        )
                        .await
                };
                if let Ok(channel) = channel_res {
                    let mut ssh_stream = channel.into_stream();
                    let _ = tokio::io::copy_bidirectional(&mut tcp, &mut ssh_stream).await;
                }
            });
        }
    });

    let mut map = session.local_forwards.lock().await;
    if let Some(old) = map.insert(local_port, task) {
        old.abort();
    }
    Ok(())
}

#[tauri::command]
pub async fn ssh_stop_local_forward(
    state: State<'_, SshManager>,
    session_id: String,
    local_port: u16,
) -> Result<(), String> {
    let session = state.get_session(&session_id).await?;
    if let Some(task) = session.local_forwards.lock().await.remove(&local_port) {
        task.abort();
    }
    Ok(())
}

/// Start a real RFC 1928 SOCKS5 dynamic proxy (`ssh -D 127.0.0.1:<local_port>`) over an active SSH session.
#[tauri::command]
pub async fn ssh_start_socks5_proxy(
    state: State<'_, SshManager>,
    session_id: String,
    local_port: u16,
) -> Result<(), String> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let session = state.get_session(&session_id).await?;
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", local_port))
        .await
        .map_err(|e| format!("无法监听本地端口 127.0.0.1:{local_port} ({e})"))?;

    let handle_arc = session.handle.clone();
    let task = tokio::spawn(async move {
        while let Ok((mut tcp, peer)) = listener.accept().await {
            let h = handle_arc.clone();
            tokio::spawn(async move {
                // 1. Greeting: VER(1) + NMETHODS(1) + METHODS(NMETHODS)
                let mut head = [0u8; 2];
                if tcp.read_exact(&mut head).await.is_err() || head[0] != 0x05 {
                    return;
                }
                let nmethods = head[1] as usize;
                let mut methods = vec![0u8; nmethods];
                if nmethods > 0 && tcp.read_exact(&mut methods).await.is_err() {
                    return;
                }
                // Reply: VER=0x05, METHOD=0x00 (No Authentication Required)
                if tcp.write_all(&[0x05, 0x00]).await.is_err() {
                    return;
                }

                // 2. Request: VER(1) + CMD(1) + RSV(1) + ATYP(1)
                let mut req = [0u8; 4];
                if tcp.read_exact(&mut req).await.is_err() || req[0] != 0x05 {
                    return;
                }
                if req[1] != 0x01 {
                    // Only CONNECT (0x01) supported
                    let _ = tcp
                        .write_all(&[0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                        .await;
                    return;
                }

                let dst_host = match req[3] {
                    0x01 => {
                        let mut ip = [0u8; 4];
                        if tcp.read_exact(&mut ip).await.is_err() {
                            return;
                        }
                        std::net::Ipv4Addr::from(ip).to_string()
                    }
                    0x03 => {
                        let mut len_buf = [0u8; 1];
                        if tcp.read_exact(&mut len_buf).await.is_err() {
                            return;
                        }
                        let mut domain = vec![0u8; len_buf[0] as usize];
                        if tcp.read_exact(&mut domain).await.is_err() {
                            return;
                        }
                        String::from_utf8_lossy(&domain).into_owned()
                    }
                    0x04 => {
                        let mut ip = [0u8; 16];
                        if tcp.read_exact(&mut ip).await.is_err() {
                            return;
                        }
                        std::net::Ipv6Addr::from(ip).to_string()
                    }
                    _ => {
                        let _ = tcp
                            .write_all(&[0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                            .await;
                        return;
                    }
                };

                let mut port_buf = [0u8; 2];
                if tcp.read_exact(&mut port_buf).await.is_err() {
                    return;
                }
                let dst_port = u16::from_be_bytes(port_buf) as u32;

                // 3. Open SSH direct-tcpip channel to target
                let channel_res = {
                    let guard = h.lock().await;
                    guard
                        .channel_open_direct_tcpip(
                            dst_host,
                            dst_port,
                            peer.ip().to_string(),
                            peer.port() as u32,
                        )
                        .await
                };

                match channel_res {
                    Ok(channel) => {
                        if tcp
                            .write_all(&[0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                            .await
                            .is_err()
                        {
                            return;
                        }
                        let mut ssh_stream = channel.into_stream();
                        let _ = tokio::io::copy_bidirectional(&mut tcp, &mut ssh_stream).await;
                    }
                    Err(_) => {
                        let _ = tcp
                            .write_all(&[0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                            .await;
                    }
                }
            });
        }
    });

    let mut map = session.local_forwards.lock().await;
    if let Some(old) = map.insert(local_port, task) {
        old.abort();
    }
    Ok(())
}

#[tauri::command]
pub async fn ssh_stop_socks5_proxy(
    state: State<'_, SshManager>,
    session_id: String,
    local_port: u16,
) -> Result<(), String> {
    let session = state.get_session(&session_id).await?;
    if let Some(task) = session.local_forwards.lock().await.remove(&local_port) {
        task.abort();
    }
    Ok(())
}

#[tauri::command]
pub async fn ssh_respond_auth_prompt(
    state: State<'_, SshManager>,
    request_id: String,
    answers: Option<Vec<String>>,
) -> Result<(), String> {
    if let Some(tx) = state.pending_auth_prompts.lock().await.remove(&request_id) {
        let _ = tx.send(answers);
    }
    Ok(())
}

#[tauri::command]
pub async fn ssh_respond_host_key(
    state: State<'_, SshManager>,
    request_id: String,
    decision: String,
) -> Result<(), String> {
    if let Some(tx) = state.known_hosts.pending.lock().await.remove(&request_id) {
        let _ = tx.send(decision);
    }
    Ok(())
}

#[tauri::command]
pub async fn ssh_list_known_hosts(
    app: AppHandle,
    state: State<'_, SshManager>,
) -> Result<Vec<KnownHostEntry>, String> {
    state.known_hosts.ensure_loaded(&app).await;
    let guard = state.known_hosts.entries.read().await;
    let mut list: Vec<KnownHostEntry> = guard
        .as_ref()
        .map(|m| m.values().cloned().collect())
        .unwrap_or_default();
    list.sort_by(|a, b| b.trusted_at.cmp(&a.trusted_at));
    Ok(list)
}

#[tauri::command]
pub async fn ssh_remove_known_host(
    app: AppHandle,
    state: State<'_, SshManager>,
    host_key: String,
) -> Result<(), String> {
    state.known_hosts.ensure_loaded(&app).await;
    {
        let mut guard = state.known_hosts.entries.write().await;
        if let Some(map) = guard.as_mut() {
            map.remove(&host_key);
        }
    }
    state.known_hosts.save_to_disk(&app).await;
    Ok(())
}
