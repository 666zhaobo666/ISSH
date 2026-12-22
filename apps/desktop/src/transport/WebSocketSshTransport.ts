import type {
  ConnectionStatus,
  ExecResult,
  HostConfig,
  ISshTransport,
  PtySize,
  SftpEntry,
  SftpReadResult,
  SystemMetrics,
  Unsubscribe,
} from '@issh/core';
import { getCloudServerUrl, getCloudToken } from '../cloud/cloudClient';
import {
  getWebKnownHost,
  trustWebKnownHost,
} from '../utils/webKnownHosts';
import {
  closeWebSerialSession,
  openWebSerialSession,
  writeWebSerialSession,
} from './webSerial';

interface WsResponseMsg {
  type: 'response' | 'pty_data' | 'status' | 'auth_prompt' | 'host_key_verify';
  reqId?: string;
  sessionId?: string;
  ok?: boolean;
  data?: unknown;
  error?: string;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

// Parse OSC 7 or standard shell prompt (user@host:/path#) for path-following FileManager
const OSC7_RE = /\x1b\]7;file:\/\/[^/]*([^\x07\x1b]+)(?:\x07|\x1b\\)/g;
const ANSI_RE = /\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const PROMPT_PATH_RE = /[^@\s]+@[^:\s]+:((?:~|\/)[^\r\n$#%>]*)[$#%>]\s*$/;

export class WebSocketSshTransport implements ISshTransport {
  private ws: WebSocket | null = null;
  private connectPromise: Promise<WebSocket> | null = null;
  private pending = new Map<
    string,
    { resolve: (data: unknown) => void; reject: (err: Error) => void }
  >();
  private ptyListeners = new Map<string, Set<(chunk: Uint8Array) => void>>();
  private pendingPtyBuffers = new Map<string, Uint8Array[]>();
  private statusListeners = new Map<
    string,
    Set<(status: ConnectionStatus, error?: string) => void>
  >();
  private cwdListeners = new Map<string, Set<(cwd: string) => void>>();
  private activeSessions = new Set<string>();
  private lastCwd = new Map<string, string>();
  private decoder = new TextDecoder();

  private sendRawRpc<T>(
    ws: WebSocket,
    action: string,
    payload?: Record<string, unknown>,
    sessionId?: string
  ): Promise<T> {
    const reqId = crypto.randomUUID();
    return new Promise<T>((resolve, reject) => {
      this.pending.set(reqId, {
        resolve: (d) => resolve(d as T),
        reject,
      });
      ws.send(JSON.stringify({ reqId, action, sessionId, payload }));
    });
  }

  private async reattachSessions(ws: WebSocket): Promise<void> {
    if (this.activeSessions.size === 0) return;
    const ids = Array.from(this.activeSessions);
    await Promise.all(
      ids.map(async (sid) => {
        try {
          await this.sendRawRpc(ws, 'attach', undefined, sid);
        } catch {
          // Server-side session expired or was closed; mark disconnected so UI/foreground can reconnect
          this.activeSessions.delete(sid);
          const set = this.statusListeners.get(sid);
          if (set) {
            for (const h of set) {
              try {
                h('disconnected', '会话已过期');
              } catch {
                // ignore
              }
            }
          }
        }
      })
    );
  }

  /** Re-establish WebSocket after returning from background and seamlessly re-attach live server sessions. */
  async resumeSessions(): Promise<void> {
    if (this.activeSessions.size === 0) return;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    try {
      await this.ensureSocket();
    } catch {
      // Network might still be waking up; caller's liveness check will handle fallback
    }
  }

  private wsReplyListenerBound = false;

  private ensureWsAuthReplyListener() {
    if (this.wsReplyListenerBound || typeof window === 'undefined') return;
    this.wsReplyListenerBound = true;
    window.addEventListener('issh-ws-auth-prompt-reply', (ev: Event) => {
      const detail = (ev as CustomEvent<{ requestId: string; answers: string[] | null }>).detail;
      if (!detail || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      void this.sendRawRpc(this.ws, 'auth_prompt_response', {
        requestId: detail.requestId,
        answers: detail.answers,
      }).catch(() => {});
    });
    window.addEventListener('issh-ws-host-key-reply', (ev: Event) => {
      const detail = (
        ev as CustomEvent<{
          requestId: string;
          decision: 'reject' | 'once' | 'save';
          hostKey: string;
          keyType: string;
          fingerprint: string;
        }>
      ).detail;
      if (!detail || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      if (detail.decision === 'save') {
        trustWebKnownHost({
          hostKey: detail.hostKey,
          keyType: detail.keyType,
          fingerprint: detail.fingerprint,
        });
      }
      void this.sendRawRpc(this.ws, 'host_key_response', {
        requestId: detail.requestId,
        trusted: detail.decision !== 'reject',
      }).catch(() => {});
    });
  }

  private ensureSocket(): Promise<WebSocket> {
    this.ensureWsAuthReplyListener();
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return Promise.resolve(this.ws);
    }
    if (this.connectPromise) return this.connectPromise;

    this.connectPromise = new Promise<WebSocket>((resolve, reject) => {
      const base = getCloudServerUrl();
      const wsBase = base.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:');
      const token = encodeURIComponent(getCloudToken());
      const url = `${wsBase}/api/v1/apps/issh/ext/ws/ssh?token=${token}`;
      const ws = new WebSocket(url);

      ws.onopen = () => {
        this.ws = ws;
        this.connectPromise = null;
        void this.reattachSessions(ws).finally(() => resolve(ws));
      };
      ws.onerror = () => {
        this.connectPromise = null;
        reject(new Error('无法连接到 WebSocket SSH 网关'));
      };
      ws.onclose = () => {
        this.ws = null;
        this.connectPromise = null;
        for (const [, p] of this.pending) {
          p.reject(new Error('WebSocket 连接已断开'));
        }
        this.pending.clear();
        // Do NOT mark activeSessions as disconnected on transient WS close (e.g. mobile browser backgrounded):
        // the server keeps the SSH sessions alive and buffers PTY output so reattachSessions() resumes seamlessly!
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as WsResponseMsg;
          if (msg.type === 'auth_prompt' && msg.data && typeof window !== 'undefined') {
            window.dispatchEvent(
              new CustomEvent('issh-ws-auth-prompt', { detail: msg.data })
            );
            return;
          }
          if (msg.type === 'host_key_verify' && msg.data && typeof window !== 'undefined') {
            const payload = msg.data as {
              requestId: string;
              host: string;
              port: number;
              keyType: string;
              fingerprint: string;
            };
            const hostKey = `${payload.host}:${payload.port}`;
            const existing = getWebKnownHost(hostKey);
            if (existing && existing.fingerprint === payload.fingerprint) {
              void this.sendRawRpc(ws, 'host_key_response', {
                requestId: payload.requestId,
                trusted: true,
              }).catch(() => {});
              return;
            }
            window.dispatchEvent(
              new CustomEvent('issh-ws-host-key-verify', {
                detail: {
                  requestId: payload.requestId,
                  host: payload.host,
                  port: payload.port,
                  keyType: payload.keyType,
                  fingerprint: payload.fingerprint,
                  changed: Boolean(existing),
                  previousFingerprint: existing?.fingerprint ?? null,
                },
              })
            );
            return;
          }
        if (msg.type === 'response' && msg.reqId) {
            const p = this.pending.get(msg.reqId);
            if (p) {
              this.pending.delete(msg.reqId);
              if (msg.ok) p.resolve(msg.data);
              else p.reject(new Error(msg.error ?? '网关操作失败'));
            }
          } else if (
            msg.type === 'pty_data' &&
            msg.sessionId &&
            typeof msg.data === 'string'
          ) {
            const bytes = base64ToBytes(msg.data);
            this.sniffCwd(msg.sessionId, bytes);
            const set = this.ptyListeners.get(msg.sessionId);
            if (set && set.size > 0) {
              for (const h of set) h(bytes);
            } else {
              const buf = this.pendingPtyBuffers.get(msg.sessionId) ?? [];
              buf.push(bytes);
              this.pendingPtyBuffers.set(msg.sessionId, buf);
            }
          } else if (msg.type === 'status' && msg.sessionId) {
            const set = this.statusListeners.get(msg.sessionId);
            const st =
              (msg.data as { status?: ConnectionStatus } | undefined)?.status ??
              'disconnected';
            if (set) {
              for (const h of set) h(st);
            }
          }
        } catch {
          // ignore
        }
      };
    });

    return this.connectPromise;
  }

  private sniffCwd(sessionId: string, chunk: Uint8Array) {
    const text = this.decoder.decode(chunk, { stream: true });
    let detected: string | null = null;

    OSC7_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = OSC7_RE.exec(text)) !== null) {
      try {
        detected = decodeURIComponent(m[1]);
      } catch {
        detected = m[1];
      }
    }

    if (!detected) {
      const clean = text.replace(ANSI_RE, '');
      const lines = clean.split(/\r?\n/);
      const tail = lines[lines.length - 1] ?? '';
      const pm = PROMPT_PATH_RE.exec(tail);
      if (pm && pm[1]) {
        detected = pm[1].trim();
      }
    }

    if (detected && detected !== this.lastCwd.get(sessionId)) {
      this.lastCwd.set(sessionId, detected);
      const set = this.cwdListeners.get(sessionId);
      if (set) {
        for (const h of set) h(detected);
      }
    }
  }

  private async rpc<T>(
    action: string,
    payload?: Record<string, unknown>,
    sessionId?: string
  ): Promise<T> {
    const ws = await this.ensureSocket();
    const reqId = crypto.randomUUID();
    return new Promise<T>((resolve, reject) => {
      this.pending.set(reqId, {
        resolve: (d) => resolve(d as T),
        reject,
      });
      ws.send(JSON.stringify({ reqId, action, sessionId, payload }));
    });
  }

  async connect(config: HostConfig, initialSize: PtySize): Promise<string> {
    if (config.protocol === 'serial') {
      return await openWebSerialSession(
        config.serial ?? { portName: config.host, baudRate: 115200 },
        (sid, chunk) => {
          const handlers = this.ptyListeners.get(sid);
          if (handlers && handlers.size > 0) {
            for (const h of handlers) h(chunk);
          } else {
            const buf = this.pendingPtyBuffers.get(sid) ?? [];
            buf.push(chunk);
            this.pendingPtyBuffers.set(sid, buf);
          }
        },
        (sid, status, error) => {
          const handlers = this.statusListeners.get(sid);
          if (handlers) {
            for (const h of handlers) h(status, error);
          }
        }
      );
    }

    const res = await this.rpc<{ sessionId: string }>('connect', {
      host: config.host,
      port: config.port,
      username: config.username,
      auth: config.auth,
      cols: initialSize.cols,
      rows: initialSize.rows,
      knownHostsVerify: true,
    });
    this.activeSessions.add(res.sessionId);
    return res.sessionId;
  }

  async disconnect(sessionId: string): Promise<void> {
    if (sessionId.startsWith('webserial-')) {
      await closeWebSerialSession(sessionId);
    } else {
      this.activeSessions.delete(sessionId);
      await this.rpc('disconnect', undefined, sessionId).catch(() => {});
    }
    this.ptyListeners.delete(sessionId);
    this.pendingPtyBuffers.delete(sessionId);
    this.statusListeners.delete(sessionId);
    this.cwdListeners.delete(sessionId);
    this.lastCwd.delete(sessionId);
  }

  async writePty(sessionId: string, data: string | Uint8Array): Promise<void> {
    const bytes =
      typeof data === 'string' ? new TextEncoder().encode(data) : data;
    if (sessionId.startsWith('webserial-')) {
      await writeWebSerialSession(sessionId, bytes);
      return;
    }
    await this.rpc('write_pty', { dataB64: bytesToBase64(bytes) }, sessionId);
  }

  async resizePty(sessionId: string, size: PtySize): Promise<void> {
    if (sessionId.startsWith('webserial-')) return;
    await this.rpc(
      'resize_pty',
      { cols: size.cols, rows: size.rows },
      sessionId
    );
  }

  onPtyData(
    sessionId: string,
    handler: (chunk: Uint8Array) => void
  ): Unsubscribe {
    let set = this.ptyListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.ptyListeners.set(sessionId, set);
    }
    set.add(handler);
    const pending = this.pendingPtyBuffers.get(sessionId);
    if (pending && pending.length > 0) {
      this.pendingPtyBuffers.delete(sessionId);
      for (const chunk of pending) handler(chunk);
    }
    return () => {
      set?.delete(handler);
    };
  }

  onStatusChange(
    sessionId: string,
    handler: (status: ConnectionStatus, error?: string) => void
  ): Unsubscribe {
    let set = this.statusListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.statusListeners.set(sessionId, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }

  onCwdChange(sessionId: string, handler: (cwd: string) => void): Unsubscribe {
    let set = this.cwdListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.cwdListeners.set(sessionId, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }

  async exec(sessionId: string, command: string): Promise<ExecResult> {
    return this.rpc<ExecResult>('exec', { command }, sessionId);
  }

  async fetchMetrics(sessionId: string): Promise<SystemMetrics> {
    return this.rpc<SystemMetrics>('fetch_metrics', undefined, sessionId);
  }

  async sftpRealpath(sessionId: string, path = '~'): Promise<string> {
    const res = await this.rpc<{ path: string }>(
      'sftp_realpath',
      { path },
      sessionId
    );
    return res.path;
  }

  async sftpList(sessionId: string, remotePath: string): Promise<SftpEntry[]> {
    return this.rpc<SftpEntry[]>('sftp_list', { path: remotePath }, sessionId);
  }

  async sftpRead(sessionId: string, remotePath: string): Promise<SftpReadResult> {
    const res = await this.rpc<{
      path: string;
      text: string;
      bytesB64: string;
      permissions: number;
      encoding: 'utf-8' | 'binary';
    }>('sftp_read', { path: remotePath }, sessionId);
    return {
      path: res.path,
      text: res.text,
      bytes: base64ToBytes(res.bytesB64),
      permissions: res.permissions,
      encoding: res.encoding,
    };
  }

  async sftpDownload(sessionId: string, remotePath: string, fileName: string): Promise<string> {
    const res = await this.sftpRead(sessionId, remotePath);
    const copy = new Uint8Array(res.bytes.length);
    copy.set(res.bytes);
    const blob = new Blob([copy], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    return fileName;
  }

  async sftpWrite(
    sessionId: string,
    remotePath: string,
    content: Uint8Array | string,
    options?: { permissions?: number }
  ): Promise<void> {
    const bytes =
      typeof content === 'string'
        ? new TextEncoder().encode(content)
        : content;
    await this.rpc(
      'sftp_write',
      {
        path: remotePath,
        bytesB64: bytesToBase64(bytes),
        permissions: options?.permissions ?? null,
      },
      sessionId
    );
  }

  async sftpMkdir(sessionId: string, remotePath: string): Promise<void> {
    await this.rpc('sftp_mkdir', { path: remotePath }, sessionId);
  }

  async sftpRemove(
    sessionId: string,
    remotePath: string,
    recursive?: boolean
  ): Promise<void> {
    await this.rpc(
      'sftp_remove',
      { path: remotePath, isDir: Boolean(recursive) },
      sessionId
    );
  }

  async sftpRename(
    sessionId: string,
    oldPath: string,
    newPath: string
  ): Promise<void> {
    await this.rpc('sftp_rename', { oldPath, newPath }, sessionId);
  }

  async sftpUploadLocalFile(): Promise<void> {
    throw new Error('Web 端请直接拖拽文件或点击上传按钮');
  }

  async sftpOpenExternalEditor(): Promise<string> {
    throw new Error('Web 端请使用内置 CodeMirror 6 实时编辑器');
  }

  dispose() {
    this.ws?.close();
    this.ws = null;
  }
}

export const webSocketTransport = new WebSocketSshTransport();
