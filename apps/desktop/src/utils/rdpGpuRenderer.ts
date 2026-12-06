const RDP_FPS_PREF_KEY = 'issh.rdp_target_fps.v1';
const RDP_SHOW_FPS_KEY = 'issh.rdp_show_fps.v1';
const RDP_TOUCH_MODE_KEY = 'issh.rdp_touch_mode.v1';

export type RdpFpsPref = 'auto' | number;

const STANDARD_HZ = [60, 90, 120, 144, 165, 240, 360] as const;

let cachedMaxHz: number | null = null;
let detectPromise: Promise<number> | null = null;

function snapRefreshRate(measuredHz: number): number {
  if (!Number.isFinite(measuredHz) || measuredHz < 45) return 60;
  let best: number = 60;
  let bestDiff = Infinity;
  for (const std of STANDARD_HZ) {
    const diff = Math.abs(measuredHz - std);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = std;
    }
  }
  // If within 12% of a standard tier, snap cleanly; otherwise clamp raw integer
  if (bestDiff / best <= 0.12) return best;
  return Math.max(60, Math.min(360, Math.round(measuredHz)));
}

/**
 * Probes the device's actual VSync refresh rate (60 / 90 / 120 / 144 / 165 / 240 / 360 Hz)
 * using requestAnimationFrame median frame intervals and caches the result.
 */
export function detectDeviceMaxRefreshRate(): Promise<number> {
  if (cachedMaxHz !== null) return Promise.resolve(cachedMaxHz);
  if (detectPromise) return detectPromise;

  detectPromise = new Promise<number>((resolve) => {
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
      cachedMaxHz = 60;
      resolve(60);
      return;
    }

    const deltas: number[] = [];
    let prev = 0;
    let count = 0;
    const totalSamples = 14;

    const tick = (now: number) => {
      if (prev > 0) {
        const dt = now - prev;
        if (dt > 1 && dt < 100) {
          deltas.push(dt);
        }
      }
      prev = now;
      count += 1;
      if (count <= totalSamples) {
        window.requestAnimationFrame(tick);
      } else {
        if (deltas.length < 3) {
          cachedMaxHz = 60;
          resolve(60);
          return;
        }
        deltas.sort((a, b) => a - b);
        const medianDt = deltas[Math.floor(deltas.length / 2)];
        const snapped = snapRefreshRate(1000 / medianDt);
        cachedMaxHz = snapped;
        resolve(snapped);
      }
    };

    window.requestAnimationFrame(tick);
  });

  return detectPromise;
}

export function getCachedDeviceMaxHz(): number {
  return cachedMaxHz ?? 60;
}

export function getSelectableRdpFps(deviceMaxHz: number): RdpFpsPref[] {
  const maxHz = Math.max(60, Math.min(360, Math.round(deviceMaxHz)));
  const tiers: RdpFpsPref[] = ['auto'];
  for (const hz of STANDARD_HZ) {
    if (hz <= maxHz) tiers.push(hz);
  }
  if (!tiers.includes(maxHz)) {
    tiers.push(maxHz);
  }
  return tiers;
}

export function readRdpTargetFpsPref(): RdpFpsPref {
  try {
    const raw = localStorage.getItem(RDP_FPS_PREF_KEY);
    if (!raw || raw === 'auto') return 'auto';
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 30 && n <= 360) return Math.round(n);
  } catch {
    // ignore
  }
  return 'auto';
}

export function writeRdpTargetFpsPref(pref: RdpFpsPref): void {
  try {
    localStorage.setItem(RDP_FPS_PREF_KEY, String(pref));
  } catch {
    // ignore
  }
}

export function resolveEffectiveRdpFps(pref: RdpFpsPref, deviceMaxHz: number): number {
  const maxHz = Math.max(60, Math.min(360, Math.round(deviceMaxHz)));
  if (pref === 'auto') return maxHz;
  return Math.max(30, Math.min(maxHz, Math.round(pref)));
}

export function readRdpShowFpsOverlay(): boolean {
  try {
    return localStorage.getItem(RDP_SHOW_FPS_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeRdpShowFpsOverlay(show: boolean): void {
  try {
    localStorage.setItem(RDP_SHOW_FPS_KEY, show ? '1' : '0');
  } catch {
    // ignore
  }
}

export function readRdpTouchMode(): 'trackpad' | 'direct' {
  try {
    return localStorage.getItem(RDP_TOUCH_MODE_KEY) === 'direct' ? 'direct' : 'trackpad';
  } catch {
    return 'trackpad';
  }
}

export function writeRdpTouchMode(mode: 'trackpad' | 'direct'): void {
  try {
    localStorage.setItem(RDP_TOUCH_MODE_KEY, mode);
  } catch {
    // ignore
  }
}

const VERT_SRC = `
attribute vec2 a_pos;
attribute vec2 a_uv;
varying vec2 v_uv;
void main() {
  v_uv = a_uv;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

const FRAG_SRC = `
precision mediump float;
uniform sampler2D u_tex;
varying vec2 v_uv;
void main() {
  gl_FragColor = texture2D(u_tex, v_uv);
}
`;

/**
 * Hardware-accelerated WebGL GPU renderer for RDP framebuffers:
 * - Uploads only dirty rectangles directly into VRAM via gl.texSubImage2D (zero ImageData GC, zero full-frame copy)
 * - Presents on VSync via requestAnimationFrame at native 60/90/120/144/240Hz
 * - Automatically falls back to low-latency 2D Canvas if WebGL is unavailable
 */
export class RdpGpuRenderer {
  readonly backend: 'webgl' | '2d';
  private canvas: HTMLCanvasElement;
  private gl: WebGLRenderingContext | WebGL2RenderingContext | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;
  private program: WebGLProgram | null = null;
  private texture: WebGLTexture | null = null;
  private vbo: WebGLBuffer | null = null;
  private width = 0;
  private height = 0;
  private presentRafId: number | null = null;
  private disposed = false;
  private onPresent?: () => void;

  constructor(canvas: HTMLCanvasElement, width: number, height: number, onPresent?: () => void) {
    this.canvas = canvas;
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
    this.onPresent = onPresent;

    const glOpts: WebGLContextAttributes = {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    };

    const gl =
      (canvas.getContext('webgl2', glOpts) as WebGL2RenderingContext | null) ??
      (canvas.getContext('webgl', glOpts) as WebGLRenderingContext | null);

    if (gl && this.initWebGL(gl)) {
      this.gl = gl;
      this.backend = 'webgl';
      this.resize(this.width, this.height);
    } else {
      this.ctx2d = canvas.getContext('2d', { alpha: false, desynchronized: true });
      this.backend = '2d';
    }
  }

  private compileShader(
    gl: WebGLRenderingContext,
    type: number,
    src: string
  ): WebGLShader | null {
    const sh = gl.createShader(type);
    if (!sh) return null;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  }

  private initWebGL(gl: WebGLRenderingContext): boolean {
    const vs = this.compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
    const fs = this.compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
    if (!vs || !fs) return false;

    const prog = gl.createProgram();
    if (!prog) return false;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      return false;
    }

    const vbo = gl.createBuffer();
    if (!vbo) {
      gl.deleteProgram(prog);
      return false;
    }
    // Fullscreen triangle strip: (x, y, u, v) with top-left UV (0, 0) matching RDP top-down RGBA
    const verts = new Float32Array([
      -1, 1, 0, 0,
      -1, -1, 0, 1,
      1, 1, 1, 0,
      1, -1, 1, 1,
    ]);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);

    gl.useProgram(prog);
    const posLoc = gl.getAttribLocation(prog, 'a_pos');
    const uvLoc = gl.getAttribLocation(prog, 'a_uv');
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(uvLoc);
    gl.vertexAttribPointer(uvLoc, 2, gl.FLOAT, false, 16, 8);

    const tex = gl.createTexture();
    if (!tex) {
      gl.deleteBuffer(vbo);
      gl.deleteProgram(prog);
      return false;
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);

    const texLoc = gl.getUniformLocation(prog, 'u_tex');
    gl.uniform1i(texLoc, 0);

    this.program = prog;
    this.vbo = vbo;
    this.texture = tex;
    return true;
  }

  resize(width: number, height: number): void {
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    this.width = w;
    this.height = h;
    if (this.canvas.width !== w) this.canvas.width = w;
    if (this.canvas.height !== h) this.canvas.height = h;

    const gl = this.gl;
    if (gl && this.texture && !gl.isContextLost()) {
      gl.viewport(0, 0, w, h);
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }
  }

  uploadDirtyRect(
    x: number,
    y: number,
    w: number,
    h: number,
    rgba: Uint8ClampedArray<ArrayBuffer>
  ): void {
    if (this.disposed) return;
    if (w <= 0 || h <= 0 || x + w > this.width || y + h > this.height) return;

    const gl = this.gl;
    if (gl && this.texture && !gl.isContextLost()) {
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
      this.schedulePresent();
      return;
    }

    if (this.ctx2d) {
      const img = new ImageData(rgba, w, h);
      this.ctx2d.putImageData(img, x, y);
      this.onPresent?.();
    }
  }

  private schedulePresent(): void {
    if (this.presentRafId !== null || this.disposed) return;
    this.presentRafId = window.requestAnimationFrame(() => {
      this.presentRafId = null;
      if (this.disposed) return;
      const gl = this.gl;
      if (gl && this.program && !gl.isContextLost()) {
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        this.onPresent?.();
      }
    });
  }

  dispose(): void {
    this.disposed = true;
    if (this.presentRafId !== null) {
      window.cancelAnimationFrame(this.presentRafId);
      this.presentRafId = null;
    }
    const gl = this.gl;
    if (gl && !gl.isContextLost()) {
      if (this.texture) gl.deleteTexture(this.texture);
      if (this.vbo) gl.deleteBuffer(this.vbo);
      if (this.program) gl.deleteProgram(this.program);
    }
    this.gl = null;
    this.ctx2d = null;
    this.texture = null;
    this.vbo = null;
    this.program = null;
  }
}
