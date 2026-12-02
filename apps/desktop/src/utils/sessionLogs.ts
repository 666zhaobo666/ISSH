export interface SessionLogEntry {
  id: string;
  hostId?: string;
  hostName: string;
  address: string;
  startedAt: number;
  updatedAt: number;
  content: string;
}

const STORAGE_KEY = 'issh.session_logs.v1';
export const SESSION_LOGS_UPDATED_EVENT = 'issh-session-logs-updated';
const MAX_SESSIONS = 40;
const MAX_CHARS_PER_SESSION = 80_000;

// Strip ANSI/OSC escape sequences and stray carriage returns so logs read cleanly as plain text
const ANSI_STRIP_RE =
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;

export function stripAnsi(raw: string): string {
  return raw.replace(ANSI_STRIP_RE, '').replace(/\r\n/g, '\n').replace(/\r/g, '');
}

export function listSessionLogs(): SessionLogEntry[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as SessionLogEntry[];
    if (!Array.isArray(parsed)) return [];
    return parsed.sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [];
  }
}

function persistLogs(list: SessionLogEntry[]): void {
  const trimmed = list
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_SESSIONS);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    // If quota exceeded, keep half the sessions
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify(trimmed.slice(0, Math.max(5, Math.floor(trimmed.length / 2))))
      );
    } catch {
      // ignore
    }
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(SESSION_LOGS_UPDATED_EVENT));
  }
}

// In-memory write-behind buffer so high-frequency PTY output never blocks 144Hz terminal rendering
const pendingAppends = new Map<
  string,
  { hostId?: string; hostName: string; address: string; startedAt: number; buf: string }
>();
let flushTimer: number | null = null;

function flushPendingLogs(): void {
  flushTimer = null;
  if (pendingAppends.size === 0) return;

  const list = listSessionLogs();
  const byId = new Map<string, SessionLogEntry>(list.map((e) => [e.id, e]));
  const now = Date.now();

  for (const [id, item] of pendingAppends.entries()) {
    if (!item.buf) continue;
    const existing = byId.get(id);
    if (existing) {
      let nextContent = existing.content + item.buf;
      if (nextContent.length > MAX_CHARS_PER_SESSION) {
        nextContent = nextContent.slice(nextContent.length - MAX_CHARS_PER_SESSION);
      }
      existing.content = nextContent;
      existing.updatedAt = now;
    } else {
      let content = item.buf;
      if (content.length > MAX_CHARS_PER_SESSION) {
        content = content.slice(content.length - MAX_CHARS_PER_SESSION);
      }
      byId.set(id, {
        id,
        hostId: item.hostId,
        hostName: item.hostName,
        address: item.address,
        startedAt: item.startedAt,
        updatedAt: now,
        content,
      });
    }
  }
  pendingAppends.clear();
  persistLogs(Array.from(byId.values()));
}

export function appendSessionLogChunk(
  logId: string,
  meta: { hostId?: string; hostName: string; address: string },
  rawText: string
): void {
  const clean = stripAnsi(rawText);
  if (!clean) return;
  const cur = pendingAppends.get(logId);
  if (cur) {
    cur.buf += clean;
    if (cur.buf.length > MAX_CHARS_PER_SESSION) {
      cur.buf = cur.buf.slice(cur.buf.length - MAX_CHARS_PER_SESSION);
    }
  } else {
    pendingAppends.set(logId, {
      hostId: meta.hostId,
      hostName: meta.hostName,
      address: meta.address,
      startedAt: Date.now(),
      buf: clean,
    });
  }
  if (flushTimer === null && typeof window !== 'undefined') {
    flushTimer = window.setTimeout(flushPendingLogs, 1200);
  }
}

export function flushSessionLogsNow(): void {
  if (flushTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(flushTimer);
    flushTimer = null;
  }
  flushPendingLogs();
}

export function deleteSessionLog(id: string): void {
  pendingAppends.delete(id);
  persistLogs(listSessionLogs().filter((e) => e.id !== id));
}

export function clearSessionLogs(): void {
  pendingAppends.clear();
  persistLogs([]);
}

export function exportSessionLogFile(entry: SessionLogEntry): void {
  const safeName = (entry.hostName || 'session').replace(/[^\w.-]+/g, '_');
  const d = new Date(entry.startedAt);
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(
    d.getDate()
  ).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(
    d.getMinutes()
  ).padStart(2, '0')}`;
  const header = `# ISSH Session Log\n# Host: ${entry.hostName} (${entry.address})\n# Started: ${d.toLocaleString()}\n# ----------------------------------------\n\n`;
  const blob = new Blob([header + entry.content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `issh-${safeName}-${stamp}.log`;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
