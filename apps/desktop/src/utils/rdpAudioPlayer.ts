/**
 * Low-latency Web Audio API PCM player for RDP RDPSND audio redirection.
 * Receives binary chunks formatted as:
 *   [sampleRate: u32 LE][channels: u16 LE][bitsPerSample: u16 LE][PCM payload...]
 * Works cross-platform on both Windows Desktop (WebView2) and Android (WebView).
 */
export class RdpAudioPlayer {
  private ctx: AudioContext | null = null;
  private nextPlayTime = 0;
  private volume = 1.0;
  private gainNode: GainNode | null = null;
  private disposed = false;

  private ensureContext(sampleRate?: number): AudioContext | null {
    if (this.disposed || typeof window === 'undefined') return null;
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return null;
      try {
        this.ctx = sampleRate
          ? new AudioCtx({ sampleRate, latencyHint: 'interactive' })
          : new AudioCtx({ latencyHint: 'interactive' });
      } catch {
        this.ctx = new AudioCtx();
      }
      this.gainNode = this.ctx.createGain();
      this.gainNode.gain.value = this.volume;
      this.gainNode.connect(this.ctx.destination);
      this.nextPlayTime = this.ctx.currentTime + 0.03;
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  /** Call on user gesture (pointerdown/keydown) to eagerly create & unlock AudioContext in WebView2/Android. */
  resume(): void {
    const ctx = this.ensureContext();
    if (ctx && ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }
  }

  setVolume(level: number): void {
    this.volume = Math.max(0, Math.min(1, level));
    if (this.gainNode && this.ctx) {
      this.gainNode.gain.setValueAtTime(this.volume, this.ctx.currentTime);
    }
  }

  feedBinaryChunk(raw: ArrayBuffer | Uint8Array | number[]): void {
    if (this.disposed) return;
    let buf: ArrayBuffer;
    let byteOffset = 0;
    let byteLength = 0;

    if (raw instanceof ArrayBuffer) {
      buf = raw;
      byteLength = raw.byteLength;
    } else if (ArrayBuffer.isView(raw)) {
      buf = raw.buffer as ArrayBuffer;
      byteOffset = raw.byteOffset;
      byteLength = raw.byteLength;
    } else if (Array.isArray(raw)) {
      const u8 = new Uint8Array(raw);
      buf = u8.buffer;
      byteLength = u8.byteLength;
    } else {
      return;
    }

    if (byteLength <= 8) return;
    const hdr = new DataView(buf, byteOffset, 8);
    const sampleRate = hdr.getUint32(0, true);
    const channels = hdr.getUint16(4, true);
    const bitsPerSample = hdr.getUint16(6, true);
    if (sampleRate < 8000 || sampleRate > 192000 || channels < 1 || channels > 2) return;
    if (bitsPerSample !== 16 && bitsPerSample !== 8) return;

    const pcmBytes = byteLength - 8;
    const bytesPerSample = bitsPerSample / 8;
    const frameCount = Math.floor(pcmBytes / (bytesPerSample * channels));
    if (frameCount <= 0) return;

    const ctx = this.ensureContext(sampleRate);
    if (!ctx || !this.gainNode) return;

    const audioBuf = ctx.createBuffer(channels, frameCount, sampleRate);
    const pcmView = new DataView(buf, byteOffset + 8, pcmBytes);

    if (bitsPerSample === 16) {
      if (channels === 2) {
        const left = audioBuf.getChannelData(0);
        const right = audioBuf.getChannelData(1);
        for (let i = 0; i < frameCount; i++) {
          const off = i * 4;
          left[i] = pcmView.getInt16(off, true) / 32768;
          right[i] = pcmView.getInt16(off + 2, true) / 32768;
        }
      } else {
        const mono = audioBuf.getChannelData(0);
        for (let i = 0; i < frameCount; i++) {
          mono[i] = pcmView.getInt16(i * 2, true) / 32768;
        }
      }
    } else {
      for (let ch = 0; ch < channels; ch++) {
        const out = audioBuf.getChannelData(ch);
        for (let i = 0; i < frameCount; i++) {
          out[i] = (pcmView.getUint8(i * channels + ch) - 128) / 128;
        }
      }
    }

    const src = ctx.createBufferSource();
    src.buffer = audioBuf;
    src.connect(this.gainNode);

    const now = ctx.currentTime;
    // Keep playback tightly synced: avoid stale backlog (>600ms) and underruns
    if (this.nextPlayTime < now || this.nextPlayTime > now + 0.6) {
      this.nextPlayTime = now + 0.03;
    }
    src.start(this.nextPlayTime);
    this.nextPlayTime += audioBuf.duration;
  }

  dispose(): void {
    this.disposed = true;
    const ctx = this.ctx;
    this.ctx = null;
    this.gainNode = null;
    if (ctx) {
      void ctx.close().catch(() => {});
    }
  }
}
