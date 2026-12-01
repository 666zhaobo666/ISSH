import type { ConnectionStatus, SerialConfig } from '@issh/core';

interface WebSerialPortInfo {
  usbVendorId?: number;
  usbProductId?: number;
}

interface WebSerialPortLike {
  getInfo?: () => WebSerialPortInfo;
  open: (options: {
    baudRate: number;
    dataBits?: number;
    stopBits?: number;
    parity?: 'none' | 'even' | 'odd';
    flowControl?: 'none' | 'hardware';
  }) => Promise<void>;
  close: () => Promise<void>;
  readable: ReadableStream<Uint8Array> | null;
  writable: WritableStream<Uint8Array> | null;
}

interface NavigatorWithSerial extends Navigator {
  serial?: {
    getPorts: () => Promise<WebSerialPortLike[]>;
    requestPort: () => Promise<WebSerialPortLike>;
  };
}

interface ActiveWebSerialSession {
  port: WebSerialPortLike;
  reader: ReadableStreamDefaultReader<Uint8Array> | null;
  writer: WritableStreamDefaultWriter<Uint8Array> | null;
  closed: boolean;
}

const authorizedPorts = new Map<string, WebSerialPortLike>();
const activeSessions = new Map<string, ActiveWebSerialSession>();

export function hasWebSerialSupport(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    Boolean((navigator as NavigatorWithSerial).serial)
  );
}

function makePortLabel(port: WebSerialPortLike, idx: number): string {
  const info = port.getInfo?.();
  if (info?.usbVendorId && info?.usbProductId) {
    const vid = info.usbVendorId.toString(16).padStart(4, '0').toUpperCase();
    const pid = info.usbProductId.toString(16).padStart(4, '0').toUpperCase();
    return `USB Serial #${idx + 1} (${vid}:${pid})`;
  }
  return `Web Serial #${idx + 1}`;
}

export async function listWebSerialPorts(): Promise<string[]> {
  const api = (navigator as NavigatorWithSerial).serial;
  if (!api) return [];
  try {
    const ports = await api.getPorts();
    authorizedPorts.clear();
    const names: string[] = [];
    ports.forEach((port, idx) => {
      const label = makePortLabel(port, idx);
      authorizedPorts.set(label, port);
      names.push(label);
    });
    return names;
  } catch {
    return [];
  }
}

export async function requestWebSerialPort(): Promise<{
  selected: string | null;
  ports: string[];
}> {
  const api = (navigator as NavigatorWithSerial).serial;
  if (!api) return { selected: null, ports: [] };
  const picked = await api.requestPort();
  const ports = await api.getPorts();
  authorizedPorts.clear();
  let selected: string | null = null;
  const names: string[] = [];
  ports.forEach((port, idx) => {
    const label = makePortLabel(port, idx);
    authorizedPorts.set(label, port);
    names.push(label);
    if (port === picked) selected = label;
  });
  if (!selected) {
    const fallbackLabel = makePortLabel(picked, names.length);
    authorizedPorts.set(fallbackLabel, picked);
    names.push(fallbackLabel);
    selected = fallbackLabel;
  }
  return { selected, ports: names };
}

export async function openWebSerialSession(
  config: SerialConfig,
  onData: (sessionId: string, chunk: Uint8Array) => void,
  onStatus: (sessionId: string, status: ConnectionStatus, error?: string) => void
): Promise<string> {
  const api = (navigator as NavigatorWithSerial).serial;
  if (!api) {
    throw new Error('当前浏览器不支持 Web Serial API（请使用 Chrome / Edge 桌面浏览器或 ISSH 客户端）');
  }

  let port = authorizedPorts.get(config.portName);
  if (!port) {
    const existing = await api.getPorts();
    if (existing.length > 0) {
      await listWebSerialPorts();
      port = authorizedPorts.get(config.portName) ?? existing[0];
    }
  }
  if (!port) {
    port = await api.requestPort();
  }

  await port.open({
    baudRate: config.baudRate || 115200,
    dataBits: config.dataBits ?? 8,
    stopBits: config.stopBits ?? 1,
    parity: config.parity ?? 'none',
  });

  const sessionId = `webserial-${crypto.randomUUID()}`;
  const reader = port.readable ? port.readable.getReader() : null;
  const writer = port.writable ? port.writable.getWriter() : null;
  const session: ActiveWebSerialSession = {
    port,
    reader,
    writer,
    closed: false,
  };
  activeSessions.set(sessionId, session);

  onStatus(sessionId, 'connected');

  if (reader) {
    void (async () => {
      try {
        while (!session.closed) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value && value.length > 0) {
            onData(sessionId, value);
          }
        }
      } catch (err) {
        if (!session.closed) {
          onStatus(
            sessionId,
            'error',
            err instanceof Error ? err.message : String(err)
          );
          return;
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }
      if (!session.closed) {
        onStatus(sessionId, 'disconnected');
      }
    })();
  }

  return sessionId;
}

export async function writeWebSerialSession(
  sessionId: string,
  bytes: Uint8Array
): Promise<void> {
  const session = activeSessions.get(sessionId);
  if (!session || session.closed || !session.writer) return;
  await session.writer.write(bytes);
}

export async function closeWebSerialSession(sessionId: string): Promise<void> {
  const session = activeSessions.get(sessionId);
  if (!session) return;
  session.closed = true;
  activeSessions.delete(sessionId);
  try {
    await session.reader?.cancel();
  } catch {
    // ignore
  }
  try {
    session.writer?.releaseLock();
  } catch {
    // ignore
  }
  try {
    await session.port.close();
  } catch {
    // ignore
  }
}
