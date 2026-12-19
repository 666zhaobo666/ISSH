export type HostProtocol = 'ssh' | 'rdp' | 'telnet' | 'serial';

export type RdpAudioPlayback = 'local' | 'remote' | 'none';

export interface RdpConfig {
  domain?: string;
  /** Preferred resolution preset ('auto' = hot follow window | '3840x2160' | '2560x1440' | '1920x1080' | '1600x900' | '1280x720' | 'custom') */
  resolution?: string;
  /** Desktop DPI scale factor percent (100 | 125 | 150 | 175 | 200, default 100) */
  scaleFactor?: number;
  /** Remote UI scaling mode: 'auto' (follow local display) or '100' */
  scaleMode?: 'auto' | '100';
  /** Color depth: 32 (default, EGFX), 24, or 16 */
  colorDepth?: 16 | 24 | 32;
  /** Remote audio playback mode: 'local' (play here), 'remote' (leave on remote PC), 'none' (mute) */
  audioPlayback?: RdpAudioPlayback;
  /** Enable clipboard & drag-and-drop file transfer (default true) */
  clipboard?: boolean;
  /**
   * Remote (target PC) folder that toolbar/drag-drop uploads are pasted into, e.g.
   * `C:\Users\Administrator\Desktop` or `shell:desktop`. Empty = paste into current focus.
   * Stored per host because it is a path on the *remote* machine.
   * (Local download dir is intentionally NOT stored here: it is device-local, never synced.)
   */
  uploadDir?: string;
  /** Swap left and right mouse buttons (left-handed mode) */
  swapMouseButtons?: boolean;
  /** Display only the remote desktop canvas (hide RDP top bar) */
  hideToolbar?: boolean;
  /** Show transparent green FPS counter in the top-left corner */
  showFps?: boolean;
  /** Enable H.264 / AVC video encoding (default true) */
  enableH264?: boolean;
  /** Use TLS without NLA (CredSSP) */
  tlsOnly?: boolean;
  /** Use legacy standard RDP security (no TLS/NLA) */
  standardSecurity?: boolean;
  /** Visual effects & bandwidth switches */
  wallpaper?: boolean;
  fontSmoothing?: boolean;
  composition?: boolean;
  fullWindowDrag?: boolean;
  menuAnimations?: boolean;
  theming?: boolean;
  cursorShadow?: boolean;
}

export interface SerialConfig {
  portName: string;
  baudRate: number;
  dataBits?: 5 | 6 | 7 | 8;
  stopBits?: 1 | 2;
  parity?: 'none' | 'odd' | 'even';
}

export interface MoshConfig {
  /** Enable Mosh (UDP weak-network terminal with automatic SSH fallback) */
  enabled: boolean;
  /** Optional UDP port or range passed to `mosh-server -p` (e.g. "60000:61000") */
  portRange?: string;
  /** Optional explicit path to remote `mosh-server` binary */
  serverPath?: string;
}

export type AuthMethod =
  | { type: 'auto'; password?: string }
  | { type: 'password'; password: string }
  | { type: 'privateKey'; privateKey: string; passphrase?: string }
  | { type: 'managedKey'; keyId: string }
  | { type: 'agent' }
  | { type: 'keyboardInteractive' };

export interface HostConfig {
  id: string;
  name: string;
  /** Protocol type (defaults to 'ssh' when omitted) */
  protocol?: HostProtocol;
  group?: string;
  tags?: string[];
  host: string;
  port: number;
  /** Optional backup address (supports IP, domain, IP:port, domain:port) */
  backupHost?: string;
  username: string;
  auth: AuthMethod;
  /** Serial port parameters when protocol === 'serial' */
  serial?: SerialConfig;
  /** RDP parameters when protocol === 'rdp' */
  rdp?: RdpConfig;
  /** Optional jump host ID */
  jumpHostId?: string;
  /** Optional Mosh weak-network terminal acceleration config (SSH only) */
  mosh?: MoshConfig;
  /** Enable OSC 7 shell hook injection for accurate directory tracking */
  enableOsc7Hook?: boolean;
  /** Detected or user-chosen OS type (e.g. debian, ubuntu, centos, alpine, arch, rocky, linux) */
  osType?: string;
  /** ISO 2-letter country/region code (e.g. US, HK, JP, SG, CN, DE) */
  countryCode?: string;
  createdAt: number;
  updatedAt: number;
}

export type ConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'error';

export interface PtySize {
  cols: number;
  rows: number;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut?: boolean;
}

/**
 * Parses an address string that may include an inline port:
 * - "192.168.1.10:3389" -> { host: "192.168.1.10", port: 3389 }
 * - "example.com:2222" -> { host: "example.com", port: 2222 }
 * - "[::1]:3389" -> { host: "::1", port: 3389 }
 * - "192.168.1.10" -> { host: "192.168.1.10", port: fallbackPort }
 */
export function parseHostPort(
  raw: string,
  fallbackPort: number
): { host: string; port: number } {
  const trimmed = raw.trim();
  if (!trimmed) return { host: '', port: fallbackPort };
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx > 1) {
      const h = trimmed.slice(1, closeIdx).trim();
      const rest = trimmed.slice(closeIdx + 1).trim();
      if (rest.startsWith(':')) {
        const p = Number(rest.slice(1));
        if (Number.isInteger(p) && p >= 1 && p <= 65535) {
          return { host: h, port: p };
        }
      }
      return { host: h, port: fallbackPort };
    }
  }
  const firstColon = trimmed.indexOf(':');
  const lastColon = trimmed.lastIndexOf(':');
  if (firstColon > 0 && firstColon === lastColon) {
    const h = trimmed.slice(0, lastColon).trim();
    const p = Number(trimmed.slice(lastColon + 1).trim());
    if (h && Number.isInteger(p) && p >= 1 && p <= 65535) {
      return { host: h, port: p };
    }
  }
  return { host: trimmed, port: fallbackPort };
}
