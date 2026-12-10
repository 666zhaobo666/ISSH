import { invoke } from '@tauri-apps/api/core';
import { parseHostPort } from '@issh/core';
import { isTauriRuntime } from './runtime';

export interface ResolvedEndpoint {
  host: string;
  port: number;
}

/**
 * Resolves the best reachable endpoint between primary host[:port] and optional backupHost[:port].
 * In Tauri runtime, races LAN-first with a 350ms head start via Rust `resolve_best_endpoint`.
 */
export async function resolveBestEndpoint(
  primaryHost: string,
  primaryPort: number,
  backupHost?: string
): Promise<ResolvedEndpoint> {
  const parsedPrimary = parseHostPort(primaryHost, primaryPort);
  const cleanBackup = backupHost?.trim();
  if (!cleanBackup || !isTauriRuntime()) {
    return parsedPrimary;
  }
  const parsedBackup = parseHostPort(cleanBackup, parsedPrimary.port);
  if (
    !parsedBackup.host ||
    (parsedBackup.host.toLowerCase() === parsedPrimary.host.toLowerCase() &&
      parsedBackup.port === parsedPrimary.port)
  ) {
    return parsedPrimary;
  }
  try {
    return await invoke<ResolvedEndpoint>('resolve_best_endpoint', {
      primaryHost: parsedPrimary.host,
      primaryPort: parsedPrimary.port,
      backupHost: parsedBackup.host,
      backupPort: parsedBackup.port,
    });
  } catch {
    return parsedPrimary;
  }
}
