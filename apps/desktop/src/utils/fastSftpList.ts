import type { SftpEntry } from '@issh/core';
import type { AppSshTransport } from '../transport';

// Remember sessions whose remote shell does not support GNU `ls --time-style=+%s`
// (e.g. Windows OpenSSH, BusyBox, macOS BSD ls, or SFTP-only accounts) so we skip exec on future calls.
const unsupportedFastListSessions = new Set<string>();

function shSingleQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function parseModeString(mode9: string): number {
  if (mode9.length !== 9) return 0o644;
  let perm = 0;
  const bits = [0o400, 0o200, 0o100, 0o040, 0o020, 0o010, 0o004, 0o002, 0o001];
  for (let i = 0; i < 9; i += 1) {
    const ch = mode9[i];
    if (ch !== '-' && ch !== 'S' && ch !== 'T') {
      perm |= bits[i];
    }
  }
  if (mode9[2] === 's' || mode9[2] === 'S') perm |= 0o4000;
  if (mode9[5] === 's' || mode9[5] === 'S') perm |= 0o2000;
  if (mode9[8] === 't' || mode9[8] === 'T') perm |= 0o1000;
  return perm;
}

function joinRemotePath(base: string, name: string): string {
  if (base === '/') return `/${name}`;
  return `${base.replace(/\/+$/, '')}/${name}`;
}

const LS_LINE_RE =
  /^([-dlcbps])([rwxstST-]{9})[@+.]?\s+\d+\s+(\S+)\s+(\S+)\s+(\d+)\s+(\d+)\s+(.+)$/;

function sortEntries(entries: SftpEntry[]): SftpEntry[] {
  entries.sort((a, b) => {
    const aDir = a.type === 'directory';
    const bDir = b.type === 'directory';
    if (aDir !== bDir) return aDir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return entries;
}

export interface FastListResult {
  resolvedPath: string;
  entries: SftpEntry[];
}

/**
 * 1-RTT fast directory listing via `transport.exec` (`cd + pwd -P + LC_ALL=C ls -lA --time-style=+%s`),
 * with automatic seamless fallback to standard SFTP `sftpRealpath + sftpList`.
 * Works identically across Desktop, Android, and Web (3-4x faster than SFTP's 4-6 sequential RTTs).
 */
export async function fastListDir(
  transport: AppSshTransport,
  sessionId: string,
  targetPath: string,
  cachedHomeDir?: string | null
): Promise<FastListResult> {
  const rawTarget = targetPath.trim() || '~';

  if (
    !unsupportedFastListSessions.has(sessionId) &&
    !sessionId.startsWith('local-') &&
    !sessionId.startsWith('telnet-') &&
    !sessionId.startsWith('serial-')
  ) {
    try {
      let cdExpr: string;
      if (rawTarget === '~') {
        cdExpr = '"$HOME"';
      } else if (rawTarget.startsWith('~/')) {
        cdExpr = `"$HOME"/${shSingleQuote(rawTarget.slice(2))}`;
      } else {
        cdExpr = shSingleQuote(rawTarget);
      }

      const cmd = `cd -- ${cdExpr} 2>/dev/null || exit 42; printf '__ISSH_PWD__%s\\n' "$(pwd -P)"; LC_ALL=C ls -lA --time-style=+%s -- . 2>/dev/null || exit 43`;
      const res = await transport.exec(sessionId, cmd, { timeoutMs: 8_000 });

      if (res.exitCode === 43) {
        // GNU --time-style not supported on this host; remember and fall back cleanly
        unsupportedFastListSessions.add(sessionId);
      } else if (res.exitCode === 0 && res.stdout.includes('__ISSH_PWD__')) {
        const lines = res.stdout.replace(/\r/g, '').split('\n');
        const pwdIdx = lines.findIndex((l) => l.startsWith('__ISSH_PWD__'));
        if (pwdIdx !== -1) {
          const resolvedPath = lines[pwdIdx].slice('__ISSH_PWD__'.length).trim() || '/';
          const entries: SftpEntry[] = [];
          let parseFailed = false;

          for (let i = pwdIdx + 1; i < lines.length; i += 1) {
            const line = lines[i];
            if (!line || line.startsWith('total ')) continue;
            const m = LS_LINE_RE.exec(line);
            if (!m) {
              parseFailed = true;
              break;
            }
            const [, kindChar, mode9, owner, group, sizeStr, epochStr, rawName] = m;
            let name = rawName;
            if (kindChar === 'l') {
              const arrowIdx = name.indexOf(' -> ');
              if (arrowIdx !== -1) {
                name = name.slice(0, arrowIdx);
              }
            }
            if (!name || name === '.' || name === '..') continue;
            const type: SftpEntry['type'] =
              kindChar === 'd'
                ? 'directory'
                : kindChar === 'l'
                  ? 'symlink'
                  : kindChar === '-'
                    ? 'file'
                    : 'other';

            entries.push({
              name,
              path: joinRemotePath(resolvedPath, name),
              type,
              size: Number(sizeStr) || 0,
              permissions: parseModeString(mode9),
              owner,
              group,
              modifiedAt: (Number(epochStr) || 0) * 1000,
            });
          }

          if (!parseFailed) {
            return {
              resolvedPath,
              entries: sortEntries(entries),
            };
          }
        }
      }
    } catch {
      // Fall through cleanly to standard SFTP
    }
  }

  // Standard SFTP fallback
  let effective = rawTarget;
  if (effective === '~' || effective.startsWith('~/')) {
    const home = cachedHomeDir || (await transport.sftpRealpath(sessionId, '~'));
    effective =
      effective === '~' ? home : `${home.replace(/\/+$/, '')}/${effective.slice(2)}`;
  }
  const resolvedPath = effective.startsWith('/')
    ? effective
    : await transport.sftpRealpath(sessionId, effective);
  const list = await transport.sftpList(sessionId, resolvedPath);
  return {
    resolvedPath,
    entries: sortEntries([...list]),
  };
}
