export type HostProtocol = 'ssh' | 'rdp' | 'telnet' | 'serial';

export interface RdpConfig {
  domain?: string;
  /** Preferred resolution preset ('auto' | '2560x1440' | '1920x1080' | '1600x900' | '1280x720' | '1024x768') */
  resolution?: string;
  /** Desktop DPI scale factor percent (100 | 125 | 150 | 175 | 200, default 100) */
  scaleFactor?: number;
  /** Enable clipboard & drag-and-drop file transfer (default true) */
  clipboard?: boolean;
  /** Swap left and right mouse buttons (left-handed mode) */
  swapMouseButtons?: boolean;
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
