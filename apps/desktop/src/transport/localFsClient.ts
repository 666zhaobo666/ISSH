import { invoke } from '@tauri-apps/api/core';
import { isTauriRuntime } from './runtime';

export interface DisplayResolutionOption {
  width: number;
  height: number;
}

export interface LocalDisplayCapabilities {
  currentWidth: number;
  currentHeight: number;
  currentRefreshRate: number;
  maxWidth: number;
  maxHeight: number;
  maxRefreshRate: number;
  supportedRefreshRates: number[];
  supportedResolutions: DisplayResolutionOption[];
}

export interface LocalExpandedFile {
  fullPath: string;
  relativePath: string;
  size: number;
}

let cachedDisplayCaps: LocalDisplayCapabilities | null = null;

export async function getLocalDisplayCapabilities(): Promise<LocalDisplayCapabilities> {
  if (cachedDisplayCaps) return cachedDisplayCaps;
  if (!isTauriRuntime()) {
    const w = Math.round(window.screen.width * (window.devicePixelRatio || 1)) || 1920;
    const h = Math.round(window.screen.height * (window.devicePixelRatio || 1)) || 1080;
    return {
      currentWidth: w,
      currentHeight: h,
      currentRefreshRate: 60,
      maxWidth: w,
      maxHeight: h,
      maxRefreshRate: 60,
      supportedRefreshRates: [60],
      supportedResolutions: [{ width: w, height: h }],
    };
  }
  const caps = await invoke<LocalDisplayCapabilities>('local_get_display_capabilities');
  cachedDisplayCaps = caps;
  return caps;
}

export async function expandLocalPaths(paths: string[]): Promise<LocalExpandedFile[]> {
  if (!isTauriRuntime()) return [];
  return invoke<LocalExpandedFile[]>('local_expand_paths', { paths });
}

export async function readLocalFileBase64(path: string): Promise<string> {
  return invoke<string>('local_read_file_base64', { path });
}

export async function checkLocalDirExists(path: string): Promise<boolean> {
  if (!isTauriRuntime()) return true;
  return invoke<boolean>('local_check_dir_exists', { path });
}
