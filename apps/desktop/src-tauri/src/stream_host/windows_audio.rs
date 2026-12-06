#![cfg(target_os = "windows")]

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use windows::Win32::Media::Audio::{
    eConsole, eRender, IAudioCaptureClient, IAudioClient, IMMDeviceEnumerator, MMDeviceEnumerator,
    AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK,
    WAVEFORMATEX,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
    COINIT_MULTITHREADED,
};

/// Captures Windows system audio via WASAPI Loopback and invokes `on_chunk` with
/// `[sampleRate: u32 LE][channels: u16 LE][bitsPerSample: u16 LE (16)][PCM i16 LE...]`
/// (identical wire format to `RdpAudioPlayer.feedBinaryChunk`).
pub fn run_wasapi_loopback_loop<F>(
    stop: Arc<AtomicBool>,
    enabled: Arc<AtomicBool>,
    mut on_chunk: F,
) where
    F: FnMut(Vec<u8>),
{
    unsafe {
        let com_ok = CoInitializeEx(None, COINIT_MULTITHREADED).is_ok();
        let _ = run_loop_inner(&stop, &enabled, &mut on_chunk);
        if com_ok {
            CoUninitialize();
        }
    }
}

unsafe fn run_loop_inner<F>(
    stop: &Arc<AtomicBool>,
    enabled: &Arc<AtomicBool>,
    on_chunk: &mut F,
) -> Result<(), String>
where
    F: FnMut(Vec<u8>),
{
    let enumerator: IMMDeviceEnumerator =
        CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
            .map_err(|e| format!("MMDeviceEnumerator: {e}"))?;
    let device = enumerator
        .GetDefaultAudioEndpoint(eRender, eConsole)
        .map_err(|e| format!("GetDefaultAudioEndpoint: {e}"))?;
    let audio_client: IAudioClient = device
        .Activate(CLSCTX_ALL, None)
        .map_err(|e| format!("Activate IAudioClient: {e}"))?;

    let mix_fmt_ptr: *mut WAVEFORMATEX = audio_client
        .GetMixFormat()
        .map_err(|e| format!("GetMixFormat: {e}"))?;
    if mix_fmt_ptr.is_null() {
        return Err("GetMixFormat returned null".to_string());
    }
    let mix_fmt = *mix_fmt_ptr;
    let sample_rate = mix_fmt.nSamplesPerSec;
    let src_channels = mix_fmt.nChannels.max(1) as usize;
    let out_channels: u16 = if src_channels >= 2 { 2 } else { 1 };
    let bits_per_sample = mix_fmt.wBitsPerSample;
    let format_tag = mix_fmt.wFormatTag;

    // 40ms buffer duration in 100ns units
    let buffer_duration_100ns: i64 = 400_000;
    let init_res = audio_client.Initialize(
        AUDCLNT_SHAREMODE_SHARED,
        AUDCLNT_STREAMFLAGS_LOOPBACK,
        buffer_duration_100ns,
        0,
        mix_fmt_ptr,
        None,
    );
    CoTaskMemFree(Some(mix_fmt_ptr as *const _));
    init_res.map_err(|e| format!("IAudioClient::Initialize loopback: {e}"))?;

    let capture_client: IAudioCaptureClient = audio_client
        .GetService()
        .map_err(|e| format!("GetService IAudioCaptureClient: {e}"))?;
    audio_client
        .Start()
        .map_err(|e| format!("IAudioClient::Start: {e}"))?;

    let is_float32 = bits_per_sample == 32 && (format_tag == 3 || format_tag == 0xFFFE);
    let mut pcm_accum: Vec<u8> = Vec::with_capacity(8 + 48000 * 4 / 50);
    // ~20ms target chunk size
    let target_pcm_bytes = ((sample_rate as usize) / 50) * (out_channels as usize) * 2;

    while !stop.load(Ordering::Relaxed) {
        let mut packet_frames = capture_client.GetNextPacketSize().unwrap_or(0);
        if packet_frames == 0 {
            std::thread::sleep(Duration::from_millis(8));
            continue;
        }

        while packet_frames > 0 && !stop.load(Ordering::Relaxed) {
            let mut data_ptr: *mut u8 = std::ptr::null_mut();
            let mut num_frames = 0u32;
            let mut flags = 0u32;
            if capture_client
                .GetBuffer(&mut data_ptr, &mut num_frames, &mut flags, None, None)
                .is_err()
            {
                break;
            }

            let is_silent = (flags & (AUDCLNT_BUFFERFLAGS_SILENT.0 as u32)) != 0;
            if enabled.load(Ordering::Relaxed) && !is_silent && !data_ptr.is_null() && num_frames > 0 {
                if pcm_accum.is_empty() {
                    pcm_accum.extend_from_slice(&sample_rate.to_le_bytes());
                    pcm_accum.extend_from_slice(&out_channels.to_le_bytes());
                    pcm_accum.extend_from_slice(&16u16.to_le_bytes());
                }

                let frames = num_frames as usize;
                if is_float32 {
                    let floats = std::slice::from_raw_parts(
                        data_ptr as *const f32,
                        frames * src_channels,
                    );
                    for f in 0..frames {
                        let base = f * src_channels;
                        for ch in 0..(out_channels as usize) {
                            let sample = floats[base + ch].clamp(-1.0, 1.0);
                            let s16 = (sample * 32767.0) as i16;
                            pcm_accum.extend_from_slice(&s16.to_le_bytes());
                        }
                    }
                } else if bits_per_sample == 16 {
                    let samples = std::slice::from_raw_parts(
                        data_ptr as *const i16,
                        frames * src_channels,
                    );
                    for f in 0..frames {
                        let base = f * src_channels;
                        for ch in 0..(out_channels as usize) {
                            pcm_accum.extend_from_slice(&samples[base + ch].to_le_bytes());
                        }
                    }
                }

                if pcm_accum.len() >= 8 + target_pcm_bytes {
                    let chunk = std::mem::replace(
                        &mut pcm_accum,
                        Vec::with_capacity(8 + target_pcm_bytes + 1024),
                    );
                    on_chunk(chunk);
                }
            }

            let _ = capture_client.ReleaseBuffer(num_frames);
            packet_frames = capture_client.GetNextPacketSize().unwrap_or(0);
        }
    }

    let _ = audio_client.Stop();
    Ok(())
}
