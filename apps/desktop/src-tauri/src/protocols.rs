use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, Mutex};
use uuid::Uuid;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PtyDataPayload {
    session_id: String,
    data_b64: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StatusPayload {
    session_id: String,
    status: String,
    error: Option<String>,
}

enum TelnetCmd {
    Write(Vec<u8>),
    Resize(u16, u16),
    Close,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
struct SerialSession {
    port: serial2::SerialPort,
    closed: Arc<std::sync::atomic::AtomicBool>,
}

#[derive(Default)]
pub struct ProtocolManager {
    telnet_sessions: Mutex<HashMap<String, mpsc::UnboundedSender<TelnetCmd>>>,
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    serial_sessions: std::sync::Mutex<HashMap<String, Arc<SerialSession>>>,
}

// RFC 854 Telnet IAC constants
const IAC: u8 = 255;
const DONT: u8 = 254;
const DO: u8 = 253;
const WONT: u8 = 252;
const WILL: u8 = 251;
const SB: u8 = 250;
const SE: u8 = 240;
const OPT_ECHO: u8 = 1;
const OPT_SGA: u8 = 3;
const OPT_TTYPE: u8 = 24;
const OPT_NAWS: u8 = 31;

/// Parse incoming telnet bytes: strip IAC negotiations, return (display_bytes, reply_bytes).
fn process_telnet_chunk(input: &[u8], cols: u16, rows: u16) -> (Vec<u8>, Vec<u8>) {
    let mut display = Vec::with_capacity(input.len());
    let mut reply = Vec::new();
    let mut i = 0;
    while i < input.len() {
        if input[i] != IAC {
            display.push(input[i]);
            i += 1;
            continue;
        }
        if i + 1 >= input.len() {
            break;
        }
        let cmd = input[i + 1];
        match cmd {
            IAC => {
                display.push(IAC);
                i += 2;
            }
            DO | DONT | WILL | WONT => {
                if i + 2 >= input.len() {
                    break;
                }
                let opt = input[i + 2];
                match cmd {
                    DO => {
                        if opt == OPT_NAWS {
                            reply.extend_from_slice(&[IAC, WILL, OPT_NAWS]);
                            reply.extend_from_slice(&[
                                IAC,
                                SB,
                                OPT_NAWS,
                                (cols >> 8) as u8,
                                (cols & 0xff) as u8,
                                (rows >> 8) as u8,
                                (rows & 0xff) as u8,
                                IAC,
                                SE,
                            ]);
                        } else if opt == OPT_TTYPE || opt == OPT_SGA {
                            reply.extend_from_slice(&[IAC, WILL, opt]);
                        } else {
                            reply.extend_from_slice(&[IAC, WONT, opt]);
                        }
                    }
                    WILL => {
                        if opt == OPT_ECHO || opt == OPT_SGA {
                            reply.extend_from_slice(&[IAC, DO, opt]);
                        } else {
                            reply.extend_from_slice(&[IAC, DONT, opt]);
                        }
                    }
                    _ => {}
                }
                i += 3;
            }
            SB => {
                // Find IAC SE
                let mut j = i + 2;
                let sb_opt = input.get(i + 2).copied().unwrap_or(0);
                while j + 1 < input.len() {
                    if input[j] == IAC && input[j + 1] == SE {
                        break;
                    }
                    j += 1;
                }
                if sb_opt == OPT_TTYPE && input.get(i + 3).copied() == Some(1) {
                    // SEND terminal type -> respond IS "xterm-256color"
                    reply.extend_from_slice(&[IAC, SB, OPT_TTYPE, 0]);
                    reply.extend_from_slice(b"xterm-256color");
                    reply.extend_from_slice(&[IAC, SE]);
                }
                i = (j + 2).min(input.len());
            }
            _ => {
                i += 2;
            }
        }
    }
    (display, reply)
}

#[tauri::command]
pub async fn telnet_connect(
    app: AppHandle,
    state: State<'_, ProtocolManager>,
    host: String,
    port: u16,
    cols: u16,
    rows: u16,
) -> Result<String, String> {
    let addr = format!("{host}:{port}");
    let stream = tokio::time::timeout(Duration::from_secs(12), TcpStream::connect(&addr))
        .await
        .map_err(|_| format!("Telnet connection to {addr} timed out"))?
        .map_err(|e| format!("Telnet connect failed: {e}"))?;
    let _ = stream.set_nodelay(true);

    let session_id = format!("telnet-{}", Uuid::new_v4());
    let (tx, mut rx) = mpsc::unbounded_channel::<TelnetCmd>();
    state
        .telnet_sessions
        .lock()
        .await
        .insert(session_id.clone(), tx);

    let _ = app.emit(
        "ssh-status",
        StatusPayload {
            session_id: session_id.clone(),
            status: "connected".to_string(),
            error: None,
        },
    );

    let sid = session_id.clone();
    let app_clone = app.clone();
    tokio::spawn(async move {
        let (mut reader, mut writer) = stream.into_split();
        let mut cur_cols = cols.max(20);
        let mut cur_rows = rows.max(6);
        let mut buf = [0u8; 4096];

        loop {
            tokio::select! {
                cmd = rx.recv() => {
                    match cmd {
                        Some(TelnetCmd::Write(bytes)) => {
                            if writer.write_all(&bytes).await.is_err() {
                                break;
                            }
                        }
                        Some(TelnetCmd::Resize(c, r)) => {
                            cur_cols = c.max(20);
                            cur_rows = r.max(6);
                            let naws = [
                                IAC, SB, OPT_NAWS,
                                (cur_cols >> 8) as u8, (cur_cols & 0xff) as u8,
                                (cur_rows >> 8) as u8, (cur_rows & 0xff) as u8,
                                IAC, SE,
                            ];
                            let _ = writer.write_all(&naws).await;
                        }
                        Some(TelnetCmd::Close) | None => break,
                    }
                }
                read_res = reader.read(&mut buf) => {
                    match read_res {
                        Ok(0) => break,
                        Ok(n) => {
                            let (display, reply) = process_telnet_chunk(&buf[..n], cur_cols, cur_rows);
                            if !reply.is_empty() {
                                let _ = writer.write_all(&reply).await;
                            }
                            if !display.is_empty() {
                                let _ = app_clone.emit(
                                    "ssh-pty-data",
                                    PtyDataPayload {
                                        session_id: sid.clone(),
                                        data_b64: B64.encode(&display),
                                    },
                                );
                            }
                        }
                        Err(_) => break,
                    }
                }
            }
        }

        let _ = app_clone.emit(
            "ssh-status",
            StatusPayload {
                session_id: sid,
                status: "disconnected".to_string(),
                error: None,
            },
        );
    });

    Ok(session_id)
}

#[tauri::command]
pub async fn telnet_write(
    state: State<'_, ProtocolManager>,
    session_id: String,
    data_b64: String,
) -> Result<(), String> {
    let bytes = B64
        .decode(&data_b64)
        .map_err(|e| format!("Invalid base64: {e}"))?;
    let guard = state.telnet_sessions.lock().await;
    let tx = guard
        .get(&session_id)
        .ok_or_else(|| format!("Telnet session not found: {session_id}"))?;
    tx.send(TelnetCmd::Write(bytes))
        .map_err(|_| "Telnet session closed".to_string())
}

#[tauri::command]
pub async fn telnet_resize(
    state: State<'_, ProtocolManager>,
    session_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let guard = state.telnet_sessions.lock().await;
    if let Some(tx) = guard.get(&session_id) {
        let _ = tx.send(TelnetCmd::Resize(cols, rows));
    }
    Ok(())
}

#[tauri::command]
pub async fn telnet_close(
    state: State<'_, ProtocolManager>,
    session_id: String,
) -> Result<(), String> {
    if let Some(tx) = state.telnet_sessions.lock().await.remove(&session_id) {
        let _ = tx.send(TelnetCmd::Close);
    }
    Ok(())
}

// ==================== SERIAL PORT (Desktop) ====================

#[tauri::command]
pub fn serial_list_ports() -> Vec<String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let mut set = std::collections::BTreeSet::<String>::new();
        if let Ok(ports) = serial2::SerialPort::available_ports() {
            for p in ports {
                let s = p.to_string_lossy().trim().to_string();
                if !s.is_empty() {
                    set.insert(s);
                }
            }
        }

        // Windows fallback/supplement: query HKLM\HARDWARE\DEVICEMAP\SERIALCOMM
        // so legacy motherboard COM1 and virtual COM ports are always discovered.
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            if let Ok(out) = std::process::Command::new("reg")
                .args(["query", r"HKLM\HARDWARE\DEVICEMAP\SERIALCOMM"])
                .creation_flags(CREATE_NO_WINDOW)
                .output()
            {
                if out.status.success() {
                    let text = String::from_utf8_lossy(&out.stdout);
                    for line in text.lines() {
                        if let Some(idx) = line.find("REG_SZ") {
                            let val = line[idx + 6..].trim();
                            if !val.is_empty() {
                                set.insert(val.to_string());
                            }
                        }
                    }
                }
            }
        }

        set.into_iter().collect()
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        vec![]
    }
}

#[tauri::command]
pub fn serial_connect(
    app: AppHandle,
    state: State<'_, ProtocolManager>,
    port_name: String,
    baud_rate: u32,
    data_bits: Option<u8>,
    stop_bits: Option<u8>,
    parity: Option<String>,
) -> Result<String, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, state, port_name, baud_rate, data_bits, stop_bits, parity);
        return Err("Serial port is only supported on desktop".to_string());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        use std::sync::atomic::{AtomicBool, Ordering};

        let mut port = serial2::SerialPort::open(&port_name, |mut settings: serial2::Settings| {
            settings.set_raw();
            settings.set_baud_rate(baud_rate)?;
            settings.set_char_size(match data_bits.unwrap_or(8) {
                5 => serial2::CharSize::Bits5,
                6 => serial2::CharSize::Bits6,
                7 => serial2::CharSize::Bits7,
                _ => serial2::CharSize::Bits8,
            });
            settings.set_stop_bits(match stop_bits.unwrap_or(1) {
                2 => serial2::StopBits::Two,
                _ => serial2::StopBits::One,
            });
            settings.set_parity(match parity.as_deref().unwrap_or("none") {
                "odd" => serial2::Parity::Odd,
                "even" => serial2::Parity::Even,
                _ => serial2::Parity::None,
            });
            Ok(settings)
        })
        .map_err(|e| format!("Failed to open serial port '{port_name}': {e}"))?;

        let _ = port.set_read_timeout(Duration::from_millis(80));
        let reader_port = port
            .try_clone()
            .map_err(|e| format!("Failed to clone serial port handle: {e}"))?;

        let session_id = format!("serial-{}", Uuid::new_v4());
        let closed = Arc::new(AtomicBool::new(false));
        let session = Arc::new(SerialSession {
            port,
            closed: closed.clone(),
        });

        state
            .serial_sessions
            .lock()
            .map_err(|_| "Serial lock poisoned".to_string())?
            .insert(session_id.clone(), session);

        let _ = app.emit(
            "ssh-status",
            StatusPayload {
                session_id: session_id.clone(),
                status: "connected".to_string(),
                error: None,
            },
        );

        let sid = session_id.clone();
        let app_clone = app.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 2048];
            while !closed.load(Ordering::Relaxed) {
                match reader_port.read(&mut buf) {
                    Ok(0) => continue,
                    Ok(n) => {
                        let _ = app_clone.emit(
                            "ssh-pty-data",
                            PtyDataPayload {
                                session_id: sid.clone(),
                                data_b64: B64.encode(&buf[..n]),
                            },
                        );
                    }
                    Err(e)
                        if e.kind() == std::io::ErrorKind::TimedOut
                            || e.kind() == std::io::ErrorKind::WouldBlock =>
                    {
                        continue;
                    }
                    Err(_) => break,
                }
            }
            let _ = app_clone.emit(
                "ssh-status",
                StatusPayload {
                    session_id: sid,
                    status: "disconnected".to_string(),
                    error: None,
                },
            );
        });

        Ok(session_id)
    }
}

#[tauri::command]
pub fn serial_write(
    state: State<'_, ProtocolManager>,
    session_id: String,
    data_b64: String,
) -> Result<(), String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (state, session_id, data_b64);
        return Ok(());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let bytes = B64
            .decode(&data_b64)
            .map_err(|e| format!("Invalid base64: {e}"))?;
        let session = state
            .serial_sessions
            .lock()
            .map_err(|_| "Serial lock poisoned".to_string())?
            .get(&session_id)
            .cloned()
            .ok_or_else(|| format!("Serial session not found: {session_id}"))?;
        session
            .port
            .write_all(&bytes)
            .map_err(|e| format!("Serial write failed: {e}"))?;
        Ok(())
    }
}

#[tauri::command]
pub fn serial_close(
    state: State<'_, ProtocolManager>,
    session_id: String,
) -> Result<(), String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        use std::sync::atomic::Ordering;
        if let Some(session) = state
            .serial_sessions
            .lock()
            .map_err(|_| "Serial lock poisoned".to_string())?
            .remove(&session_id)
        {
            session.closed.store(true, Ordering::Relaxed);
        }
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    let _ = (state, session_id);
    Ok(())
}
