//! Local filesystem & display capability utilities shared by RDP and host dialogs.
//! Windows-specific display enumeration is gated so Android/Linux/macOS builds stay clean.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayResolutionDto {
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalDisplayCapabilitiesDto {
    pub current_width: u32,
    pub current_height: u32,
    pub current_refresh_rate: u32,
    pub max_width: u32,
    pub max_height: u32,
    pub max_refresh_rate: u32,
    pub supported_refresh_rates: Vec<u32>,
    pub supported_resolutions: Vec<DisplayResolutionDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalExpandedFileDto {
    pub full_path: String,
    pub relative_path: String,
    pub size: u64,
}

#[cfg(target_os = "windows")]
fn detect_windows_display_capabilities() -> LocalDisplayCapabilitiesDto {
    use std::collections::BTreeSet;
    use windows::core::PCWSTR;
    use windows::Win32::Graphics::Gdi::{
        EnumDisplaySettingsW, DEVMODEW, ENUM_CURRENT_SETTINGS, ENUM_DISPLAY_SETTINGS_MODE,
    };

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

    let mut supported_resolutions: Vec<DisplayResolutionDto> = res_set
        .into_iter()
        .map(|(width, height)| DisplayResolutionDto { width, height })
        .collect();
    supported_resolutions.sort_by(|a, b| {
        let pa = a.width as u64 * a.height as u64;
        let pb = b.width as u64 * b.height as u64;
        pb.cmp(&pa).then(b.width.cmp(&a.width))
    });

    LocalDisplayCapabilitiesDto {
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

#[tauri::command]
pub async fn local_get_display_capabilities() -> Result<LocalDisplayCapabilitiesDto, String> {
    #[cfg(target_os = "windows")]
    {
        tokio::task::spawn_blocking(detect_windows_display_capabilities)
            .await
            .map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(LocalDisplayCapabilitiesDto {
            current_width: 1920,
            current_height: 1080,
            current_refresh_rate: 60,
            max_width: 1920,
            max_height: 1080,
            max_refresh_rate: 60,
            supported_refresh_rates: vec![60],
            supported_resolutions: vec![DisplayResolutionDto {
                width: 1920,
                height: 1080,
            }],
        })
    }
}

fn expand_local_path_recursive(
    root: &std::path::Path,
    cur: &std::path::Path,
    out: &mut Vec<LocalExpandedFileDto>,
) {
    if out.len() >= 500 {
        return;
    }
    if cur.is_file() {
        let size = std::fs::metadata(cur).map(|m| m.len()).unwrap_or(0);
        let rel = cur
            .strip_prefix(root)
            .ok()
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|| {
                cur.file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("file.bin")
                    .to_string()
            });
        out.push(LocalExpandedFileDto {
            full_path: cur.display().to_string(),
            relative_path: rel,
            size,
        });
    } else if cur.is_dir() {
        if let Ok(entries) = std::fs::read_dir(cur) {
            for entry in entries.flatten() {
                expand_local_path_recursive(root, &entry.path(), out);
            }
        }
    }
}

#[tauri::command]
pub fn local_expand_paths(paths: Vec<String>) -> Result<Vec<LocalExpandedFileDto>, String> {
    let mut out = Vec::new();
    for raw in paths {
        let p = std::path::PathBuf::from(raw.trim());
        if !p.exists() {
            continue;
        }
        let root = p.parent().unwrap_or_else(|| std::path::Path::new(""));
        expand_local_path_recursive(root, &p, &mut out);
    }
    Ok(out)
}

#[tauri::command]
pub fn local_read_file_base64(path: String) -> Result<String, String> {
    use base64::Engine as _;
    let meta = std::fs::metadata(&path).map_err(|e| format!("无法读取文件: {e}"))?;
    if meta.len() > 50 * 1024 * 1024 {
        return Err("单文件不能超过 50MB".to_string());
    }
    let bytes = std::fs::read(&path).map_err(|e| format!("读取文件失败: {e}"))?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

#[tauri::command]
pub fn local_check_dir_exists(path: String) -> Result<bool, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Ok(false);
    }
    Ok(std::path::Path::new(trimmed).is_dir())
}
