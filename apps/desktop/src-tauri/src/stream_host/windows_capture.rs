#![cfg(target_os = "windows")]

use windows::core::Interface;
use windows::Win32::Foundation::HMODULE;
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_UNKNOWN;
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D,
    D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAPPED_SUBRESOURCE,
    D3D11_MAP_READ, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
};
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, IDXGIFactory1, IDXGIOutput1, IDXGIOutputDuplication,
    DXGI_ERROR_ACCESS_LOST, DXGI_ERROR_WAIT_TIMEOUT, DXGI_OUTDUPL_FRAME_INFO,
};
use windows::Win32::Graphics::Gdi::{
    BitBlt, ChangeDisplaySettingsExW, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC,
    DeleteObject, EnumDisplaySettingsW, GetDC, GetDIBits, ReleaseDC, SelectObject, BITMAPINFO,
    BITMAPINFOHEADER, BI_RGB, CDS_TYPE, DEVMODEW, DIB_RGB_COLORS, DISP_CHANGE_SUCCESSFUL,
    DM_DISPLAYFREQUENCY, DM_PELSHEIGHT, DM_PELSWIDTH, ENUM_CURRENT_SETTINGS, SRCCOPY,
};
use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};

#[derive(Debug, Clone)]
pub struct DisplayHardwareInfo {
    pub gpu_name: String,
    pub width: u32,
    pub height: u32,
    pub refresh_rate: u32,
    pub monitor_count: u32,
}

pub fn probe_display_hardware() -> DisplayHardwareInfo {
    let mut width = unsafe { GetSystemMetrics(SM_CXSCREEN).max(0) as u32 };
    let mut height = unsafe { GetSystemMetrics(SM_CYSCREEN).max(0) as u32 };
    if width == 0 {
        width = 1920;
    }
    if height == 0 {
        height = 1080;
    }
    let mut gpu_name = "GPU".to_string();
    let mut refresh_rate = 60u32;
    let mut monitor_count = 0u32;

    unsafe {
        let mut dev_mode = DEVMODEW {
            dmSize: std::mem::size_of::<DEVMODEW>() as u16,
            ..Default::default()
        };
        if EnumDisplaySettingsW(None, ENUM_CURRENT_SETTINGS, &mut dev_mode).as_bool() {
            if dev_mode.dmDisplayFrequency >= 24 && dev_mode.dmDisplayFrequency <= 500 {
                refresh_rate = dev_mode.dmDisplayFrequency;
            }
        }

        if let Ok(factory) = CreateDXGIFactory1::<IDXGIFactory1>() {
            let mut adapter_idx = 0u32;
            let mut fallback_gpu = String::new();
            let mut discrete_gpu = String::new();
            while let Ok(adapter) = factory.EnumAdapters1(adapter_idx) {
                if let Ok(desc) = adapter.GetDesc1() {
                    let len = desc
                        .Description
                        .iter()
                        .position(|&c| c == 0)
                        .unwrap_or(desc.Description.len());
                    let s = String::from_utf16_lossy(&desc.Description[..len]).trim().to_string();
                    let lower = s.to_lowercase();
                    if !s.is_empty() && !lower.contains("microsoft basic") {
                        if fallback_gpu.is_empty() {
                            fallback_gpu = s.clone();
                        }
                        if discrete_gpu.is_empty()
                            && (lower.contains("nvidia")
                                || lower.contains("geforce")
                                || lower.contains("radeon")
                                || lower.contains("arc"))
                        {
                            discrete_gpu = s;
                        }
                    }
                }
                if adapter_idx == 0 {
                    let mut idx = 0u32;
                    while let Ok(output) = adapter.EnumOutputs(idx) {
                        if idx == 0 {
                            if let Ok(odesc) = output.GetDesc() {
                                let w = (odesc.DesktopCoordinates.right - odesc.DesktopCoordinates.left).max(0) as u32;
                                let h = (odesc.DesktopCoordinates.bottom - odesc.DesktopCoordinates.top).max(0) as u32;
                                if w > 0 && h > 0 {
                                    width = w;
                                    height = h;
                                }
                            }
                        }
                        monitor_count += 1;
                        idx += 1;
                    }
                }
                adapter_idx += 1;
            }
            if !discrete_gpu.is_empty() {
                gpu_name = discrete_gpu;
            } else if !fallback_gpu.is_empty() {
                gpu_name = fallback_gpu;
            }
        }
    }

    DisplayHardwareInfo {
        gpu_name,
        width,
        height,
        refresh_rate,
        monitor_count: monitor_count.max(1),
    }
}

pub struct DxgiCapturer {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    duplication: IDXGIOutputDuplication,
    staging: Option<ID3D11Texture2D>,
    pub width: u32,
    pub height: u32,
    bgra_buf: Vec<u8>,
}

impl DxgiCapturer {
    pub fn new_for_output(output_index: u32) -> Result<Self, String> {
        unsafe {
            let factory: IDXGIFactory1 =
                CreateDXGIFactory1().map_err(|e| format!("CreateDXGIFactory1: {e}"))?;

            // Collect all (adapter, output) pairs across every GPU adapter (handles Optimus/hybrid GPUs)
            let mut candidates = Vec::new();
            let mut adapter_idx = 0u32;
            while let Ok(adapter) = factory.EnumAdapters1(adapter_idx) {
                let mut out_idx = 0u32;
                while let Ok(output) = adapter.EnumOutputs(out_idx) {
                    candidates.push((adapter.clone(), output));
                    out_idx += 1;
                }
                adapter_idx += 1;
            }
            if candidates.is_empty() {
                return Err("No DXGI display outputs found on any GPU adapter".to_string());
            }

            let target = (output_index as usize).min(candidates.len() - 1);
            let (adapter, output) = &candidates[target];
            let output1: IDXGIOutput1 = output
                .cast()
                .map_err(|e| format!("Cast IDXGIOutput1: {e}"))?;
            let odesc = output
                .GetDesc()
                .map_err(|e| format!("Output GetDesc: {e}"))?;
            let width = (odesc.DesktopCoordinates.right - odesc.DesktopCoordinates.left).max(1) as u32;
            let height = (odesc.DesktopCoordinates.bottom - odesc.DesktopCoordinates.top).max(1) as u32;

            let mut device: Option<ID3D11Device> = None;
            let mut context: Option<ID3D11DeviceContext> = None;
            D3D11CreateDevice(
                adapter,
                D3D_DRIVER_TYPE_UNKNOWN,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )
            .map_err(|e| format!("D3D11CreateDevice: {e}"))?;

            let device = device.ok_or("D3D11Device is null")?;
            let context = context.ok_or("D3D11DeviceContext is null")?;
            let duplication = output1
                .DuplicateOutput(&device)
                .map_err(|e| format!("DuplicateOutput: {e}"))?;

            Ok(Self {
                device,
                context,
                duplication,
                staging: None,
                width,
                height,
                bgra_buf: vec![0u8; (width * height * 4) as usize],
            })
        }
    }

    /// Captures the next desktop frame as tightly-packed BGRA (`width * height * 4`).
    /// Returns `Ok(None)` if no screen update occurred within `timeout_ms`.
    pub fn capture_bgra(&mut self, timeout_ms: u32) -> Result<Option<(&[u8], u32, u32)>, String> {
        unsafe {
            let mut frame_info = DXGI_OUTDUPL_FRAME_INFO::default();
            let mut resource = None;
            match self
                .duplication
                .AcquireNextFrame(timeout_ms, &mut frame_info, &mut resource)
            {
                Ok(()) => {}
                Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => {
                    return Ok(None);
                }
                Err(e) if e.code() == DXGI_ERROR_ACCESS_LOST => {
                    return Err("DXGI_ACCESS_LOST".to_string());
                }
                Err(e) => {
                    return Err(format!("AcquireNextFrame: {e}"));
                }
            }

            let res_guard = scopeguard::defer(|| {
                let _ = self.duplication.ReleaseFrame();
            });
            let _ = &res_guard;

            let Some(resource) = resource else {
                return Ok(None);
            };
            let tex: ID3D11Texture2D = resource
                .cast()
                .map_err(|e| format!("Cast ID3D11Texture2D: {e}"))?;

            let mut desc = D3D11_TEXTURE2D_DESC::default();
            tex.GetDesc(&mut desc);
            let w = desc.Width;
            let h = desc.Height;

            if self.staging.is_none() || self.width != w || self.height != h {
                self.width = w;
                self.height = h;
                let mut staging_desc = desc;
                staging_desc.Usage = D3D11_USAGE_STAGING;
                staging_desc.BindFlags = 0;
                staging_desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
                staging_desc.MiscFlags = 0;
                let mut staging_tex: Option<ID3D11Texture2D> = None;
                self.device
                    .CreateTexture2D(&staging_desc, None, Some(&mut staging_tex))
                    .map_err(|e| format!("CreateTexture2D staging: {e}"))?;
                self.staging = staging_tex;
                self.bgra_buf.resize((w * h * 4) as usize, 0);
            }

            let staging = self.staging.as_ref().ok_or("staging texture missing")?;
            self.context.CopyResource(staging, &tex);

            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            self.context
                .Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                .map_err(|e| format!("Map staging: {e}"))?;

            let src_pitch = mapped.RowPitch as usize;
            let dst_pitch = (w * 4) as usize;
            let src_ptr = mapped.pData as *const u8;
            for y in 0..(h as usize) {
                let src_row = std::slice::from_raw_parts(src_ptr.add(y * src_pitch), dst_pitch);
                let dst_row = &mut self.bgra_buf[y * dst_pitch..(y + 1) * dst_pitch];
                dst_row.copy_from_slice(src_row);
            }

            self.context.Unmap(staging, 0);
            Ok(Some((&self.bgra_buf, w, h)))
        }
    }

    /// Fallback GDI BitBlt capture of the primary screen.
    pub fn capture_gdi_bgra(&mut self) -> Result<(&[u8], u32, u32), String> {
        let (w, h) = capture_primary_gdi_into(&mut self.bgra_buf)?;
        self.width = w;
        self.height = h;
        Ok((&self.bgra_buf, w, h))
    }
}

fn find_dxgi_device_name(output_index: u32) -> Option<Vec<u16>> {
    unsafe {
        let factory: IDXGIFactory1 = CreateDXGIFactory1().ok()?;
        let mut names: Vec<Vec<u16>> = Vec::new();
        let mut adapter_idx = 0u32;
        while let Ok(adapter) = factory.EnumAdapters1(adapter_idx) {
            let mut out_idx = 0u32;
            while let Ok(output) = adapter.EnumOutputs(out_idx) {
                if let Ok(desc) = output.GetDesc() {
                    let len = desc
                        .DeviceName
                        .iter()
                        .position(|&c| c == 0)
                        .unwrap_or(desc.DeviceName.len());
                    let mut wide = desc.DeviceName[..len].to_vec();
                    wide.push(0);
                    names.push(wide);
                }
                out_idx += 1;
            }
            adapter_idx += 1;
        }
        if names.is_empty() {
            return None;
        }
        let target = (output_index as usize).min(names.len() - 1);
        Some(names.swap_remove(target))
    }
}

/// Switches the target display output to `width x height` (preferring `refresh_rate` or highest available).
/// Works on both physical monitors and Virtual Display Driver (MttVDD) monitors (e.g. 2K 144Hz / 4K 120Hz).
pub fn set_display_resolution(
    output_index: u32,
    width: u32,
    height: u32,
    refresh_rate: Option<u32>,
) -> Result<(), String> {
    use windows::core::PCWSTR;
    let dev_name = find_dxgi_device_name(output_index);
    let dev_ptr = dev_name
        .as_ref()
        .map(|v| PCWSTR(v.as_ptr()))
        .unwrap_or(PCWSTR::null());

    unsafe {
        let mut best: Option<DEVMODEW> = None;
        let mut mode_idx = 0u32;
        loop {
            let mut dm = DEVMODEW {
                dmSize: std::mem::size_of::<DEVMODEW>() as u16,
                ..Default::default()
            };
            if !EnumDisplaySettingsW(dev_ptr, windows::Win32::Graphics::Gdi::ENUM_DISPLAY_SETTINGS_MODE(mode_idx), &mut dm).as_bool() {
                break;
            }
            if dm.dmPelsWidth == width && dm.dmPelsHeight == height {
                let better = match best {
                    None => true,
                    Some(prev) => {
                        if let Some(want_hz) = refresh_rate {
                            let cur_diff = dm.dmDisplayFrequency.abs_diff(want_hz);
                            let prev_diff = prev.dmDisplayFrequency.abs_diff(want_hz);
                            cur_diff < prev_diff
                        } else {
                            dm.dmDisplayFrequency > prev.dmDisplayFrequency
                        }
                    }
                };
                if better {
                    best = Some(dm);
                }
            }
            mode_idx += 1;
        }

        let Some(mut chosen) = best else {
            return Err(format!(
                "当前显示器不支持 {width}×{height}（若目标为 1080p 物理屏，请在被控端「设置 → 系统与串流」一键安装虚拟显示器驱动并切换到虚拟屏）"
            ));
        };
        chosen.dmFields = DM_PELSWIDTH | DM_PELSHEIGHT | DM_DISPLAYFREQUENCY;
        let ret = ChangeDisplaySettingsExW(dev_ptr, Some(&chosen), None, CDS_TYPE(0), None);
        if ret != DISP_CHANGE_SUCCESSFUL {
            return Err(format!("切换分辨率 {width}×{height} 失败 (code={})", ret.0));
        }
        Ok(())
    }
}

pub fn restore_display_resolution(output_index: u32) {
    use windows::core::PCWSTR;
    let dev_name = find_dxgi_device_name(output_index);
    let dev_ptr = dev_name
        .as_ref()
        .map(|v| PCWSTR(v.as_ptr()))
        .unwrap_or(PCWSTR::null());
    unsafe {
        let _ = ChangeDisplaySettingsExW(dev_ptr, None, None, CDS_TYPE(0), None);
    }
}

/// Standalone GDI desktop capturer used whenever DXGI Desktop Duplication is unavailable
/// (e.g., after an RDP session, on certain hybrid-GPU states, or headless virtual displays).
pub struct GdiCapturer {
    pub width: u32,
    pub height: u32,
    bgra_buf: Vec<u8>,
}

impl GdiCapturer {
    pub fn new() -> Result<Self, String> {
        let mut buf = Vec::new();
        let (w, h) = capture_primary_gdi_into(&mut buf)?;
        Ok(Self {
            width: w,
            height: h,
            bgra_buf: buf,
        })
    }

    pub fn capture_bgra(&mut self) -> Result<(&[u8], u32, u32), String> {
        let (w, h) = capture_primary_gdi_into(&mut self.bgra_buf)?;
        self.width = w;
        self.height = h;
        Ok((&self.bgra_buf, w, h))
    }
}

fn capture_primary_gdi_into(buf: &mut Vec<u8>) -> Result<(u32, u32), String> {
    unsafe {
        let w = GetSystemMetrics(SM_CXSCREEN).max(1) as i32;
        let h = GetSystemMetrics(SM_CYSCREEN).max(1) as i32;
        let hdc_screen = GetDC(None);
        if hdc_screen.is_invalid() {
            return Err("GetDC failed".to_string());
        }
        let hdc_mem = CreateCompatibleDC(Some(hdc_screen));
        let hbmp = CreateCompatibleBitmap(hdc_screen, w, h);
        let old = SelectObject(hdc_mem, hbmp.into());
        let ok = BitBlt(hdc_mem, 0, 0, w, h, Some(hdc_screen), 0, 0, SRCCOPY).is_ok();

        let uw = w as u32;
        let uh = h as u32;
        buf.resize((uw * uh * 4) as usize, 0);

        if ok {
            let mut bmi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: w,
                    biHeight: -h, // top-down BGRA
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let lines = GetDIBits(
                hdc_mem,
                hbmp,
                0,
                uh,
                Some(buf.as_mut_ptr() as *mut _),
                &mut bmi,
                DIB_RGB_COLORS,
            );
            let _ = SelectObject(hdc_mem, old);
            let _ = DeleteObject(hbmp.into());
            let _ = DeleteDC(hdc_mem);
            let _ = ReleaseDC(None, hdc_screen);
            if lines == 0 {
                return Err("GetDIBits failed".to_string());
            }
            Ok((uw, uh))
        } else {
            let _ = SelectObject(hdc_mem, old);
            let _ = DeleteObject(hbmp.into());
            let _ = DeleteDC(hdc_mem);
            let _ = ReleaseDC(None, hdc_screen);
            Err("BitBlt failed".to_string())
        }
    }
}

/// Tiny zero-dependency defer helper so `ReleaseFrame` always runs.
mod scopeguard {
    pub struct Defer<F: FnOnce()>(Option<F>);
    impl<F: FnOnce()> Drop for Defer<F> {
        fn drop(&mut self) {
            if let Some(f) = self.0.take() {
                f();
            }
        }
    }
    pub fn defer<F: FnOnce()>(f: F) -> Defer<F> {
        Defer(Some(f))
    }
}
