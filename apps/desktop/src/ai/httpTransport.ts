/**
 * Generic background-safe streaming HTTP line transport.
 *
 * - On Android Tauri (where Chromium WebView suspends `fetch()` when backgrounded),
 *   transparently routes through `window.ISSHAndroidHttp` native Kotlin threads.
 * - On Desktop Tauri (Windows/macOS/Linux) and Web, uses standard `fetch()`.
 *
 * Intentionally provider-agnostic so future AI Agent runtimes, MCP SSE transports,
 * and GitHub/custom plugins can reuse the exact same background-safe primitive.
 */

interface AndroidHttpEvent {
  reqId: string;
  type: 'open' | 'line' | 'done' | 'error' | 'abort';
  data?: string;
  status?: number;
}

interface AndroidHttpBridgeApi {
  startStream: (
    reqId: string,
    method: string,
    url: string,
    headersJson: string,
    body: string
  ) => void;
  abortStream: (reqId: string) => void;
}

interface PendingNativeStream {
  onLine: (line: string) => void;
  resolve: () => void;
  reject: (err: Error) => void;
}

const nativeStreams = new Map<string, PendingNativeStream>();
let nativeListenerBound = false;

function getAndroidHttpBridge(): AndroidHttpBridgeApi | null {
  if (typeof window === 'undefined') return null;
  const win = window as Window & { ISSHAndroidHttp?: AndroidHttpBridgeApi };
  return win.ISSHAndroidHttp ?? null;
}

function ensureAndroidHttpListener() {
  if (nativeListenerBound || typeof window === 'undefined') return;
  nativeListenerBound = true;
  const win = window as Window & {
    __isshOnAndroidHttpEvent?: (ev: AndroidHttpEvent) => void;
  };
  win.__isshOnAndroidHttpEvent = (ev: AndroidHttpEvent) => {
    const entry = nativeStreams.get(ev.reqId);
    if (!entry) return;
    if (ev.type === 'line') {
      try {
        entry.onLine(ev.data ?? '');
      } catch {
        // ignore consumer line-parse errors
      }
      return;
    }
    if (ev.type === 'done') {
      nativeStreams.delete(ev.reqId);
      entry.resolve();
      return;
    }
    if (ev.type === 'abort') {
      nativeStreams.delete(ev.reqId);
      const err = new Error('The operation was aborted.');
      err.name = 'AbortError';
      entry.reject(err);
      return;
    }
    if (ev.type === 'error') {
      nativeStreams.delete(ev.reqId);
      const status = ev.status ? ` (${ev.status})` : '';
      const detail = (ev.data ?? '').slice(0, 300);
      entry.reject(new Error(`HTTP 错误${status}: ${detail || '连接中断'}`));
    }
  };
}

export async function streamHttpLines(options: {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  onLine: (line: string) => void;
}): Promise<void> {
  const { url, method = 'POST', headers = {}, body = '', signal, onLine } = options;

  if (signal?.aborted) {
    const err = new Error('The operation was aborted.');
    err.name = 'AbortError';
    throw err;
  }

  const androidBridge = getAndroidHttpBridge();
  if (androidBridge) {
    ensureAndroidHttpListener();
    const reqId = `http_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        androidBridge.abortStream(reqId);
        if (nativeStreams.delete(reqId)) {
          const err = new Error('The operation was aborted.');
          err.name = 'AbortError';
          reject(err);
        }
      };

      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
      };

      nativeStreams.set(reqId, {
        onLine,
        resolve: () => {
          cleanup();
          resolve();
        },
        reject: (e) => {
          cleanup();
          reject(e);
        },
      });

      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        androidBridge.startStream(reqId, method, url, JSON.stringify(headers), body);
      } catch (e) {
        cleanup();
        nativeStreams.delete(reqId);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  const res = await fetch(url, {
    method,
    headers,
    body: body || undefined,
    signal,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => res.statusText);
    throw new Error(`HTTP 错误 (${res.status}): ${errText.slice(0, 300)}`);
  }

  const reader = res.body?.getReader();
  if (!reader) {
    throw new Error('响应未返回流式数据');
  }

  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const rawLine of lines) {
      onLine(rawLine);
    }
  }
  if (buffer.length > 0) {
    onLine(buffer);
  }
}
