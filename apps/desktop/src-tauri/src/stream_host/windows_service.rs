#![cfg(target_os = "windows")]

use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::HINSTANCE;
use windows::Win32::System::Services::{
    RegisterServiceCtrlHandlerExW, SetServiceStatus, StartServiceCtrlDispatcherW,
    SERVICE_ACCEPT_SHUTDOWN, SERVICE_ACCEPT_STOP, SERVICE_CONTROL_SHUTDOWN, SERVICE_CONTROL_STOP,
    SERVICE_RUNNING, SERVICE_START_PENDING, SERVICE_STATUS, SERVICE_STATUS_CURRENT_STATE,
    SERVICE_STATUS_HANDLE, SERVICE_STOPPED, SERVICE_STOP_PENDING, SERVICE_TABLE_ENTRYW,
    SERVICE_WIN32_OWN_PROCESS,
};
use windows::Win32::UI::Shell::ShellExecuteW;
use windows::Win32::UI::WindowsAndMessaging::SW_HIDE;

const PRESENCE_SERVICE_NAME: &str = "ISSHPresenceService";
const CREATE_NO_WINDOW_FLAG: u32 = 0x08000000;
const APOLLO_FALLBACK_URL: &str =
    "https://github.com/ClassicOldSong/Apollo/releases/download/v0.4.6/Apollo-0.4.6.exe";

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
pub struct HostCreds {
    pub username: String,
    pub password: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemInfraStatus {
    pub supported: bool,
    pub service_installed: bool,
    pub service_running: bool,
    pub presence_service_running: bool,
    pub vdd_installed: bool,
    pub vdd_name: String,
    pub has_service_config: bool,
    pub host_port: u16,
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

pub fn host_creds_path() -> PathBuf {
    program_data_dir().join("stream-host-creds.json")
}

pub fn save_service_config(cfg: &ServiceConfig) -> Result<(), String> {
    let json = serde_json::to_string_pretty(cfg).map_err(|e| format!("序列化配置失败: {e}"))?;
    std::fs::write(service_config_path(), json).map_err(|e| format!("写入服务配置失败: {e}"))
}

pub fn load_service_config() -> Option<ServiceConfig> {
    let raw = std::fs::read_to_string(service_config_path()).ok()?;
    serde_json::from_str(&raw).ok()
}

pub fn load_host_creds() -> Option<HostCreds> {
    let raw = std::fs::read_to_string(host_creds_path()).ok()?;
    serde_json::from_str(&raw).ok()
}

fn find_apollo_install_dir() -> Option<PathBuf> {
    let candidates = [
        r"C:\Program Files\Apollo",
        r"C:\Program Files\Sunshine",
        r"C:\Program Files (x86)\Apollo",
    ];
    for c in candidates {
        let p = PathBuf::from(c);
        if p.join("apollo.exe").exists() || p.join("sunshine.exe").exists() {
            return Some(p);
        }
    }
    None
}

fn query_sc_service(name: &str) -> (bool, bool) {
    let Ok(out) = std::process::Command::new("sc")
        .args(["query", name])
        .creation_flags(CREATE_NO_WINDOW_FLAG)
        .output()
    else {
        return (false, false);
    };
    if !out.status.success() {
        return (false, false);
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let installed = text.contains("SERVICE_NAME") || text.contains(name);
    let running = text.contains("RUNNING");
    (installed, running)
}

/// Queries whether the unified ISSH high-refresh host service (Apollo SYSTEM service + built-in virtual display) is installed & running.
pub fn query_system_infra_status() -> SystemInfraStatus {
    let (a_inst, a_run) = query_sc_service("ApolloService");
    let (s_inst, s_run) = if !a_inst {
        query_sc_service("SunshineService")
    } else {
        (false, false)
    };
    let dir_present = find_apollo_install_dir().is_some();
    let installed = a_inst || s_inst || dir_present;
    let running = a_run || s_run;
    let (_p_inst, p_run) = query_sc_service(PRESENCE_SERVICE_NAME);

    SystemInfraStatus {
        supported: true,
        service_installed: installed,
        service_running: running,
        presence_service_running: p_run,
        vdd_installed: installed,
        vdd_name: if installed {
            "ISSH 自适应虚拟显示引擎".to_string()
        } else {
            String::new()
        },
        has_service_config: service_config_path().exists(),
        host_port: 47989,
    }
}

/// Runs a PowerShell script elevated via UAC (`ShellExecuteW("runas")`) with UTF-8 BOM.
fn run_elevated_powershell(script: &str) -> Result<(), String> {
    let script_path = program_data_dir().join("elevated_task.ps1");
    let with_bom = format!("\u{feff}{script}");
    std::fs::write(&script_path, with_bom).map_err(|e| format!("写入安装脚本失败: {e}"))?;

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

fn generate_random_password() -> String {
    let id = uuid::Uuid::new_v4().to_string().replace('-', "");
    format!("ISSH!{}", &id[..16])
}

/// One-click unified installation of the ISSH high-refresh controlled host service
/// (installs Apollo SYSTEM service + built-in virtual display driver + managed local pairing credentials).
pub fn install_system_service(cfg: &ServiceConfig) -> Result<SystemInfraStatus, String> {
    save_service_config(cfg)?;

    let work_dir = program_data_dir().join("host-setup");
    let _ = std::fs::create_dir_all(&work_dir);
    let log_path = work_dir.join("install.log");
    let done_path = work_dir.join("install.done");
    let _ = std::fs::remove_file(&done_path);
    let _ = std::fs::remove_file(&log_path);

    let creds = load_host_creds().unwrap_or_else(|| HostCreds {
        username: "issh".to_string(),
        password: generate_random_password(),
    });
    let creds_json = serde_json::to_string_pretty(&creds)
        .map_err(|e| format!("序列化本地凭证失败: {e}"))?;
    std::fs::write(host_creds_path(), creds_json)
        .map_err(|e| format!("写入本地凭证失败: {e}"))?;

    let exe_path = std::env::current_exe().map_err(|e| format!("获取当前程序路径失败: {e}"))?;
    let presence_bin = format!("\"{}\" --service", exe_path.display());

    let ps = format!(
        r#"$ErrorActionPreference = 'Stop'
$workDir = '{work_dir}'
$logPath = '{log_path}'
$donePath = '{done_path}'
$credUser = '{cred_user}'
$credPass = '{cred_pass}'
$fallbackUrl = '{fallback_url}'
$presenceSvc = '{presence_svc}'
$presenceBin = '{presence_bin}'

function Write-Log([string]$msg) {{
  $ts = (Get-Date).ToString('HH:mm:ss')
  Add-Content -Path $logPath -Value "[$ts] $msg" -Encoding UTF8
}}

try {{
  New-Item -ItemType Directory -Force -Path $workDir | Out-Null
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  Write-Log '开始安装 ISSH 高刷串流被控服务...'

  # Clean up legacy ISSHStreamService if present
  if (Get-Service -Name 'ISSHStreamService' -ErrorAction SilentlyContinue) {{
    Write-Log '正在清理旧版串流服务...'
    sc.exe stop 'ISSHStreamService' | Out-Null
    Start-Sleep -Milliseconds 500
    sc.exe delete 'ISSHStreamService' | Out-Null
  }}

  # 1. Check if engine already installed; if not, download & silent install
  $installDirs = @('C:\Program Files\Apollo', 'C:\Program Files\Sunshine')
  $exePath = $null
  foreach ($d in $installDirs) {{
    if (Test-Path (Join-Path $d 'apollo.exe')) {{ $exePath = Join-Path $d 'apollo.exe'; break }}
    if (Test-Path (Join-Path $d 'sunshine.exe')) {{ $exePath = Join-Path $d 'sunshine.exe'; break }}
  }}

  if (-not $exePath) {{
    $downloadUrl = $fallbackUrl
    try {{
      $rel = Invoke-RestMethod -Uri 'https://api.github.com/repos/ClassicOldSong/Apollo/releases/latest' -TimeoutSec 15
      $asset = $rel.assets | Where-Object {{ $_.name -imatch '^Apollo-.*\.exe$' }} | Select-Object -First 1
      if ($asset -and $asset.browser_download_url) {{
        $downloadUrl = $asset.browser_download_url
        Write-Log "已获取最新版本组件: $($asset.name)"
      }}
    }} catch {{
      Write-Log "在线检测最新版本超时，使用内置稳定版本: $($_.Exception.Message)"
    }}

    $installer = Join-Path $workDir 'issh-host-engine-setup.exe'
    $urls = @($downloadUrl, "https://ghfast.top/$downloadUrl")
    $downloaded = $false
    $lastErr = ''
    foreach ($u in $urls) {{
      try {{
        Write-Log "正在下载被控服务组件..."
        Invoke-WebRequest -UseBasicParsing -Uri $u -OutFile $installer -TimeoutSec 90
        if ((Test-Path $installer) -and ((Get-Item $installer).Length -gt 1000000)) {{
          $downloaded = $true
          Write-Log "组件下载完成 ($([Math]::Round((Get-Item $installer).Length / 1MB, 1)) MB)"
          break
        }}
      }} catch {{
        $lastErr = $_.Exception.Message
        Write-Log "下载源失败: $lastErr"
      }}
    }}
    if (-not $downloaded) {{
      throw "被控服务组件下载失败，请检查网络: $lastErr"
    }}

    Write-Log '正在静默安装系统服务与自适应虚拟显示驱动...'
    $proc = Start-Process -FilePath $installer -ArgumentList '/S' -Wait -PassThru
    if ($proc.ExitCode -ne 0) {{
      throw "安装程序返回异常退出码: $($proc.ExitCode)"
    }}
    Start-Sleep -Seconds 2

    foreach ($d in $installDirs) {{
      if (Test-Path (Join-Path $d 'apollo.exe')) {{ $exePath = Join-Path $d 'apollo.exe'; break }}
      if (Test-Path (Join-Path $d 'sunshine.exe')) {{ $exePath = Join-Path $d 'sunshine.exe'; break }}
    }}
    if (-not $exePath) {{
      throw '安装完成但未找到被控引擎主程序'
    }}
  }} else {{
    Write-Log "检测到已安装引擎，正在同步配置: $exePath"
  }}

  $engineDir = Split-Path -Parent $exePath
  $configDir = Join-Path $engineDir 'config'
  New-Item -ItemType Directory -Force -Path $configDir | Out-Null

  # 2. Ensure managed local pairing credentials & localhost-only API
  $svcName = $null
  foreach ($s in @('ApolloService', 'SunshineService')) {{
    if (Get-Service -Name $s -ErrorAction SilentlyContinue) {{ $svcName = $s; break }}
  }}
  if ($svcName) {{
    Stop-Service -Name $svcName -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 800
  }}

  Write-Log '正在初始化本地安全配对凭证...'
  & $exePath --creds $credUser $credPass | Out-Null

  $confPath = Join-Path $configDir 'sunshine.conf'
  $lines = @()
  if (Test-Path $confPath) {{
    $lines = @(Get-Content -Path $confPath -Encoding UTF8)
  }}
  $kv = @{{
    'origin_web_ui_allowed' = 'pc'
    'upnp' = 'disabled'
    'gamepad' = 'auto'
    'headless_mode' = 'enabled'
    'dd_configuration_option' = 'ensure_only_display'
    'dd_resolution_option' = 'auto'
    'dd_refresh_rate_option' = 'auto'
    'hevc_mode' = '0'
  }}
  foreach ($k in $kv.Keys) {{
    $val = $kv[$k]
    $found = $false
    for ($i = 0; $i -lt $lines.Count; $i++) {{
      if ($lines[$i] -match "^\s*$k\s*=") {{
        $lines[$i] = "$k = $val"
        $found = $true
      }}
    }}
    if (-not $found) {{
      $lines += "$k = $val"
    }}
  }}
  Set-Content -Path $confPath -Value $lines -Encoding UTF8

  if ($svcName) {{
    Write-Log "正在启动系统服务: $svcName"
    Set-Service -Name $svcName -StartupType Automatic -ErrorAction SilentlyContinue
    Start-Service -Name $svcName -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
  }}

  # 3. Install & start ISSHPresenceService (LocalSystem) so this PC stays online even before Windows login/unlock
  Write-Log '正在注册开机免登录在线守护服务...'
  if (Get-Service -Name $presenceSvc -ErrorAction SilentlyContinue) {{
    sc.exe stop $presenceSvc | Out-Null
    Start-Sleep -Milliseconds 600
    sc.exe config $presenceSvc binPath= $presenceBin start= auto obj= LocalSystem | Out-Null
  }} else {{
    sc.exe create $presenceSvc binPath= $presenceBin start= auto obj= LocalSystem DisplayName= 'ISSH Stream Presence Service' | Out-Null
  }}
  sc.exe failure $presenceSvc reset= 86400 actions= restart/3000/restart/3000/restart/5000 | Out-Null
  sc.exe start $presenceSvc | Out-Null

  Write-Log 'ISSH 高刷串流被控服务安装并启动完成'
  Set-Content -Path $donePath -Value 'OK' -Encoding UTF8
}} catch {{
  $errMsg = $_.Exception.Message
  Write-Log "安装失败: $errMsg"
  Set-Content -Path $donePath -Value ("ERR:" + $errMsg) -Encoding UTF8
}}
"#,
        work_dir = work_dir.display().to_string().replace('\'', "''"),
        log_path = log_path.display().to_string().replace('\'', "''"),
        done_path = done_path.display().to_string().replace('\'', "''"),
        cred_user = creds.username.replace('\'', "''"),
        cred_pass = creds.password.replace('\'', "''"),
        fallback_url = APOLLO_FALLBACK_URL,
        presence_svc = PRESENCE_SERVICE_NAME,
        presence_bin = presence_bin.replace('\'', "''"),
    );

    run_elevated_powershell(&ps)?;

    // Wait up to 120s for download + silent install + service startup
    for _ in 0..240 {
        std::thread::sleep(Duration::from_millis(500));
        if let Ok(result_text) = std::fs::read_to_string(&done_path) {
            let trimmed = result_text.trim().trim_start_matches('\u{feff}');
            if let Some(err) = trimmed.strip_prefix("ERR:") {
                return Err(format!("被控服务安装失败: {err}"));
            }
            for _ in 0..8 {
                let st = query_system_infra_status();
                if st.service_installed && st.service_running {
                    return Ok(st);
                }
                std::thread::sleep(Duration::from_millis(400));
            }
            return Ok(query_system_infra_status());
        }
    }

    let tail = std::fs::read_to_string(&log_path)
        .ok()
        .and_then(|s| s.lines().last().map(|l| l.to_string()))
        .unwrap_or_default();
    if tail.is_empty() {
        Err("安装超时，请确认是否已通过管理员授权或检查网络连接".to_string())
    } else {
        Err(format!("安装超时（最后进度: {tail}）"))
    }
}

/// Cleanly uninstalls the unified ISSH high-refresh host service (Apollo service + virtual display driver).
pub fn uninstall_system_service() -> Result<SystemInfraStatus, String> {
    let work_dir = program_data_dir().join("host-setup");
    let _ = std::fs::create_dir_all(&work_dir);
    let done_path = work_dir.join("uninstall.done");
    let _ = std::fs::remove_file(&done_path);

    let ps = format!(
        r#"$ErrorActionPreference = 'SilentlyContinue'
$donePath = '{done_path}'
try {{
  foreach ($s in @('ApolloService', 'SunshineService', 'ISSHStreamService', 'ISSHPresenceService')) {{
    if (Get-Service -Name $s -ErrorAction SilentlyContinue) {{
      Stop-Service -Name $s -Force -ErrorAction SilentlyContinue
      Start-Sleep -Milliseconds 500
    }}
  }}
  $uninstallers = @(
    'C:\Program Files\Apollo\Uninstall.exe',
    'C:\Program Files\Sunshine\Uninstall.exe'
  )
  foreach ($u in $uninstallers) {{
    if (Test-Path $u) {{
      Start-Process -FilePath $u -ArgumentList '/S' -Wait
      Start-Sleep -Seconds 2
    }}
  }}
  foreach ($s in @('ApolloService', 'SunshineService', 'ISSHStreamService', 'ISSHPresenceService')) {{
    if (Get-Service -Name $s -ErrorAction SilentlyContinue) {{
      sc.exe delete $s | Out-Null
    }}
  }}
  Remove-Item -Path '{creds_path}' -Force -ErrorAction SilentlyContinue
  Set-Content -Path $donePath -Value 'OK' -Encoding UTF8
}} catch {{
  Set-Content -Path $donePath -Value ("ERR:" + $_.Exception.Message) -Encoding UTF8
}}
"#,
        done_path = done_path.display().to_string().replace('\'', "''"),
        creds_path = host_creds_path().display().to_string().replace('\'', "''"),
    );

    run_elevated_powershell(&ps)?;

    for _ in 0..60 {
        std::thread::sleep(Duration::from_millis(500));
        if let Ok(text) = std::fs::read_to_string(&done_path) {
            let trimmed = text.trim().trim_start_matches('\u{feff}');
            if let Some(err) = trimmed.strip_prefix("ERR:") {
                return Err(format!("卸载失败: {err}"));
            }
            break;
        }
    }
    Ok(query_system_infra_status())
}

/// Submits a 4-digit pairing PIN to the local Apollo/Sunshine HTTPS management API (127.0.0.1:47990/api/pin)
/// using the ISSH-managed local credentials so same-account devices pair automatically without manual PIN entry.
pub fn submit_local_pair_pin(pin: &str, client_name: &str) -> Result<(), String> {
    let creds = load_host_creds()
        .ok_or_else(|| "本机尚未通过 ISSH 初始化被控服务，请先在「设置 → 系统与串流」重新安装被控服务".to_string())?;
    let clean_pin: String = pin.chars().filter(|c| c.is_ascii_digit()).take(4).collect();
    if clean_pin.len() != 4 {
        return Err("无效的配对 PIN 码".to_string());
    }
    let clean_name = if client_name.trim().is_empty() {
        "ISSH-Client"
    } else {
        client_name.trim()
    };

    let ps = format!(
        r#"$ErrorActionPreference = 'Stop'
add-type @"
using System.Net;
using System.Security.Cryptography.X509Certificates;
public class TrustAllCertsPolicy : ICertificatePolicy {{
    public bool CheckValidationResult(ServicePoint srvPoint, X509Certificate certificate, WebRequest request, int certificateProblem) {{ return true; }}
}}
"@
[System.Net.ServicePointManager]::CertificatePolicy = New-Object TrustAllCertsPolicy
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$loginBody = (@{{ username = '{user}'; password = '{pass}' }} | ConvertTo-Json -Compress)
$pinBody = (@{{ pin = '{pin}'; name = '{name}' }} | ConvertTo-Json -Compress)
try {{
  # Apollo uses cookie-based session login (/api/login -> /api/pin)
  $null = Invoke-WebRequest -UseBasicParsing -Uri 'https://127.0.0.1:47990/api/login' -Method Post -ContentType 'application/json' -Body $loginBody -SessionVariable sess -TimeoutSec 8
  $resp = Invoke-RestMethod -Uri 'https://127.0.0.1:47990/api/pin' -Method Post -WebSession $sess -ContentType 'application/json' -Body $pinBody -TimeoutSec 10
}} catch {{
  # Fallback for upstream Sunshine HTTP Basic Auth
  $auth = [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes('{user}:{pass}'))
  $resp = Invoke-RestMethod -Uri 'https://127.0.0.1:47990/api/pin' -Method Post -Headers @{{ Authorization = "Basic $auth" }} -ContentType 'application/json' -Body $pinBody -TimeoutSec 10
}}
if ($resp.status -eq $false) {{
  throw ($resp.message | Out-String)
}}
Write-Output 'PAIR_OK'
"#,
        user = creds.username.replace('\'', "''"),
        pass = creds.password.replace('\'', "''"),
        pin = clean_pin,
        name = clean_name.replace('\'', "''"),
    );

    let out = std::process::Command::new("powershell")
        .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &ps])
        .creation_flags(CREATE_NO_WINDOW_FLAG)
        .output()
        .map_err(|e| format!("调用本地配对接口失败: {e}"))?;

    if out.status.success() {
        Ok(())
    } else {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        Err(format!(
            "被控端自动配对失败: {}",
            if !stderr.is_empty() { stderr } else { stdout }
        ))
    }
}

fn compute_min_fps_target(target_fps: u32) -> u32 {
    match target_fps {
        0 => 0,
        1..=59 => target_fps.saturating_sub(5).max(24),
        60..=89 => 55,
        90..=119 => 75,
        120..=143 => 100,
        144 => 120,
        _ => ((target_fps as f32) * 0.84).round() as u32,
    }
}

/// Ensures existing Apollo installations have exclusive virtual display mode enabled.
pub fn ensure_optimal_display_config() {
    let _ = set_display_privacy_mode(true, 144);
}

/// Switches the host's physical display behavior during streaming:
/// - `hide_physical = true`  -> `ensure_only_display` (turns off host physical screen: private + 1:1 native 2K/4K)
/// - `hide_physical = false` -> `ensure_active` (keeps host physical screen turned on)
/// Sets `minimum_fps_target` with headroom (144->120, 120->100, 60->55) + `nvenc_preset = 1` (fastest NVENC)
/// so 2K 144Hz never exceeds the 6.9ms frame budget or thermal-throttles laptop GPUs.
pub fn set_display_privacy_mode(hide_physical: bool, target_fps: u32) -> Result<(), String> {
    let Some(creds) = load_host_creds() else {
        return Ok(());
    };
    let target_opt = if hide_physical {
        "ensure_only_display"
    } else {
        "ensure_active"
    };
    let min_fps = compute_min_fps_target(target_fps);
    let ps = format!(
        r#"$ErrorActionPreference = 'Stop'
add-type @"
using System.Net;
using System.Security.Cryptography.X509Certificates;
public class TrustAllCfgPolicy : ICertificatePolicy {{
    public bool CheckValidationResult(ServicePoint srvPoint, X509Certificate certificate, WebRequest request, int certificateProblem) {{ return true; }}
}}
"@
[System.Net.ServicePointManager]::CertificatePolicy = New-Object TrustAllCfgPolicy
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$loginBody = (@{{ username = '{user}'; password = '{pass}' }} | ConvertTo-Json -Compress)
$null = Invoke-WebRequest -UseBasicParsing -Uri 'https://127.0.0.1:47990/api/login' -Method Post -ContentType 'application/json' -Body $loginBody -SessionVariable sess -TimeoutSec 5
if (-not $sess) {{ exit 0 }}
$cfg = Invoke-RestMethod -Uri 'https://127.0.0.1:47990/api/config' -WebSession $sess -TimeoutSec 5
if ($cfg.dd_configuration_option -eq '{target_opt}' -and $cfg.headless_mode -eq 'enabled' -and $cfg.hevc_mode -eq '0' -and "$($cfg.minimum_fps_target)" -eq '{min_fps}' -and "$($cfg.nvenc_preset)" -eq '1') {{ exit 0 }}
$patch = @{{
  headless_mode = 'enabled'
  dd_configuration_option = '{target_opt}'
  dd_resolution_option = 'auto'
  dd_refresh_rate_option = 'auto'
  hevc_mode = '0'
  minimum_fps_target = '{min_fps}'
  nvenc_preset = '1'
}} | ConvertTo-Json -Compress
$null = Invoke-RestMethod -Uri 'https://127.0.0.1:47990/api/config' -Method Post -WebSession $sess -ContentType 'application/json' -Body $patch -TimeoutSec 5
$null = Invoke-RestMethod -Uri 'https://127.0.0.1:47990/api/restart' -Method Post -WebSession $sess -TimeoutSec 5
# Wait until Apollo finishes restarting so the client's very first connect never gets dropped
Start-Sleep -Milliseconds 1200
for ($i = 0; $i -lt 12; $i++) {{
  try {{
    $null = Invoke-WebRequest -UseBasicParsing -Uri 'https://127.0.0.1:47990/api/login' -Method Post -ContentType 'application/json' -Body $loginBody -TimeoutSec 2
    break
  }} catch {{
    Start-Sleep -Milliseconds 400
  }}
}}
"#,
        user = creds.username.replace('\'', "''"),
        pass = creds.password.replace('\'', "''"),
        target_opt = target_opt,
        min_fps = min_fps,
    );

    let out = std::process::Command::new("powershell")
        .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &ps])
        .creation_flags(CREATE_NO_WINDOW_FLAG)
        .output()
        .map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

/// Explicitly switches Windows display topology to "Second screen only" (`DisplaySwitch.exe /external`)
/// when the virtual display adapter is active, guaranteeing the host's physical laptop screen turns OFF
/// (true privacy) and Windows renders the virtual screen at 1:1 native 2K/4K resolution instead of duplicating 1080p.
pub fn enforce_exclusive_virtual_display() {
    let _ = std::process::Command::new("DisplaySwitch.exe")
        .arg("/external")
        .creation_flags(CREATE_NO_WINDOW_FLAG)
        .spawn();
}

// ============================================================================
// Lightweight Pre-Login Presence Service (`issh-desktop.exe --service`)
// Keeps this PC online in ISSH cloud & handles auto-pair/WOL even at Lock Screen
// ============================================================================

static STOP_REQUESTED: AtomicBool = AtomicBool::new(false);
static STATUS_HANDLE: OnceLock<isize> = OnceLock::new();

pub fn run_windows_service_main() {
    let mut name_wide: Vec<u16> = PRESENCE_SERVICE_NAME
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

fn report_service_status(state: SERVICE_STATUS_CURRENT_STATE, exit_code: u32) {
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
    let name_wide: Vec<u16> = PRESENCE_SERVICE_NAME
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

    let _ = rustls::crypto::ring::default_provider().install_default();
    if let Ok(rt) = tokio::runtime::Runtime::new() {
        rt.block_on(async {
            while !STOP_REQUESTED.load(Ordering::SeqCst) {
                if let Some(cfg) = load_service_config() {
                    let _ = tokio::select! {
                        res = super::windows_agent::run_standalone_agent(
                            cfg.server_url,
                            cfg.token,
                            cfg.name,
                            cfg.access_code,
                        ) => res,
                        _ = async {
                            while !STOP_REQUESTED.load(Ordering::SeqCst) {
                                tokio::time::sleep(Duration::from_millis(500)).await;
                            }
                        } => Ok(()),
                    };
                }
                if !STOP_REQUESTED.load(Ordering::SeqCst) {
                    tokio::time::sleep(Duration::from_secs(3)).await;
                }
            }
        });
    }

    report_service_status(SERVICE_STOPPED, 0);
}

pub fn is_apollo_installed() -> bool {
    let st = query_system_infra_status();
    st.service_installed
}

#[allow(dead_code)]
pub fn _apollo_dir_exists(p: &Path) -> bool {
    p.exists()
}
