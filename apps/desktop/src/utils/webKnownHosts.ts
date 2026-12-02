export interface WebKnownHostEntry {
  hostKey: string;
  keyType: string;
  fingerprint: string;
  trustedAt: number;
}

const STORAGE_KEY = 'issh.known_hosts.v1';
export const WEB_KNOWN_HOSTS_UPDATED_EVENT = 'issh-web-known-hosts-updated';

export function listWebKnownHosts(): WebKnownHostEntry[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as WebKnownHostEntry[];
    if (!Array.isArray(parsed)) return [];
    return parsed.sort((a, b) => (b.trustedAt ?? 0) - (a.trustedAt ?? 0));
  } catch {
    return [];
  }
}

function saveWebKnownHosts(list: WebKnownHostEntry[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
  } catch {
    // ignore storage quota errors
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(WEB_KNOWN_HOSTS_UPDATED_EVENT));
  }
}

export function getWebKnownHost(hostKey: string): WebKnownHostEntry | undefined {
  return listWebKnownHosts().find((item) => item.hostKey === hostKey);
}

export function trustWebKnownHost(entry: Omit<WebKnownHostEntry, 'trustedAt'>): void {
  const list = listWebKnownHosts().filter((item) => item.hostKey !== entry.hostKey);
  list.unshift({
    ...entry,
    trustedAt: Math.floor(Date.now() / 1000),
  });
  saveWebKnownHosts(list);
}

export function removeWebKnownHost(hostKey: string): void {
  const list = listWebKnownHosts().filter((item) => item.hostKey !== hostKey);
  saveWebKnownHosts(list);
}
