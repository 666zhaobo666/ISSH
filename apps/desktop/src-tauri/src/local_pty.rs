use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalShellInfo {
    pub id: String,
    pub name: String,
    pub subtitle: String,
    pub kind: String,
    pub program: String,
    pub args: Vec<String>,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod desktop_impl {
    use super::LocalShellInfo;
    use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
    use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
    use serde::Serialize;
    use std::collections::HashMap;
    use std::io::{Read, Write};
    use std::sync::{Arc, Mutex};
    use tauri::{AppHandle, Emitter, State};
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

    struct LocalSession {
        master: Mutex<Box<dyn MasterPty + Send>>,
        writer: Mutex<Box<dyn Write + Send>>,
        child: Mutex<Box<dyn portable_pty::Child + Send + Sync>>,
    }

    #[derive(Default)]
    pub struct LocalPtyManager {
        sessions: Mutex<HashMap<String, Arc<LocalSession>>>,
    }

    #[cfg(target_os = "windows")]
    fn detect_windows_shells() -> Vec<LocalShellInfo> {
        use std::os::windows::process::CommandExt;
        use std::path::Path;
        const CREATE_NO_WINDOW: u32 = 0x08000000;

        let mut shells = Vec::new();

        // 1. PowerShell 7 (pwsh) if installed
        if std::process::Command::new("where")
            .arg("pwsh.exe")
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
        {
            shells.push(LocalShellInfo {
                id: "pwsh".to_string(),
                name: "PowerShell 7".to_string(),
                subtitle: "pwsh.exe".to_string(),
                kind: "powershell".to_string(),
                program: "pwsh.exe".to_string(),
                args: vec!["-NoLogo".to_string()],
            });
        }

        // 2. Windows PowerShell
        shells.push(LocalShellInfo {
            id: "powershell".to_string(),
            name: "PowerShell".to_string(),
            subtitle: "Windows PowerShell".to_string(),
            kind: "powershell".to_string(),
            program: "powershell.exe".to_string(),
            args: vec!["-NoLogo".to_string()],
        });

        // 3. CMD
        shells.push(LocalShellInfo {
            id: "cmd".to_string(),
            name: "CMD".to_string(),
            subtitle: "C:\\Windows\\System32\\cmd.exe".to_string(),
            kind: "cmd".to_string(),
            program: "cmd.exe".to_string(),
            args: vec![],
        });

        // 4. Git Bash
        let git_candidates = [
            "C:\\Program Files\\Git\\bin\\bash.exe",
            "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
            "C:\\AAA\\Env\\Git\\bin\\bash.exe",
        ];
        let mut found_git: Option<String> = None;
        for cand in git_candidates {
            if Path::new(cand).exists() {
                found_git = Some(cand.to_string());
                break;
            }
        }
        if found_git.is_none() {
            if let Ok(out) = std::process::Command::new("where")
                .arg("git.exe")
                .creation_flags(CREATE_NO_WINDOW)
                .output()
            {
                if out.status.success() {
                    if let Ok(text) = String::from_utf8(out.stdout) {
                        if let Some(first) = text.lines().next() {
                            if let Some(git_root) = Path::new(first.trim())
                                .parent()
                                .and_then(|p| p.parent())
                            {
                                let bash = git_root.join("bin").join("bash.exe");
                                if bash.exists() {
                                    found_git = Some(bash.to_string_lossy().to_string());
                                }
                            }
                        }
                    }
                }
            }
        }
        if let Some(bash_path) = found_git {
            shells.push(LocalShellInfo {
                id: "gitbash".to_string(),
                name: "Git Bash".to_string(),
                subtitle: bash_path.clone(),
                kind: "gitbash".to_string(),
                program: bash_path,
                args: vec!["--login".to_string(), "-i".to_string()],
            });
        }

        // 5. WSL distributions (`wsl.exe -l -q` outputs UTF-16LE on Windows)
        if let Ok(out) = std::process::Command::new("wsl.exe")
            .args(["-l", "-q"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        {
            if out.status.success() && !out.stdout.is_empty() {
                let decoded = if out.stdout.len() >= 2 && out.stdout[1] == 0 {
                    let u16s: Vec<u16> = out
                        .stdout
                        .chunks_exact(2)
                        .map(|c| u16::from_le_bytes([c[0], c[1]]))
                        .collect();
                    String::from_utf16_lossy(&u16s)
                } else {
                    String::from_utf8_lossy(&out.stdout).to_string()
                };

                for line in decoded.lines() {
                    let distro = line.trim().trim_matches('\u{feff}').trim_matches('\0').trim();
                    if distro.is_empty()
                        || distro.starts_with("docker-desktop")
                        || distro.contains("Windows Subsystem")
                    {
                        continue;
                    }
                    shells.push(LocalShellInfo {
                        id: format!("wsl:{distro}"),
                        name: format!("WSL: {distro}"),
                        subtitle: format!("wsl -d {distro}"),
                        kind: "wsl".to_string(),
                        program: "wsl.exe".to_string(),
                        args: vec![
                            "-d".to_string(),
                            distro.to_string(),
                            "--cd".to_string(),
                            "~".to_string(),
                        ],
                    });
                }
            }
        }

        shells
    }

    #[cfg(not(target_os = "windows"))]
    fn detect_unix_shells() -> Vec<LocalShellInfo> {
        let mut shells = Vec::new();
        let default_shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".to_string());
        shells.push(LocalShellInfo {
            id: "default".to_string(),
            name: "Default Shell".to_string(),
            subtitle: default_shell.clone(),
            kind: "unix".to_string(),
            program: default_shell,
            args: vec!["-l".to_string()],
        });
        shells
    }

    #[tauri::command]
    pub fn local_list_shells() -> Vec<LocalShellInfo> {
        #[cfg(target_os = "windows")]
        {
            detect_windows_shells()
        }
        #[cfg(not(target_os = "windows"))]
        {
            detect_unix_shells()
        }
    }

    #[tauri::command]
    pub fn local_pty_spawn(
        app: AppHandle,
        state: State<'_, LocalPtyManager>,
        program: String,
        args: Vec<String>,
        cols: u16,
        rows: u16,
    ) -> Result<String, String> {
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: rows.max(4),
                cols: cols.max(10),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("Failed to open local PTY: {e}"))?;

        let mut cmd = CommandBuilder::new(&program);
        for arg in &args {
            cmd.arg(arg);
        }
        if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
            cmd.cwd(home);
        }
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");

        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("Failed to spawn local shell '{program}': {e}"))?;
        drop(pair.slave);

        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| format!("Failed to clone PTY reader: {e}"))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| format!("Failed to take PTY writer: {e}"))?;

        let session_id = format!("local-{}", Uuid::new_v4());
        let session = Arc::new(LocalSession {
            master: Mutex::new(pair.master),
            writer: Mutex::new(writer),
            child: Mutex::new(child),
        });

        state
            .sessions
            .lock()
            .map_err(|_| "Local PTY lock poisoned".to_string())?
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
            let mut buf = [0u8; 4096];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        let _ = app_clone.emit(
                            "ssh-pty-data",
                            PtyDataPayload {
                                session_id: sid.clone(),
                                data_b64: B64.encode(&buf[..n]),
                            },
                        );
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

    #[tauri::command]
    pub fn local_pty_write(
        state: State<'_, LocalPtyManager>,
        session_id: String,
        data_b64: String,
    ) -> Result<(), String> {
        let bytes = B64
            .decode(&data_b64)
            .map_err(|e| format!("Invalid base64: {e}"))?;
        let session = state
            .sessions
            .lock()
            .map_err(|_| "Local PTY lock poisoned".to_string())?
            .get(&session_id)
            .cloned()
            .ok_or_else(|| format!("Local session not found: {session_id}"))?;
        let mut writer = session
            .writer
            .lock()
            .map_err(|_| "Local PTY writer lock poisoned".to_string())?;
        writer
            .write_all(&bytes)
            .map_err(|e| format!("Failed to write local PTY: {e}"))?;
        let _ = writer.flush();
        Ok(())
    }

    #[tauri::command]
    pub fn local_pty_resize(
        state: State<'_, LocalPtyManager>,
        session_id: String,
        cols: u16,
        rows: u16,
    ) -> Result<(), String> {
        let session = state
            .sessions
            .lock()
            .map_err(|_| "Local PTY lock poisoned".to_string())?
            .get(&session_id)
            .cloned()
            .ok_or_else(|| format!("Local session not found: {session_id}"))?;
        let master = session
            .master
            .lock()
            .map_err(|_| "Local PTY master lock poisoned".to_string())?;
        master
            .resize(PtySize {
                rows: rows.max(4),
                cols: cols.max(10),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("Failed to resize local PTY: {e}"))?;
        Ok(())
    }

    #[tauri::command]
    pub fn local_pty_close(
        state: State<'_, LocalPtyManager>,
        session_id: String,
    ) -> Result<(), String> {
        let removed = state
            .sessions
            .lock()
            .map_err(|_| "Local PTY lock poisoned".to_string())?
            .remove(&session_id);
        if let Some(session) = removed {
            if let Ok(mut child) = session.child.lock() {
                let _ = child.kill();
            }
        }
        Ok(())
    }
}

#[cfg(any(target_os = "android", target_os = "ios"))]
mod desktop_impl {
    use super::LocalShellInfo;
    use tauri::State;

    #[derive(Default)]
    pub struct LocalPtyManager;

    #[tauri::command]
    pub fn local_list_shells() -> Vec<LocalShellInfo> {
        vec![]
    }

    #[tauri::command]
    pub fn local_pty_spawn(
        _state: State<'_, LocalPtyManager>,
        _program: String,
        _args: Vec<String>,
        _cols: u16,
        _rows: u16,
    ) -> Result<String, String> {
        Err("Local PTY is only supported on desktop".to_string())
    }

    #[tauri::command]
    pub fn local_pty_write(
        _state: State<'_, LocalPtyManager>,
        _session_id: String,
        _data_b64: String,
    ) -> Result<(), String> {
        Ok(())
    }

    #[tauri::command]
    pub fn local_pty_resize(
        _state: State<'_, LocalPtyManager>,
        _session_id: String,
        _cols: u16,
        _rows: u16,
    ) -> Result<(), String> {
        Ok(())
    }

    #[tauri::command]
    pub fn local_pty_close(
        _state: State<'_, LocalPtyManager>,
        _session_id: String,
    ) -> Result<(), String> {
        Ok(())
    }
}

pub use desktop_impl::*;
