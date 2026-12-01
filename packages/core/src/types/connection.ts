export type HostProtocol = 'ssh' | 'telnet' | 'serial';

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
