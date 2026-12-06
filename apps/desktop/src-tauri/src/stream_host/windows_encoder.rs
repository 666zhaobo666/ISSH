#![cfg(target_os = "windows")]

use windows::core::{Interface, GUID};
use windows::Win32::Media::MediaFoundation::{
    ICodecAPI, IMFMediaType, IMFSample, IMFTransform, MFCreateMediaType, MFCreateMemoryBuffer,
    MFCreateSample, MFMediaType_Video, MFShutdown, MFStartup, MFVideoFormat_H264,
    MFVideoFormat_NV12, MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, MFT_MESSAGE_NOTIFY_START_OF_STREAM,
    MFT_OUTPUT_DATA_BUFFER, MFT_OUTPUT_STREAM_PROVIDES_SAMPLES, MFSTARTUP_NOSOCKET,
    MF_E_TRANSFORM_NEED_MORE_INPUT, MF_LOW_LATENCY, MF_MT_AVG_BITRATE, MF_MT_FRAME_RATE,
    MF_MT_FRAME_SIZE, MF_MT_INTERLACE_MODE, MF_MT_MAJOR_TYPE, MF_MT_MPEG2_PROFILE,
    MF_MT_SUBTYPE, MF_VERSION, CODECAPI_AVEncCommonBufferSize, CODECAPI_AVEncCommonLowLatency,
    CODECAPI_AVEncCommonQualityVsSpeed, CODECAPI_AVEncCommonRateControlMode,
    CODECAPI_AVEncMPVDefaultBPictureCount, CODECAPI_AVEncNumWorkerThreads,
    CODECAPI_AVEncVideoForceKeyFrame, eAVEncCommonRateControlMode_LowDelayVBR,
    eAVEncH264VProfile_Base,
};
use windows::Win32::System::Variant::VARIANT;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
    COINIT_MULTITHREADED,
};
use yuv::{bgra_to_yuv_nv12, YuvBiPlanarImageMut, YuvConversionMode, YuvRange, YuvStandardMatrix};

/// Microsoft H.264 Video Encoder MFT (`mfh264enc.dll`, built into Windows 10/11).
const CLSID_CMSH264_ENCODER_MFT: GUID = GUID::from_u128(0x6ca50344_051a_4ded_9779_a43305165e35);

pub struct MfH264Encoder {
    mft: Option<IMFTransform>,
    width: u32,
    height: u32,
    fps: u32,
    frame_index: u64,
    provides_samples: bool,
    out_buf_size: u32,
    nv12_y: Vec<u8>,
    nv12_uv: Vec<u8>,
    com_initialized: bool,
}

impl MfH264Encoder {
    pub fn new(width: u32, height: u32, fps: u32, bitrate_bps: u32) -> Result<Self, String> {
        // H.264 requires even dimensions
        let width = width & !1;
        let height = height & !1;
        let fps = fps.clamp(15, 240);
        let bitrate_bps = bitrate_bps.clamp(1_000_000, 80_000_000);

        unsafe {
            let com_initialized = CoInitializeEx(None, COINIT_MULTITHREADED).is_ok();
            MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET)
                .map_err(|e| format!("MFStartup failed: {e}"))?;

            let mft: IMFTransform = CoCreateInstance(
                &CLSID_CMSH264_ENCODER_MFT,
                None,
                CLSCTX_INPROC_SERVER,
            )
            .map_err(|e| format!("CoCreateInstance H264EncoderMFT: {e}"))?;

            if let Ok(attrs) = mft.GetAttributes() {
                let _ = attrs.SetUINT32(&MF_LOW_LATENCY, 1);
            }

            // 1. Configure Output Type (H.264) FIRST (required by Microsoft H.264 Encoder MFT)
            let out_type: IMFMediaType =
                MFCreateMediaType().map_err(|e| format!("MFCreateMediaType out: {e}"))?;
            out_type
                .SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
                .map_err(|e| format!("out major: {e}"))?;
            out_type
                .SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_H264)
                .map_err(|e| format!("out subtype: {e}"))?;
            out_type
                .SetUINT32(&MF_MT_AVG_BITRATE, bitrate_bps)
                .map_err(|e| format!("out bitrate: {e}"))?;
            out_type
                .SetUINT32(&MF_MT_INTERLACE_MODE, 2) // MFVideoInterlace_Progressive
                .map_err(|e| format!("out interlace: {e}"))?;
            out_type
                .SetUINT64(&MF_MT_FRAME_SIZE, ((width as u64) << 32) | (height as u64))
                .map_err(|e| format!("out frame_size: {e}"))?;
            out_type
                .SetUINT64(&MF_MT_FRAME_RATE, ((fps as u64) << 32) | 1u64)
                .map_err(|e| format!("out frame_rate: {e}"))?;
            let _ = out_type.SetUINT32(&MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_Base.0 as u32);
            mft.SetOutputType(0, &out_type, 0)
                .map_err(|e| format!("SetOutputType H264: {e}"))?;

            if let Ok(codec_api) = mft.cast::<ICodecAPI>() {
                let low_lat = VARIANT::from(true);
                let _ = codec_api.SetValue(&CODECAPI_AVEncCommonLowLatency, &low_lat);
                let zero_b = VARIANT::from(0u32);
                let _ = codec_api.SetValue(&CODECAPI_AVEncMPVDefaultBPictureCount, &zero_b);
                // 0 = maximum encoding speed (slashes CPU frame encode from ~30ms to ~4-8ms)
                let fast = VARIANT::from(0u32);
                let _ = codec_api.SetValue(&CODECAPI_AVEncCommonQualityVsSpeed, &fast);
                let rc = VARIANT::from(eAVEncCommonRateControlMode_LowDelayVBR.0 as u32);
                let _ = codec_api.SetValue(&CODECAPI_AVEncCommonRateControlMode, &rc);
                let vbv = VARIANT::from((bitrate_bps / fps.max(1)).max(65_536));
                let _ = codec_api.SetValue(&CODECAPI_AVEncCommonBufferSize, &vbv);
                let threads = VARIANT::from(8u32);
                let _ = codec_api.SetValue(&CODECAPI_AVEncNumWorkerThreads, &threads);
            }

            // 2. Configure Input Type (NV12)
            let in_type: IMFMediaType =
                MFCreateMediaType().map_err(|e| format!("MFCreateMediaType in: {e}"))?;
            in_type
                .SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
                .map_err(|e| format!("in major: {e}"))?;
            in_type
                .SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12)
                .map_err(|e| format!("in subtype: {e}"))?;
            in_type
                .SetUINT32(&MF_MT_INTERLACE_MODE, 2)
                .map_err(|e| format!("in interlace: {e}"))?;
            in_type
                .SetUINT64(&MF_MT_FRAME_SIZE, ((width as u64) << 32) | (height as u64))
                .map_err(|e| format!("in frame_size: {e}"))?;
            in_type
                .SetUINT64(&MF_MT_FRAME_RATE, ((fps as u64) << 32) | 1u64)
                .map_err(|e| format!("in frame_rate: {e}"))?;
            mft.SetInputType(0, &in_type, 0)
                .map_err(|e| format!("SetInputType NV12: {e}"))?;

            let stream_info = mft
                .GetOutputStreamInfo(0)
                .map_err(|e| format!("GetOutputStreamInfo: {e}"))?;
            let provides_samples =
                (stream_info.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 as u32) != 0;
            let out_buf_size = stream_info.cbSize.max(512 * 1024);

            let _ = mft.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0);
            let _ = mft.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0);

            Ok(Self {
                mft: Some(mft),
                width,
                height,
                fps,
                frame_index: 0,
                provides_samples,
                out_buf_size,
                nv12_y: vec![0u8; (width * height) as usize],
                nv12_uv: vec![0u8; (width * height / 2) as usize],
                com_initialized,
            })
        }
    }

    /// Forces the encoder to emit an immediate IDR keyframe (SPS + PPS + I-frame) on the next input.
    pub fn force_keyframe(&mut self) {
        unsafe {
            if let Some(mft) = &self.mft {
                if let Ok(codec_api) = mft.cast::<ICodecAPI>() {
                    let val = VARIANT::from(1u32);
                    let _ = codec_api.SetValue(&CODECAPI_AVEncVideoForceKeyFrame, &val);
                }
            }
        }
    }

    /// Encodes a tightly-packed BGRA frame into an Annex-B H.264 access unit.
    pub fn encode_bgra(&mut self, bgra: &[u8], src_w: u32, src_h: u32) -> Result<Option<Vec<u8>>, String> {
        if src_w < self.width || src_h < self.height {
            return Err("source frame smaller than encoder dimensions".to_string());
        }
        let w = self.width;
        let h = self.height;

        // Fast AVX2 BGRA -> NV12 conversion
        let mut nv12_img = YuvBiPlanarImageMut {
            y_plane: yuv::BufferStoreMut::Borrowed(&mut self.nv12_y),
            y_stride: w,
            uv_plane: yuv::BufferStoreMut::Borrowed(&mut self.nv12_uv),
            uv_stride: w,
            width: w,
            height: h,
        };
        bgra_to_yuv_nv12(
            &mut nv12_img,
            bgra,
            src_w * 4,
            YuvRange::Limited,
            YuvStandardMatrix::Bt709,
            YuvConversionMode::Balanced,
        )
        .map_err(|e| format!("bgra_to_yuv_nv12: {e:?}"))?;

        let y_len = self.nv12_y.len();
        let uv_len = self.nv12_uv.len();
        let total_len = (y_len + uv_len) as u32;

        unsafe {
            let sample: IMFSample =
                MFCreateSample().map_err(|e| format!("MFCreateSample: {e}"))?;
            let buf = MFCreateMemoryBuffer(total_len)
                .map_err(|e| format!("MFCreateMemoryBuffer: {e}"))?;
            let mut ptr: *mut u8 = std::ptr::null_mut();
            buf.Lock(&mut ptr, None, None)
                .map_err(|e| format!("buf Lock: {e}"))?;
            std::ptr::copy_nonoverlapping(self.nv12_y.as_ptr(), ptr, y_len);
            std::ptr::copy_nonoverlapping(self.nv12_uv.as_ptr(), ptr.add(y_len), uv_len);
            buf.Unlock().map_err(|e| format!("buf Unlock: {e}"))?;
            buf.SetCurrentLength(total_len)
                .map_err(|e| format!("SetCurrentLength: {e}"))?;
            sample
                .AddBuffer(&buf)
                .map_err(|e| format!("AddBuffer: {e}"))?;

            let duration_100ns = (10_000_000u64 / self.fps as u64) as i64;
            let pts_100ns = (self.frame_index as i64) * duration_100ns;
            self.frame_index = self.frame_index.wrapping_add(1);
            let _ = sample.SetSampleTime(pts_100ns);
            let _ = sample.SetSampleDuration(duration_100ns);

            let mft = self.mft.as_ref().ok_or("encoder already dropped")?;
            mft.ProcessInput(0, &sample, 0)
                .map_err(|e| format!("ProcessInput: {e}"))?;

            // Drain available output sample(s)
            let mut out_bytes = Vec::new();
            loop {
                let mut out_sample_opt = None;
                if !self.provides_samples {
                    let s = MFCreateSample().map_err(|e| format!("MFCreateSample out: {e}"))?;
                    let b = MFCreateMemoryBuffer(self.out_buf_size)
                        .map_err(|e| format!("MFCreateMemoryBuffer out: {e}"))?;
                    s.AddBuffer(&b).map_err(|e| format!("AddBuffer out: {e}"))?;
                    out_sample_opt = Some(s);
                }
                let mut out_data = [MFT_OUTPUT_DATA_BUFFER {
                    dwStreamID: 0,
                    pSample: std::mem::ManuallyDrop::new(out_sample_opt),
                    dwStatus: 0,
                    pEvents: std::mem::ManuallyDrop::new(None),
                }];
                let mut status = 0u32;
                let res = mft.ProcessOutput(0, &mut out_data, &mut status);
                let produced = std::mem::ManuallyDrop::take(&mut out_data[0].pSample);
                let _events = std::mem::ManuallyDrop::take(&mut out_data[0].pEvents);

                match res {
                    Ok(()) => {
                        if let Some(s) = produced {
                            if let Ok(contiguous) = s.ConvertToContiguousBuffer() {
                                let mut p: *mut u8 = std::ptr::null_mut();
                                let mut len = 0u32;
                                if contiguous.Lock(&mut p, None, Some(&mut len)).is_ok() {
                                    if len > 0 && !p.is_null() {
                                        let slice = std::slice::from_raw_parts(p, len as usize);
                                        out_bytes.extend_from_slice(slice);
                                    }
                                    let _ = contiguous.Unlock();
                                }
                            }
                        }
                    }
                    Err(e) if e.code() == MF_E_TRANSFORM_NEED_MORE_INPUT => {
                        break;
                    }
                    Err(e) => {
                        return Err(format!("ProcessOutput: {e}"));
                    }
                }
            }

            if out_bytes.is_empty() {
                Ok(None)
            } else {
                Ok(Some(out_bytes))
            }
        }
    }
}

impl Drop for MfH264Encoder {
    fn drop(&mut self) {
        // Release IMFTransform BEFORE MFShutdown so MFT COM Release() runs while MF is still active.
        drop(self.mft.take());
        unsafe {
            let _ = MFShutdown();
            if self.com_initialized {
                CoUninitialize();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_mf_encoder_1080p_and_144hz() {
        for &(w, h, fps, br) in &[
            (1920u32, 1080u32, 60u32, 15_000_000u32),
            (1920, 1080, 144, 15_000_000),
            (2560, 1440, 144, 30_000_000),
        ] {
            let res = MfH264Encoder::new(w, h, fps, br);
            eprintln!("new({w}x{h}@{fps} {br}) -> {:?}", res.as_ref().map(|_| "OK"));
            if let Ok(mut enc) = res {
                let bgra = vec![0x40u8; (w * h * 4) as usize];
                enc.force_keyframe();
                let out1 = enc.encode_bgra(&bgra, w, h);
                eprintln!(
                    "  encode1 -> {:?}",
                    out1.as_ref().map(|o| o.as_ref().map(|b| b.len()))
                );
                let out2 = enc.encode_bgra(&bgra, w, h);
                eprintln!(
                    "  encode2 -> {:?}",
                    out2.as_ref().map(|o| o.as_ref().map(|b| b.len()))
                );
            }
        }
    }
}
