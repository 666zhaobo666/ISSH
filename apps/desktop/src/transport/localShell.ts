import { invoke } from '@tauri-apps/api/core';
import type { PtySize } from '@issh/core';
import { isTauriRuntime } from './runtime';

export interface LocalShellInfo {
  id: string;
  name: string;
  subtitle: string;
  kind: 'powershell' | 'cmd' | 'gitbash' | 'wsl' | 'unix';
  program: string;
  args: string[];
}

export async function listLocalShells(): Promise<LocalShellInfo[]> {
  if (!isTauriRuntime()) return [];
  const isAndroid =
    typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent);
  if (isAndroid) return [];
  try {
    return await invoke<LocalShellInfo[]>('local_list_shells');
  } catch {
    return [];
  }
}

export async function spawnLocalShell(
  shell: LocalShellInfo,
  size: PtySize
): Promise<string> {
  return await invoke<string>('local_pty_spawn', {
    program: shell.program,
    args: shell.args,
    cols: size.cols,
    rows: size.rows,
  });
}

export async function startSshReverseForward(
  sessionId: string,
  remotePort: number,
  localHost: string,
  localPort: number
): Promise<void> {
  await invoke('ssh_start_reverse_forward', {
    sessionId,
    remotePort,
    localHost,
    localPort,
  });
}

export async function stopSshReverseForward(
  sessionId: string,
  remotePort: number
): Promise<void> {
  await invoke('ssh_stop_reverse_forward', {
    sessionId,
    remotePort,
  });
}

export async function startSshLocalForward(
  sessionId: string,
  localPort: number,
  remoteHost: string,
  remotePort: number
): Promise<void> {
  await invoke('ssh_start_local_forward', {
    sessionId,
    localPort,
    remoteHost,
    remotePort,
  });
}

export async function stopSshLocalForward(
  sessionId: string,
  localPort: number
): Promise<void> {
  await invoke('ssh_stop_local_forward', {
    sessionId,
    localPort,
  });
}

export async function startSshSocks5Proxy(
  sessionId: string,
  localPort: number
): Promise<void> {
  await invoke('ssh_start_socks5_proxy', {
    sessionId,
    localPort,
  });
}

export async function stopSshSocks5Proxy(
  sessionId: string,
  localPort: number
): Promise<void> {
  await invoke('ssh_stop_socks5_proxy', {
    sessionId,
    localPort,
  });
}
