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

export interface StreamHostMeta {
  monitorCount: number;
  width: number;
  height: number;
  refreshRate: number;
}

export interface StreamHostDiag {
  captureMode: string;
  width: number;
  height: number;
  framesSent: number;
  error?: string | null;
}

export interface StreamStats {
  fps: number;
  rttMs: number;
  bitrateMbps: number;
  routeType: 'lan' | 'p2p' | 'relay' | 'unknown';
  width: number;
  height: number;
}

const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  {
    urls: [
      'stun:stun.miwifi.com:3478',
      'stun:stun.qq.com:3478',
      'stun:stun.cloudflare.com:3478',
      'stun:stun.l.google.com:19302',
    ],
  },
];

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
  return { enabled: false };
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

export async function fetchStreamIceServers(): Promise<RTCIceServer[]> {
  try {
    const res = await streamApiFetch<{ iceServers: RTCIceServer[] }>('/api/stream/ice-servers');
    if (Array.isArray(res.iceServers) && res.iceServers.length > 0) {
      return res.iceServers;
    }
  } catch {
    // fallback to built-in public STUN
  }
  return DEFAULT_ICE_SERVERS;
}

/**
 * Triggers Wake-on-LAN for an offline stream device:
 * 1. Asks ISSH cloud to relay WOL Magic Packet via any online sibling host on the target's LAN.
 * 2. Also broadcasts a local LAN UDP Magic Packet from this PC/Android device directly.
 */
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
      // ignore if local LAN broadcast unavailable
    }
  }
  return {
    macAddress: res.macAddress ?? '',
    relayedTo: res.relayedTo ?? 0,
    localSent,
  };
}

// ── Tauri Host Mode Commands (Windows controlled host, safe stub on Android/macOS/Linux) ──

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
  const iceServers = await fetchStreamIceServers();
  return invoke<StreamHostInfo>('stream_host_start', {
    req: {
      serverUrl: getCloudServerUrl(),
      token,
      name: opts?.name?.trim() || null,
      accessCode: opts?.accessCode?.trim() || null,
      iceServers: iceServers.map((s) => ({
        urls: Array.isArray(s.urls) ? s.urls : [s.urls],
        username: s.username ?? null,
        credential: typeof s.credential === 'string' ? s.credential : null,
      })),
    },
  });
}

export async function stopStreamHost(): Promise<StreamHostInfo> {
  if (!isTauriRuntime()) {
    throw new Error('仅桌面端支持');
  }
  return invoke<StreamHostInfo>('stream_host_stop');
}

export async function listenStreamHostStatus(
  handler: (info: StreamHostInfo) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return () => {};
  return listen<StreamHostInfo>('stream-host-status', (ev) => handler(ev.payload));
}

export interface StreamSystemInfraStatus {
  supported: boolean;
  serviceInstalled: boolean;
  serviceRunning: boolean;
  vddInstalled: boolean;
  vddName: string;
  hasServiceConfig: boolean;
}

export async function getStreamSystemInfra(): Promise<StreamSystemInfraStatus> {
  if (!isTauriRuntime()) {
    return {
      supported: false,
      serviceInstalled: false,
      serviceRunning: false,
      vddInstalled: false,
      vddName: '',
      hasServiceConfig: false,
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

export async function installStreamVdd(): Promise<StreamSystemInfraStatus> {
  return invoke<StreamSystemInfraStatus>('stream_install_vdd');
}

// ── Singleton Presence & Signaling WebSocket Hub (PC & Android) ──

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
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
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
    throw new Error('连接串流信令服务器超时，请检查网络或云端服务状态');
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
      if (this.ws === ws) this.ws = null;
      if (this.active) {
        this.reconnectTimer = window.setTimeout(() => this.connect(), 4000);
      }
    };
  }
}

export const streamPresenceHub = new StreamPresenceHub();

// ── WebRTC P2P Viewer Session (shared by PC Desktop & Android WebView) ──

export interface StreamSessionCallbacks {
  onStream: (stream: MediaStream) => void;
  onStateChange: (state: 'connecting' | 'connected' | 'disconnected' | 'error', error?: string) => void;
  onStats: (stats: StreamStats) => void;
  onAudioChunk?: (chunk: ArrayBuffer) => void;
  onHostMeta?: (meta: StreamHostMeta) => void;
  onHostDiag?: (diag: StreamHostDiag) => void;
  onClipboardUpdate?: (text: string) => void;
}

export class StreamViewerSession {
  private readonly sessionId: string;
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private audioDc: RTCDataChannel | null = null;
  private unregisterSignal: (() => void) | null = null;
  private statsTimer: number | null = null;
  private connectTimer: number | null = null;
  private remoteDescSet = false;
  private pendingRemoteCandidates: RTCIceCandidateInit[] = [];
  private lastBytes = 0;
  private lastStatsTs = 0;
  private closed = false;

  constructor(
    private readonly opts: {
      deviceId: string;
      accessCode?: string;
      targetFps: number;
      maxBitrateMbps: number;
      codec: string;
    },
    private readonly cb: StreamSessionCallbacks,
  ) {
    this.sessionId =
      typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `s-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  async connect(): Promise<void> {
    this.cb.onStateChange('connecting');
    await streamPresenceHub.ensureOpen();
    const iceServers = await fetchStreamIceServers();

    const pc = new RTCPeerConnection({
      iceServers,
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require',
    });
    this.pc = pc;

    const videoTransceiver = pc.addTransceiver('video', { direction: 'recvonly' });
    if (typeof videoTransceiver.setCodecPreferences === 'function' && typeof RTCRtpReceiver !== 'undefined') {
      const caps = RTCRtpReceiver.getCapabilities?.('video')?.codecs ?? [];
      if (caps.length > 0) {
        const h264 = caps.filter((c) => c.mimeType.toLowerCase() === 'video/h264');
        const others = caps.filter((c) => c.mimeType.toLowerCase() !== 'video/h264');
        if (h264.length > 0) {
          try {
            videoTransceiver.setCodecPreferences([...h264, ...others]);
          } catch {
            // ignore if browser rejects subset
          }
        }
      }
    }

    const dc = pc.createDataChannel('control', {
      ordered: false,
      maxRetransmits: 0,
    });
    dc.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return;
      try {
        const msg = JSON.parse(ev.data) as Record<string, unknown>;
        if (msg.type === 'host_meta') {
          this.cb.onHostMeta?.({
            monitorCount: Number(msg.monitorCount ?? 1),
            width: Number(msg.width ?? 1920),
            height: Number(msg.height ?? 1080),
            refreshRate: Number(msg.refreshRate ?? 60),
          });
        } else if (msg.type === 'host_diag') {
          this.cb.onHostDiag?.({
            captureMode: String(msg.captureMode ?? ''),
            width: Number(msg.width ?? 0),
            height: Number(msg.height ?? 0),
            framesSent: Number(msg.framesSent ?? 0),
            error: typeof msg.error === 'string' ? msg.error : null,
          });
        } else if (msg.type === 'clipboard_update' && typeof msg.text === 'string') {
          this.cb.onClipboardUpdate?.(msg.text);
        }
      } catch {
        // ignore malformed control message
      }
    };
    this.dc = dc;

    const audioDc = pc.createDataChannel('audio', {
      ordered: false,
      maxRetransmits: 0,
    });
    audioDc.binaryType = 'arraybuffer';
    audioDc.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer) {
        this.cb.onAudioChunk?.(ev.data);
      }
    };
    this.audioDc = audioDc;

    pc.ontrack = (ev) => {
      // Minimize Chromium WebRTC jitter buffer (default ~100ms -> ~5-15ms for interactive remote desktop)
      const receiver = ev.receiver as RTCRtpReceiver & {
        playoutDelayHint?: number;
        jitterBufferTarget?: number;
      };
      try {
        if ('playoutDelayHint' in receiver) receiver.playoutDelayHint = 0;
        if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = 0;
      } catch {
        // ignore if unsupported
      }
      const stream = ev.streams[0] ?? new MediaStream([ev.track]);
      this.cb.onStream(stream);
    };

    pc.onicecandidate = (ev) => {
      if (ev.candidate) {
        streamPresenceHub.sendRaw({
          type: 'ice',
          sessionId: this.sessionId,
          deviceId: this.opts.deviceId,
          candidate: ev.candidate.toJSON(),
        });
      }
    };

    pc.onconnectionstatechange = () => {
      if (this.closed) return;
      const st = pc.connectionState;
      if (st === 'connected') {
        if (this.connectTimer !== null) {
          window.clearTimeout(this.connectTimer);
          this.connectTimer = null;
        }
        this.cb.onStateChange('connected');
        this.startStatsLoop();
      } else if (st === 'failed') {
        this.cb.onStateChange(
          'error',
          'P2P 连接建立失败（ICE 无法联通）。请检查被控端防火墙是否允许 ISSH，或配置 TURN 中继。',
        );
      } else if (st === 'disconnected' || st === 'closed') {
        this.cb.onStateChange('disconnected');
      }
    };

    // Watchdog: surface a readable error instead of hanging on "connecting" forever
    this.connectTimer = window.setTimeout(() => {
      if (this.closed || pc.connectionState === 'connected') return;
      this.cb.onStateChange(
        'error',
        `连接超时（ICE: ${pc.iceConnectionState}，信令: ${pc.signalingState}）。被控端可能未响应或网络无法打洞。`,
      );
    }, 20000);

    this.unregisterSignal = streamPresenceHub.registerSession(this.sessionId, async (msg) => {
      if (this.closed || !this.pc) return;
      const type = String(msg.type ?? '');
      if (type === 'answer' && typeof msg.sdp === 'string') {
        try {
          await this.pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
          this.remoteDescSet = true;
          // Flush candidates that raced ahead of the answer (host sends ICE right after setLocalDescription)
          const queued = this.pendingRemoteCandidates.splice(0);
          for (const c of queued) {
            try {
              await this.pc.addIceCandidate(c);
            } catch {
              // ignore invalid candidate
            }
          }
        } catch (err) {
          this.cb.onStateChange('error', `SDP 协商失败: ${String(err)}`);
        }
      } else if (type === 'ice' && msg.candidate) {
        const cand = msg.candidate as RTCIceCandidateInit;
        if (!this.remoteDescSet) {
          this.pendingRemoteCandidates.push(cand);
        } else {
          try {
            await this.pc.addIceCandidate(cand);
          } catch {
            // ignore late/invalid candidates
          }
        }
      } else if (type === 'error') {
        this.cb.onStateChange('error', String(msg.message ?? '连接被拒绝'));
        this.close(false);
      } else if (type === 'bye') {
        this.cb.onStateChange('disconnected');
        this.close(false);
      }
    });

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);

    streamPresenceHub.sendRaw({
      type: 'offer',
      sessionId: this.sessionId,
      deviceId: this.opts.deviceId,
      accessCode: this.opts.accessCode ?? '',
      sdp: offer.sdp ?? '',
      targetFps: this.opts.targetFps,
      maxBitrateMbps: this.opts.maxBitrateMbps,
      codec: this.opts.codec,
    });
  }

  private startStatsLoop() {
    if (this.statsTimer !== null) window.clearInterval(this.statsTimer);
    this.statsTimer = window.setInterval(async () => {
      if (!this.pc || this.closed) return;
      try {
        const stats = await this.pc.getStats();
        let fps = 0;
        let rttMs = 0;
        let bytesReceived = 0;
        let width = 0;
        let height = 0;
        let selectedPairId = '';
        const localCandidates = new Map<string, string>();
        const remoteCandidates = new Map<string, string>();

        stats.forEach((report) => {
          if (report.type === 'inbound-rtp' && report.kind === 'video') {
            fps = Math.round(Number(report.framesPerSecond ?? 0));
            bytesReceived = Number(report.bytesReceived ?? 0);
            width = Number(report.frameWidth ?? 0);
            height = Number(report.frameHeight ?? 0);
          } else if (report.type === 'candidate-pair' && report.state === 'succeeded') {
            if (report.nominated || !selectedPairId) {
              selectedPairId = report.id;
              if (typeof report.currentRoundTripTime === 'number') {
                rttMs = Math.round(report.currentRoundTripTime * 1000);
              }
            }
          } else if (report.type === 'local-candidate') {
            localCandidates.set(report.id, String(report.candidateType ?? ''));
          } else if (report.type === 'remote-candidate') {
            remoteCandidates.set(report.id, String(report.candidateType ?? ''));
          }
        });

        let routeType: StreamStats['routeType'] = 'unknown';
        if (selectedPairId) {
          const pair = stats.get(selectedPairId) as
            | { localCandidateId?: string; remoteCandidateId?: string }
            | undefined;
          const lt = pair?.localCandidateId ? localCandidates.get(pair.localCandidateId) : '';
          const rt = pair?.remoteCandidateId ? remoteCandidates.get(pair.remoteCandidateId) : '';
          if (lt === 'relay' || rt === 'relay') routeType = 'relay';
          else if (lt === 'host' && rt === 'host') routeType = 'lan';
          else if (lt || rt) routeType = 'p2p';
        }

        const now = performance.now();
        let bitrateMbps = 0;
        if (this.lastStatsTs > 0 && bytesReceived >= this.lastBytes) {
          const dtSec = (now - this.lastStatsTs) / 1000;
          if (dtSec > 0) {
            bitrateMbps = Number((((bytesReceived - this.lastBytes) * 8) / dtSec / 1_000_000).toFixed(1));
          }
        }
        this.lastBytes = bytesReceived;
        this.lastStatsTs = now;

        this.cb.onStats({ fps, rttMs, bitrateMbps, routeType, width, height });
      } catch {
        // ignore stats errors
      }
    }, 1000);
  }

  private sendControl(payload: Record<string, unknown>) {
    if (this.dc?.readyState === 'open') {
      try {
        this.dc.send(JSON.stringify(payload));
      } catch {
        // ignore
      }
    }
  }

  sendMouseMove(x: number, y: number) {
    this.sendControl({ type: 'mouse_move', x, y });
  }

  sendMouseButton(button: number, pressed: boolean, x?: number, y?: number) {
    this.sendControl({ type: 'mouse_button', button, pressed, x, y });
  }

  sendMouseWheel(dx: number, dy: number) {
    this.sendControl({ type: 'mouse_wheel', dx, dy });
  }

  sendKey(code: string, pressed: boolean) {
    this.sendControl({ type: 'key', code, pressed });
  }

  sendUnicode(text: string) {
    this.sendControl({ type: 'unicode', text });
  }

  sendCombo(name: string) {
    this.sendControl({ type: 'combo', name });
  }

  setQuality(fps?: number, bitrateMbps?: number) {
    this.sendControl({ type: 'set_quality', fps, bitrate_mbps: bitrateMbps });
  }

  requestKeyframe() {
    this.sendControl({ type: 'request_keyframe' });
  }

  switchMonitor(index: number) {
    this.sendControl({ type: 'switch_monitor', index });
  }

  setResolution(width: number, height: number, refreshRate?: number) {
    this.sendControl({
      type: 'set_resolution',
      width,
      height,
      refresh_rate: refreshRate ?? null,
    });
  }

  setAudioEnabled(enabled: boolean) {
    this.sendControl({ type: 'set_audio', enabled });
  }

  sendClipboard(text: string) {
    this.sendControl({ type: 'clipboard_set', text });
  }

  close(notifyPeer = true) {
    if (this.closed) return;
    this.closed = true;
    if (this.connectTimer !== null) {
      window.clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    if (this.statsTimer !== null) {
      window.clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    if (notifyPeer) {
      streamPresenceHub.sendRaw({ type: 'bye', sessionId: this.sessionId });
    }
    if (this.unregisterSignal) {
      this.unregisterSignal();
      this.unregisterSignal = null;
    }
    try {
      this.dc?.close();
    } catch {
      // ignore
    }
    try {
      this.audioDc?.close();
    } catch {
      // ignore
    }
    try {
      this.pc?.close();
    } catch {
      // ignore
    }
    this.dc = null;
    this.audioDc = null;
    this.pc = null;
  }
}
