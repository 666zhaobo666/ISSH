export type HostProtocol = 'ssh' | 'rdp' | 'stream' | 'telnet' | 'serial';

export type StreamCodec = 'auto' | 'h264' | 'hevc' | 'av1';

export interface StreamConfig {
  /** Persistent device identifier registered by the controlled ISSH host */
  deviceId: string;
  /** Optional access code for cross-account or secondary verification */
  accessCode?: string;
  /** Target capture/encode frame rate (supports any monitor refresh rate) */
  targetFps?: number;
  /** Maximum video bitrate in Mbps (default 15) */
  maxBitrateMbps?: number;
  /** Preferred hardware video codec */
  codec?: StreamCodec;
  /** Enable remote audio streaming (default true) */
  audio?: boolean;
  /** Enable bidirectional clipboard sync (default true) */
  clipboard?: boolean;
  /** Hide top toolbar by default for pure full-window desktop view */
  hideToolbar?: boolean;
}

export interface StreamDeviceInfo {
  deviceId: string;
  name: string;
  osType: string;
  gpuName: string;
  width: number;
  height: number;
  refreshRate: number;
  monitorCount?: number;
  macAddress?: string;
  localIps: string[];
  hasAccessCode: boolean;
  online: boolean;
  lastSeenAt: number;
  updatedAt: number;
}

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
  username: string;
  auth: AuthMethod;
  /** Serial port parameters when protocol === 'serial' */
  serial?: SerialConfig;
  /** RDP parameters when protocol === 'rdp' */
  rdp?: RdpConfig;
  /** High-refresh P2P streaming parameters when protocol === 'stream' */
  stream?: StreamConfig;
  /** Optional jump host ID */
  jumpHostId?: string;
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
