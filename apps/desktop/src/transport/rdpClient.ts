import { Channel, invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { isTauriRuntime } from './runtime';

export interface RdpConnectParams {
  host: string;
  port: number;
  username: string;
  password: string;
  domain?: string;
  width: number;
  height: number;
  scaleFactor?: number;
  audioPlayback?: 'local' | 'remote' | 'none';
  clipboard?: boolean;
  active?: boolean;
  targetFps?: number;
  colorDepth?: 16 | 24 | 32;
  wallpaper?: boolean;
  fontSmoothing?: boolean;
  composition?: boolean;
  fullWindowDrag?: boolean;
  menuAnimations?: boolean;
  theming?: boolean;
  cursorShadow?: boolean;
  enableH264?: boolean;
  tlsOnly?: boolean;
  standardSecurity?: boolean;
  downloadDir?: string;
}

export interface RdpConnectResult {
  sessionId: string;
  width: number;
  height: number;
  frameWsPort?: number | null;
  frameWsToken?: string | null;
  transport?: string | null;
}

export interface RdpTransportPayload {
  sessionId: string;
  protocol: string;
}

export interface RdpCursorPayload {
  sessionId: string;
  kind: 'default' | 'hidden' | 'custom';
  width: number;
  height: number;
  hotX: number;
  hotY: number;
  rgbaB64?: string | null;
}

export interface RdpBinaryFrame {
  x: number;
  y: number;
  width: number;
  height: number;
  rgba: Uint8ClampedArray<ArrayBuffer>;
  desktopWidth?: number;
  desktopHeight?: number;
}

export interface RdpStatusPayload {
  sessionId: string;
  status: 'connected' | 'disconnected' | 'error';
  error?: string | null;
}

export interface RdpClipboardPayload {
  sessionId: string;
  text: string;
}

export interface RdpResizePayload {
  sessionId: string;
  width: number;
  height: number;
}

export interface RdpFileProgressPayload {
  sessionId: string;
  fileName: string;
  transferred: number;
  total: number;
  done: boolean;
}

export interface RdpUploadFileItem {
  name: string;
  /** Native local file path (desktop Tauri drag-drop) */
  path?: string;
  /** Base64 file bytes (mobile/web file picker fallback) */
  dataB64?: string;
  size?: number;
}

export type RdpKeyCombo =
  | 'ctrl_alt_del'
  | 'ctrl_shift_esc'
  | 'win'
  | 'win_d'
  | 'win_r'
  | 'alt_tab'
  | 'alt_f4'
  | 'ctrl_c'
  | 'ctrl_v';

function decodeBinaryRdpFrame(raw: ArrayBuffer | Uint8Array | number[]): RdpBinaryFrame | null {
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
    return null;
  }

  if (byteLength < 8) return null;
  const header = new DataView(buf, byteOffset, 8);
  const x = header.getUint16(0, true);
  const y = header.getUint16(2, true);
  const width = header.getUint16(4, true);
  const height = header.getUint16(6, true);
  const expected = width * height * 4;
  if (expected <= 0 || byteLength < 8 + expected) return null;

  const rgba = new Uint8ClampedArray(buf, byteOffset + 8, expected) as Uint8ClampedArray<ArrayBuffer>;
  return { x, y, width, height, rgba };
}

const activeFrameSockets = new Map<string, WebSocket>();

export async function rdpConnect(
  params: RdpConnectParams,
  onFrame: (frame: RdpBinaryFrame) => void,
  onAudio?: (chunk: ArrayBuffer | Uint8Array | number[]) => void
): Promise<RdpConnectResult> {
  if (!isTauriRuntime()) {
    throw new Error('RDP 协议需要在 Windows 桌面端或安卓原生客户端中使用');
  }
  const channel = new Channel<ArrayBuffer>();
  channel.onmessage = (raw) => {
    const parsed = decodeBinaryRdpFrame(raw);
    if (parsed) onFrame(parsed);
  };
  const audioChannel = new Channel<ArrayBuffer>();
  audioChannel.onmessage = (raw) => {
    onAudio?.(raw);
  };
  const res = await invoke<RdpConnectResult>('rdp_connect', {
    params,
    onFrame: channel,
    onAudio: audioChannel,
  });

  // Upgrade frame transport to direct 127.0.0.1 binary WebSocket (>2 GB/s, zero eval+fetch IPC)
  if (res.frameWsPort && res.frameWsToken && typeof WebSocket !== 'undefined') {
    try {
      const prev = activeFrameSockets.get(res.sessionId);
      if (prev) {
        try { prev.close(); } catch { /* ignore */ }
      }
      const ws = new WebSocket(
        `ws://127.0.0.1:${res.frameWsPort}/?token=${encodeURIComponent(res.frameWsToken)}`
      );
      ws.binaryType = 'arraybuffer';
      ws.onmessage = (ev) => {
        if (ev.data instanceof ArrayBuffer) {
          const buf = ev.data;
          if (buf.byteLength >= 10) {
            const view = new DataView(buf);
            // Check batched multi-rect `RDPF` header: [0x52, 0x44, 0x50, 0x46, count: u16, imgW: u16, imgH: u16]
            if (
              view.getUint8(0) === 0x52 &&
              view.getUint8(1) === 0x44 &&
              view.getUint8(2) === 0x50 &&
              view.getUint8(3) === 0x46
            ) {
              const count = view.getUint16(4, true);
              const desktopWidth = view.getUint16(6, true);
              const desktopHeight = view.getUint16(8, true);
              let off = 10;
              for (let i = 0; i < count; i++) {
                if (off + 8 > buf.byteLength) break;
                const x = view.getUint16(off, true);
                const y = view.getUint16(off + 2, true);
                const w = view.getUint16(off + 4, true);
                const h = view.getUint16(off + 6, true);
                off += 8;
                const byteLen = w * h * 4;
                if (byteLen <= 0 || off + byteLen > buf.byteLength) break;
                const rgba = new Uint8ClampedArray(buf, off, byteLen) as Uint8ClampedArray<ArrayBuffer>;
                off += byteLen;
                onFrame({ x, y, width: w, height: h, rgba, desktopWidth, desktopHeight });
              }
              // Immediately send 1-byte Frame ACK (0x02) so Rust releases next coalesced frame with 0 bufferbloat
              if (ws.readyState === WebSocket.OPEN) {
                try { ws.send(FRAME_ACK_PKT); } catch { /* ignore */ }
              }
              return;
            }
          }
          const parsed = decodeBinaryRdpFrame(buf);
          if (parsed) onFrame(parsed);
          if (ws.readyState === WebSocket.OPEN) {
            try { ws.send(FRAME_ACK_PKT); } catch { /* ignore */ }
          }
        }
      };
      ws.onclose = () => {
        if (activeFrameSockets.get(res.sessionId) === ws) {
          activeFrameSockets.delete(res.sessionId);
        }
      };
      ws.onerror = () => {
        // Silently fall back to Tauri Channel if loopback WS cannot connect
      };
      activeFrameSockets.set(res.sessionId, ws);
    } catch {
      // Fallback to Tauri Channel
    }
  }

  return res;
}

export function rdpSetActive(sessionId: string, active: boolean): void {
  if (!isTauriRuntime()) return;
  void invoke('rdp_set_active', { sessionId, active }).catch(() => {});
}

export function rdpSetTargetFps(sessionId: string, fps: number): void {
  if (!isTauriRuntime()) return;
  void invoke('rdp_set_target_fps', {
    sessionId,
    fps: Math.max(30, Math.min(360, Math.round(fps))),
  }).catch(() => {});
}

export function rdpResize(
  sessionId: string,
  width: number,
  height: number,
  scaleFactor?: number
): void {
  if (!isTauriRuntime()) return;
  const w = Math.max(200, Math.min(8192, Math.round(width))) & ~1;
  const h = Math.max(200, Math.min(8192, Math.round(height)));
  void invoke('rdp_resize', {
    sessionId,
    width: w,
    height: h,
    scaleFactor: scaleFactor ?? null,
  }).catch(() => {});
}

export async function rdpDisconnect(sessionId: string): Promise<void> {
  const ws = activeFrameSockets.get(sessionId);
  if (ws) {
    activeFrameSockets.delete(sessionId);
    try { ws.close(); } catch { /* ignore */ }
  }
  if (!isTauriRuntime()) return;
  await invoke('rdp_disconnect', { sessionId }).catch(() => {});
}

const mouseMovePkt = new Uint8Array(6);
const mouseMoveView = new DataView(mouseMovePkt.buffer);
mouseMovePkt[0] = 0x01;
mouseMovePkt[1] = 0x00;

const FRAME_ACK_PKT = new Uint8Array([0x02]);

const touchPkt = new Uint8Array(10);
const touchView = new DataView(touchPkt.buffer);
touchPkt[0] = 0x03;

export async function rdpSendTouch(
  sessionId: string,
  kind: 'begin' | 'update' | 'end' | 'cancel',
  contactId: number,
  x: number,
  y: number,
  useFastWs = false
): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  const rx = Math.max(0, Math.min(65535, Math.round(x)));
  const ry = Math.max(0, Math.min(65535, Math.round(y)));
  if (useFastWs) {
    const ws = activeFrameSockets.get(sessionId);
    if (ws && ws.readyState === WebSocket.OPEN) {
      touchPkt[1] = kind === 'begin' ? 0 : kind === 'update' ? 1 : kind === 'end' ? 2 : 3;
      touchView.setInt32(2, contactId | 0, true);
      touchView.setUint16(6, rx, true);
      touchView.setUint16(8, ry, true);
      try {
        ws.send(touchPkt);
        return true;
      } catch {
        // Fall through to invoke
      }
    }
  }
  try {
    return await invoke<boolean>('rdp_send_touch', {
      sessionId,
      kind,
      contactId: contactId | 0,
      x: rx,
      y: ry,
    });
  } catch {
    return false;
  }
}

export function rdpSendMouse(
  sessionId: string,
  kind: 'move' | 'down' | 'up' | 'wheel',
  x: number,
  y: number,
  button?: 'left' | 'right' | 'middle' | 'back' | 'forward',
  wheelDelta?: number
): void {
  if (!isTauriRuntime()) return;
  const rx = Math.max(0, Math.min(65535, Math.round(x)));
  const ry = Math.max(0, Math.min(65535, Math.round(y)));
  if (kind === 'move') {
    const ws = activeFrameSockets.get(sessionId);
    if (ws && ws.readyState === WebSocket.OPEN) {
      mouseMoveView.setUint16(2, rx, true);
      mouseMoveView.setUint16(4, ry, true);
      try {
        ws.send(mouseMovePkt);
        return;
      } catch {
        // Fall through to invoke
      }
    }
  }
  void invoke('rdp_send_mouse', {
    sessionId,
    kind,
    x: rx,
    y: ry,
    button: button ?? null,
    wheelDelta: wheelDelta ?? 0,
  }).catch(() => {});
}

export function rdpSendKey(
  sessionId: string,
  scancode: number,
  extended: boolean,
  pressed: boolean
): void {
  if (!isTauriRuntime()) return;
  void invoke('rdp_send_key', {
    sessionId,
    scancode,
    extended,
    pressed,
  }).catch(() => {});
}

export function rdpSendUnicode(sessionId: string, text: string): void {
  if (!isTauriRuntime() || !text) return;
  void invoke('rdp_send_unicode', { sessionId, text }).catch(() => {});
}

export function rdpSendCombo(sessionId: string, combo: RdpKeyCombo): void {
  if (!isTauriRuntime()) return;
  void invoke('rdp_send_combo', { sessionId, combo }).catch(() => {});
}

export function rdpSetClipboardText(sessionId: string, text: string): void {
  if (!isTauriRuntime()) return;
  void invoke('rdp_set_clipboard_text', { sessionId, text }).catch(() => {});
}

export function rdpSyncLocalClipboard(sessionId: string, autoPaste = false): void {
  if (!isTauriRuntime()) return;
  void invoke('rdp_sync_local_clipboard', { sessionId, autoPaste }).catch(() => {});
}

export interface RdpDownloadDonePayload {
  sessionId: string;
  files: string[];
  downloadDir: string;
  triggeredByButton: boolean;
}

export async function rdpUploadFiles(
  sessionId: string,
  files: RdpUploadFileItem[],
  autoPaste = true,
  uploadDir?: string
): Promise<void> {
  if (!isTauriRuntime() || files.length === 0) return;
  await invoke('rdp_upload_files', {
    sessionId,
    files,
    autoPaste,
    uploadDir: uploadDir?.trim() || null,
  });
}

export async function rdpDownloadSelectedFiles(
  sessionId: string,
  downloadDir?: string
): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('rdp_download_selected_files', {
    sessionId,
    downloadDir: downloadDir?.trim() || null,
  });
}

export async function rdpSetDownloadDir(
  sessionId: string,
  downloadDir: string
): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('rdp_set_download_dir', { sessionId, downloadDir });
}

export async function rdpGetDefaultDownloadDir(): Promise<string> {
  if (!isTauriRuntime()) return '';
  return invoke<string>('rdp_get_default_download_dir');
}

export async function listenRdpDownloadDone(
  cb: (payload: RdpDownloadDonePayload) => void
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  return await listen<RdpDownloadDonePayload>('rdp-download-done', (ev) => cb(ev.payload));
}

export async function listenRdpStatus(
  cb: (payload: RdpStatusPayload) => void
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  return await listen<RdpStatusPayload>('rdp-status', (ev) => cb(ev.payload));
}

export async function listenRdpClipboard(
  cb: (payload: RdpClipboardPayload) => void
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  return await listen<RdpClipboardPayload>('rdp-clipboard', (ev) => cb(ev.payload));
}

export async function listenRdpFileProgress(
  cb: (payload: RdpFileProgressPayload) => void
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  return await listen<RdpFileProgressPayload>('rdp-file-progress', (ev) => cb(ev.payload));
}

export async function listenRdpResize(
  cb: (payload: RdpResizePayload) => void
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  return await listen<RdpResizePayload>('rdp-resize', (ev) => cb(ev.payload));
}

export async function listenRdpTransport(
  cb: (payload: RdpTransportPayload) => void
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  return await listen<RdpTransportPayload>('rdp-transport', (ev) => cb(ev.payload));
}

export async function listenRdpCursor(
  cb: (payload: RdpCursorPayload) => void
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};
  return await listen<RdpCursorPayload>('rdp-cursor', (ev) => cb(ev.payload));
}

// Standard PS/2 Set 1 Scancode map for DOM KeyboardEvent.code
const SCANCODE_MAP: Record<string, [number, boolean]> = {
  Escape: [0x01, false],
  Digit1: [0x02, false],
  Digit2: [0x03, false],
  Digit3: [0x04, false],
  Digit4: [0x05, false],
  Digit5: [0x06, false],
  Digit6: [0x07, false],
  Digit7: [0x08, false],
  Digit8: [0x09, false],
  Digit9: [0x0a, false],
  Digit0: [0x0b, false],
  Minus: [0x0c, false],
  Equal: [0x0d, false],
  Backspace: [0x0e, false],
  Tab: [0x0f, false],
  KeyQ: [0x10, false],
  KeyW: [0x11, false],
  KeyE: [0x12, false],
  KeyR: [0x13, false],
  KeyT: [0x14, false],
  KeyY: [0x15, false],
  KeyU: [0x16, false],
  KeyI: [0x17, false],
  KeyO: [0x18, false],
  KeyP: [0x19, false],
  BracketLeft: [0x1a, false],
  BracketRight: [0x1b, false],
  Enter: [0x1c, false],
  ControlLeft: [0x1d, false],
  KeyA: [0x1e, false],
  KeyS: [0x1f, false],
  KeyD: [0x20, false],
  KeyF: [0x21, false],
  KeyG: [0x22, false],
  KeyH: [0x23, false],
  KeyJ: [0x24, false],
  KeyK: [0x25, false],
  KeyL: [0x26, false],
  Semicolon: [0x27, false],
  Quote: [0x28, false],
  Backquote: [0x29, false],
  ShiftLeft: [0x2a, false],
  Backslash: [0x2b, false],
  KeyZ: [0x2c, false],
  KeyX: [0x2d, false],
  KeyC: [0x2e, false],
  KeyV: [0x2f, false],
  KeyB: [0x30, false],
  KeyN: [0x31, false],
  KeyM: [0x32, false],
  Comma: [0x33, false],
  Period: [0x34, false],
  Slash: [0x35, false],
  ShiftRight: [0x36, false],
  NumpadMultiply: [0x37, false],
  AltLeft: [0x38, false],
  Space: [0x39, false],
  CapsLock: [0x3a, false],
  F1: [0x3b, false],
  F2: [0x3c, false],
  F3: [0x3d, false],
  F4: [0x3e, false],
  F5: [0x3f, false],
  F6: [0x40, false],
  F7: [0x41, false],
  F8: [0x42, false],
  F9: [0x43, false],
  F10: [0x44, false],
  NumLock: [0x45, false],
  ScrollLock: [0x46, false],
  Numpad7: [0x47, false],
  Numpad8: [0x48, false],
  Numpad9: [0x49, false],
  NumpadSubtract: [0x4a, false],
  Numpad4: [0x4b, false],
  Numpad5: [0x4c, false],
  Numpad6: [0x4d, false],
  NumpadAdd: [0x4e, false],
  Numpad1: [0x4f, false],
  Numpad2: [0x50, false],
  Numpad3: [0x51, false],
  Numpad0: [0x52, false],
  NumpadDecimal: [0x53, false],
  F11: [0x57, false],
  F12: [0x58, false],
  // Extended keys (E0 prefix)
  NumpadEnter: [0x1c, true],
  ControlRight: [0x1d, true],
  NumpadDivide: [0x35, true],
  PrintScreen: [0x37, true],
  AltRight: [0x38, true],
  Home: [0x47, true],
  ArrowUp: [0x48, true],
  PageUp: [0x49, true],
  ArrowLeft: [0x4b, true],
  ArrowRight: [0x4d, true],
  End: [0x4f, true],
  ArrowDown: [0x50, true],
  PageDown: [0x51, true],
  Insert: [0x52, true],
  Delete: [0x53, true],
  MetaLeft: [0x5b, true],
  MetaRight: [0x5c, true],
  OSLeft: [0x5b, true],
  OSRight: [0x5c, true],
  ContextMenu: [0x5d, true],
};

const KEY_FALLBACK_MAP: Record<string, [number, boolean]> = {
  Escape: [0x01, false],
  Backspace: [0x0e, false],
  Tab: [0x0f, false],
  Enter: [0x1c, false],
  ' ': [0x39, false],
  CapsLock: [0x3a, false],
  NumLock: [0x45, false],
  ScrollLock: [0x46, false],
  F1: [0x3b, false],
  F2: [0x3c, false],
  F3: [0x3d, false],
  F4: [0x3e, false],
  F5: [0x3f, false],
  F6: [0x40, false],
  F7: [0x41, false],
  F8: [0x42, false],
  F9: [0x43, false],
  F10: [0x44, false],
  F11: [0x57, false],
  F12: [0x58, false],
  PrintScreen: [0x37, true],
  Home: [0x47, true],
  ArrowUp: [0x48, true],
  PageUp: [0x49, true],
  ArrowLeft: [0x4b, true],
  ArrowRight: [0x4d, true],
  End: [0x4f, true],
  ArrowDown: [0x50, true],
  PageDown: [0x51, true],
  Insert: [0x52, true],
  Delete: [0x53, true],
  ContextMenu: [0x5d, true],
  '-': [0x0c, false],
  _: [0x0c, false],
  '=': [0x0d, false],
  '+': [0x0d, false],
  '[': [0x1a, false],
  '{': [0x1a, false],
  ']': [0x1b, false],
  '}': [0x1b, false],
  ';': [0x27, false],
  ':': [0x27, false],
  "'": [0x28, false],
  '"': [0x28, false],
  '`': [0x29, false],
  '~': [0x29, false],
  '\\': [0x2b, false],
  '|': [0x2b, false],
  ',': [0x33, false],
  '<': [0x33, false],
  '.': [0x34, false],
  '>': [0x34, false],
  '/': [0x35, false],
  '?': [0x35, false],
};

const DIGIT_SHIFT_MAP: Record<string, string> = {
  '!': '1',
  '@': '2',
  '#': '3',
  $: '4',
  '%': '5',
  '^': '6',
  '&': '7',
  '*': '8',
  '(': '9',
  ')': '0',
};

export function codeToRdpScancode(
  code: string
): { scancode: number; extended: boolean } | null {
  const entry = SCANCODE_MAP[code];
  if (!entry) return null;
  return { scancode: entry[0], extended: entry[1] };
}

/**
 * Resolves a DOM KeyboardEvent to an RDP PS/2 Set 1 scancode, with fallbacks
 * for Android WebView hardware keyboards where `event.code` may be empty or `Unidentified`.
 */
export function keyboardEventToRdpScancode(
  code: string,
  key?: string,
  location?: number
): { scancode: number; extended: boolean } | null {
  const byCode = codeToRdpScancode(code);
  if (byCode) return byCode;
  if (!key) return null;

  if (key === 'Control') {
    return location === 2 ? { scancode: 0x1d, extended: true } : { scancode: 0x1d, extended: false };
  }
  if (key === 'Shift') {
    return location === 2 ? { scancode: 0x36, extended: false } : { scancode: 0x2a, extended: false };
  }
  if (key === 'Alt' || key === 'AltGraph') {
    return location === 2 || key === 'AltGraph'
      ? { scancode: 0x38, extended: true }
      : { scancode: 0x38, extended: false };
  }
  if (key === 'Meta' || key === 'OS') {
    return location === 2 ? { scancode: 0x5c, extended: true } : { scancode: 0x5b, extended: true };
  }
  if (key === 'Enter' && location === 3) {
    return { scancode: 0x1c, extended: true };
  }

  const direct = KEY_FALLBACK_MAP[key];
  if (direct) return { scancode: direct[0], extended: direct[1] };

  if (key.length === 1) {
    const upper = key.toUpperCase();
    if (upper >= 'A' && upper <= 'Z') {
      return codeToRdpScancode(`Key${upper}`);
    }
    const digit = DIGIT_SHIFT_MAP[key] ?? key;
    if (digit >= '0' && digit <= '9') {
      return codeToRdpScancode(`Digit${digit}`);
    }
  }

  return null;
}
