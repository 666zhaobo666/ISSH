import type { HostConfig } from '@issh/core';

export interface ParsedImportHost {
  name: string;
  host: string;
  port: number;
  username: string;
  group?: string;
  password?: string;
  jumpHostAlias?: string;
  source: 'openssh' | 'mobaxterm' | 'finalshell';
}

/**
 * Parse standard OpenSSH ~/.ssh/config text.
 */
export function parseOpenSshConfig(text: string): ParsedImportHost[] {
  const results: ParsedImportHost[] = [];
  const lines = text.split(/\r?\n/);

  let currentAliases: string[] = [];
  let hostName = '';
  let port = 22;
  let user = 'root';
  let proxyJump = '';

  const flush = () => {
    for (const alias of currentAliases) {
      if (!alias || alias.includes('*') || alias.includes('?')) continue;
      const targetHost = hostName || alias;
      if (!targetHost) continue;
      results.push({
        name: alias,
        host: targetHost,
        port: Number.isFinite(port) && port > 0 && port <= 65535 ? port : 22,
        username: user || 'root',
        group: 'OpenSSH',
        jumpHostAlias: proxyJump || undefined,
        source: 'openssh',
      });
    }
    currentAliases = [];
    hostName = '';
    port = 22;
    user = 'root';
    proxyJump = '';
  };

  for (const raw of lines) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const match = line.match(/^([A-Za-z0-9_-]+)\s*(?:=|\s+)\s*(.+)$/);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const val = match[2].trim().replace(/^["']|["']$/g, '');

    if (key === 'host') {
      flush();
      currentAliases = val.split(/\s+/).filter(Boolean);
    } else if (key === 'hostname') {
      hostName = val;
    } else if (key === 'port') {
      const p = Number(val);
      if (Number.isInteger(p) && p > 0 && p <= 65535) port = p;
    } else if (key === 'user') {
      user = val;
    } else if (key === 'proxyjump') {
      proxyJump = val.split(',')[0]?.trim() ?? '';
    }
  }
  flush();

  return results;
}

/**
 * Parse MobaXterm .mxtsessions INI file (SSH sessions: #109#0%host%port%user%...)
 */
export function parseMobaXtermSessions(text: string): ParsedImportHost[] {
  const results: ParsedImportHost[] = [];
  let currentGroup = 'MobaXterm';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith(';')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      const sec = line.slice(1, -1).trim();
      if (sec.toLowerCase().startsWith('bookmarks')) {
        currentGroup = 'MobaXterm';
      }
      continue;
    }
    if (line.toLowerCase().startsWith('subrep=')) {
      const sub = line.slice(7).trim();
      if (sub) currentGroup = sub.replace(/\\/g, '/');
      continue;
    }
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const name = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    // MobaXterm SSH session starts with #109#0% or #91#0%
    if (!val.startsWith('#109#') && !val.startsWith('#91#')) continue;
    const parts = val.split('%');
    if (parts.length < 4) continue;
    const host = parts[1]?.trim();
    const port = Number(parts[2]?.trim() || '22');
    const username = parts[3]?.trim() || 'root';
    if (!host) continue;
    results.push({
      name: name || host,
      host,
      port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : 22,
      username,
      group: currentGroup,
      source: 'mobaxterm',
    });
  }
  return results;
}

/**
 * Parse FinalShell exported JSON (single host object or array of host configs)
 */
export function parseFinalShellJson(text: string): ParsedImportHost[] {
  try {
    const data = JSON.parse(text) as unknown;
    const list = Array.isArray(data)
      ? data
      : data && typeof data === 'object' && Array.isArray((data as { hosts?: unknown[] }).hosts)
        ? (data as { hosts: unknown[] }).hosts
        : data && typeof data === 'object'
          ? [data]
          : [];
    const results: ParsedImportHost[] = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const host = String(obj.host ?? obj.ip ?? obj.hostName ?? '').trim();
      if (!host) continue;
      const name = String(obj.name ?? obj.label ?? host).trim();
      const port = Number(obj.port ?? 22);
      const username = String(obj.user_name ?? obj.username ?? obj.user ?? 'root').trim();
      const group = obj.group ? String(obj.group).trim() : 'FinalShell';
      results.push({
        name,
        host,
        port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : 22,
        username: username || 'root',
        group,
        source: 'finalshell',
      });
    }
    return results;
  } catch {
    return [];
  }
}

/**
 * Auto-detect format and parse hosts.
 */
export function parseExternalHostsText(text: string): ParsedImportHost[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const fs = parseFinalShellJson(trimmed);
    if (fs.length > 0) return fs;
  }
  if (trimmed.includes('#109#') || trimmed.includes('[Bookmarks')) {
    const moba = parseMobaXtermSessions(trimmed);
    if (moba.length > 0) return moba;
  }
  return parseOpenSshConfig(trimmed);
}

/**
 * Convert parsed hosts into ISSH HostConfig[], automatically resolving ProxyJump aliases!
 */
export function materializeImportedHosts(
  parsed: ParsedImportHost[],
  existingHosts: HostConfig[]
): HostConfig[] {
  const now = Date.now();
  const created: HostConfig[] = [];
  const aliasToId = new Map<string, string>();

  for (const h of existingHosts) {
    aliasToId.set(h.name.toLowerCase(), h.id);
    aliasToId.set(h.host.toLowerCase(), h.id);
  }

  for (const item of parsed) {
    const id = crypto.randomUUID();
    aliasToId.set(item.name.toLowerCase(), id);
    created.push({
      id,
      name: item.name,
      host: item.host,
      port: item.port,
      username: item.username,
      group: item.group,
      auth: { type: 'password', password: item.password ?? '' },
      createdAt: now,
      updatedAt: now,
    });
  }

  // Second pass: link ProxyJump alias to jumpHostId
  parsed.forEach((item, idx) => {
    if (item.jumpHostAlias) {
      const jumpId = aliasToId.get(item.jumpHostAlias.toLowerCase());
      if (jumpId && jumpId !== created[idx].id) {
        created[idx].jumpHostId = jumpId;
      }
    }
  });

  return created;
}
