#![cfg(target_os = "windows")]

use std::collections::BTreeSet;
use std::io::{BufRead, BufReader};
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager};
use windows::core::{w, BOOL, PCWSTR};
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{
    BeginPaint, CreateSolidBrush, DeleteObject, DrawTextW, EndPaint, EnumDisplaySettingsW,
    FillRect, SetBkMode, SetTextColor, DEVMODEW, DT_CENTER, DT_SINGLELINE, DT_VCENTER,
    ENUM_CURRENT_SETTINGS, ENUM_DISPLAY_SETTINGS_MODE, PAINTSTRUCT, TRANSPARENT,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, SetFocus};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, EnumWindows, GetCursorPos,
    GetGUIThreadInfo, GetMessageW, GetWindowLongPtrW, GetWindowRect, GetWindowThreadProcessId,
    IsChild, IsWindow, LoadCursorW, PostMessageW, RegisterClassW, SetParent, SetWindowLongPtrW,
    SetWindowPos, ShowWindow, TranslateMessage, WindowFromPoint, GUITHREADINFO, GWL_EXSTYLE,
    GWL_STYLE, HWND_TOP, HWND_TOPMOST, IDC_HAND, MSG, SWP_FRAMECHANGED, SWP_NOACTIVATE,
    SWP_SHOWWINDOW, SW_HIDE, SW_SHOW, WM_ACTIVATE, WM_CLOSE, WM_LBUTTONUP, WM_PAINT, WNDCLASSW,
    WS_BORDER, WS_CAPTION, WS_CHILD, WS_CLIPSIBLINGS, WS_EX_APPWINDOW, WS_EX_NOACTIVATE,
    WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_MAXIMIZEBOX, WS_MINIMIZEBOX, WS_POPUP, WS_SYSMENU,
    WS_THICKFRAME, WS_VISIBLE,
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

static ACTIVE_PAIR_PID: AtomicU32 = AtomicU32::new(0);
static EMBEDDED_HWND: AtomicIsize = AtomicIsize::new(0);
static PILL_HWND: AtomicIsize = AtomicIsize::new(0);
static SESSION_GEN: AtomicU64 = AtomicU64::new(0);
static PILL_APP: std::sync::OnceLock<tauri::AppHandle> = std::sync::OnceLock::new();
static ATTACHED_TIDS: Mutex<Option<(u32, u32)>> = Mutex::new(None);

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbedBounds {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub visible: bool,
    #[serde(default)]
    pub show_pill: bool,
}

static LAST_EMBED_BOUNDS: Mutex<Option<EmbedBounds>> = Mutex::new(None);

struct EnumPidCtx {
    pid: u32,
    hwnds: Vec<isize>,
}

unsafe extern "system" fn enum_windows_by_pid_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let ctx = &mut *(lparam.0 as *mut EnumPidCtx);
    let mut win_pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut win_pid));
    if win_pid == ctx.pid {
        ctx.hwnds.push(hwnd.0 as isize);
    }
    BOOL(1)
}

fn find_windows_by_pid(pid: u32) -> Vec<HWND> {
    let mut ctx = EnumPidCtx {
        pid,
        hwnds: Vec::new(),
    };
    unsafe {
        let _ = EnumWindows(
            Some(enum_windows_by_pid_cb),
            LPARAM(&mut ctx as *mut EnumPidCtx as isize),
        );
    }
    ctx.hwnds
        .into_iter()
        .map(|raw| HWND(raw as *mut _))
        .collect()
}

fn hide_all_windows_of_pid(pid: u32) {
    for hwnd in find_windows_by_pid(pid) {
        unsafe {
            let _ = ShowWindow(hwnd, SW_HIDE);
        }
    }
}

unsafe extern "system" fn pill_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_PAINT => {
            let mut ps = PAINTSTRUCT::default();
            let hdc = BeginPaint(hwnd, &mut ps);
            let brush = CreateSolidBrush(windows::Win32::Foundation::COLORREF(0x00241812));
            let _ = FillRect(hdc, &ps.rcPaint, brush);
            let _ = DeleteObject(brush.into());
            SetBkMode(hdc, TRANSPARENT);
            SetTextColor(hdc, windows::Win32::Foundation::COLORREF(0x00A7F3D0));
            let mut label: Vec<u16> = "···\0".encode_utf16().collect();
            let mut rc = ps.rcPaint;
            let _ = DrawTextW(
                hdc,
                &mut label[..3],
                &mut rc,
                DT_CENTER | DT_VCENTER | DT_SINGLELINE,
            );
            let _ = EndPaint(hwnd, &ps);
            LRESULT(0)
        }
        WM_LBUTTONUP => {
            if let Some(app) = PILL_APP.get() {
                let _ = app.emit("stream-show-toolbar", ());
            }
            LRESULT(0)
        }
        WM_CLOSE => {
            let _ = DestroyWindow(hwnd);
            PILL_HWND.store(0, Ordering::SeqCst);
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

fn ensure_floating_pill_window(app: &tauri::AppHandle, parent_hwnd: HWND) {
    let _ = PILL_APP.set(app.clone());
    if PILL_HWND.load(Ordering::SeqCst) != 0 {
        return;
    }
    let parent_raw = parent_hwnd.0 as isize;
    std::thread::spawn(move || unsafe {
        let hinst = GetModuleHandleW(None).unwrap_or_default();
        let class_name = w!("ISSHStreamFloatingPill");
        let wc = WNDCLASSW {
            lpfnWndProc: Some(pill_wnd_proc),
            hInstance: hinst.into(),
            hCursor: LoadCursorW(None, IDC_HAND).unwrap_or_default(),
            lpszClassName: class_name,
            ..Default::default()
        };
        let _ = RegisterClassW(&wc);
        let hwnd = CreateWindowExW(
            WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            class_name,
            w!(""),
            WS_POPUP,
            0,
            0,
            46,
            18,
            Some(HWND(parent_raw as *mut _)),
            None,
            Some(hinst.into()),
            None,
        );
        if let Ok(h) = hwnd {
            PILL_HWND.store(h.0 as isize, Ordering::SeqCst);
            let mut msg = MSG::default();
            while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            PILL_HWND.store(0, Ordering::SeqCst);
        }
    });
}

fn update_floating_pill_position(show: bool) {
    let pill_raw = PILL_HWND.load(Ordering::SeqCst);
    if pill_raw == 0 {
        return;
    }
    let pill = HWND(pill_raw as *mut _);
    unsafe {
        if !IsWindow(Some(pill)).as_bool() {
            PILL_HWND.store(0, Ordering::SeqCst);
            return;
        }
        if !show {
            let _ = ShowWindow(pill, SW_HIDE);
            return;
        }
        let emb_raw = EMBEDDED_HWND.load(Ordering::SeqCst);
        if emb_raw != 0 {
            let mut rc = RECT::default();
            if GetWindowRect(HWND(emb_raw as *mut _), &mut rc).is_ok() {
                let cx = rc.left + (rc.right - rc.left) / 2 - 23;
                let cy = rc.top;
                let _ = SetWindowPos(
                    pill,
                    Some(HWND_TOPMOST),
                    cx,
                    cy,
                    46,
                    18,
                    SWP_NOACTIVATE | SWP_SHOWWINDOW,
                );
                let _ = ShowWindow(pill, SW_SHOW);
            }
        }
    }
}

/// Gives keyboard focus to a cross-process child HWND by temporarily attaching the calling
/// thread's input queue to the target window's thread (required by Win32 `SetFocus`).
fn focus_hwnd_cross_thread(hwnd: HWND) {
    unsafe {
        if !IsWindow(Some(hwnd)).as_bool() {
            return;
        }
        let cur_tid = GetCurrentThreadId();
        let target_tid = GetWindowThreadProcessId(hwnd, None);
        if target_tid == 0 {
            return;
        }
        let attached = if cur_tid != target_tid {
            AttachThreadInput(cur_tid, target_tid, true).as_bool()
        } else {
            false
        };
        let _ = SetFocus(Some(hwnd));
        let _ = PostMessageW(Some(hwnd), WM_ACTIVATE, WPARAM(1), LPARAM(0));
        if attached {
            let _ = AttachThreadInput(cur_tid, target_tid, false);
        }
    }
}

/// Explicitly restores keyboard focus to the embedded native stream window.
pub fn focus_embedded_window() {
    let raw = EMBEDDED_HWND.load(Ordering::SeqCst);
    if raw == 0 {
        return;
    }
    focus_hwnd_cross_thread(HWND(raw as *mut _));
}

/// Updates position/size/visibility of the embedded native stream window inside ISSH's tab.
pub fn set_embedded_bounds(bounds: EmbedBounds) {
    if let Ok(mut guard) = LAST_EMBED_BOUNDS.lock() {
        *guard = Some(bounds);
    }
    let raw = EMBEDDED_HWND.load(Ordering::SeqCst);
    if raw == 0 {
        return;
    }
    let hwnd = HWND(raw as *mut _);
    unsafe {
        if !IsWindow(Some(hwnd)).as_bool() {
            EMBEDDED_HWND.store(0, Ordering::SeqCst);
            return;
        }
        if !bounds.visible || bounds.width <= 0 || bounds.height <= 0 {
            let _ = ShowWindow(hwnd, SW_HIDE);
            update_floating_pill_position(false);
        } else {
            let _ = ShowWindow(hwnd, SW_SHOW);
            let _ = SetWindowPos(
                hwnd,
                Some(HWND_TOP),
                bounds.x,
                bounds.y,
                bounds.width,
                bounds.height,
                SWP_NOACTIVATE | SWP_SHOWWINDOW,
            );
            update_floating_pill_position(bounds.show_pill);
        }
    }
}

/// Runs `Moonlight.exe pair <host_ip> --pin <PIN>` completely hidden (no popup window!)
/// with a predefined 4-digit PIN, emitting `stream-pair-pin` as soon as the handshake starts
/// so the remote ISSH host auto-approves it via local API with ZERO user interaction.
pub fn run_auto_pair(app: &tauri::AppHandle, host_ip: &str) -> Result<(), String> {
    let exe = ensure_client_engine_ready(app)?;
    let prev_pid = ACTIVE_PAIR_PID.swap(0, Ordering::SeqCst);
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
    let pair_pid = child.id();
    ACTIVE_PAIR_PID.store(pair_pid, Ordering::SeqCst);

    // Continuously hide any Qt pairing window so the user never sees a third-party pairing dialog
    let hide_stop = Arc::new(AtomicBool::new(false));
    let hide_stop_t = Arc::clone(&hide_stop);
    std::thread::spawn(move || {
        while !hide_stop_t.load(Ordering::Relaxed) {
            hide_all_windows_of_pid(pair_pid);
            std::thread::sleep(std::time::Duration::from_millis(15));
        }
    });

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
                    hide_stop.store(true, Ordering::Relaxed);
                    let _ = child.kill();
                    return Err("自动安全配对超时，请确认目标电脑已通过 ISSH 安装并启动被控服务".to_string());
                }
                std::thread::sleep(std::time::Duration::from_millis(150));
            }
            Err(e) => {
                hide_stop.store(true, Ordering::Relaxed);
                return Err(format!("等待配对结果失败: {e}"));
            }
        }
    };
    hide_stop.store(true, Ordering::Relaxed);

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
    pub display_mode: String, // "embedded" | "borderless" | "fullscreen" | "windowed"
    pub enable_audio: bool,
    pub mute_host_audio: bool,
    pub enable_gamepad: bool,
    pub enable_yuv444: bool,
    pub show_perf_overlay: bool,
    pub video_codec: Option<String>, // "auto" | "H.264" | "HEVC" | "AV1"
    pub embed_bounds: Option<EmbedBounds>,
}

static ACTIVE_CLIENT: Mutex<Option<Child>> = Mutex::new(None);

pub fn stop_active_client() {
    SESSION_GEN.fetch_add(1, Ordering::SeqCst);
    EMBEDDED_HWND.store(0, Ordering::SeqCst);
    update_floating_pill_position(false);
    if let Ok(mut guard) = ATTACHED_TIDS.lock() {
        if let Some((parent_tid, child_tid)) = guard.take() {
            unsafe {
                let _ = AttachThreadInput(parent_tid, child_tid, false);
            }
        }
    }
    let pair_pid = ACTIVE_PAIR_PID.swap(0, Ordering::SeqCst);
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

/// Launches the native low-latency stream, embedding it seamlessly inside ISSH's main window
/// when `display_mode == "embedded"` (or running as borderless/fullscreen/windowed if chosen).
pub fn launch_stream_session(
    app: &tauri::AppHandle,
    req: StreamLaunchRequest,
) -> Result<(), String> {
    let exe = ensure_client_engine_ready(app)?;
    stop_active_client();
    let my_gen = SESSION_GEN.fetch_add(1, Ordering::SeqCst) + 1;

    let is_embedded = req.display_mode == "embedded";
    if let Some(b) = req.embed_bounds {
        if let Ok(mut guard) = LAST_EMBED_BOUNDS.lock() {
            *guard = Some(b);
        }
    }

    let cli_display_mode = match req.display_mode.as_str() {
        "fullscreen" => "fullscreen",
        "windowed" | "embedded" => "windowed",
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
        cli_display_mode.into(),
        "--absolute-mouse".into(),
        "--quit-after".into(),
        "--capture-system-keys".into(),
        "always".into(),
        "--audio-config".into(),
        "stereo".into(),
    ];

    // Embedded WS_CHILD inside WebView2 fights DWM V-Sync and causes mouse-move micro-stutter;
    // disabling SDL V-Sync in embedded mode keeps 144Hz mouse motion silky smooth.
    if is_embedded {
        args.push("--no-vsync".into());
        args.push("--no-frame-pacing".into());
    }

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
        args.push("--background-gamepad".into());
    } else {
        args.push("--no-multi-controller".into());
        args.push("--no-background-gamepad".into());
    }

    let effective_codec = match req.video_codec.as_deref().unwrap_or("auto") {
        "H.264" => "H.264",
        "HEVC" => "HEVC",
        "AV1" => "AV1",
        _ => {
            if req.enable_yuv444 {
                "HEVC"
            } else {
                "auto"
            }
        }
    };
    args.push("--video-codec".into());
    args.push(effective_codec.into());

    if req.enable_yuv444 {
        args.push("--yuv444".into());
    } else {
        args.push("--no-yuv444".into());
    }

    if req.show_perf_overlay {
        args.push("--performance-overlay".into());
    } else {
        args.push("--no-performance-overlay".into());
    }

    args.push("stream".into());
    args.push(req.host_ip.clone());
    args.push(target_app);

    let child = Command::new(&exe)
        .args(&args)
        .current_dir(client_engine_dir())
        .spawn()
        .map_err(|e| format!("启动原生高刷串流窗口失败: {e}"))?;
    let child_pid = child.id();

    if let Ok(mut guard) = ACTIVE_CLIENT.lock() {
        *guard = Some(child);
    }

    // If embedded mode is active, continuously watch for top-level windows of `child_pid`
    // because Moonlight spawns Window #1 (Qt loading screen) first, then spawns Window #2 (SDL2 video stream)!
    if is_embedded {
        let parent_raw: isize = app
            .get_webview_window("main")
            .and_then(|w| w.hwnd().ok())
            .map(|h| h.0 as isize)
            .unwrap_or(0);
        if parent_raw != 0 {
            ensure_floating_pill_window(app, HWND(parent_raw as *mut _));
            let app_embed = app.clone();
            std::thread::spawn(move || {
                let parent_hwnd = HWND(parent_raw as *mut _);
                let mut embedded_set: std::collections::HashSet<isize> =
                    std::collections::HashSet::new();
                loop {
                    // Stop watching once the client process exits
                    let still_running = ACTIVE_CLIENT
                        .lock()
                        .ok()
                        .and_then(|g| g.as_ref().map(|c| c.id() == child_pid))
                        .unwrap_or(false);
                    if !still_running {
                        break;
                    }

                    let wins = find_windows_by_pid(child_pid);
                    for hwnd in wins {
                        let raw = hwnd.0 as isize;
                        if embedded_set.contains(&raw) {
                            continue;
                        }
                        unsafe {
                            let style = GetWindowLongPtrW(hwnd, GWL_STYLE) as u32;
                            if (style & WS_VISIBLE.0) == 0 {
                                continue;
                            }
                            let clean_style = (style
                                & !(WS_CAPTION.0
                                    | WS_THICKFRAME.0
                                    | WS_MINIMIZEBOX.0
                                    | WS_MAXIMIZEBOX.0
                                    | WS_SYSMENU.0
                                    | WS_POPUP.0
                                    | WS_BORDER.0))
                                | WS_CHILD.0
                                | WS_VISIBLE.0
                                | WS_CLIPSIBLINGS.0;
                            SetWindowLongPtrW(hwnd, GWL_STYLE, clean_style as isize);

                            let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
                            SetWindowLongPtrW(
                                hwnd,
                                GWL_EXSTYLE,
                                (ex_style & !WS_EX_APPWINDOW.0) as isize,
                            );

                            let _ = SetParent(hwnd, Some(parent_hwnd));

                            // Focus the newly embedded SDL2 stream window using cross-thread input attachment
                            focus_hwnd_cross_thread(hwnd);

                            // Hide any previously embedded loading window when the new SDL2 stream window arrives
                            let prev_raw = EMBEDDED_HWND.swap(raw, Ordering::SeqCst);
                            if prev_raw != 0 && prev_raw != raw {
                                let prev_hwnd = HWND(prev_raw as *mut _);
                                if IsWindow(Some(prev_hwnd)).as_bool() {
                                    let _ = ShowWindow(prev_hwnd, SW_HIDE);
                                }
                            }
                            embedded_set.insert(raw);

                            if let Ok(guard) = LAST_EMBED_BOUNDS.lock() {
                                if let Some(b) = *guard {
                                    if b.visible && b.width > 0 && b.height > 0 {
                                        let _ = SetWindowPos(
                                            hwnd,
                                            Some(HWND_TOP),
                                            b.x,
                                            b.y,
                                            b.width,
                                            b.height,
                                            SWP_FRAMECHANGED | SWP_SHOWWINDOW,
                                        );
                                    } else {
                                        let _ = ShowWindow(hwnd, SW_HIDE);
                                    }
                                }
                            }
                            let _ = app_embed.emit("stream-embedded-ready", ());
                        }
                    }
                    // Click-to-focus: if user clicks inside the embedded SDL2 child window while focus is elsewhere,
                    // route Win32 keyboard focus straight back to the embedded stream window!
                    let cur_embedded = EMBEDDED_HWND.load(Ordering::SeqCst);
                    if cur_embedded != 0 {
                        let target_hwnd = HWND(cur_embedded as *mut _);
                        unsafe {
                            // VK_LBUTTON = 0x01, VK_RBUTTON = 0x02
                            if (GetAsyncKeyState(0x01) as u16 & 0x8000) != 0
                                || (GetAsyncKeyState(0x02) as u16 & 0x8000) != 0
                            {
                                let mut pt = POINT::default();
                                if GetCursorPos(&mut pt).is_ok() {
                                    let under = WindowFromPoint(pt);
                                    if under == target_hwnd || IsChild(target_hwnd, under).as_bool() {
                                        let tid = GetWindowThreadProcessId(target_hwnd, None);
                                        let mut gui = GUITHREADINFO {
                                            cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
                                            ..Default::default()
                                        };
                                        let already_focused = GetGUIThreadInfo(tid, &mut gui).is_ok()
                                            && gui.hwndFocus == target_hwnd;
                                        if !already_focused {
                                            focus_hwnd_cross_thread(target_hwnd);
                                        }
                                    }
                                }
                            }
                        }
                    }

                    std::thread::sleep(std::time::Duration::from_millis(50));
                }
            });
        }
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
                            EMBEDDED_HWND.store(0, Ordering::SeqCst);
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
            if SESSION_GEN.load(Ordering::SeqCst) == my_gen {
                let _ = app_clone.emit("stream-session-ended", ());
            }
            break;
        }
    });

    Ok(())
}
