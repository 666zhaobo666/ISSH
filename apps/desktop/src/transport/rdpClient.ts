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
  clipboard?: boolean;
  active?: boolean;
  targetFps?: number;
}

export interface RdpConnectResult {
  sessionId: string;
  width: number;
  height: number;
}

export interface RdpBinaryFrame {
  x: number;
  y: number;
  width: number;
  height: number;
  rgba: Uint8ClampedArray<ArrayBuffer>;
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

export async function rdpConnect(
  params: RdpConnectParams,
  onFrame: (frame: RdpBinaryFrame) => void
): Promise<RdpConnectResult> {
  if (!isTauriRuntime()) {
    throw new Error('RDP 协议需要在 Windows 桌面端或安卓原生客户端中使用');
  }
  const channel = new Channel<ArrayBuffer>();
  channel.onmessage = (raw) => {
    const parsed = decodeBinaryRdpFrame(raw);
    if (parsed) onFrame(parsed);
  };
  return await invoke<RdpConnectResult>('rdp_connect', { params, onFrame: channel });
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

export async function rdpDisconnect(sessionId: string): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('rdp_disconnect', { sessionId }).catch(() => {});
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
  void invoke('rdp_send_mouse', {
    sessionId,
    kind,
    x: Math.max(0, Math.round(x)),
    y: Math.max(0, Math.round(y)),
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

export async function rdpUploadFiles(
  sessionId: string,
  files: RdpUploadFileItem[],
  autoPaste = true
): Promise<void> {
  if (!isTauriRuntime() || files.length === 0) return;
  await invoke('rdp_upload_files', { sessionId, files, autoPaste });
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
  ContextMenu: [0x5d, true],
};

export function codeToRdpScancode(
  code: string
): { scancode: number; extended: boolean } | null {
  const entry = SCANCODE_MAP[code];
  if (!entry) return null;
  return { scancode: entry[0], extended: entry[1] };
}
