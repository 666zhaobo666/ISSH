#![cfg(target_os = "windows")]

use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HANDLE, HINSTANCE};
use windows::Win32::Security::{
    DuplicateTokenEx, SecurityImpersonation, SetTokenInformation, TokenPrimary, TokenSessionId,
    TOKEN_ALL_ACCESS,
};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::RemoteDesktop::WTSGetActiveConsoleSessionId;
use windows::Win32::System::Services::{
    RegisterServiceCtrlHandlerExW, SetServiceStatus, StartServiceCtrlDispatcherW,
    SERVICE_ACCEPT_SHUTDOWN, SERVICE_ACCEPT_STOP, SERVICE_CONTROL_SHUTDOWN, SERVICE_CONTROL_STOP,
    SERVICE_RUNNING, SERVICE_START_PENDING, SERVICE_STATUS, SERVICE_STATUS_HANDLE,
    SERVICE_STOPPED, SERVICE_STOP_PENDING, SERVICE_TABLE_ENTRYW, SERVICE_WIN32_OWN_PROCESS,
};
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, OpenInputDesktop, SetThreadDesktop, DESKTOP_ACCESS_FLAGS,
};
use windows::Win32::System::Threading::{
    CreateProcessAsUserW, GetExitCodeProcess, OpenProcess, OpenProcessToken, TerminateProcess,
    WaitForSingleObject, CREATE_NO_WINDOW, PROCESS_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION,
    STARTUPINFOW,
};
use windows::Win32::UI::Shell::ShellExecuteW;
use windows::Win32::UI::WindowsAndMessaging::SW_HIDE;

pub const SERVICE_NAME: &str = "ISSHStreamService";
const SERVICE_DISPLAY_NAME: &str = "ISSH Remote Stream Service";
const SERVICE_DESCRIPTION: &str =
    "ISSH SYSTEM 级远程串流被控服务（支持锁屏桌面、UAC 弹窗及开机自启被控）";
const CREATE_NO_WINDOW_FLAG: u32 = 0x08000000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceConfig {
    pub server_url: String,
    pub token: String,
    pub device_id: String,
    pub name: Option<String>,
    pub access_code: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemInfraStatus {
    pub supported: bool,
    pub service_installed: bool,
    pub service_running: bool,
    pub vdd_installed: bool,
    pub vdd_name: String,
    pub has_service_config: bool,
}

pub fn program_data_dir() -> PathBuf {
    let base = std::env::var("ProgramData").unwrap_or_else(|_| r"C:\ProgramData".to_string());
    let dir = PathBuf::from(base).join("ISSH");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

pub fn service_config_path() -> PathBuf {
    program_data_dir().join("stream-service.json")
}

pub fn save_service_config(cfg: &ServiceConfig) -> Result<(), String> {
    let json = serde_json::to_string_pretty(cfg).map_err(|e| format!("序列化配置失败: {e}"))?;
    std::fs::write(service_config_path(), json).map_err(|e| format!("写入服务配置失败: {e}"))
}

pub fn load_service_config() -> Option<ServiceConfig> {
    let raw = std::fs::read_to_string(service_config_path()).ok()?;
    serde_json::from_str(&raw).ok()
}

/// Queries whether `ISSHStreamService` is installed/running and whether a Virtual Display Driver is installed.
pub fn query_system_infra_status() -> SystemInfraStatus {
    let (service_installed, service_running) = query_service_state();
    let (vdd_installed, vdd_name) = detect_virtual_display_driver();
    SystemInfraStatus {
        supported: true,
        service_installed,
        service_running,
        vdd_installed,
        vdd_name,
        has_service_config: service_config_path().exists(),
    }
}

fn query_service_state() -> (bool, bool) {
    let Ok(out) = std::process::Command::new("sc")
        .args(["query", SERVICE_NAME])
        .creation_flags(CREATE_NO_WINDOW_FLAG)
        .output()
    else {
        return (false, false);
    };
    if !out.status.success() {
        return (false, false);
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let installed = text.contains("SERVICE_NAME") || text.contains(SERVICE_NAME);
    let running = text.contains("RUNNING");
    (installed, running)
}

/// Detects whether a Virtual Display Driver (MttVDD / IddSampleDriver / Parsec / SudoVDA) is installed.
pub fn detect_virtual_display_driver() -> (bool, String) {
    // 1. Check active DXGI/GDI display devices first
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
        for line in text.lines() {
            let trimmed = line.trim();
            let lower = trimmed.to_lowercase();
            if lower.contains("virtual display")
                || lower.contains("iddsample")
                || lower.contains("mttvdd")
                || lower.contains("sudovda")
                || lower.contains("parsec virtual")
                || lower.contains("usbmmidd")
            {
                return (true, trimmed.to_string());
            }
        }
    }

    // 2. Also check installed OEM driver store via pnputil
    if let Ok(out) = std::process::Command::new("pnputil")
        .args(["/enum-drivers"])
        .creation_flags(CREATE_NO_WINDOW_FLAG)
        .output()
    {
        let text = String::from_utf8_lossy(&out.stdout);
        let lower = text.to_lowercase();
        if lower.contains("mttvdd") {
            return (true, "Virtual Display Driver (MttVDD)".to_string());
        }
        if lower.contains("iddsampledriver") {
            return (true, "IddSampleDriver".to_string());
        }
        if lower.contains("sudovda") {
            return (true, "SudoVDA Virtual Display".to_string());
        }
        if lower.contains("virtualdisplay") {
            return (true, "Virtual Display Driver".to_string());
        }
    }

    (false, String::new())
}

/// Runs a PowerShell script elevated via UAC (`ShellExecuteW("runas")`) and waits for completion.
fn run_elevated_powershell(script: &str) -> Result<(), String> {
    let script_path = program_data_dir().join("elevated_task.ps1");
    std::fs::write(&script_path, script).map_err(|e| format!("写入脚本失败: {e}"))?;

    let args = format!(
        "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"{}\"",
        script_path.display()
    );
    let verb: Vec<u16> = "runas\0".encode_utf16().collect();
    let file: Vec<u16> = "powershell.exe\0".encode_utf16().collect();
    let params: Vec<u16> = args.encode_utf16().chain(std::iter::once(0)).collect();

    unsafe {
        let res: HINSTANCE = ShellExecuteW(
            None,
            PCWSTR(verb.as_ptr()),
            PCWSTR(file.as_ptr()),
            PCWSTR(params.as_ptr()),
            PCWSTR::null(),
            SW_HIDE,
        );
        if (res.0 as isize) <= 32 {
            return Err("用户取消了管理员授权或无法提权".to_string());
        }
    }
    Ok(())
}

/// Installs (or updates) and starts `ISSHStreamService` as LocalSystem with auto-start.
pub fn install_system_service(cfg: &ServiceConfig) -> Result<SystemInfraStatus, String> {
    save_service_config(cfg)?;
    let exe_path = std::env::current_exe().map_err(|e| format!("获取当前程序路径失败: {e}"))?;
    let bin_path = format!("\"{}\" --service", exe_path.display());

    let ps = format!(
        r#"$ErrorActionPreference = 'Stop'
$svc = '{svc}'
$bin = '{bin}'
$desc = '{desc}'
if (Get-Service -Name $svc -ErrorAction SilentlyContinue) {{
  sc.exe stop $svc | Out-Null
  Start-Sleep -Milliseconds 600
  sc.exe config $svc binPath= $bin start= auto obj= LocalSystem | Out-Null
}} else {{
  sc.exe create $svc binPath= $bin start= auto obj= LocalSystem DisplayName= '{disp}' | Out-Null
}}
sc.exe description $svc $desc | Out-Null
sc.exe failure $svc reset= 86400 actions= restart/3000/restart/3000/restart/5000 | Out-Null
sc.exe start $svc | Out-Null
"#,
        svc = SERVICE_NAME,
        bin = bin_path.replace('\'', "''"),
        disp = SERVICE_DISPLAY_NAME,
        desc = SERVICE_DESCRIPTION,
    );

    run_elevated_powershell(&ps)?;
    // Give SCM ~1.5s to transition service to RUNNING
    for _ in 0..8 {
        std::thread::sleep(Duration::from_millis(300));
        let st = query_system_infra_status();
        if st.service_installed && st.service_running {
            return Ok(st);
        }
    }
    Ok(query_system_infra_status())
}

pub fn uninstall_system_service() -> Result<SystemInfraStatus, String> {
    let ps = format!(
        r#"sc.exe stop '{svc}' | Out-Null
Start-Sleep -Milliseconds 600
sc.exe delete '{svc}' | Out-Null
"#,
        svc = SERVICE_NAME
    );
    run_elevated_powershell(&ps)?;
    std::thread::sleep(Duration::from_millis(1000));
    Ok(query_system_infra_status())
}

/// Downloads and installs the open-source MIT-licensed MttVDD Virtual Display Driver via UAC + pnputil.
pub fn install_virtual_display_driver() -> Result<SystemInfraStatus, String> {
    let vdd_dir = program_data_dir().join("vdd");
    let _ = std::fs::create_dir_all(&vdd_dir);

    let ps = format!(
        r#"$ErrorActionPreference = 'Stop'
$dir = '{dir}'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$zip = Join-Path $dir 'vdd.zip'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$rel = Invoke-RestMethod -Uri 'https://api.github.com/repos/VirtualDisplay/Virtual-Display-Driver/releases/latest' -TimeoutSec 20
$asset = $rel.assets | Where-Object {{ $_.name -match '\.zip$' }} | Select-Object -First 1
if (-not $asset) {{ throw '未找到虚拟显示器驱动安装包' }}
Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $zip -TimeoutSec 60
Expand-Archive -Path $zip -DestinationPath $dir -Force
$cer = Get-ChildItem -Path $dir -Recurse -Filter '*.cer' | Select-Object -First 1
if ($cer) {{
  Import-Certificate -FilePath $cer.FullName -CertStoreLocation 'Cert:\LocalMachine\Root' | Out-Null
  Import-Certificate -FilePath $cer.FullName -CertStoreLocation 'Cert:\LocalMachine\TrustedPublisher' | Out-Null
}}
$inf = Get-ChildItem -Path $dir -Recurse -Filter '*.inf' | Select-Object -First 1
if (-not $inf) {{ throw '驱动包中未找到 .inf 安装文件' }}
pnputil.exe /add-driver $inf.FullName /install | Out-Null
"#,
        dir = vdd_dir.display().to_string().replace('\'', "''")
    );

    run_elevated_powershell(&ps)?;
    // Wait up to 20s for elevated download + pnputil install
    for _ in 0..20 {
        std::thread::sleep(Duration::from_millis(1000));
        let st = query_system_infra_status();
        if st.vdd_installed {
            return Ok(st);
        }
    }
    Ok(query_system_infra_status())
}

/// Switches the calling thread to the currently active Windows input desktop
/// (`Default` or `Winlogon` lock screen / UAC prompt). Only effective as `SYSTEM`.
pub fn attach_thread_to_active_input_desktop() {
    unsafe {
        if let Ok(hdesk) = OpenInputDesktop(Default::default(), false, DESKTOP_ACCESS_FLAGS(0x01FF)) {
            let _ = SetThreadDesktop(hdesk);
            let _ = CloseDesktop(hdesk);
        }
    }
}

// ============================================================================
// Windows Service Runtime (`--service`)
// ============================================================================

static STOP_REQUESTED: AtomicBool = AtomicBool::new(false);
static STATUS_HANDLE: OnceLock<isize> = OnceLock::new();

pub fn run_windows_service_main() {
    let mut name_wide: Vec<u16> = SERVICE_NAME
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let table = [
        SERVICE_TABLE_ENTRYW {
            lpServiceName: PWSTR(name_wide.as_mut_ptr()),
            lpServiceProc: Some(service_main_entry),
        },
        SERVICE_TABLE_ENTRYW::default(),
    ];
    unsafe {
        let _ = StartServiceCtrlDispatcherW(table.as_ptr());
    }
}

unsafe extern "system" fn service_ctrl_handler(
    ctrl: u32,
    _event_type: u32,
    _event_data: *mut std::ffi::c_void,
    _context: *mut std::ffi::c_void,
) -> u32 {
    match ctrl {
        SERVICE_CONTROL_STOP | SERVICE_CONTROL_SHUTDOWN => {
            STOP_REQUESTED.store(true, Ordering::SeqCst);
            report_service_status(SERVICE_STOP_PENDING, 0);
            0
        }
        _ => 0,
    }
}

fn report_service_status(state: windows::Win32::System::Services::SERVICE_STATUS_CURRENT_STATE, exit_code: u32) {
    let Some(&raw_h) = STATUS_HANDLE.get() else {
        return;
    };
    let handle = SERVICE_STATUS_HANDLE(raw_h as *mut _);
    let status = SERVICE_STATUS {
        dwServiceType: SERVICE_WIN32_OWN_PROCESS,
        dwCurrentState: state,
        dwControlsAccepted: if state == SERVICE_RUNNING {
            SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN
        } else {
            0
        },
        dwWin32ExitCode: exit_code,
        dwServiceSpecificExitCode: 0,
        dwCheckPoint: 0,
        dwWaitHint: 3000,
    };
    unsafe {
        let _ = SetServiceStatus(handle, &status);
    }
}

unsafe extern "system" fn service_main_entry(_argc: u32, _argv: *mut PWSTR) {
    let name_wide: Vec<u16> = SERVICE_NAME
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    if let Ok(h) = RegisterServiceCtrlHandlerExW(
        PCWSTR(name_wide.as_ptr()),
        Some(service_ctrl_handler),
        None,
    ) {
        let _ = STATUS_HANDLE.set(h.0 as isize);
    }

    report_service_status(SERVICE_START_PENDING, 0);
    report_service_status(SERVICE_RUNNING, 0);

    service_supervisor_loop();

    report_service_status(SERVICE_STOPPED, 0);
}

fn service_supervisor_loop() {
    let mut current_session: u32 = u32::MAX;
    let mut child_proc: Option<HANDLE> = None;

    while !STOP_REQUESTED.load(Ordering::SeqCst) {
        let active_session = unsafe { WTSGetActiveConsoleSessionId() };

        // Check if existing child died
        if let Some(h) = child_proc {
            let mut exit_code = 0u32;
            let alive = unsafe {
                GetExitCodeProcess(h, &mut exit_code).is_ok() && exit_code == 259 // STILL_ACTIVE
            };
            if !alive {
                unsafe {
                    let _ = CloseHandle(h);
                }
                child_proc = None;
            }
        }

        if active_session != 0xFFFF_FFFF && (child_proc.is_none() || active_session != current_session) {
            if let Some(h) = child_proc.take() {
                unsafe {
                    let _ = TerminateProcess(h, 0);
                    let _ = WaitForSingleObject(h, 1500);
                    let _ = CloseHandle(h);
                }
            }
            if let Some(h) = spawn_host_worker_in_session(active_session) {
                child_proc = Some(h);
                current_session = active_session;
            }
        }

        std::thread::sleep(Duration::from_millis(1200));
    }

    if let Some(h) = child_proc.take() {
        unsafe {
            let _ = TerminateProcess(h, 0);
            let _ = WaitForSingleObject(h, 1500);
            let _ = CloseHandle(h);
        }
    }
}

/// Duplicates `winlogon.exe`'s SYSTEM token in `session_id` and launches `issh-desktop.exe --host-worker`
/// inside that interactive session (capable of capturing Lock Screen / UAC and injecting SendInput).
fn spawn_host_worker_in_session(session_id: u32) -> Option<HANDLE> {
    let exe_path = std::env::current_exe().ok()?;
    let winlogon_pid = find_winlogon_pid_in_session(session_id)?;

    unsafe {
        let h_proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, winlogon_pid).ok()?;
        let mut h_tok = HANDLE::default();
        if OpenProcessToken(h_proc, TOKEN_ALL_ACCESS, &mut h_tok).is_err() {
            let _ = CloseHandle(h_proc);
            return None;
        }
        let mut h_dup = HANDLE::default();
        let dup_ok = DuplicateTokenEx(
            h_tok,
            TOKEN_ALL_ACCESS,
            None,
            SecurityImpersonation,
            TokenPrimary,
            &mut h_dup,
        )
        .is_ok();
        let _ = CloseHandle(h_tok);
        let _ = CloseHandle(h_proc);
        if !dup_ok {
            return None;
        }

        let _ = SetTokenInformation(
            h_dup,
            TokenSessionId,
            &session_id as *const u32 as *const _,
            std::mem::size_of::<u32>() as u32,
        );

        let mut desktop_wide: Vec<u16> = "winsta0\\default\0".encode_utf16().collect();
        let mut cmd_wide: Vec<u16> = format!("\"{}\" --host-worker\0", exe_path.display())
            .encode_utf16()
            .collect();

        let si = STARTUPINFOW {
            cb: std::mem::size_of::<STARTUPINFOW>() as u32,
            lpDesktop: PWSTR(desktop_wide.as_mut_ptr()),
            ..Default::default()
        };
        let mut pi = PROCESS_INFORMATION::default();
        let created = CreateProcessAsUserW(
            Some(h_dup),
            PCWSTR::null(),
            Some(PWSTR(cmd_wide.as_mut_ptr())),
            None,
            None,
            false,
            CREATE_NO_WINDOW,
            None,
            PCWSTR::null(),
            &si,
            &mut pi,
        )
        .is_ok();
        let _ = CloseHandle(h_dup);

        if created {
            let _ = CloseHandle(pi.hThread);
            Some(pi.hProcess)
        } else {
            None
        }
    }
}

fn find_winlogon_pid_in_session(target_session: u32) -> Option<u32> {
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0).ok()?;
        let mut pe = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut found = None;
        if Process32FirstW(snap, &mut pe).is_ok() {
            loop {
                let len = pe.szExeFile.iter().position(|&c| c == 0).unwrap_or(0);
                let name = String::from_utf16_lossy(&pe.szExeFile[..len]);
                if name.eq_ignore_ascii_case("winlogon.exe") {
                    let mut sess = 0u32;
                    if windows::Win32::System::RemoteDesktop::ProcessIdToSessionId(
                        pe.th32ProcessID,
                        &mut sess,
                    )
                    .is_ok()
                        && sess == target_session
                    {
                        found = Some(pe.th32ProcessID);
                        break;
                    }
                }
                if Process32NextW(snap, &mut pe).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snap);
        found
    }
}
