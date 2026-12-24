import type { AppSshTransport } from '../transport';

export function shQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

export interface DockerElevationAuth {
  kind: 'sudo' | 'su';
  password: string;
}

const SU_PTY_PY =
  'import fcntl,os,pty,select,shlex,sys,termios;' +
  'pw=os.environ.pop("_ISSH_RPW","");' +
  'mark=b"__ISSH_SU_BEGIN__";' +
  'cmd="echo __ISSH_SU_BEGIN__; export PATH=/usr/local/bin:/usr/sbin:/sbin:$PATH; "+" ".join(shlex.quote(a) for a in sys.argv[1:]);' +
  'm,s=pty.openpty();' +
  'a=termios.tcgetattr(s);a[1]&=~termios.ONLCR;termios.tcsetattr(s,termios.TCSANOW,a);' +
  'pid=os.fork()\n' +
  'if pid==0:\n' +
  ' os.close(m);os.setsid();fcntl.ioctl(s,termios.TIOCSCTTY,0);os.dup2(s,0);os.dup2(s,1);os.dup2(s,2);os.close(s);os.execvp("su",["su","-c",cmd,"root"])\n' +
  'os.close(s);sent=False;started=False;buf=b"";exited=None\n' +
  'while True:\n' +
  ' r,_,_=select.select([m],[],[],0.2)\n' +
  ' if m in r:\n' +
  '  try:d=os.read(m,4096)\n' +
  '  except OSError:break\n' +
  '  if not d:break\n' +
  '  if started:sys.stdout.buffer.write(d.replace(b"\\r\\n",b"\\n"));sys.stdout.buffer.flush()\n' +
  '  else:\n' +
  '   buf+=d\n' +
  '   if not sent and (b":" in buf or b"assword" in buf or b"\\xe5\\xaf\\x86\\xe7\\xa0\\x81" in buf):os.write(m,(pw+"\\n").encode());sent=True\n' +
  '   idx=buf.find(mark)\n' +
  '   if idx!=-1:\n' +
  '    nl=buf.find(b"\\n",idx+len(mark))\n' +
  '    if nl!=-1:\n' +
  '     started=True;rest=buf[nl+1:]\n' +
  '     if rest:sys.stdout.buffer.write(rest.replace(b"\\r\\n",b"\\n"));sys.stdout.buffer.flush()\n' +
  '     buf=b""\n' +
  ' p,st=os.waitpid(pid,os.WNOHANG)\n' +
  ' if p!=0:\n' +
  '  exited=st\n' +
  '  while True:\n' +
  '   r,_,_=select.select([m],[],[],0.05)\n' +
  '   if m not in r:break\n' +
  '   try:d=os.read(m,4096)\n' +
  '   except OSError:break\n' +
  '   if not d:break\n' +
  '   if started:sys.stdout.buffer.write(d.replace(b"\\r\\n",b"\\n"));sys.stdout.buffer.flush()\n' +
  '   else:buf+=d\n' +
  '  break\n' +
  'if not started and buf:\n' +
  ' idx=buf.find(mark)\n' +
  ' if idx!=-1:\n' +
  '  nl=buf.find(b"\\n",idx+len(mark))\n' +
  '  rest=buf[nl+1:] if nl!=-1 else buf[idx+len(mark):]\n' +
  '  sys.stdout.buffer.write(rest.replace(b"\\r\\n",b"\\n"));sys.stdout.buffer.flush()\n' +
  ' else:sys.stderr.buffer.write(buf);sys.stderr.buffer.flush()\n' +
  'if exited is None:_,exited=os.waitpid(pid,0)\n' +
  'sys.exit(os.waitstatus_to_exitcode(exited) if hasattr(os,"waitstatus_to_exitcode") else (exited>>8))';

export function buildSudoExec(cmd: string, sudoPassword?: string): string {
  if (sudoPassword !== undefined) {
    return `printf '%s\\n' ${shQuote(sudoPassword)} | sudo -S -p '' ${cmd}`;
  }
  return `sudo -n ${cmd}`;
}

export function buildSuExec(cmd: string, rootPassword: string): string {
  return `_ISSH_RPW=${shQuote(rootPassword)} python3 -c ${shQuote(SU_PTY_PY)} ${cmd}`;
}

export function buildElevatedExec(cmd: string, auth?: DockerElevationAuth | string): string {
  if (typeof auth === 'string') {
    return buildSudoExec(cmd, auth);
  }
  if (auth?.kind === 'su') {
    return buildSuExec(cmd, auth.password);
  }
  if (auth?.kind === 'sudo') {
    return buildSudoExec(cmd, auth.password);
  }
  return `sudo -n ${cmd}`;
}

export function buildSudoDockerPrefix(sudoPassword?: string): string {
  return buildSudoExec('docker', sudoPassword);
}

export function buildSuDockerPrefix(rootPassword: string): string {
  return buildSuExec('docker', rootPassword);
}

/**
 * Masks any inline sudo/su password wrapper before displaying a command in UI modals or logs.
 */
export function sanitizeDockerCommandForDisplay(cmd: string): string {
  return cmd
    .replace(/printf '%s\\n' '(?:[^']|'\\'')*' \| sudo -S -p '' /g, 'sudo ')
    .replace(/_ISSH_RPW='(?:[^']|'\\'')*' python3 -c '(?:[^']|'\\'')*' /g, 'su root -c ');
}

export interface DockerEnvStatus {
  installed: boolean;
  running: boolean;
  hasPermission: boolean;
  /** True when Docker requires sudo password elevation */
  needsSudoPassword?: boolean;
  /** True when current user is not in sudoers and can fall back to root login/su */
  canFallbackRoot?: boolean;
  /** True when in-session su via python3 is unavailable on target host */
  suUnavailable?: boolean;
  /** Detected SSH username on target host */
  currentUser?: string;
  /** True when current SSH user is root or already in the docker group */
  inDockerGroup?: boolean;
  /** Either "docker", "sudo -n docker", a sudo -S wrapper, or a su PTY wrapper */
  cmdPrefix: string;
  dockerRootDir: string;
  serverVersion: string;
  autoStartEnabled: boolean | null;
  hasSystemd: boolean;
  error?: string;
}

export interface DockerContainerInfo {
  id: string;
  name: string;
  image: string;
  state: string; // running | exited | created | paused | restarting | dead
  status: string; // e.g. "Up 3 days", "Exited (1) 2 hours ago"
  ports: string;
  project?: string;
  composeConfigFiles?: string;
  createdAt: string;
  cpuPercent: number;
  memUsage: string;
  memPercent: number;
  netIo: string;
  netRxTotalBytes: number;
  netTxTotalBytes: number;
  netRxBytesPerSec?: number;
  netTxBytesPerSec?: number;
}

export interface DockerComposeProject {
  name: string;
  status: string;
  configFiles: string;
  containerCount: number;
  running: boolean;
  failed: boolean;
}

export interface DockerImageInfo {
  id: string;
  repository: string;
  tag: string;
  size: string;
  createdSince: string;
  createdAt: string;
  inUse: boolean;
}

export interface DockerNetworkInfo {
  id: string;
  name: string;
  driver: string;
  scope: string;
  subnet: string;
  gateway: string;
  containers: Array<{ id: string; name: string; ipv4: string }>;
}

export interface DockerPortMapping {
  hostIp: string;
  hostPort: string;
  containerPort: string;
  protocol: 'tcp' | 'udp';
}

export interface DockerMountMapping {
  source: string;
  destination: string;
  readOnly: boolean;
}

export interface DockerEnvVar {
  key: string;
  value: string;
}

export interface DockerContainerDetail {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  created: string;
  restartPolicy: string;
  networkMode: string;
  privileged: boolean;
  ports: DockerPortMapping[];
  mounts: DockerMountMapping[];
  env: DockerEnvVar[];
  cmd: string[];
  entrypoint: string[];
  workingDir: string;
}

export interface DockerRegistrySearchItem {
  name: string;
  description: string;
  starCount: number;
  pullCount?: number;
  isOfficial: boolean;
  logoUrl?: string;
  hubUrl: string;
}

export interface DockerRegistrySearchPage {
  count: number;
  page: number;
  pageSize: number;
  results: DockerRegistrySearchItem[];
}

export function formatPullCount(n?: number): string {
  if (n === undefined || n === null || !Number.isFinite(n)) return '--';
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(0)}B+`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M+`;
  if (n >= 10_000) return `${Math.floor(n / 1_000)}K+`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

export function getDockerHubUrl(repoName: string, isOfficial?: boolean): string {
  const clean = repoName.trim().replace(/^docker\.io\//, '');
  if (clean.includes('.') && clean.includes('/')) {
    // Third-party registry (e.g. ghcr.io/org/repo, quay.io/org/repo)
    return `https://${clean}`;
  }
  if (isOfficial || !clean.includes('/')) {
    return `https://hub.docker.com/_/${clean.replace(/^library\//, '')}`;
  }
  return `https://hub.docker.com/r/${clean}`;
}

export function parseHumanBytes(raw: string): number {
  const m = raw.trim().match(/^([\d.]+)\s*([a-zA-Z]+)$/);
  if (!m) return 0;
  const val = parseFloat(m[1]);
  if (!Number.isFinite(val)) return 0;
  const u = m[2].toLowerCase();
  if (u === 'b') return val;
  if (u === 'kb' || u === 'kib') return val * 1024;
  if (u === 'mb' || u === 'mib') return val * 1024 * 1024;
  if (u === 'gb' || u === 'gib') return val * 1024 * 1024 * 1024;
  if (u === 'tb' || u === 'tib') return val * 1024 * 1024 * 1024 * 1024;
  return val;
}

export function parseNetIoBytes(netIo: string): { rx: number; tx: number } {
  if (!netIo || !netIo.includes('/')) return { rx: 0, tx: 0 };
  const [rxPart, txPart] = netIo.split('/');
  return {
    rx: parseHumanBytes(rxPart ?? ''),
    tx: parseHumanBytes(txPart ?? ''),
  };
}

export interface DockerProxyConfig {
  enabled: boolean;
  httpProxy: string;
  httpsProxy: string;
  noProxy: string;
}

export interface ParsedDockerInstallCommand {
  normalizedCommand: string;
  kind: 'run' | 'pull' | 'compose' | 'other';
  summary: string;
}

/**
 * Normalizes a pasted single-line or multi-line Docker command (supporting `\` continuations,
 * CRLF, indentation, and multiple sequential lines) into an executable shell command.
 */
export function normalizeDockerCommand(raw: string): ParsedDockerInstallCommand {
  const cleaned = raw
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\\[ \t]+\n/g, '\\\n')
    .trim();

  if (!cleaned) {
    return { normalizedCommand: '', kind: 'other', summary: '' };
  }

  // Collapse backslash-newline continuations outside single quotes
  let out = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      out += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      out += ch;
      continue;
    }
    if (ch === '\\' && !inSingle && cleaned[i + 1] === '\n') {
      i += 1;
      while (i + 1 < cleaned.length && (cleaned[i + 1] === ' ' || cleaned[i + 1] === '\t')) {
        i += 1;
      }
      if (!inDouble && out.length > 0 && !/\s$/.test(out)) {
        out += ' ';
      }
      continue;
    }
    out += ch;
  }

  const normalizedCommand = out
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join(' && ');

  const lower = normalizedCommand.toLowerCase();
  let kind: ParsedDockerInstallCommand['kind'] = 'other';
  if (/\bdocker\s+run\b/.test(lower)) kind = 'run';
  else if (/\bdocker\s+pull\b/.test(lower)) kind = 'pull';
  else if (/\bdocker[\s-]+compose\b/.test(lower)) kind = 'compose';

  const nameMatch = normalizedCommand.match(/--name(?:=|\s+)([^\s'"]+)/);
  const summary =
    kind === 'run'
      ? nameMatch
        ? `docker run (${nameMatch[1]})`
        : 'docker run'
      : kind === 'pull'
        ? 'docker pull'
        : kind === 'compose'
          ? 'docker compose'
          : 'shell command';

  return { normalizedCommand, kind, summary };
}

function parseJsonLines<T>(raw: string): T[] {
  const out: T[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('{')) continue;
    try {
      out.push(JSON.parse(trimmed) as T);
    } catch {
      // ignore malformed line
    }
  }
  return out;
}

function parsePercent(s?: string): number {
  if (!s) return 0;
  const n = parseFloat(s.replace('%', '').trim());
  return Number.isFinite(n) ? n : 0;
}

/**
 * Probe Docker installation, daemon running state, permissions, systemd autostart, and data-root.
 */
export async function probeDockerEnv(
  transport: AppSshTransport,
  sessionId: string,
  elevation?: DockerElevationAuth | string
): Promise<DockerEnvStatus> {
  const auth: DockerElevationAuth | undefined =
    typeof elevation === 'string' ? { kind: 'sudo', password: elevation } : elevation;

  const elevatedBranch =
    auth?.kind === 'sudo'
      ? `if [ -z "$__FOUND__" ]; then
  _d_out="$(printf '%s\\n' ${shQuote(auth.password)} | sudo -S -p '' docker info --format '{{.ServerVersion}}|{{.DockerRootDir}}' 2>"/tmp/.issh_derr3_$$")"
  _d_rc=$?
  if [ "$_d_rc" -eq 0 ] && [ -n "\${_d_out%%|*}" ]; then
    __FOUND__=1
    echo "__PREFIX__=__SUDO_PW__"
    echo "__INFO__=$_d_out"
  fi
fi`
      : auth?.kind === 'su'
        ? `if [ -z "$__FOUND__" ] && command -v python3 >/dev/null 2>&1; then
  _d_out="$(${buildSuExec("docker info --format '{{.ServerVersion}}|{{.DockerRootDir}}'", auth.password)} 2>"/tmp/.issh_derr3_$$")"
  _d_rc=$?
  if [ "$_d_rc" -eq 0 ] && [ -n "\${_d_out%%|*}" ]; then
    __FOUND__=1
    echo "__PREFIX__=__SU_PW__"
    echo "__INFO__=$_d_out"
  fi
fi`
        : '';

  const suAvailCheck = `if ! command -v python3 >/dev/null 2>&1 || ! command -v su >/dev/null 2>&1; then echo "__SU_UNAVAILABLE__=1"; fi`;

  const script = `
export PATH="/usr/local/bin:/usr/sbin:/sbin:$PATH"
echo "__USER__=$(id -un 2>/dev/null || whoami 2>/dev/null || echo '')"
if [ "$(id -u 2>/dev/null)" = "0" ] || id -nG 2>/dev/null | tr ' ' '\\n' | grep -qx docker; then
  echo "__IN_DOCKER_GROUP__=1"
else
  echo "__IN_DOCKER_GROUP__=0"
fi
if ! command -v docker >/dev/null 2>&1; then
  echo "__ISSH_NO_DOCKER__"
  exit 0
fi
echo "__ISSH_HAS_DOCKER__"
${suAvailCheck}
if command -v systemctl >/dev/null 2>&1; then
  echo "__SYS_HAS_SYSTEMD__=1"
  echo "__SYS_ACTIVE__=$(systemctl is-active docker 2>/dev/null || echo unknown)"
  echo "__SYS_ENABLED__=$(systemctl is-enabled docker 2>/dev/null || echo unknown)"
else
  echo "__SYS_HAS_SYSTEMD__=0"
fi
__FOUND__=""
_d_out="$(docker info --format '{{.ServerVersion}}|{{.DockerRootDir}}' 2>"/tmp/.issh_derr1_$$")"
_d_rc=$?
if [ "$_d_rc" -eq 0 ] && [ -n "\${_d_out%%|*}" ]; then
  __FOUND__=1
  echo "__PREFIX__=docker"
  echo "__INFO__=$_d_out"
fi
if [ -z "$__FOUND__" ]; then
  _d_out="$(sudo -n docker info --format '{{.ServerVersion}}|{{.DockerRootDir}}' 2>"/tmp/.issh_derr2_$$")"
  _d_rc=$?
  if [ "$_d_rc" -eq 0 ] && [ -n "\${_d_out%%|*}" ]; then
    __FOUND__=1
    echo "__PREFIX__=sudo -n docker"
    echo "__INFO__=$_d_out"
  fi
fi
${elevatedBranch}
if [ -z "$__FOUND__" ]; then
  echo "__PREFIX__=docker"
  echo "__ERR1__=$(tr '\\n' ' ' < "/tmp/.issh_derr1_$$" 2>/dev/null)"
  echo "__ERR2__=$(tr '\\n' ' ' < "/tmp/.issh_derr2_$$" 2>/dev/null)"
  echo "__ERR3__=$(tr '\\n' ' ' < "/tmp/.issh_derr3_$$" 2>/dev/null)"
fi
rm -f "/tmp/.issh_derr1_$$" "/tmp/.issh_derr2_$$" "/tmp/.issh_derr3_$$" 2>/dev/null || true
`;
  const res = await transport.exec(sessionId, script, { timeoutMs: 15_000 });
  const out = res.stdout;

  const getVal = (key: string): string => {
    const m = out.match(new RegExp(`^${key}=(.*)$`, 'm'));
    return m ? m[1].trim() : '';
  };

  const currentUser = getVal('__USER__') || undefined;
  const inDockerGroup = getVal('__IN_DOCKER_GROUP__') === '1';

  if (out.includes('__ISSH_NO_DOCKER__') || !out.includes('__ISSH_HAS_DOCKER__')) {
    return {
      installed: false,
      running: false,
      hasPermission: false,
      needsSudoPassword: false,
      canFallbackRoot: false,
      currentUser,
      inDockerGroup,
      cmdPrefix: 'docker',
      dockerRootDir: '',
      serverVersion: '',
      autoStartEnabled: null,
      hasSystemd: false,
    };
  }

  const hasSystemd = getVal('__SYS_HAS_SYSTEMD__') === '1';
  const sysActive = getVal('__SYS_ACTIVE__');
  const sysEnabled = getVal('__SYS_ENABLED__');
  const suUnavailable = getVal('__SU_UNAVAILABLE__') === '1';
  const rawPrefix = getVal('__PREFIX__') || 'docker';
  const cmdPrefix =
    rawPrefix === '__SUDO_PW__' && auth?.kind === 'sudo'
      ? buildSudoDockerPrefix(auth.password)
      : rawPrefix === '__SU_PW__' && auth?.kind === 'su'
        ? buildSuDockerPrefix(auth.password)
        : rawPrefix;
  const infoLine = getVal('__INFO__');
  const err1 = getVal('__ERR1__');
  const err2 = getVal('__ERR2__');
  const err3 = getVal('__ERR3__');
  const combinedErr = [err1, err2, err3].filter(Boolean).join(' | ');

  const autoStartEnabled = hasSystemd
    ? sysEnabled === 'enabled'
      ? true
      : sysEnabled === 'disabled'
        ? false
        : null
    : null;

  if (infoLine) {
    const [rawVer = '', rawRoot = ''] = infoLine.split('|');
    const serverVersion = rawVer.trim();
    const dockerRootDir = rawRoot.trim();
    if (serverVersion) {
      return {
        installed: true,
        running: true,
        hasPermission: true,
        needsSudoPassword: false,
        canFallbackRoot: false,
        currentUser,
        inDockerGroup,
        cmdPrefix,
        dockerRootDir,
        serverVersion,
        autoStartEnabled,
        hasSystemd,
      };
    }
  }

  const isPermErr =
    /permission denied/i.test(err1) ||
    /password is required|需要密码|a terminal is required|must have a tty|requiretty|incorrect password|sorry, try again|not in the sudoers|不在\s*sudoers|permission denied|authentication failure|认证失败/i.test(
      `${err2} ${err3}`
    );
  const noSudoAvailable = /not in the sudoers|不在\s*sudoers|sudo:\s*(command )?not found|sudo:.*未找到命令/i.test(
    `${err2} ${err3}`
  );
  const isStopped =
    sysActive === 'inactive' ||
    sysActive === 'dead' ||
    (!isPermErr && /cannot connect to the docker daemon|is the docker daemon running/i.test(combinedErr));

  return {
    installed: true,
    running: false,
    hasPermission: !isPermErr && isStopped,
    needsSudoPassword: !isStopped && !noSudoAvailable,
    canFallbackRoot: isPermErr && noSudoAvailable,
    suUnavailable,
    currentUser,
    inDockerGroup,
    cmdPrefix,
    dockerRootDir: '',
    serverVersion: '',
    autoStartEnabled,
    hasSystemd,
    error: err3 || err1 || err2 || undefined,
  };
}

export async function addUserToDockerGroup(
  transport: AppSshTransport,
  sessionId: string,
  username: string,
  elevation?: DockerElevationAuth | string
): Promise<{ ok: boolean; output: string }> {
  return grantUserPermissions(
    transport,
    sessionId,
    username,
    { addDocker: true, addSudo: false },
    elevation
  );
}

export async function grantUserPermissions(
  transport: AppSshTransport,
  sessionId: string,
  username: string,
  options: { addDocker: boolean; addSudo: boolean },
  elevation?: DockerElevationAuth | string
): Promise<{ ok: boolean; output: string }> {
  const user = username.trim();
  if (!user) return { ok: false, output: 'Missing username' };
  const steps: string[] = [];
  if (options.addDocker) {
    steps.push(`usermod -aG docker ${shQuote(user)}`);
  }
  if (options.addSudo) {
    steps.push(
      `(if getent group sudo >/dev/null 2>&1; then usermod -aG sudo ${shQuote(user)}; elif getent group wheel >/dev/null 2>&1; then usermod -aG wheel ${shQuote(user)}; else printf '%s ALL=(ALL:ALL) ALL\\n' ${shQuote(user)} > /etc/sudoers.d/issh-${user.replace(/[^a-zA-Z0-9_-]/g, '_')} && chmod 440 /etc/sudoers.d/issh-${user.replace(/[^a-zA-Z0-9_-]/g, '_')}; fi)`
    );
  }
  if (steps.length === 0) return { ok: true, output: '' };
  const inner = `${steps.join(' && ')} && echo __ISSH_GRANT_OK__`;
  const runCmd = `if [ "$(id -u)" = "0" ]; then sh -c ${shQuote(inner)}; else ${buildElevatedExec(`sh -c ${shQuote(inner)}`, elevation)}; fi`;
  const res = await transport.exec(
    sessionId,
    `export PATH="/usr/local/bin:/usr/sbin:/sbin:$PATH"; ${runCmd} 2>&1`,
    { timeoutMs: 15_000 }
  );
  const combined = [res.stdout, res.stderr].filter(Boolean).join('\n');
  const hasOkMarker = combined.includes('__ISSH_GRANT_OK__');
  const cleanOutput = combined.replace(/__ISSH_GRANT_OK__/g, '').trim();
  return {
    ok: res.exitCode === 0 || (res.exitCode == null && hasOkMarker),
    output: cleanOutput,
  };
}

export async function listContainers(
  transport: AppSshTransport,
  sessionId: string,
  cmdPrefix: string,
  includeStats = true
): Promise<DockerContainerInfo[]> {
  const statsPart = includeStats
    ? `echo "===STATS==="; ${cmdPrefix} stats --no-stream --format '{{json .}}' 2>/dev/null || true`
    : '';
  const cmd = `export PATH="/usr/local/bin:/usr/sbin:/sbin:$PATH"
echo "===PS==="
${cmdPrefix} ps -a --no-trunc --format '{{json .}}' 2>/dev/null
${statsPart}`;

  const res = await transport.exec(sessionId, cmd, { timeoutMs: 20_000 });
  const [psPart = '', statsRaw = ''] = res.stdout.split('===STATS===');

  interface RawPs {
    ID: string;
    Names: string;
    Image: string;
    State: string;
    Status: string;
    Ports: string;
    Labels: string;
    CreatedAt: string;
  }
  interface RawStat {
    ID: string;
    Name: string;
    CPUPerc: string;
    MemUsage: string;
    MemPerc: string;
    NetIO: string;
  }

  const statsMap = new Map<string, RawStat>();
  for (const st of parseJsonLines<RawStat>(statsRaw)) {
    if (st.Name) statsMap.set(st.Name.replace(/^\//, ''), st);
    if (st.ID) statsMap.set(st.ID.slice(0, 12), st);
  }

  return parseJsonLines<RawPs>(psPart).map((c) => {
    const cleanName = (c.Names || '').replace(/^\//, '');
    const st = statsMap.get(cleanName) ?? statsMap.get((c.ID || '').slice(0, 12));
    let project: string | undefined;
    let composeConfigFiles: string | undefined;
    if (c.Labels) {
      const m = c.Labels.match(/(?:^|,)com\.docker\.compose\.project=([^,]+)/);
      if (m) project = m[1].trim();
      const cfMatch = c.Labels.match(
        /(?:^|,)com\.docker\.compose\.project\.config_files=([^,]+(?:,(?!com\.)[^,]+)*)/
      );
      if (cfMatch) {
        composeConfigFiles = cfMatch[1].trim();
      } else {
        const wdMatch = c.Labels.match(/(?:^|,)com\.docker\.compose\.project\.working_dir=([^,]+)/);
        if (wdMatch && wdMatch[1].trim()) {
          const wd = wdMatch[1].trim().replace(/\/+$/, '');
          composeConfigFiles = wd ? `${wd}/docker-compose.yml` : undefined;
        }
      }
    }
    const netBytes = parseNetIoBytes(st?.NetIO || '');
    return {
      id: c.ID,
      name: cleanName || c.ID.slice(0, 12),
      image: c.Image,
      state: (c.State || '').toLowerCase(),
      status: c.Status || '',
      ports: c.Ports || '',
      project,
      composeConfigFiles,
      createdAt: c.CreatedAt || '',
      cpuPercent: parsePercent(st?.CPUPerc),
      memUsage: st?.MemUsage ? st.MemUsage.split('/')[0].trim() : '',
      memPercent: parsePercent(st?.MemPerc),
      netIo: st?.NetIO || '',
      netRxTotalBytes: netBytes.rx,
      netTxTotalBytes: netBytes.tx,
    };
  });
}

export interface DockerStatSample {
  id: string;
  name: string;
  cpuPercent: number;
  memUsage: string;
  memPercent: number;
  netIo: string;
  netRxTotalBytes: number;
  netTxTotalBytes: number;
}

const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

/**
 * Parses a single JSON line emitted by persistent `docker stats --format '{{json .}}'`.
 */
export function parseDockerStatLine(rawLine: string): DockerStatSample | null {
  const cleaned = rawLine.replace(ANSI_ESCAPE_RE, '').replace(/\r/g, '').trim();
  if (!cleaned) return null;
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const obj = JSON.parse(cleaned.slice(start, end + 1)) as {
      ID?: string;
      Name?: string;
      CPUPerc?: string;
      MemUsage?: string;
      MemPerc?: string;
      NetIO?: string;
    };
    const id = (obj.ID || '').trim();
    const name = (obj.Name || '').replace(/^\//, '').trim();
    if (!id && !name) return null;
    const netBytes = parseNetIoBytes(obj.NetIO || '');
    return {
      id,
      name,
      cpuPercent: parsePercent(obj.CPUPerc),
      memUsage: obj.MemUsage ? obj.MemUsage.split('/')[0].trim() : '',
      memPercent: parsePercent(obj.MemPerc),
      netIo: obj.NetIO || '',
      netRxTotalBytes: netBytes.rx,
      netTxTotalBytes: netBytes.tx,
    };
  } catch {
    return null;
  }
}

/**
 * Builds a single long-lived streaming command for `docker stats`.
 * Avoids `exec` when cmdPrefix contains a pipe (e.g. `printf ... | sudo -S`).
 */
export function buildDockerStatsStreamCmd(cmdPrefix: string): string {
  const runner = cmdPrefix.includes('|') ? cmdPrefix : `exec ${cmdPrefix}`;
  return `export PATH="/usr/local/bin:/usr/sbin:/sbin:$PATH"; ${runner} stats --format '{{json .}}'`;
}

/**
 * Fallback for hosts with only docker-compose v1 (or without `docker compose ls --format json`):
 * reconstructs Compose projects from container labels.
 */
export function deriveComposeProjectsFromContainers(
  containers: DockerContainerInfo[]
): DockerComposeProject[] {
  const byProject = new Map<
    string,
    {
      configFiles: string;
      total: number;
      running: number;
      restarting: number;
      exited: number;
      paused: number;
      created: number;
      failed: boolean;
    }
  >();

  for (const c of containers) {
    if (!c.project) continue;
    let entry = byProject.get(c.project);
    if (!entry) {
      entry = {
        configFiles: '',
        total: 0,
        running: 0,
        restarting: 0,
        exited: 0,
        paused: 0,
        created: 0,
        failed: false,
      };
      byProject.set(c.project, entry);
    }
    if (!entry.configFiles && c.composeConfigFiles) {
      entry.configFiles = c.composeConfigFiles;
    }
    entry.total += 1;
    const st = (c.state || '').toLowerCase();
    if (st === 'running') entry.running += 1;
    else if (st === 'restarting') {
      entry.restarting += 1;
      entry.failed = true;
    } else if (st === 'paused') entry.paused += 1;
    else if (st === 'created') entry.created += 1;
    else {
      entry.exited += 1;
      if (st === 'dead') entry.failed = true;
    }
  }

  return Array.from(byProject.entries()).map(([name, info]) => {
    const parts: string[] = [];
    if (info.running > 0) parts.push(`running(${info.running})`);
    if (info.restarting > 0) parts.push(`restarting(${info.restarting})`);
    if (info.paused > 0) parts.push(`paused(${info.paused})`);
    if (info.created > 0) parts.push(`created(${info.created})`);
    if (info.exited > 0) parts.push(`exited(${info.exited})`);
    return {
      name,
      status: parts.join(', ') || 'unknown',
      configFiles: info.configFiles,
      containerCount: info.total,
      running: info.running > 0 || info.restarting > 0,
      failed: info.failed,
    };
  });
}

export async function listComposeProjects(
  transport: AppSshTransport,
  sessionId: string,
  cmdPrefix: string
): Promise<DockerComposeProject[]> {
  const cmd = `export PATH="/usr/local/bin:/usr/sbin:/sbin:$PATH"
${cmdPrefix} compose ls -a --format json 2>/dev/null || echo "[]"`;
  const res = await transport.exec(sessionId, cmd, { timeoutMs: 12_000 });
  const trimmed = res.stdout.trim();
  try {
    const parsed = JSON.parse(trimmed) as Array<{
      Name?: string;
      Status?: string;
      ConfigFiles?: string;
    }>;
    if (!Array.isArray(parsed)) return [];
    return parsed.map((p) => {
      const status = p.Status ?? '';
      const runningMatch = status.match(/running\((\d+)\)/i);
      const exitedMatch = status.match(/exited\((\d+)\)/i);
      const pausedMatch = status.match(/paused\((\d+)\)/i);
      const restartingMatch = status.match(/restarting\((\d+)\)/i);
      const createdMatch = status.match(/created\((\d+)\)/i);
      const runningCount = runningMatch ? Number(runningMatch[1]) : 0;
      const restartingCount = restartingMatch ? Number(restartingMatch[1]) : 0;
      const count =
        runningCount +
        (exitedMatch ? Number(exitedMatch[1]) : 0) +
        (pausedMatch ? Number(pausedMatch[1]) : 0) +
        restartingCount +
        (createdMatch ? Number(createdMatch[1]) : 0);
      const running = runningCount > 0 || restartingCount > 0;
      const failed = /dead|error|restarting/i.test(status);
      return {
        name: p.Name ?? 'unknown',
        status,
        configFiles: p.ConfigFiles ?? '',
        containerCount: count,
        running,
        failed,
      };
    });
  } catch {
    return [];
  }
}

export async function listImages(
  transport: AppSshTransport,
  sessionId: string,
  cmdPrefix: string,
  containers: DockerContainerInfo[]
): Promise<DockerImageInfo[]> {
  const cmd = `export PATH="/usr/local/bin:/usr/sbin:/sbin:$PATH"
${cmdPrefix} images --format '{{json .}}' 2>/dev/null`;
  const res = await transport.exec(sessionId, cmd, { timeoutMs: 12_000 });

  interface RawImg {
    ID: string;
    Repository: string;
    Tag: string;
    Size: string;
    CreatedSince: string;
    CreatedAt: string;
  }

  const usedImages = new Set(containers.map((c) => c.image));
  return parseJsonLines<RawImg>(res.stdout).map((img) => {
    const fullName =
      img.Tag && img.Tag !== '<none>' ? `${img.Repository}:${img.Tag}` : img.Repository;
    const inUse =
      usedImages.has(fullName) ||
      usedImages.has(img.Repository) ||
      usedImages.has(img.ID);
    return {
      id: img.ID,
      repository: img.Repository,
      tag: img.Tag,
      size: img.Size,
      createdSince: img.CreatedSince,
      createdAt: img.CreatedAt,
      inUse,
    };
  });
}

export async function listNetworks(
  transport: AppSshTransport,
  sessionId: string,
  cmdPrefix: string
): Promise<DockerNetworkInfo[]> {
  const cmd = `export PATH="/usr/local/bin:/usr/sbin:/sbin:$PATH"
ids=$(${cmdPrefix} network ls -q 2>/dev/null)
if [ -n "$ids" ]; then
  ${cmdPrefix} network inspect $ids 2>/dev/null
else
  echo "[]"
fi`;
  const res = await transport.exec(sessionId, cmd, { timeoutMs: 15_000 });
  try {
    const arr = JSON.parse(res.stdout.trim()) as Array<{
      Id?: string;
      Name?: string;
      Driver?: string;
      Scope?: string;
      IPAM?: { Config?: Array<{ Subnet?: string; Gateway?: string }> };
      Containers?: Record<string, { Name?: string; IPv4Address?: string }>;
    }>;
    if (!Array.isArray(arr)) return [];
    return arr.map((n) => {
      const cfg = n.IPAM?.Config?.[0];
      const containers = Object.entries(n.Containers ?? {}).map(([cid, info]) => ({
        id: cid.slice(0, 12),
        name: info.Name ?? cid.slice(0, 12),
        ipv4: (info.IPv4Address ?? '').split('/')[0],
      }));
      return {
        id: (n.Id ?? '').slice(0, 12),
        name: n.Name ?? '',
        driver: n.Driver ?? '--',
        scope: n.Scope ?? 'local',
        subnet: cfg?.Subnet ?? '',
        gateway: cfg?.Gateway ?? '',
        containers,
      };
    });
  } catch {
    return [];
  }
}

export async function inspectContainer(
  transport: AppSshTransport,
  sessionId: string,
  cmdPrefix: string,
  containerId: string
): Promise<DockerContainerDetail> {
  const res = await transport.exec(
    sessionId,
    `export PATH="/usr/local/bin:/usr/sbin:/sbin:$PATH"; ${cmdPrefix} inspect ${shQuote(containerId)}`,
    { timeoutMs: 12_000 }
  );
  const arr = JSON.parse(res.stdout.trim()) as Array<Record<string, unknown>>;
  const item = arr[0];
  if (!item) throw new Error('Container inspect returned empty');

  const cfg = (item.Config ?? {}) as Record<string, unknown>;
  const hostCfg = (item.HostConfig ?? {}) as Record<string, unknown>;
  const stateObj = (item.State ?? {}) as Record<string, unknown>;

  const ports: DockerPortMapping[] = [];
  const pb = (hostCfg.PortBindings ?? {}) as Record<
    string,
    Array<{ HostIp?: string; HostPort?: string }> | null
  >;
  for (const [key, bindings] of Object.entries(pb)) {
    const [containerPort, protoRaw = 'tcp'] = key.split('/');
    const protocol: 'tcp' | 'udp' = protoRaw === 'udp' ? 'udp' : 'tcp';
    for (const b of bindings ?? []) {
      ports.push({
        hostIp: b.HostIp ?? '',
        hostPort: b.HostPort ?? '',
        containerPort,
        protocol,
      });
    }
  }

  const mounts: DockerMountMapping[] = [];
  const rawMounts = (item.Mounts ?? []) as Array<{
    Source?: string;
    Destination?: string;
    RW?: boolean;
  }>;
  for (const m of rawMounts) {
    if (m.Source && m.Destination) {
      mounts.push({
        source: m.Source,
        destination: m.Destination,
        readOnly: m.RW === false,
      });
    }
  }

  const env: DockerEnvVar[] = ((cfg.Env ?? []) as string[]).map((line) => {
    const idx = line.indexOf('=');
    return idx === -1
      ? { key: line, value: '' }
      : { key: line.slice(0, idx), value: line.slice(idx + 1) };
  });

  const restartObj = (hostCfg.RestartPolicy ?? {}) as { Name?: string };

  return {
    id: String(item.Id ?? containerId),
    name: String(item.Name ?? '').replace(/^\//, ''),
    image: String(cfg.Image ?? ''),
    state: String(stateObj.Status ?? ''),
    status: stateObj.Running ? 'running' : String(stateObj.Status ?? 'exited'),
    created: String(item.Created ?? ''),
    restartPolicy: restartObj.Name || 'no',
    networkMode: String(hostCfg.NetworkMode ?? 'default'),
    privileged: Boolean(hostCfg.Privileged),
    ports,
    mounts,
    env,
    cmd: Array.isArray(cfg.Cmd) ? (cfg.Cmd as string[]) : [],
    entrypoint: Array.isArray(cfg.Entrypoint) ? (cfg.Entrypoint as string[]) : [],
    workingDir: String(cfg.WorkingDir ?? ''),
  };
}

/**
 * Generates a safe shell script that backs up the old container by renaming it,
 * launches the newly configured container, removes the backup on success,
 * or rolls back to the old container if `docker run` fails.
 */
export function buildSafeRebuildCommand(
  cmdPrefix: string,
  oldName: string,
  next: DockerContainerDetail
): string {
  const backupName = `${oldName}-issh-bak-${Date.now().toString(36)}`;
  const args: string[] = [`${cmdPrefix} run -d`, `--name ${shQuote(next.name)}`];

  if (next.restartPolicy && next.restartPolicy !== 'no') {
    args.push(`--restart ${shQuote(next.restartPolicy)}`);
  }
  if (next.networkMode && next.networkMode !== 'default' && next.networkMode !== 'bridge') {
    args.push(`--network ${shQuote(next.networkMode)}`);
  }
  if (next.privileged) {
    args.push('--privileged');
  }
  if (next.workingDir.trim()) {
    args.push(`-w ${shQuote(next.workingDir.trim())}`);
  }
  for (const p of next.ports) {
    if (!p.containerPort.trim()) continue;
    const hostPart = p.hostPort.trim()
      ? p.hostIp.trim()
        ? `${p.hostIp.trim()}:${p.hostPort.trim()}:`
        : `${p.hostPort.trim()}:`
      : '';
    args.push(`-p ${shQuote(`${hostPart}${p.containerPort.trim()}/${p.protocol}`)}`);
  }
  for (const m of next.mounts) {
    if (!m.source.trim() || !m.destination.trim()) continue;
    const ro = m.readOnly ? ':ro' : '';
    args.push(`-v ${shQuote(`${m.source.trim()}:${m.destination.trim()}${ro}`)}`);
  }
  for (const e of next.env) {
    if (!e.key.trim()) continue;
    args.push(`-e ${shQuote(`${e.key.trim()}=${e.value}`)}`);
  }
  args.push(shQuote(next.image));
  for (const c of next.cmd) {
    args.push(shQuote(c));
  }

  const runCmd = args.join(' ');
  return [
    `${cmdPrefix} stop ${shQuote(oldName)} 2>/dev/null || true`,
    `${cmdPrefix} rename ${shQuote(oldName)} ${shQuote(backupName)}`,
    `if ${runCmd}; then`,
    `  ${cmdPrefix} rm -f ${shQuote(backupName)} >/dev/null 2>&1 || true`,
    `  echo "[ISSH] Container rebuilt successfully."`,
    `else`,
    `  echo "[ISSH] Rebuild failed, rolling back to previous container..."`,
    `  ${cmdPrefix} rm -f ${shQuote(next.name)} >/dev/null 2>&1 || true`,
    `  ${cmdPrefix} rename ${shQuote(backupName)} ${shQuote(oldName)}`,
    `  ${cmdPrefix} start ${shQuote(oldName)} >/dev/null 2>&1 || true`,
    `  exit 1`,
    `fi`,
  ].join('\n');
}

function parsePullCountValue(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim().toUpperCase().replace(/\+$/, '');
  if (!s) return undefined;
  const match = s.match(/^(\d+(?:\.\d+)?)([KMB]?)$/);
  if (!match) return undefined;
  const num = Number(match[1]);
  if (!Number.isFinite(num)) return undefined;
  switch (match[2]) {
    case 'B':
      return Math.round(num * 1_000_000_000);
    case 'M':
      return Math.round(num * 1_000_000);
    case 'K':
      return Math.round(num * 1_000);
    default:
      return Math.round(num);
  }
}

function sanitizeLogoUrl(raw: unknown): string | undefined {
  const url =
    typeof raw === 'string'
      ? raw.trim()
      : raw && typeof raw === 'object'
        ? ((raw as { small?: string; large?: string }).small ||
            (raw as { small?: string; large?: string }).large ||
            '').trim()
        : '';
  if (!url) return undefined;
  // Docker Hub returns generic gravatar placeholders when a repo has no custom icon
  if (/gravatar\.com\/avatar/i.test(url)) return undefined;
  return url;
}

export async function searchDockerRegistry(
  transport: AppSshTransport,
  sessionId: string,
  cmdPrefix: string,
  query: string,
  page = 1,
  pageSize = 20
): Promise<DockerRegistrySearchPage> {
  const q = query.trim();
  const safePage = Math.max(1, Math.floor(page));
  const safeSize = Math.max(10, Math.min(100, Math.floor(pageSize)));
  const fromOffset = (safePage - 1) * safeSize;

  const execHttpGet = async (url: string): Promise<string> => {
    const fetchCmd = `
if command -v curl >/dev/null 2>&1; then
  curl -fsSL --max-time 12 ${shQuote(url)} 2>/dev/null
elif command -v wget >/dev/null 2>&1; then
  wget -qO- --timeout=12 ${shQuote(url)} 2>/dev/null
fi`;
    const apiRes = await transport.exec(sessionId, fetchCmd, { timeoutMs: 16_000 });
    return apiRes.stdout.trim();
  };

  // 1. Prefer Docker Hub v3 Catalog Search API (returns real official logos & popularity ordering)
  const v3Url = q
    ? `https://hub.docker.com/api/search/v3/catalog/search?query=${encodeURIComponent(q)}&from=${fromOffset}&size=${safeSize}&type=image`
    : `https://hub.docker.com/api/search/v3/catalog/search?query=&from=${fromOffset}&size=${safeSize}&type=image&official=true`;

  try {
    const rawV3 = await execHttpGet(v3Url);
    if (rawV3.startsWith('{')) {
      const parsedV3 = JSON.parse(rawV3) as {
        total?: number;
        results?: Array<{
          id?: string;
          name?: string;
          slug?: string;
          short_description?: string;
          star_count?: number;
          pull_count?: number | string | null;
          publisher?: { name?: string };
          logo_url?: { small?: string; large?: string } | string | null;
          rate_plans?: Array<{
            repositories?: Array<{
              name?: string;
              namespace?: string;
              pull_count?: number | string | null;
              is_official?: boolean;
            }>;
          }>;
        }>;
      };
      if (Array.isArray(parsedV3.results)) {
        const results: DockerRegistrySearchItem[] = parsedV3.results
          .map((r) => {
            const firstRepo = r.rate_plans?.[0]?.repositories?.[0];
            const isOfficial =
              Boolean(firstRepo?.is_official) ||
              firstRepo?.namespace === 'library' ||
              r.publisher?.name === 'library' ||
              Boolean(r.id?.startsWith('library/'));
            const name =
              r.slug ||
              r.name ||
              (firstRepo?.namespace && firstRepo.namespace !== 'library'
                ? `${firstRepo.namespace}/${firstRepo.name ?? ''}`
                : firstRepo?.name) ||
              '';
            const pullCount =
              parsePullCountValue(r.pull_count) ??
              parsePullCountValue(firstRepo?.pull_count);
            return {
              name,
              description: r.short_description || '',
              starCount: Number(r.star_count) || 0,
              pullCount,
              isOfficial,
              logoUrl: sanitizeLogoUrl(r.logo_url),
              hubUrl: getDockerHubUrl(name, isOfficial),
            };
          })
          .filter((item) => Boolean(item.name));
        return {
          count: typeof parsedV3.total === 'number' ? parsedV3.total : results.length,
          page: safePage,
          pageSize: safeSize,
          results,
        };
      }
    }
  } catch {
    // Fall back to v2 API below
  }

  // 2. Fallback: Docker Hub v2 Search API
  const apiUrl = q
    ? `https://hub.docker.com/v2/search/repositories/?query=${encodeURIComponent(q)}&page=${safePage}&page_size=${safeSize}`
    : `https://hub.docker.com/v2/repositories/library/?page=${safePage}&page_size=${safeSize}&ordering=-pull_count`;

  try {
    const raw = await execHttpGet(apiUrl);
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw) as {
        count?: number;
        results?: Array<{
          repo_name?: string;
          name?: string;
          namespace?: string;
          short_description?: string;
          description?: string;
          star_count?: number;
          pull_count?: number;
          is_official?: boolean;
          logo_url?: { small?: string; large?: string } | string;
        }>;
      };
      if (Array.isArray(parsed.results)) {
        const results: DockerRegistrySearchItem[] = parsed.results.map((r) => {
          const isOfficial = Boolean(r.is_official) || r.namespace === 'library';
          const name =
            r.repo_name ||
            (r.namespace && r.namespace !== 'library' ? `${r.namespace}/${r.name}` : r.name) ||
            '';
          return {
            name,
            description: r.short_description || r.description || '',
            starCount: Number(r.star_count) || 0,
            pullCount: typeof r.pull_count === 'number' ? r.pull_count : undefined,
            isOfficial,
            logoUrl: sanitizeLogoUrl(r.logo_url),
            hubUrl: getDockerHubUrl(name, isOfficial),
          };
        });
        return {
          count: typeof parsed.count === 'number' ? parsed.count : results.length,
          page: safePage,
          pageSize: safeSize,
          results,
        };
      }
    }
  } catch {
    // Fall back to `docker search` below
  }

  // 2. Fallback: native `docker search` CLI
  if (!q) {
    return { count: 0, page: 1, pageSize: safeSize, results: [] };
  }
  const res = await transport.exec(
    sessionId,
    `export PATH="/usr/local/bin:/usr/sbin:/sbin:$PATH"; ${cmdPrefix} search --no-trunc --limit 100 --format '{{json .}}' ${shQuote(q)}`,
    { timeoutMs: 25_000 }
  );
  interface RawSearch {
    Name: string;
    Description: string;
    StarCount: string | number;
    IsOfficial: string | boolean;
  }
  const all = parseJsonLines<RawSearch>(res.stdout).map((item) => {
    const isOfficial =
      item.IsOfficial === true || item.IsOfficial === '[OK]' || item.IsOfficial === 'true';
    return {
      name: item.Name,
      description: item.Description ?? '',
      starCount: Number(item.StarCount) || 0,
      isOfficial,
      hubUrl: getDockerHubUrl(item.Name, isOfficial),
    };
  });
  const start = (safePage - 1) * safeSize;
  return {
    count: all.length,
    page: safePage,
    pageSize: safeSize,
    results: all.slice(start, start + safeSize),
  };
}

/**
 * Fetches available tags for a Docker Hub repository via the target SSH host,
 * ordered by most recently updated (up to 100 tags).
 */
export async function fetchDockerImageTags(
  transport: AppSshTransport,
  sessionId: string,
  repoName: string
): Promise<string[]> {
  const clean = repoName.trim().replace(/^docker\.io\//, '');
  if (!clean) return ['latest'];
  const [ns, repo] = clean.includes('/')
    ? [clean.split('/')[0], clean.split('/').slice(1).join('/')]
    : ['library', clean];
  const url = `https://hub.docker.com/v2/repositories/${encodeURIComponent(ns)}/${encodeURIComponent(repo)}/tags?page_size=100&ordering=last_updated`;
  const cmd = `
if command -v curl >/dev/null 2>&1; then
  curl -fsSL --max-time 12 ${shQuote(url)} 2>/dev/null
elif command -v wget >/dev/null 2>&1; then
  wget -qO- --timeout=12 ${shQuote(url)} 2>/dev/null
fi`;
  try {
    const res = await transport.exec(sessionId, cmd, { timeoutMs: 15_000 });
    const raw = res.stdout.trim();
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw) as { results?: Array<{ name?: string }> };
      const tags = (parsed.results ?? [])
        .map((t) => t.name)
        .filter((n): n is string => Boolean(n));
      if (tags.length > 0) return tags;
    }
  } catch {
    // ignore
  }
  return ['latest'];
}

export async function readDaemonMirrors(
  transport: AppSshTransport,
  sessionId: string,
  elevation?: DockerElevationAuth | string
): Promise<string[]> {
  const sudoCat = buildElevatedExec('cat /etc/docker/daemon.json', elevation);
  const res = await transport.exec(
    sessionId,
    `cat /etc/docker/daemon.json 2>/dev/null || ${sudoCat} 2>/dev/null || echo "{}"`,
    { timeoutMs: 10_000 }
  );
  try {
    const parsed = JSON.parse(res.stdout.trim() || '{}') as {
      'registry-mirrors'?: unknown;
    };
    if (Array.isArray(parsed['registry-mirrors'])) {
      return parsed['registry-mirrors'].filter((v): v is string => typeof v === 'string');
    }
  } catch {
    // ignore malformed json
  }
  return [];
}

export async function writeDaemonMirrors(
  transport: AppSshTransport,
  sessionId: string,
  mirrors: string[],
  restartDaemon: boolean,
  elevation?: DockerElevationAuth | string
): Promise<{ ok: boolean; output: string }> {
  const sudoCat = buildElevatedExec('cat /etc/docker/daemon.json', elevation);
  const readRes = await transport.exec(
    sessionId,
    `cat /etc/docker/daemon.json 2>/dev/null || ${sudoCat} 2>/dev/null || echo "{}"`,
    { timeoutMs: 10_000 }
  );
  let doc: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(readRes.stdout.trim() || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      doc = parsed as Record<string, unknown>;
    }
  } catch {
    doc = {};
  }

  const clean = mirrors.map((m) => m.trim()).filter(Boolean);
  if (clean.length > 0) {
    doc['registry-mirrors'] = clean;
  } else {
    delete doc['registry-mirrors'];
  }

  const nextJson = JSON.stringify(doc, null, 2) + '\n';
  const b64 = btoa(unescape(encodeURIComponent(nextJson)));
  const runAsRoot = (cmd: string) =>
    `if [ "$(id -u)" = "0" ]; then ${cmd}; else ${buildElevatedExec(cmd, elevation)}; fi`;
  const restartCmd = restartDaemon
    ? `&& (${runAsRoot('systemctl restart docker 2>&1')} || ${runAsRoot('service docker restart 2>&1')})`
    : '';
  const script = `
TMPF="/tmp/.issh_daemon_$$.json"
printf '%s' ${shQuote(b64)} | base64 -d > "$TMPF"
${runAsRoot('mkdir -p /etc/docker')}
[ -f /etc/docker/daemon.json ] && ${runAsRoot('cp /etc/docker/daemon.json /etc/docker/daemon.json.issh.bak')}
${runAsRoot('cp "$TMPF" /etc/docker/daemon.json')} ${restartCmd}
RET=$?
rm -f "$TMPF" 2>/dev/null || true
exit $RET
`;
  const res = await transport.exec(sessionId, script, { timeoutMs: 30_000 });
  return {
    ok: res.exitCode === 0,
    output: [res.stdout, res.stderr].filter(Boolean).join('\n'),
  };
}

export async function readDockerProxy(
  transport: AppSshTransport,
  sessionId: string,
  elevation?: DockerElevationAuth | string
): Promise<DockerProxyConfig> {
  const sudoCat = buildElevatedExec('cat /etc/systemd/system/docker.service.d/http-proxy.conf', elevation);
  const res = await transport.exec(
    sessionId,
    `cat /etc/systemd/system/docker.service.d/http-proxy.conf 2>/dev/null || ${sudoCat} 2>/dev/null || true`,
    { timeoutMs: 10_000 }
  );
  const txt = res.stdout;
  const extract = (key: string) => {
    const m = txt.match(new RegExp(`${key}=([^"\\s]+)`));
    return m ? m[1] : '';
  };
  const httpProxy = extract('HTTP_PROXY');
  const httpsProxy = extract('HTTPS_PROXY');
  const noProxy = extract('NO_PROXY') || 'localhost,127.0.0.1';
  return {
    enabled: Boolean(httpProxy || httpsProxy),
    httpProxy,
    httpsProxy,
    noProxy,
  };
}

export async function writeDockerProxy(
  transport: AppSshTransport,
  sessionId: string,
  cfg: DockerProxyConfig,
  elevation?: DockerElevationAuth | string
): Promise<{ ok: boolean; output: string }> {
  const filePath = '/etc/systemd/system/docker.service.d/http-proxy.conf';
  const runAsRoot = (cmd: string) =>
    `if [ "$(id -u)" = "0" ]; then ${cmd}; else ${buildElevatedExec(cmd, elevation)}; fi`;
  if (!cfg.enabled || (!cfg.httpProxy.trim() && !cfg.httpsProxy.trim())) {
    const res = await transport.exec(
      sessionId,
      `${runAsRoot(`rm -f ${filePath}`)} && ${runAsRoot('systemctl daemon-reload')} && ${runAsRoot('systemctl restart docker')}`,
      { timeoutMs: 30_000 }
    );
    return {
      ok: res.exitCode === 0,
      output: [res.stdout, res.stderr].filter(Boolean).join('\n'),
    };
  }

  const lines = ['[Service]'];
  if (cfg.httpProxy.trim()) lines.push(`Environment="HTTP_PROXY=${cfg.httpProxy.trim()}"`);
  if (cfg.httpsProxy.trim()) lines.push(`Environment="HTTPS_PROXY=${cfg.httpsProxy.trim()}"`);
  if (cfg.noProxy.trim()) lines.push(`Environment="NO_PROXY=${cfg.noProxy.trim()}"`);
  const content = lines.join('\n') + '\n';
  const b64 = btoa(unescape(encodeURIComponent(content)));

  const script = `
TMPF="/tmp/.issh_proxy_$$.conf"
printf '%s' ${shQuote(b64)} | base64 -d > "$TMPF"
${runAsRoot('mkdir -p /etc/systemd/system/docker.service.d')}
${runAsRoot(`cp "$TMPF" ${filePath}`)} && ${runAsRoot('systemctl daemon-reload')} && ${runAsRoot('systemctl restart docker')}
RET=$?
rm -f "$TMPF" 2>/dev/null || true
exit $RET
`;
  const res = await transport.exec(sessionId, script, { timeoutMs: 30_000 });
  return {
    ok: res.exitCode === 0,
    output: [res.stdout, res.stderr].filter(Boolean).join('\n'),
  };
}
