import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { StreamDeviceInfo } from '@issh/core';
import { getCloudServerUrl, getCloudToken } from '../cloud/cloudClient';
import { isTauriRuntime } from './runtime';

export interface StreamHostInfo {
  supported: boolean;
  deviceId: string;
  name: string;
  osType: string;
  gpuName: string;
  width: number;
  height: number;
  refreshRate: number;
  monitorCount: number;
  macAddress: string;
  running: boolean;
  connected: boolean;
  activeSessions: number;
  lastError: string | null;
}

export interface StreamSystemInfraStatus {
  supported: boolean;
  serviceInstalled: boolean;
  serviceRunning: boolean;
  presenceServiceRunning: boolean;
  vddInstalled: boolean;
  vddName: string;
  hasServiceConfig: boolean;
  hostPort: number;
}

export interface DisplayResolutionOption {
  width: number;
  height: number;
}

export interface LocalDisplayCapabilities {
  currentWidth: number;
  currentHeight: number;
  currentRefreshRate: number;
  maxWidth: number;
  maxHeight: number;
  maxRefreshRate: number;
  supportedRefreshRates: number[];
  supportedResolutions: DisplayResolutionOption[];
}

export interface StreamPairCheckResult {
  paired: boolean;
  apps: string[];
  message?: string | null;
}

export interface StreamEmbedBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
  showPill?: boolean;
}

export interface StreamLaunchOptions {
  hostIp: string;
  appName?: string | null;
  width: number;
  height: number;
  fps: number;
  bitrateKbps: number;
  displayMode: 'embedded' | 'borderless' | 'fullscreen' | 'windowed';
  enableAudio: boolean;
  muteHostAudio: boolean;
  enableGamepad: boolean;
  enableYuv444?: boolean;
  showPerfOverlay?: boolean;
  videoCodec?: 'auto' | 'H.264' | 'HEVC' | 'AV1';
  embedBounds?: StreamEmbedBounds;
}

export interface RemoteHostHandshakeMeta {
  mode: string;
  localIps: string[];
  serviceInstalled: boolean;
  serviceRunning: boolean;
  hostPort: number;
  maxWidth: number;
  maxHeight: number;
  maxRefreshRate: number;
}

const STREAM_HOST_PREFS_KEY = 'issh.stream.host_prefs.v1';

export interface StreamHostPrefs {
  enabled: boolean;
  name?: string;
  accessCode?: string;
}

export function readStreamHostPrefs(): StreamHostPrefs {
  try {
    const raw = localStorage.getItem(STREAM_HOST_PREFS_KEY);
    if (raw) return JSON.parse(raw) as StreamHostPrefs;
  } catch {
    // ignore
  }
  return { enabled: true };
}

export function writeStreamHostPrefs(prefs: StreamHostPrefs) {
  try {
    localStorage.setItem(STREAM_HOST_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore
  }
}

async function streamApiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getCloudToken();
  if (!token) throw new Error('请先登录 ISSH 云端账号');
  const url = `${getCloudServerUrl()}${path}`;
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...(init?.headers ?? {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.message || `请求失败 (${res.status})`);
  }
  return data as T;
}

export async function fetchStreamDevices(): Promise<StreamDeviceInfo[]> {
  const res = await streamApiFetch<{ devices: StreamDeviceInfo[] }>('/api/stream/devices');
  return res.devices ?? [];
}

export async function deleteStreamDevice(deviceId: string): Promise<void> {
  await streamApiFetch(`/api/stream/devices/${encodeURIComponent(deviceId)}`, {
    method: 'DELETE',
  });
}

export async function fetchStreamPresence(deviceIds: string[]): Promise<Record<string, boolean>> {
  if (deviceIds.length === 0) return {};
  const res = await streamApiFetch<{ statuses: Record<string, boolean> }>('/api/stream/presence', {
    method: 'POST',
    body: JSON.stringify({ deviceIds }),
  });
  return res.statuses ?? {};
}

export async function triggerStreamWOL(
  deviceId: string,
): Promise<{ macAddress: string; relayedTo: number; localSent: boolean }> {
  const res = await streamApiFetch<{ ok: boolean; macAddress: string; relayedTo: number }>(
    '/api/stream/wol',
    {
      method: 'POST',
      body: JSON.stringify({ deviceId }),
    },
  );
  let localSent = false;
  if (isTauriRuntime() && res.macAddress) {
    try {
      await invoke('stream_send_wol', { macAddress: res.macAddress });
      localSent = true;
    } catch {
      // ignore
    }
  }
  return {
    macAddress: res.macAddress ?? '',
    relayedTo: res.relayedTo ?? 0,
    localSent,
  };
}

// ── Tauri Native Commands (Host + Client + Display Capabilities) ──

let cachedDisplayCaps: LocalDisplayCapabilities | null = null;

export async function getLocalDisplayCapabilities(): Promise<LocalDisplayCapabilities> {
  if (cachedDisplayCaps) return cachedDisplayCaps;
  if (!isTauriRuntime()) {
    const w = Math.round(window.screen.width * (window.devicePixelRatio || 1)) || 1920;
    const h = Math.round(window.screen.height * (window.devicePixelRatio || 1)) || 1080;
    return {
      currentWidth: w,
      currentHeight: h,
      currentRefreshRate: 60,
      maxWidth: w,
      maxHeight: h,
      maxRefreshRate: 60,
      supportedRefreshRates: [60],
      supportedResolutions: [{ width: w, height: h }],
    };
  }
  const caps = await invoke<LocalDisplayCapabilities>('stream_get_display_capabilities');
  cachedDisplayCaps = caps;
  return caps;
}

export async function getStreamHostInfo(): Promise<StreamHostInfo> {
  if (!isTauriRuntime()) {
    return {
      supported: false,
      deviceId: '',
      name: '',
      osType: 'web',
      gpuName: '',
      width: 0,
      height: 0,
      refreshRate: 0,
      monitorCount: 0,
      macAddress: '',
      running: false,
      connected: false,
      activeSessions: 0,
      lastError: null,
    };
  }
  return invoke<StreamHostInfo>('stream_host_get_info');
}

export async function startStreamHost(opts?: {
  name?: string;
  accessCode?: string;
}): Promise<StreamHostInfo> {
  if (!isTauriRuntime()) {
    throw new Error('仅 Windows 桌面端支持开启串流被控端');
  }
  const token = getCloudToken();
  if (!token) throw new Error('请先登录 ISSH 云端账号');
  return invoke<StreamHostInfo>('stream_host_start', {
    req: {
      serverUrl: getCloudServerUrl(),
      token,
      name: opts?.name?.trim() || null,
      accessCode: opts?.accessCode?.trim() || null,
      iceServers: null,
    },
  });
}

export async function stopStreamHost(): Promise<StreamHostInfo> {
  if (!isTauriRuntime()) throw new Error('仅桌面端支持');
  return invoke<StreamHostInfo>('stream_host_stop');
}

export async function listenStreamHostStatus(
  handler: (info: StreamHostInfo) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<StreamHostInfo>('stream-host-status', (ev) => handler(ev.payload));
}

export async function getStreamSystemInfra(): Promise<StreamSystemInfraStatus> {
  if (!isTauriRuntime()) {
    return {
      supported: false,
      serviceInstalled: false,
      serviceRunning: false,
      presenceServiceRunning: false,
      vddInstalled: false,
      vddName: '',
      hasServiceConfig: false,
      hostPort: 47989,
    };
  }
  return invoke<StreamSystemInfraStatus>('stream_get_system_infra');
}

export async function installStreamService(opts?: {
  name?: string;
  accessCode?: string;
}): Promise<StreamSystemInfraStatus> {
  const token = getCloudToken();
  if (!token) throw new Error('请先登录 ISSH 云端账号');
  return invoke<StreamSystemInfraStatus>('stream_install_service', {
    serverUrl: getCloudServerUrl(),
    token,
    name: opts?.name?.trim() || null,
    accessCode: opts?.accessCode?.trim() || null,
  });
}

export async function uninstallStreamService(): Promise<StreamSystemInfraStatus> {
  return invoke<StreamSystemInfraStatus>('stream_uninstall_service');
}

export async function ensureStreamClientReady(): Promise<void> {
  if (!isTauriRuntime()) throw new Error('请在桌面客户端中使用高刷串流');
  await invoke('stream_client_ensure_ready');
}

export async function checkStreamPair(hostIp: string): Promise<StreamPairCheckResult> {
  return invoke<StreamPairCheckResult>('stream_client_check_pair', { hostIp });
}

export async function startStreamAutoPair(hostIp: string): Promise<void> {
  await invoke('stream_client_start_pair', { hostIp });
}

export async function launchStreamClient(opts: StreamLaunchOptions): Promise<void> {
  await invoke('stream_client_launch', { req: opts });
}

export async function setStreamClientBounds(bounds: StreamEmbedBounds): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('stream_client_set_bounds', { bounds });
}

export async function focusStreamClient(): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('stream_client_focus').catch(() => {});
}

export interface LocalExpandedFile {
  fullPath: string;
  relativePath: string;
  size: number;
}

export async function getStreamDefaultDownloadDir(): Promise<string> {
  if (!isTauriRuntime()) return '';
  return invoke<string>('stream_get_default_download_dir');
}

export async function expandLocalPaths(paths: string[]): Promise<LocalExpandedFile[]> {
  if (!isTauriRuntime()) return [];
  return invoke<LocalExpandedFile[]>('local_expand_paths', { paths });
}

export async function readLocalFileBase64(path: string): Promise<string> {
  return invoke<string>('local_read_file_base64', { path });
}

export async function checkLocalDirExists(path: string): Promise<boolean> {
  if (!isTauriRuntime()) return true;
  return invoke<boolean>('local_check_dir_exists', { path });
}

export async function saveLocalDownloadedFile(
  dir: string,
  filename: string,
  dataBase64: string,
): Promise<string> {
  return invoke<string>('local_save_downloaded_file', { dir, filename, dataBase64 });
}

export async function stopStreamClient(): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke('stream_client_stop');
}

export async function listenStreamEmbeddedReady(handler: () => void): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen('stream-embedded-ready', () => handler());
}

export async function listenStreamShowToolbar(handler: () => void): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen('stream-show-toolbar', () => handler());
}

export async function listenStreamClientStatus(
  handler: (msg: string) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<string>('stream-client-status', (ev) => handler(ev.payload));
}

export async function listenStreamPairPin(
  handler: (ev: { hostIp: string; pin: string }) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<{ hostIp: string; pin: string }>('stream-pair-pin', (ev) => handler(ev.payload));
}

export async function listenStreamSessionEnded(handler: () => void): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen('stream-session-ended', () => handler());
}

export async function readLocalClipboardText(): Promise<string> {
  if (!isTauriRuntime()) return '';
  try {
    return await invoke<string>('read_clipboard_text');
  } catch {
    return '';
  }
}

export async function writeLocalClipboardText(text: string): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke('write_clipboard_text', { text });
  } catch {
    // ignore
  }
}

// ── Singleton Presence & Control-Plane WebSocket Hub (PC & Android) ──

type PresenceListener = (
  devices: StreamDeviceInfo[],
  presenceMap: Record<string, boolean>,
) => void;
type SignalHandler = (msg: Record<string, unknown>) => void;

class StreamPresenceHub {
  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private devices: StreamDeviceInfo[] = [];
  private presenceMap: Record<string, boolean> = {};
  private watchedIds = new Set<string>();
  private listeners = new Set<PresenceListener>();
  private signalHandlers = new Map<string, SignalHandler>();
  private active = false;

  start() {
    if (!isTauriRuntime()) return;
    const token = getCloudToken();
    if (!token) return;
    this.active = true;
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    this.connect();
  }

  stop() {
    this.active = false;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  subscribe(listener: PresenceListener): () => void {
    this.listeners.add(listener);
    listener([...this.devices], { ...this.presenceMap });
    if (!this.active) this.start();
    return () => {
      this.listeners.delete(listener);
    };
  }

  watchDevices(deviceIds: string[]) {
    let added = false;
    for (const id of deviceIds) {
      const trimmed = id.trim();
      if (trimmed && !this.watchedIds.has(trimmed)) {
        this.watchedIds.add(trimmed);
        added = true;
      }
    }
    if (added && this.ws?.readyState === WebSocket.OPEN) {
      this.sendRaw({ type: 'watch', deviceIds: Array.from(this.watchedIds) });
    }
  }

  registerSession(sessionId: string, handler: SignalHandler): () => void {
    this.signalHandlers.set(sessionId, handler);
    if (!this.active) this.start();
    return () => {
      this.signalHandlers.delete(sessionId);
    };
  }

  async ensureOpen(timeoutMs = 8000): Promise<void> {
    if (!isTauriRuntime()) throw new Error('串流协议需要在桌面端或安卓客户端中使用');
    if (!getCloudToken()) throw new Error('请先登录 ISSH 云端账号');
    if (this.ws?.readyState === WebSocket.OPEN) return;
    this.start();
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (this.ws?.readyState === WebSocket.OPEN) return;
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error('连接云端控制信令超时，请检查网络状态');
  }

  sendRaw(payload: Record<string, unknown>) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  getSnapshot(): { devices: StreamDeviceInfo[]; presenceMap: Record<string, boolean> } {
    return { devices: [...this.devices], presenceMap: { ...this.presenceMap } };
  }

  private notify() {
    const devs = [...this.devices];
    const map = { ...this.presenceMap };
    for (const fn of this.listeners) {
      try {
        fn(devs, map);
      } catch {
        // ignore
      }
    }
  }

  private connect() {
    if (!this.active) return;
    const token = getCloudToken();
    if (!token) return;
    const base = getCloudServerUrl().replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
    const url = `${base}/ws/stream?role=viewer&token=${encodeURIComponent(token)}`;
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      if (this.watchedIds.size > 0) {
        this.sendRaw({ type: 'watch', deviceIds: Array.from(this.watchedIds) });
      }
      if (this.pingTimer !== null) window.clearInterval(this.pingTimer);
      this.pingTimer = window.setInterval(() => {
        this.sendRaw({ type: 'ping' });
      }, 25000);
    };

    ws.onmessage = (ev) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      const type = String(msg.type ?? '');
      if (type === 'devices_snapshot' && Array.isArray(msg.devices)) {
        this.devices = msg.devices as StreamDeviceInfo[];
        for (const d of this.devices) {
          this.presenceMap[d.deviceId] = !!d.online;
        }
        this.notify();
      } else if (type === 'presence') {
        const deviceId = String(msg.deviceId ?? '');
        const online = Boolean(msg.online);
        if (deviceId) {
          this.presenceMap[deviceId] = online;
          const incoming = msg.device as StreamDeviceInfo | undefined;
          const idx = this.devices.findIndex((d) => d.deviceId === deviceId);
          if (incoming) {
            if (idx >= 0) this.devices[idx] = { ...incoming, online };
            else this.devices.unshift({ ...incoming, online });
          } else if (idx >= 0) {
            this.devices[idx] = { ...this.devices[idx], online };
          }
          this.notify();
        }
      } else if (type === 'presence_batch' && msg.statuses && typeof msg.statuses === 'object') {
        Object.assign(this.presenceMap, msg.statuses as Record<string, boolean>);
        this.notify();
      } else if (msg.sessionId) {
        const handler = this.signalHandlers.get(String(msg.sessionId));
        if (handler) handler(msg);
      }
    };

    ws.onclose = () => {
      if (this.pingTimer !== null) {
        window.clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      this.ws = null;
      if (this.active) {
        if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
        this.reconnectTimer = window.setTimeout(() => this.connect(), 3000);
      }
    };

    ws.onerror = () => {
      try {
        ws.close();
      } catch {
        // ignore
      }
    };
  }
}

export const streamPresenceHub = new StreamPresenceHub();

// ── Lightweight Control-Plane Session (Host LAN IP, Auto-Pair, Clipboard, File Upload) ──

export interface StreamControlCallbacks {
  onClipboardFromHost?: (text: string) => void;
  onPairResult?: (ok: boolean, error?: string) => void;
  onPrivacyApplied?: () => void;
  onFileResult?: (transferId: string, ok: boolean, pathOrError: string) => void;
  onDownloadEvent?: (ev: {
    kind: 'dl_file_start' | 'dl_file_chunk' | 'dl_file_end' | 'dl_all_done' | 'download_err';
    name?: string;
    size?: number;
    index?: number;
    total?: number;
    data?: string;
    error?: string;
  }) => void;
  onHostDisconnected?: () => void;
}

export class StreamControlSession {
  readonly sessionId = `ctrl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  private unregister: (() => void) | null = null;
  private closed = false;
  private cb: StreamControlCallbacks;
  private dirResolvers = new Map<string, (res: { exists: boolean; path: string }) => void>();
  private fileResolvers = new Map<string, (res: { ok: boolean; detail: string }) => void>();

  constructor(
    private deviceId: string,
    private accessCode: string | undefined,
    cb: StreamControlCallbacks,
  ) {
    this.cb = cb;
  }

  async connect(): Promise<RemoteHostHandshakeMeta> {
    await streamPresenceHub.ensureOpen();

    return new Promise<RemoteHostHandshakeMeta>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        reject(new Error('连接被控端控制通道超时，请确认目标电脑已在线'));
      }, 10000);

      this.unregister = streamPresenceHub.registerSession(this.sessionId, (msg) => {
        const type = String(msg.type ?? '');
        if (type === 'answer') {
          window.clearTimeout(timer);
          try {
            const parsed = JSON.parse(String(msg.sdp ?? '{}')) as RemoteHostHandshakeMeta;
            resolve(parsed);
          } catch {
            reject(new Error('目标设备版本过旧，请先将目标电脑升级到最新版 ISSH'));
          }
        } else if (type === 'error') {
          window.clearTimeout(timer);
          reject(new Error(String(msg.message ?? '目标设备拒绝连接')));
        } else if (type === 'bye') {
          this.cb.onHostDisconnected?.();
        } else if (type === 'ice' && msg.candidate && typeof msg.candidate === 'object') {
          const cand = msg.candidate as Record<string, unknown>;
          const kind = String(cand.kind ?? '');
          if (kind === 'clipboard_set' && typeof cand.text === 'string') {
            this.cb.onClipboardFromHost?.(cand.text);
          } else if (kind === 'pair_ok') {
            this.cb.onPairResult?.(true);
          } else if (kind === 'pair_err') {
            this.cb.onPairResult?.(false, String(cand.error ?? '自动配对失败'));
          } else if (kind === 'privacy_ok') {
            this.cb.onPrivacyApplied?.();
          } else if (kind === 'dir_check_res') {
            const reqId = String(cand.reqId ?? '');
            const fn = this.dirResolvers.get(reqId);
            if (fn) {
              this.dirResolvers.delete(reqId);
              fn({ exists: Boolean(cand.exists), path: String(cand.path ?? '') });
            }
          } else if (
            kind === 'dl_file_start' ||
            kind === 'dl_file_chunk' ||
            kind === 'dl_file_end' ||
            kind === 'dl_all_done' ||
            kind === 'download_err'
          ) {
            this.cb.onDownloadEvent?.({
              kind,
              name: typeof cand.name === 'string' ? cand.name : undefined,
              size: typeof cand.size === 'number' ? cand.size : undefined,
              index: typeof cand.index === 'number' ? cand.index : undefined,
              total: typeof cand.total === 'number' ? cand.total : undefined,
              data: typeof cand.data === 'string' ? cand.data : undefined,
              error: typeof cand.error === 'string' ? cand.error : undefined,
            });
          } else if (kind === 'file_ok') {
            const tid = String(cand.transferId ?? '');
            const path = String(cand.path ?? '');
            const fn = this.fileResolvers.get(tid);
            if (fn) {
              this.fileResolvers.delete(tid);
              fn({ ok: true, detail: path });
            }
            this.cb.onFileResult?.(tid, true, path);
          } else if (kind === 'file_err') {
            const tid = String(cand.transferId ?? '');
            const err = String(cand.error ?? '文件保存失败');
            const fn = this.fileResolvers.get(tid);
            if (fn) {
              this.fileResolvers.delete(tid);
              fn({ ok: false, detail: err });
            }
            this.cb.onFileResult?.(tid, false, err);
          }
        }
      });

      streamPresenceHub.sendRaw({
        type: 'offer',
        sessionId: this.sessionId,
        deviceId: this.deviceId,
        accessCode: this.accessCode ?? '',
        sdp: 'issh-control-v2',
      });
    });
  }

  sendPairPin(pin: string, clientName: string) {
    if (this.closed) return;
    streamPresenceHub.sendRaw({
      type: 'ice',
      sessionId: this.sessionId,
      candidate: { kind: 'pair_pin', pin, clientName },
    });
  }

  sendDisplayPrivacy(hidePhysical: boolean, targetFps: number) {
    if (this.closed) return;
    streamPresenceHub.sendRaw({
      type: 'ice',
      sessionId: this.sessionId,
      candidate: { kind: 'set_display_privacy', hidePhysical, targetFps },
    });
  }

  sendEnforcePrivacyDisplay() {
    if (this.closed) return;
    streamPresenceHub.sendRaw({
      type: 'ice',
      sessionId: this.sessionId,
      candidate: { kind: 'enforce_privacy_display' },
    });
  }

  sendClipboard(text: string) {
    if (this.closed) return;
    streamPresenceHub.sendRaw({
      type: 'ice',
      sessionId: this.sessionId,
      candidate: { kind: 'clipboard_set', text },
    });
  }

  checkRemoteDir(path: string): Promise<{ exists: boolean; path: string }> {
    if (this.closed) return Promise.resolve({ exists: false, path });
    const reqId = `dir-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        this.dirResolvers.delete(reqId);
        resolve({ exists: true, path });
      }, 4000);
      this.dirResolvers.set(reqId, (res) => {
        window.clearTimeout(timer);
        resolve(res);
      });
      streamPresenceHub.sendRaw({
        type: 'ice',
        sessionId: this.sessionId,
        candidate: { kind: 'check_dir', reqId, path },
      });
    });
  }

  requestDownloadSelected() {
    if (this.closed) return;
    streamPresenceHub.sendRaw({
      type: 'ice',
      sessionId: this.sessionId,
      candidate: { kind: 'download_selected' },
    });
  }

  async uploadRawBase64(
    relativePath: string,
    fullBase64: string,
    onProgress?: (pct: number) => void,
    destDir?: string,
  ): Promise<{ transferId: string }> {
    if (this.closed) throw new Error('控制通道已断开');
    const binaryStr = atob(fullBase64);
    const bytes = new Uint8Array(binaryStr.length);
    for (let i = 0; i < binaryStr.length; i++) bytes[i] = binaryStr.charCodeAt(i);
    return this.uploadUint8Array(relativePath, bytes, onProgress, destDir);
  }

  async uploadUint8Array(
    relativePath: string,
    buf: Uint8Array,
    onProgress?: (pct: number) => void,
    destDir?: string,
  ): Promise<{ transferId: string }> {
    if (this.closed) throw new Error('控制通道已断开');
    if (buf.length > 50 * 1024 * 1024) {
      throw new Error('单次文件传输上限为 50MB');
    }
    const transferId = `ft-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    streamPresenceHub.sendRaw({
      type: 'ice',
      sessionId: this.sessionId,
      candidate: {
        kind: 'file_start',
        transferId,
        name: relativePath,
        destDir: destDir?.trim() || '',
      },
    });

    const chunkSize = 16 * 1024;
    for (let offset = 0; offset < buf.length; offset += chunkSize) {
      if (this.closed) throw new Error('传输已中断');
      const slice = buf.subarray(offset, Math.min(offset + chunkSize, buf.length));
      let binary = '';
      for (let i = 0; i < slice.length; i++) binary += String.fromCharCode(slice[i]);
      const b64 = btoa(binary);
      streamPresenceHub.sendRaw({
        type: 'ice',
        sessionId: this.sessionId,
        candidate: { kind: 'file_chunk', transferId, data: b64 },
      });
      onProgress?.(
        Math.min(96, Math.round(((offset + slice.length) / Math.max(1, buf.length)) * 96)),
      );
      await new Promise((r) => setTimeout(r, 8));
    }

    const ackPromise = new Promise<{ ok: boolean; detail: string }>((resolve) => {
      const timer = window.setTimeout(() => {
        this.fileResolvers.delete(transferId);
        resolve({ ok: false, detail: '远程写入确认超时' });
      }, 15000);
      this.fileResolvers.set(transferId, (res) => {
        window.clearTimeout(timer);
        resolve(res);
      });
    });

    streamPresenceHub.sendRaw({
      type: 'ice',
      sessionId: this.sessionId,
      candidate: { kind: 'file_end', transferId },
    });

    const ack = await ackPromise;
    if (!ack.ok) {
      throw new Error(ack.detail || '远程保存失败');
    }
    onProgress?.(100);
    return { transferId };
  }

  async uploadFile(
    file: File,
    onProgress?: (pct: number) => void,
    destDir?: string,
    relativePath?: string,
  ): Promise<{ transferId: string }> {
    const buf = new Uint8Array(await file.arrayBuffer());
    return this.uploadUint8Array(relativePath || file.name, buf, onProgress, destDir);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    streamPresenceHub.sendRaw({ type: 'bye', sessionId: this.sessionId });
    this.unregister?.();
    this.unregister = null;
  }
}
