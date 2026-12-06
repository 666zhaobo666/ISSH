import { invoke } from '@tauri-apps/api/core';
import { isTauriRuntime } from '../transport/runtime';

const CLOSE_TO_TRAY_KEY = 'issh.shell.close_to_tray.v1';

/** Close button hides ISSH to the system tray (default on) so streaming host & sessions keep running. */
export function readCloseToTray(): boolean {
  try {
    return localStorage.getItem(CLOSE_TO_TRAY_KEY) !== '0';
  } catch {
    return true;
  }
}

export function writeCloseToTray(enabled: boolean): void {
  try {
    localStorage.setItem(CLOSE_TO_TRAY_KEY, enabled ? '1' : '0');
  } catch {
    // ignore
  }
  void applyCloseToTrayToNative(enabled);
}

export async function applyCloseToTrayToNative(enabled = readCloseToTray()): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke('app_set_close_to_tray', { enabled });
  } catch {
    // mobile / unsupported
  }
}

/** Returns null when the platform has no autostart support (Android / Web). */
export async function getAutostart(): Promise<boolean | null> {
  if (!isTauriRuntime()) return null;
  try {
    return await invoke<boolean>('app_get_autostart');
  } catch {
    return null;
  }
}

export async function setAutostart(enabled: boolean): Promise<boolean> {
  return invoke<boolean>('app_set_autostart', { enabled });
}
