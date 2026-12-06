#![cfg(target_os = "windows")]

use std::collections::BTreeSet;
use std::io::{BufRead, BufReader};
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::Emitter;
use windows::core::PCWSTR;
use windows::Win32::Graphics::Gdi::{
    EnumDisplaySettingsW, DEVMODEW, ENUM_CURRENT_SETTINGS, ENUM_DISPLAY_SETTINGS_MODE,
};

const CREATE_NO_WINDOW_FLAG: u32 = 0x08000000;
const MOONLIGHT_FALLBACK_X64: &str =
    "https://github.com/moonlight-stream/moonlight-qt/releases/download/v6.2.0/MoonlightPortable-x64-6.2.0.zip";
const MOONLIGHT_FALLBACK_ARM64: &str =
    "https://github.com/moonlight-stream/moonlight-qt/releases/download/v6.2.0/MoonlightPortable-arm64-6.2.0.zip";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayResolution {
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalDisplayCapabilities {
    pub current_width: u32,
    pub current_height: u32,
    pub current_refresh_rate: u32,
    pub max_width: u32,
    pub max_height: u32,
    pub max_refresh_rate: u32,
    pub supported_refresh_rates: Vec<u32>,
    pub supported_resolutions: Vec<DisplayResolution>,
}

/// Detects the local Windows display's current & maximum physical resolution and refresh rate
/// (supports arbitrary high refresh rates such as 144Hz, 165Hz, 240Hz, 360Hz, 480Hz, 500Hz+).
pub fn get_local_display_capabilities() -> LocalDisplayCapabilities {
    let mut cur_w = 1920u32;
    let mut cur_h = 1080u32;
    let mut cur_hz = 60u32;

    let mut max_w = 1920u32;
    let mut max_h = 1080u32;
    let mut max_pixels = 1920u64 * 1080u64;
    let mut max_hz = 60u32;

    let mut hz_set: BTreeSet<u32> = BTreeSet::new();
    let mut res_set: BTreeSet<(u32, u32)> = BTreeSet::new();

    unsafe {
        let mut dm = DEVMODEW {
            dmSize: std::mem::size_of::<DEVMODEW>() as u16,
            ..Default::default()
        };
        if EnumDisplaySettingsW(PCWSTR::null(), ENUM_CURRENT_SETTINGS, &mut dm).as_bool() {
            if dm.dmPelsWidth > 0 && dm.dmPelsHeight > 0 {
                cur_w = dm.dmPelsWidth;
                cur_h = dm.dmPelsHeight;
                max_w = cur_w;
                max_h = cur_h;
                max_pixels = cur_w as u64 * cur_h as u64;
                res_set.insert((cur_w, cur_h));
            }
            if dm.dmDisplayFrequency >= 30 && dm.dmDisplayFrequency <= 1000 {
                cur_hz = dm.dmDisplayFrequency;
                max_hz = cur_hz;
                hz_set.insert(cur_hz);
            }
        }

        let mut idx = 0u32;
        loop {
            let mut mode = DEVMODEW {
                dmSize: std::mem::size_of::<DEVMODEW>() as u16,
                ..Default::default()
            };
            if !EnumDisplaySettingsW(PCWSTR::null(), ENUM_DISPLAY_SETTINGS_MODE(idx), &mut mode)
                .as_bool()
            {
                break;
            }
            idx += 1;
            let w = mode.dmPelsWidth;
            let h = mode.dmPelsHeight;
            let hz = mode.dmDisplayFrequency;
            if w >= 1280 && h >= 720 && w <= 7680 && h <= 4320 {
                res_set.insert((w, h));
                let px = w as u64 * h as u64;
                if px > max_pixels {
                    max_pixels = px;
                    max_w = w;
                    max_h = h;
                }
            }
            if hz >= 30 && hz <= 1000 {
                hz_set.insert(hz);
                if hz > max_hz {
                    max_hz = hz;
                }
            }
            if idx > 4096 {
                break;
            }
        }
    }

    let mut supported_resolutions: Vec<DisplayResolution> = res_set
        .into_iter()
        .map(|(width, height)| DisplayResolution { width, height })
        .collect();
    supported_resolutions.sort_by(|a, b| {
        let pa = a.width as u64 * a.height as u64;
        let pb = b.width as u64 * b.height as u64;
        pb.cmp(&pa).then(b.width.cmp(&a.width))
    });

    LocalDisplayCapabilities {
        current_width: cur_w,
        current_height: cur_h,
        current_refresh_rate: cur_hz,
        max_width: max_w,
        max_height: max_h,
        max_refresh_rate: max_hz,
        supported_refresh_rates: hz_set.into_iter().collect(),
        supported_resolutions,
    }
}

pub fn client_engine_dir() -> PathBuf {
    let base = std::env::var("LOCALAPPDATA")
        .or_else(|_| std::env::var("APPDATA"))
        .unwrap_or_else(|_| r"C:\ProgramData".to_string());
    let dir = PathBuf::from(base).join("ISSH").join("stream-client");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

pub fn client_engine_exe() -> PathBuf {
    client_engine_dir().join("Moonlight.exe")
}

/// Ensures the white-labeled native streaming client engine (`MoonlightPortable`) is downloaded and ready.
pub fn ensure_client_engine_ready(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let exe = client_engine_exe();
    if exe.exists() {
        return Ok(exe);
    }

    let _ = app.emit("stream-client-status", "正在首次准备高刷串流引擎...");
    let dir = client_engine_dir();
    let arch = if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "x64"
    };
    let fallback = if cfg!(target_arch = "aarch64") {
        MOONLIGHT_FALLBACK_ARM64
    } else {
        MOONLIGHT_FALLBACK_X64
    };

    let ps = format!(
        r#"$ErrorActionPreference = 'Stop'
$dir = '{dir}'
$arch = '{arch}'
$fallback = '{fallback}'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$downloadUrl = $fallback
try {{
  $rel = Invoke-RestMethod -Uri 'https://api.github.com/repos/moonlight-stream/moonlight-qt/releases/latest' -TimeoutSec 15
  $asset = $rel.assets | Where-Object {{ $_.name -imatch "^MoonlightPortable-$arch-.*\.zip$" }} | Select-Object -First 1
  if ($asset -and $asset.browser_download_url) {{
    $downloadUrl = $asset.browser_download_url
  }}
}} catch {{}}

$zip = Join-Path $dir 'client-engine.zip'
$urls = @($downloadUrl, "https://ghfast.top/$downloadUrl")
$ok = $false
$lastErr = ''
foreach ($u in $urls) {{
  try {{
    Invoke-WebRequest -UseBasicParsing -Uri $u -OutFile $zip -TimeoutSec 90
    if ((Test-Path $zip) -and ((Get-Item $zip).Length -gt 5000000)) {{
      $ok = $true
      break
    }}
  }} catch {{
    $lastErr = $_.Exception.Message
  }}
}}
if (-not $ok) {{
  throw "串流引擎下载失败，请检查网络: $lastErr"
}}
Expand-Archive -Path $zip -DestinationPath $dir -Force
Remove-Item -Path $zip -Force -ErrorAction SilentlyContinue
if (-not (Test-Path (Join-Path $dir 'Moonlight.exe'))) {{
  throw '串流引擎解压后缺少主程序'
}}
"#,
        dir = dir.display().to_string().replace('\'', "''"),
        arch = arch,
        fallback = fallback,
    );

    let out = Command::new("powershell")
        .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &ps])
        .creation_flags(CREATE_NO_WINDOW_FLAG)
        .output()
        .map_err(|e| format!("启动引擎下载失败: {e}"))?;

    if !out.status.success() || !exe.exists() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(format!(
            "准备高刷串流引擎失败: {}",
            if stderr.is_empty() {
                "未知错误".to_string()
            } else {
                stderr
            }
        ));
    }

    let _ = app.emit("stream-client-status", "高刷串流引擎已就绪");
    Ok(exe)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairCheckResult {
    pub paired: bool,
    pub apps: Vec<String>,
    pub message: Option<String>,
}

/// Checks if the local client is already paired with `host_ip` by querying the app list.
pub fn check_host_paired(app: &tauri::AppHandle, host_ip: &str) -> Result<PairCheckResult, String> {
    let exe = ensure_client_engine_ready(app)?;
    let out = Command::new(&exe)
        .args(["list", host_ip])
        .env("QT_ASSUME_STDERR_HAS_CONSOLE", "1")
        .current_dir(client_engine_dir())
        .creation_flags(CREATE_NO_WINDOW_FLAG)
        .output()
        .map_err(|e| format!("查询被控端状态失败: {e}"))?;

    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    let combined = format!("{stdout}\n{stderr}");

    if out.status.success() {
        let apps: Vec<String> = stdout
            .lines()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty() && !l.starts_with("00:"))
            .collect();
        return Ok(PairCheckResult {
            paired: true,
            apps,
            message: None,
        });
    }

    Ok(PairCheckResult {
        paired: false,
        apps: vec![],
        message: Some(combined.trim().to_string()),
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PairPinEvent {
    host_ip: String,
    pin: String,
}

fn generate_four_digit_pin() -> String {
    let b = uuid::Uuid::new_v4();
    let bytes = b.as_bytes();
    let n = u16::from_le_bytes([bytes[0], bytes[1]]) % 9000 + 1000;
    format!("{n:04}")
}

static ACTIVE_PAIR_PID: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

/// Runs `Moonlight.exe pair <host_ip> --pin <PIN>` with a predefined 4-digit PIN,
/// emits `stream-pair-pin` as soon as the pairing handshake starts (`getservercert` or 1.6s fallback)
/// so the remote ISSH host auto-approves it via local API with ZERO user interaction.
pub fn run_auto_pair(app: &tauri::AppHandle, host_ip: &str) -> Result<(), String> {
    let exe = ensure_client_engine_ready(app)?;
    // Kill any leftover pairing window (e.g. from React StrictMode double-mount or retry)
    let prev_pid = ACTIVE_PAIR_PID.swap(0, std::sync::atomic::Ordering::SeqCst);
    if prev_pid != 0 {
        let _ = Command::new("taskkill")
            .args(["/F", "/PID", &prev_pid.to_string()])
            .creation_flags(CREATE_NO_WINDOW_FLAG)
            .output();
    }
    let pin = generate_four_digit_pin();

    let mut child = Command::new(&exe)
        .args(["pair", host_ip, "--pin", &pin])
        .env("QT_ASSUME_STDERR_HAS_CONSOLE", "1")
        .current_dir(client_engine_dir())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW_FLAG)
        .spawn()
        .map_err(|e| format!("启动安全配对进程失败: {e}"))?;
    ACTIVE_PAIR_PID.store(child.id(), std::sync::atomic::Ordering::SeqCst);

    let emitted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));

    // Watch stderr for `phrase=getservercert` (means host has received the pair request and is awaiting PIN)
    let app_err = app.clone();
    let ip_err = host_ip.to_string();
    let pin_err = pin.clone();
    let emitted_err = std::sync::Arc::clone(&emitted);
    let stderr_handle = child.stderr.take().map(|err| {
        std::thread::spawn(move || {
            let mut lines = Vec::new();
            let reader = BufReader::new(err);
            for line in reader.lines().map_while(Result::ok) {
                if !emitted_err.load(std::sync::atomic::Ordering::Relaxed)
                    && (line.contains("getservercert") || line.contains("Pairing with server"))
                {
                    emitted_err.store(true, std::sync::atomic::Ordering::Relaxed);
                    let app_t = app_err.clone();
                    let ip_t = ip_err.clone();
                    let pin_t = pin_err.clone();
                    // Give Apollo 400ms to register the incoming pairing request before posting the PIN
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_millis(400));
                        let _ = app_t.emit(
                            "stream-pair-pin",
                            PairPinEvent {
                                host_ip: ip_t,
                                pin: pin_t,
                            },
                        );
                    });
                }
                lines.push(line);
            }
            lines.join("\n")
        })
    });

    // Fallback timer in case stderr wasn't flushed quickly
    let app_fb = app.clone();
    let ip_fb = host_ip.to_string();
    let pin_fb = pin.clone();
    let emitted_fb = std::sync::Arc::clone(&emitted);
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(1600));
        if !emitted_fb.swap(true, std::sync::atomic::Ordering::Relaxed) {
            let _ = app_fb.emit(
                "stream-pair-pin",
                PairPinEvent {
                    host_ip: ip_fb,
                    pin: pin_fb,
                },
            );
        }
    });

    let stdout_handle = child.stdout.take().map(|out| {
        std::thread::spawn(move || {
            let mut lines = Vec::new();
            let reader = BufReader::new(out);
            for line in reader.lines().map_while(Result::ok) {
                lines.push(line);
            }
            lines.join("\n")
        })
    });

    // Wait up to 20s for pair completion so it never hangs forever
    let start = std::time::Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if start.elapsed() > std::time::Duration::from_secs(20) {
                    let _ = child.kill();
                    return Err("自动安全配对超时，请确认目标电脑已通过 ISSH 安装并启动被控服务".to_string());
                }
                std::thread::sleep(std::time::Duration::from_millis(150));
            }
            Err(e) => return Err(format!("等待配对结果失败: {e}")),
        }
    };

    let out_text = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let err_text = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();

    if status.success() {
        Ok(())
    } else {
        let msg = if !out_text.trim().is_empty() {
            out_text.trim().to_string()
        } else if !err_text.trim().is_empty() {
            err_text
                .lines()
                .rev()
                .find(|l| !l.trim().is_empty())
                .unwrap_or("配对失败")
                .to_string()
        } else {
            format!("配对失败（退出码 {:?}）", status.code())
        };
        Err(msg)
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamLaunchRequest {
    pub host_ip: String,
    pub app_name: Option<String>,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bitrate_kbps: u32,
    pub display_mode: String, // "borderless" | "fullscreen" | "windowed"
    pub enable_audio: bool,
    pub mute_host_audio: bool,
    pub enable_gamepad: bool,
    pub enable_yuv444: bool,
}

static ACTIVE_CLIENT: Mutex<Option<Child>> = Mutex::new(None);

pub fn stop_active_client() {
    let pair_pid = ACTIVE_PAIR_PID.swap(0, std::sync::atomic::Ordering::SeqCst);
    if pair_pid != 0 {
        let _ = Command::new("taskkill")
            .args(["/F", "/PID", &pair_pid.to_string()])
            .creation_flags(CREATE_NO_WINDOW_FLAG)
            .output();
    }
    if let Ok(mut guard) = ACTIVE_CLIENT.lock() {
        if let Some(mut child) = guard.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

/// Launches the native low-latency streaming window directly (skipping any client launcher UI).
pub fn launch_stream_session(
    app: &tauri::AppHandle,
    req: StreamLaunchRequest,
) -> Result<(), String> {
    let exe = ensure_client_engine_ready(app)?;
    stop_active_client();

    let display_mode = match req.display_mode.as_str() {
        "fullscreen" => "fullscreen",
        "windowed" => "windowed",
        _ => "borderless",
    };

    let width = req.width.clamp(640, 7680);
    let height = req.height.clamp(480, 4320);
    let fps = req.fps.clamp(30, 480);
    let bitrate = req.bitrate_kbps.clamp(2000, 150000);
    let target_app = req
        .app_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Virtual Display")
        .to_string();

    let mut args: Vec<String> = vec![
        "--resolution".into(),
        format!("{width}x{height}"),
        "--fps".into(),
        fps.to_string(),
        "--bitrate".into(),
        bitrate.to_string(),
        "--display-mode".into(),
        display_mode.into(),
        "--absolute-mouse".into(),
        "--quit-after".into(),
        "--capture-system-keys".into(),
        "fullscreen".into(),
        "--audio-config".into(),
        "stereo".into(),
    ];

    if req.enable_audio {
        if req.mute_host_audio {
            args.push("--no-audio-on-host".into());
        } else {
            args.push("--audio-on-host".into());
        }
    } else {
        args.push("--audio-on-host".into());
    }

    if req.enable_gamepad {
        args.push("--multi-controller".into());
    } else {
        args.push("--no-multi-controller".into());
    }

    if req.enable_yuv444 {
        args.push("--yuv444".into());
    } else {
        args.push("--no-yuv444".into());
    }

    args.push("stream".into());
    args.push(req.host_ip.clone());
    args.push(target_app);

    let child = Command::new(&exe)
        .args(&args)
        .current_dir(client_engine_dir())
        .spawn()
        .map_err(|e| format!("启动原生高刷串流窗口失败: {e}"))?;

    if let Ok(mut guard) = ACTIVE_CLIENT.lock() {
        *guard = Some(child);
    }

    let app_clone = app.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_millis(500));
        let exited = {
            if let Ok(mut guard) = ACTIVE_CLIENT.lock() {
                if let Some(child) = guard.as_mut() {
                    match child.try_wait() {
                        Ok(Some(_)) | Err(_) => {
                            *guard = None;
                            true
                        }
                        Ok(None) => false,
                    }
                } else {
                    true
                }
            } else {
                true
            }
        };
        if exited {
            let _ = app_clone.emit("stream-session-ended", ());
            break;
        }
    });

    Ok(())
}
