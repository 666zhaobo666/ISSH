import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Box,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Container,
  Copy,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FileCode2,
  FolderOpen,
  FolderOutput,
  Globe,
  HardDrive,
  Info,
  Layers,
  LayoutGrid,
  Loader2,
  Lock,
  MoreHorizontal,
  Network,
  Play,
  Plus,
  Power,
  RefreshCw,
  RotateCw,
  ScrollText,
  Search,
  Server,
  Settings,
  Square,
  Store,
  Terminal,
  Trash2,
  UploadCloud,
  X,
} from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { ConnectionStatus, HostConfig, SftpEntry } from '@issh/core';
import type { AppSshTransport } from '../transport';
import { isTauriRuntime } from '../transport/runtime';
import {
  buildDockerStatsStreamCmd,
  buildElevatedExec,
  buildSafeRebuildCommand,
  deriveComposeProjectsFromContainers,
  formatPullCount,
  getDockerHubUrl,
  grantUserPermissions,
  inspectContainer,
  listComposeProjects,
  listContainers,
  listImages,
  listNetworks,
  normalizeDockerCommand,
  parseDockerStatLine,
  probeDockerEnv,
  searchDockerRegistry,
  shQuote,
  type DockerComposeProject,
  type DockerContainerInfo,
  type DockerElevationAuth,
  type DockerEnvStatus,
  type DockerStatSample,
  type DockerImageInfo,
  type DockerNetworkInfo,
  type DockerRegistrySearchItem,
} from '../docker/dockerClient';
import { DockerCommandModal } from './DockerCommandModal';
import { DockerContainerDetailModal } from './DockerContainerDetailModal';
import { DockerRegistrySettingsModal } from './DockerRegistrySettingsModal';
import { DockerAppIcon, DockerSmoothChart, DockerTagPickerModal } from './DockerVisuals';
import { RemoteFolderPicker } from './RemoteFolderPicker';
import { useDialog } from './DialogProvider';
import { useI18n } from '../i18n';
import { useDeviceLayout } from '../hooks/useDeviceLayout';

export interface DockerHostTabRef {
  tabId: string;
  host: HostConfig;
  displayName?: string;
  sessionId: string | null;
  status: ConnectionStatus;
  localShell?: unknown;
}

interface DockerManagerPaneProps {
  active?: boolean;
  tabs: DockerHostTabRef[];
  activeTabId: string | null;
  savedHosts: HostConfig[];
  transport: AppSshTransport;
  onConnectHost: (host: HostConfig) => Promise<string> | void;
  onCloseTab?: (tabId: string) => void;
  onOpenContainerTerminal: (tabId: string, command: string) => void;
}

type DockerSubTab =
  | 'overview'
  | 'containers'
  | 'compose'
  | 'images'
  | 'registry'
  | 'networks';

interface DockerHostCache {
  env: DockerEnvStatus | null;
  containers: DockerContainerInfo[];
  projects: DockerComposeProject[];
  images: DockerImageInfo[];
  networks: DockerNetworkInfo[];
  cpuHistory: number[];
  memHistory: number[];
  netRxHistory: number[];
  netTxHistory: number[];
  lastNetTotals?: { rx: number; tx: number; at: number };
  lastContainerNet?: Record<string, { rx: number; tx: number; at: number }>;
  loaded: boolean;
}

const EMPTY_CACHE: DockerHostCache = {
  env: null,
  containers: [],
  projects: [],
  images: [],
  networks: [],
  cpuHistory: [],
  memHistory: [],
  netRxHistory: [],
  netTxHistory: [],
  loaded: false,
};

const POPULAR_IMAGES: DockerRegistrySearchItem[] = [
  { name: 'nginx', description: 'Official build of Nginx.', starCount: 21451, pullCount: 1_000_000_000, isOfficial: true, hubUrl: 'https://hub.docker.com/_/nginx' },
  { name: 'redis', description: 'Redis is the world\'s fastest data platform for caching, vector search, and NoSQL databases.', starCount: 13649, pullCount: 1_000_000_000, isOfficial: true, hubUrl: 'https://hub.docker.com/_/redis' },
  { name: 'postgres', description: 'The PostgreSQL object-relational database system provides reliability and data integrity.', starCount: 15072, pullCount: 1_000_000_000, isOfficial: true, hubUrl: 'https://hub.docker.com/_/postgres' },
  { name: 'alpine', description: 'A minimal Docker image based on Alpine Linux with a complete package index and only 5 MB in size!', starCount: 11588, pullCount: 1_000_000_000, isOfficial: true, hubUrl: 'https://hub.docker.com/_/alpine' },
  { name: 'ubuntu', description: 'Ubuntu is a Debian-based Linux operating system based on free software.', starCount: 17885, pullCount: 1_000_000_000, isOfficial: true, hubUrl: 'https://hub.docker.com/_/ubuntu' },
  { name: 'python', description: 'Python is an interpreted, interactive, object-oriented, open-source programming language.', starCount: 10563, pullCount: 1_000_000_000, isOfficial: true, hubUrl: 'https://hub.docker.com/_/python' },
  { name: 'mysql', description: 'MySQL is a widely used, open-source relational database management system (RDBMS).', starCount: 15800, pullCount: 1_000_000_000, isOfficial: true, hubUrl: 'https://hub.docker.com/_/mysql' },
  { name: 'busybox', description: 'Busybox base image.', starCount: 3526, pullCount: 1_000_000_000, isOfficial: true, hubUrl: 'https://hub.docker.com/_/busybox' },
];

function buildPaginationItems(current: number, totalPages: number): Array<number | '...'> {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }
  const items: Array<number | '...'> = [1];
  const left = Math.max(2, current - 1);
  const right = Math.min(totalPages - 1, current + 1);
  if (left > 2) items.push('...');
  for (let p = left; p <= right; p += 1) items.push(p);
  if (right < totalPages - 1) items.push('...');
  items.push(totalPages);
  return items;
}

function formatKBps(bytesPerSec?: number): string {
  const kb = (bytesPerSec ?? 0) / 1024;
  return kb >= 1024 ? `${(kb / 1024).toFixed(2)}MB/s` : `${kb.toFixed(2)}KB/s`;
}

export function DockerManagerPane({
  active = true,
  tabs,
  activeTabId,
  savedHosts,
  transport,
  onConnectHost,
  onCloseTab,
  onOpenContainerTerminal,
}: DockerManagerPaneProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const dialog = useDialog();

  const sshTabs = useMemo(
    () =>
      tabs.filter(
        (t) =>
          !t.localShell &&
          (t.host.protocol ?? 'ssh') === 'ssh' &&
          (t.status === 'connected' || t.status === 'connecting')
      ),
    [tabs]
  );

  const savedSshHosts = useMemo(
    () => savedHosts.filter((h) => (h.protocol ?? 'ssh') === 'ssh'),
    [savedHosts]
  );

  const { mode: deviceMode, isTouch } = useDeviceLayout();
  const isPhone = deviceMode === 'phone';
  const [pagerViewportEl, setPagerViewportEl] = useState<HTMLDivElement | null>(null);
  const pagerTrackRef = useRef<HTMLDivElement | null>(null);
  const subTabBarRef = useRef<HTMLElement | null>(null);
  const subTabBtnRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const panelRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const swipeDragRef = useRef<{
    startX: number;
    startY: number;
    startAt: number;
    lastX: number;
    lastAt: number;
    vx: number;
    width: number;
    startIdx: number;
    axis: 'pending' | 'x' | 'y';
  } | null>(null);
  const [selectedTabId, setSelectedTabId] = useState<string | null>(null);
  const pendingSelectTabIdRef = useRef<string | null>(null);
  const [subTab, setSubTab] = useState<DockerSubTab>('overview');
  const subTabRef = useRef<DockerSubTab>('overview');
  subTabRef.current = subTab;
  const [cacheByTab, setCacheByTab] = useState<Record<string, DockerHostCache>>({});
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const [connectMenuPos, setConnectMenuPos] = useState<{ left: number; top: number } | null>(null);

  // Sub-tab search & menus
  const [containerQuery, setContainerQuery] = useState('');
  const [composeQuery, setComposeQuery] = useState('');
  const [imageQuery, setImageQuery] = useState('');
  const [registryQuery, setRegistryQuery] = useState('');
  const [registryResults, setRegistryResults] = useState<DockerRegistrySearchItem[]>(POPULAR_IMAGES);
  const [registryTotal, setRegistryTotal] = useState<number>(POPULAR_IMAGES.length);
  const [registryPage, setRegistryPage] = useState<number>(1);
  const [registryPageSize, setRegistryPageSize] = useState<number>(20);
  const [registryJumpInput, setRegistryJumpInput] = useState<string>('');
  const [searchingRegistry, setSearchingRegistry] = useState(false);
  const [tagPickerImage, setTagPickerImage] = useState<string | null>(null);
  const [registrySettingsMenuOpen, setRegistrySettingsMenuOpen] = useState(false);
  const [registrySettingsMode, setRegistrySettingsMode] = useState<'mirrors' | 'proxy' | null>(null);

  // Multi-line command install box in Registry tab
  const [installCmdInput, setInstallCmdInput] = useState('');

  // Container action menus & modals
  const [containerMenu, setContainerMenu] = useState<{
    container: DockerContainerInfo;
    left: number;
    top: number;
  } | null>(null);
  const [detailContainer, setDetailContainer] = useState<DockerContainerInfo | null>(null);
  const [logsModal, setLogsModal] = useState<{
    containerId: string;
    name: string;
    content: string;
    loading: boolean;
    tail: number;
  } | null>(null);
  const [expandedNetworks, setExpandedNetworks] = useState<Set<string>>(() => new Set());

  // Compose YAML editor modal & remote folder picker
  const [composeEditor, setComposeEditor] = useState<{
    mode: 'edit' | 'create';
    projectName: string;
    filePath: string;
    content: string;
    loading: boolean;
  } | null>(null);
  const [composeFolderPicker, setComposeFolderPicker] = useState<{
    initialPath: string;
    currentPath: string;
  } | null>(null);
  const folderCacheBySessionRef = useRef<Map<string, Map<string, SftpEntry[]>>>(new Map());
  const homeDirBySessionRef = useRef<Map<string, string>>(new Map());

  // Quick Add Container modal
  const [addContainerModal, setAddContainerModal] = useState<{
    name: string;
    image: string;
    ports: string;
    volumes: string;
    env: string;
    restart: string;
  } | null>(null);

  // Windowed real-time command execution modal
  const [cmdModal, setCmdModal] = useState<{
    title: string;
    command: string;
  } | null>(null);

  // Service & container power toggle busy indicators
  const [serviceBusy, setServiceBusy] = useState(false);
  const [togglingContainerIds, setTogglingContainerIds] = useState<Set<string>>(() => new Set());

  // Auto-select a connected/connecting SSH tab, prioritizing newly connected host
  useEffect(() => {
    const pendingId = pendingSelectTabIdRef.current;
    if (pendingId && sshTabs.some((t) => t.tabId === pendingId)) {
      pendingSelectTabIdRef.current = null;
      setSelectedTabId(pendingId);
      return;
    }
    if (selectedTabId && sshTabs.some((t) => t.tabId === selectedTabId)) {
      return;
    }
    if (activeTabId && sshTabs.some((t) => t.tabId === activeTabId)) {
      setSelectedTabId(activeTabId);
    } else if (sshTabs.length > 0) {
      setSelectedTabId(sshTabs[0].tabId);
    } else {
      setSelectedTabId(null);
    }
  }, [sshTabs, activeTabId, selectedTabId]);

  // Prune cache only when an SSH tab is closed
  useEffect(() => {
    const validIds = new Set(tabs.map((t) => t.tabId));
    setCacheByTab((prev) => {
      let changed = false;
      const next: Record<string, DockerHostCache> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (validIds.has(k)) next[k] = v;
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [tabs]);

  // Close popovers on outside click
  useEffect(() => {
    if (!containerMenu && !registrySettingsMenuOpen && !connectMenuPos) return;
    const onDocClick = () => {
      setContainerMenu(null);
      setRegistrySettingsMenuOpen(false);
      setConnectMenuPos(null);
    };
    window.addEventListener('click', onDocClick);
    return () => window.removeEventListener('click', onDocClick);
  }, [containerMenu, registrySettingsMenuOpen, connectMenuPos]);

  const currentTab = sshTabs.find((t) => t.tabId === selectedTabId) ?? null;
  const currentSessionId = currentTab?.status === 'connected' ? currentTab.sessionId : null;
  const currentCache: DockerHostCache = currentTab
    ? (cacheByTab[currentTab.tabId] ?? EMPTY_CACHE)
    : EMPTY_CACHE;

  const pollingTabsRef = useRef<Set<string>>(new Set());
  const elevationByTabRef = useRef<Record<string, DockerElevationAuth>>({});
  const [elevationByTab, setElevationByTab] = useState<Record<string, DockerElevationAuth>>({});
  const [elevationModeByTab, setElevationModeByTab] = useState<Record<string, 'sudo' | 'su'>>({});
  const [elevationInput, setElevationInput] = useState('');
  const [elevationShowPassword, setElevationShowPassword] = useState(false);
  const [elevationSubmitting, setElevationSubmitting] = useState(false);
  const [elevationError, setElevationError] = useState<string | null>(null);
  const [grantModal, setGrantModal] = useState<{
    sessionId: string;
    targetUser: string;
    elevation?: DockerElevationAuth;
    addDocker: boolean;
    addSudo: boolean;
    busy: boolean;
  } | null>(null);
  const [dockerNotice, setDockerNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const dockerGroupPromptedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    setElevationInput('');
    setElevationError(null);
    setElevationShowPassword(false);
  }, [selectedTabId]);

  useEffect(() => {
    if (!dockerNotice) return;
    const t = window.setTimeout(() => setDockerNotice(null), 5000);
    return () => window.clearTimeout(t);
  }, [dockerNotice]);

  const getHostDefaultPassword = (host: HostConfig): string | undefined => {
    if (host.auth.type === 'password' && host.auth.password) return host.auth.password;
    if (host.auth.type === 'auto' && host.auth.password) return host.auth.password;
    return undefined;
  };

  const cacheByTabRef = useRef<Record<string, DockerHostCache>>({});
  cacheByTabRef.current = cacheByTab;

  const refreshHostDocker = useCallback(
    async (
      tab: DockerHostTabRef,
      manual = false,
      overrideElevation?: DockerElevationAuth,
      statsOnly = false
    ): Promise<DockerEnvStatus | null> => {
      if (!tab.sessionId || tab.status !== 'connected') return null;
      if (!manual && pollingTabsRef.current.has(tab.tabId)) return null;
      pollingTabsRef.current.add(tab.tabId);
      if (manual) setManualRefreshing(true);
      try {
        const cached = cacheByTabRef.current[tab.tabId];
        const canFastStats =
          statsOnly &&
          !manual &&
          overrideElevation === undefined &&
          Boolean(cached?.loaded && cached.env?.installed && cached.env?.running && cached.env?.hasPermission);

        let env: DockerEnvStatus;
        if (canFastStats && cached?.env) {
          env = cached.env;
        } else {
          const defaultPw = getHostDefaultPassword(tab.host);
          const effectiveElevation: DockerElevationAuth | undefined =
            overrideElevation !== undefined
              ? overrideElevation
              : (elevationByTabRef.current[tab.tabId] ??
                (defaultPw ? { kind: 'sudo', password: defaultPw } : undefined));
          env = await probeDockerEnv(transport, tab.sessionId, effectiveElevation);
          if (
            env.hasPermission &&
            effectiveElevation &&
            (env.cmdPrefix.includes('sudo -S') || env.cmdPrefix.includes('_ISSH_RPW='))
          ) {
            const prevAuth = elevationByTabRef.current[tab.tabId];
            if (
              !prevAuth ||
              prevAuth.kind !== effectiveElevation.kind ||
              prevAuth.password !== effectiveElevation.password
            ) {
              elevationByTabRef.current[tab.tabId] = effectiveElevation;
              setElevationByTab((prev) => ({ ...prev, [tab.tabId]: effectiveElevation }));
            }
          }
          if (!env.installed || !env.running || !env.hasPermission) {
            setCacheByTab((prev) => ({
              ...prev,
              [tab.tabId]: {
                ...(prev[tab.tabId] ?? EMPTY_CACHE),
                env,
                loaded: true,
              },
            }));
            return env;
          }
        }

        let rawContainers: DockerContainerInfo[];
        let projects: DockerComposeProject[];
        let networks: DockerNetworkInfo[];
        let images: DockerImageInfo[];

        if (canFastStats && cached) {
          rawContainers = await listContainers(transport, tab.sessionId, env.cmdPrefix, true);
          projects = cached.projects;
          networks = cached.networks;
          images = cached.images;
        } else {
          const [cList, rawProjects, nList] = await Promise.all([
            listContainers(transport, tab.sessionId, env.cmdPrefix, true),
            listComposeProjects(transport, tab.sessionId, env.cmdPrefix),
            listNetworks(transport, tab.sessionId, env.cmdPrefix),
          ]);
          rawContainers = cList;
          projects =
            rawProjects.length > 0
              ? rawProjects
              : deriveComposeProjectsFromContainers(rawContainers);
          networks = nList;
          images = await listImages(transport, tab.sessionId, env.cmdPrefix, rawContainers);
        }

        const now = Date.now();
        const totalCpu = Math.min(
          100,
          rawContainers.reduce((acc, c) => acc + c.cpuPercent, 0)
        );
        const totalMem = Math.min(
          100,
          rawContainers.reduce((acc, c) => acc + c.memPercent, 0)
        );
        const totalRxBytes = rawContainers.reduce((acc, c) => acc + (c.netRxTotalBytes || 0), 0);
        const totalTxBytes = rawContainers.reduce((acc, c) => acc + (c.netTxTotalBytes || 0), 0);

        setCacheByTab((prev) => {
          const old = prev[tab.tabId] ?? EMPTY_CACHE;
          const prevNet = old.lastNetTotals;
          let rxKBps = 0;
          let txKBps = 0;
          if (prevNet && now > prevNet.at) {
            const dtSec = Math.max(0.5, (now - prevNet.at) / 1000);
            rxKBps = Math.max(0, totalRxBytes - prevNet.rx) / dtSec / 1024;
            txKBps = Math.max(0, totalTxBytes - prevNet.tx) / dtSec / 1024;
          }

          const nextContainerNet: Record<string, { rx: number; tx: number; at: number }> = {};
          const containers = rawContainers.map((c) => {
            const prevC = old.lastContainerNet?.[c.id];
            let netRxBytesPerSec = 0;
            let netTxBytesPerSec = 0;
            if (prevC && now > prevC.at) {
              const dtSec = Math.max(0.5, (now - prevC.at) / 1000);
              netRxBytesPerSec = Math.max(0, (c.netRxTotalBytes || 0) - prevC.rx) / dtSec;
              netTxBytesPerSec = Math.max(0, (c.netTxTotalBytes || 0) - prevC.tx) / dtSec;
            }
            nextContainerNet[c.id] = {
              rx: c.netRxTotalBytes || 0,
              tx: c.netTxTotalBytes || 0,
              at: now,
            };
            return { ...c, netRxBytesPerSec, netTxBytesPerSec };
          });

          return {
            ...prev,
            [tab.tabId]: {
              env,
              containers,
              projects,
              images,
              networks,
              cpuHistory: [...old.cpuHistory.slice(-29), totalCpu],
              memHistory: [...old.memHistory.slice(-29), totalMem],
              netRxHistory: [...old.netRxHistory.slice(-29), rxKBps],
              netTxHistory: [...old.netTxHistory.slice(-29), txKBps],
              lastNetTotals: { rx: totalRxBytes, tx: totalTxBytes, at: now },
              lastContainerNet: nextContainerNet,
              loaded: true,
            },
          };
        });
        return env;
      } catch (err) {
        const errEnv: DockerEnvStatus = {
          installed: false,
          running: false,
          hasPermission: false,
          cmdPrefix: 'docker',
          dockerRootDir: '',
          serverVersion: '',
          autoStartEnabled: null,
          hasSystemd: false,
          error: err instanceof Error ? err.message : String(err),
        };
        setCacheByTab((prev) => ({
          ...prev,
          [tab.tabId]: {
            ...(prev[tab.tabId] ?? EMPTY_CACHE),
            env: errEnv,
            loaded: true,
          },
        }));
        return errEnv;
      } finally {
        pollingTabsRef.current.delete(tab.tabId);
        if (manual) setManualRefreshing(false);
      }
    },
    [transport]
  );

  // Load once when a tab is first viewed in Docker panel (never reloads on tab switch!)
  const loadingTabIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!active || !currentTab || currentTab.status !== 'connected' || !currentTab.sessionId) return;
    if (currentCache.loaded || loadingTabIdsRef.current.has(currentTab.tabId)) return;
    loadingTabIdsRef.current.add(currentTab.tabId);
    void refreshHostDocker(currentTab, false).finally(() => {
      loadingTabIdsRef.current.delete(currentTab.tabId);
    });
  }, [active, currentTab, currentCache.loaded, refreshHostDocker]);

  // Persistent single-channel `docker stats` stream (Desktop & Android Tauri) with
  // graceful fallback to lightweight polling on Web or `su` PTY elevation:
  // - 1s UI flush when Docker view is active (true 1-second chart ticks, ~80% lower server CPU)
  // - 5s UI flush when switched away (Terminal/Files/AI) so charts stay continuous with minimal overhead
  // - Full metadata (containers/compose/images/networks) syncs quietly every 30s or after actions
  const isModalEditingOpen = Boolean(
    detailContainer ||
      composeEditor ||
      registrySettingsMode ||
      cmdModal ||
      logsModal ||
      grantModal
  );
  const activeRef = useRef(active);
  activeRef.current = active;
  const isModalEditingOpenRef = useRef(isModalEditingOpen);
  isModalEditingOpenRef.current = isModalEditingOpen;

  const canStreamDockerStats = Boolean(
    isTauriRuntime() &&
      currentCache.loaded &&
      currentTab &&
      currentTab.status === 'connected' &&
      currentTab.sessionId &&
      currentCache.env?.running &&
      currentCache.env?.hasPermission &&
      !currentCache.env.cmdPrefix.includes('_ISSH_RPW=')
  );

  // 1) Persistent streaming monitor (Tauri Desktop / Android)
  useEffect(() => {
    if (
      !canStreamDockerStats ||
      !currentTab ||
      !currentTab.sessionId ||
      !currentCache.env?.cmdPrefix
    ) {
      return;
    }

    const tabId = currentTab.tabId;
    const sessionId = currentTab.sessionId;
    const cmdPrefix = currentCache.env.cmdPrefix;
    const streamId = `docker-stats-${tabId}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    let disposed = false;
    let unlistenData: UnlistenFn | null = null;
    let unlistenDone: UnlistenFn | null = null;
    let retryTimer: number | null = null;
    let lineRemainder = '';
    const latestByKey = new Map<string, DockerStatSample>();
    let hasNewSample = false;
    let lastFlushAt = 0;

    const flushStatsToState = () => {
      if (disposed || isModalEditingOpenRef.current) return;
      const now = Date.now();
      const minGap = activeRef.current ? 950 : 4800;
      if (now - lastFlushAt < minGap) return;
      if (!hasNewSample && latestByKey.size === 0) return;
      lastFlushAt = now;
      hasNewSample = false;

      // Snapshot samples so state updater is pure
      const snap = new Map(latestByKey);
      setCacheByTab((prev) => {
        const old = prev[tabId];
        if (!old || !old.loaded) return prev;

        const nextContainerNet: Record<string, { rx: number; tx: number; at: number }> = {
          ...(old.lastContainerNet ?? {}),
        };
        let totalCpu = 0;
        let totalMem = 0;
        let totalRxBytes = 0;
        let totalTxBytes = 0;

        const nextContainers = old.containers.map((c) => {
          const st = snap.get(c.name) ?? snap.get(c.id.slice(0, 12)) ?? snap.get(c.id);
          if (!st) {
            if (c.state === 'running') {
              totalCpu += c.cpuPercent;
              totalMem += c.memPercent;
              totalRxBytes += c.netRxTotalBytes || 0;
              totalTxBytes += c.netTxTotalBytes || 0;
            }
            return c;
          }
          totalCpu += st.cpuPercent;
          totalMem += st.memPercent;
          totalRxBytes += st.netRxTotalBytes;
          totalTxBytes += st.netTxTotalBytes;

          const prevC = old.lastContainerNet?.[c.id];
          let netRxBytesPerSec = c.netRxBytesPerSec ?? 0;
          let netTxBytesPerSec = c.netTxBytesPerSec ?? 0;
          if (prevC && now > prevC.at) {
            const dtSec = Math.max(0.5, (now - prevC.at) / 1000);
            netRxBytesPerSec = Math.max(0, st.netRxTotalBytes - prevC.rx) / dtSec;
            netTxBytesPerSec = Math.max(0, st.netTxTotalBytes - prevC.tx) / dtSec;
          }
          nextContainerNet[c.id] = {
            rx: st.netRxTotalBytes,
            tx: st.netTxTotalBytes,
            at: now,
          };
          return {
            ...c,
            cpuPercent: st.cpuPercent,
            memUsage: st.memUsage || c.memUsage,
            memPercent: st.memPercent,
            netIo: st.netIo || c.netIo,
            netRxTotalBytes: st.netRxTotalBytes,
            netTxTotalBytes: st.netTxTotalBytes,
            netRxBytesPerSec,
            netTxBytesPerSec,
          };
        });

        const prevNet = old.lastNetTotals;
        let rxKBps = 0;
        let txKBps = 0;
        if (prevNet && now > prevNet.at) {
          const dtSec = Math.max(0.5, (now - prevNet.at) / 1000);
          rxKBps = Math.max(0, totalRxBytes - prevNet.rx) / dtSec / 1024;
          txKBps = Math.max(0, totalTxBytes - prevNet.tx) / dtSec / 1024;
        }

        return {
          ...prev,
          [tabId]: {
            ...old,
            containers: nextContainers,
            cpuHistory: [...old.cpuHistory.slice(-29), Math.min(100, totalCpu)],
            memHistory: [...old.memHistory.slice(-29), Math.min(100, totalMem)],
            netRxHistory: [...old.netRxHistory.slice(-29), rxKBps],
            netTxHistory: [...old.netTxHistory.slice(-29), txKBps],
            lastNetTotals: { rx: totalRxBytes, tx: totalTxBytes, at: now },
            lastContainerNet: nextContainerNet,
          },
        };
      });
    };

    const startStream = async () => {
      if (disposed) return;
      try {
        await invoke('ssh_exec_stream', {
          sessionId,
          streamId,
          command: buildDockerStatsStreamCmd(cmdPrefix),
        });
      } catch {
        if (!disposed) {
          retryTimer = window.setTimeout(() => void startStream(), 4000);
        }
      }
    };

    void (async () => {
      unlistenData = await listen<{
        streamId: string;
        chunk: string;
        isStderr: boolean;
      }>('ssh-exec-stream-data', (ev) => {
        if (disposed || ev.payload.streamId !== streamId || ev.payload.isStderr) return;
        const combined = lineRemainder + ev.payload.chunk;
        const lines = combined.split('\n');
        lineRemainder = lines.pop() ?? '';
        for (const ln of lines) {
          const sample = parseDockerStatLine(ln);
          if (!sample) continue;
          if (sample.name) latestByKey.set(sample.name, sample);
          if (sample.id) latestByKey.set(sample.id.slice(0, 12), sample);
          hasNewSample = true;
        }
      });

      unlistenDone = await listen<{ streamId: string }>('ssh-exec-stream-done', (ev) => {
        if (disposed || ev.payload.streamId !== streamId) return;
        retryTimer = window.setTimeout(() => void startStream(), 3000);
      });

      if (!disposed) {
        await startStream();
      }
    })();

    // Fixed 1s UI tick checks activeRef (1s active / 5s away) without restarting the SSH stream
    const uiFlushTimer = window.setInterval(flushStatsToState, 1000);
    // Low-frequency metadata refresh (30s) to keep container list / images / networks fresh
    const metaTimer = window.setInterval(() => {
      if (!disposed && !isModalEditingOpenRef.current) {
        void refreshHostDocker(currentTab, false, undefined, false);
      }
    }, 30_000);

    return () => {
      disposed = true;
      window.clearInterval(uiFlushTimer);
      window.clearInterval(metaTimer);
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      unlistenData?.();
      unlistenDone?.();
      void invoke('ssh_exec_stream_cancel', { streamId }).catch(() => {});
    };
  }, [
    canStreamDockerStats,
    currentTab,
    currentCache.env?.cmdPrefix,
    refreshHostDocker,
  ]);

  // 2) Fallback lightweight polling (Web mode or `su` PTY elevation where streaming is unavailable)
  useEffect(() => {
    if (
      canStreamDockerStats ||
      !currentCache.loaded ||
      !currentTab ||
      currentTab.status !== 'connected' ||
      !currentTab.sessionId ||
      !currentCache.env?.running ||
      isModalEditingOpen
    ) {
      return;
    }
    const intervalMs = active ? 1000 : 5000;
    let tick = 0;
    const timer = window.setInterval(() => {
      tick += 1;
      void refreshHostDocker(currentTab, false, undefined, tick % 10 !== 0);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [
    canStreamDockerStats,
    active,
    currentTab,
    currentCache.loaded,
    currentCache.env?.running,
    isModalEditingOpen,
    refreshHostDocker,
  ]);

  const cmdPrefix = currentCache.env?.cmdPrefix || 'docker';
  const currentElevation = currentTab ? elevationByTab[currentTab.tabId] : undefined;
  const buildInteractiveExecCmd = (containerName: string) => {
    const inner = `docker exec -it ${shQuote(containerName)} sh -c 'command -v bash >/dev/null && exec bash || exec sh'`;
    if (cmdPrefix.includes('_ISSH_RPW=')) {
      return `su -c ${shQuote(inner)} root\n`;
    }
    if (cmdPrefix.includes('sudo')) {
      return `sudo ${inner}\n`;
    }
    return `${inner}\n`;
  };

  const activeElevationMode: 'sudo' | 'su' = currentTab
    ? (elevationModeByTab[currentTab.tabId] ??
      (currentCache.env?.canFallbackRoot ? 'su' : 'sudo'))
    : 'sudo';

  const handleSubmitElevation = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!currentTab || !currentSessionId || elevationSubmitting) return;
    const pw = elevationInput;
    if (!pw) return;
    const mode = activeElevationMode;
    setElevationSubmitting(true);
    setElevationError(null);
    const targetUser = currentCache.env?.currentUser || currentTab.host.username;
    try {
      const auth: DockerElevationAuth = { kind: mode, password: pw };
      const env = await refreshHostDocker(currentTab, true, auth);
      if (env?.hasPermission) {
        setElevationInput('');
        setElevationError(null);
        if (
          !env.inDockerGroup &&
          targetUser &&
          targetUser !== 'root' &&
          !dockerGroupPromptedRef.current.has(currentTab.tabId)
        ) {
          dockerGroupPromptedRef.current.add(currentTab.tabId);
          setGrantModal({
            sessionId: currentSessionId,
            targetUser,
            elevation: auth,
            addDocker: true,
            addSudo: false,
            busy: false,
          });
        }
        return;
      }

      if (mode === 'su' && env?.suUnavailable) {
        setElevationError(
          isEn
            ? 'In-session root elevation requires python3 and su on target host.'
            : '目标主机缺少 python3 或 su，无法在当前连接内提权。'
        );
        return;
      }

      if (mode === 'sudo' && env?.canFallbackRoot) {
        setElevationModeByTab((prev) => ({ ...prev, [currentTab.tabId]: 'su' }));
        setElevationError(
          isEn
            ? 'Current user is not in sudoers. Switched to root password.'
            : '当前用户无 sudo 权限，已自动切换为 root 密码提权。'
        );
        return;
      }

      setElevationError(
        mode === 'sudo'
          ? isEn
            ? 'Incorrect sudo password'
            : 'sudo 密码错误'
          : isEn
            ? 'Incorrect root password'
            : 'root 密码错误'
      );
    } finally {
      setElevationSubmitting(false);
    }
  };

  const handleConfirmGrantPermissions = async () => {
    if (!grantModal || grantModal.busy) return;
    if (!grantModal.addDocker && !grantModal.addSudo) {
      setGrantModal(null);
      return;
    }
    setGrantModal((prev) => (prev ? { ...prev, busy: true } : null));
    try {
      const res = await grantUserPermissions(
        transport,
        grantModal.sessionId,
        grantModal.targetUser,
        { addDocker: grantModal.addDocker, addSudo: grantModal.addSudo },
        grantModal.elevation
      );
      if (res.ok) {
        setDockerNotice({
          kind: 'ok',
          text: isEn
            ? `Granted. Takes effect on next SSH login as ${grantModal.targetUser}.`
            : `已授权，下次使用 ${grantModal.targetUser} 重连后生效`,
        });
        setGrantModal(null);
      } else {
        setDockerNotice({
          kind: 'err',
          text: res.output || (isEn ? 'Failed to grant permissions.' : '授权失败'),
        });
        setGrantModal((prev) => (prev ? { ...prev, busy: false } : null));
      }
    } catch (err) {
      setDockerNotice({
        kind: 'err',
        text: err instanceof Error ? err.message : String(err),
      });
      setGrantModal((prev) => (prev ? { ...prev, busy: false } : null));
    }
  };

  const openCommandModal = (title: string, command: string) => {
    setCmdModal({ title, command });
  };

  const handleToggleDockerService = async () => {
    if (!currentTab || !currentSessionId || !currentCache.env) return;
    setServiceBusy(true);
    const action = currentCache.env.running ? 'stop' : 'start';
    const runAsRoot = (cmd: string) =>
      `if [ "$(id -u)" = "0" ]; then ${cmd}; else ${buildElevatedExec(cmd, currentElevation)}; fi`;
    try {
      await transport.exec(
        currentSessionId,
        `${runAsRoot(`systemctl ${action} docker 2>&1`)} || ${runAsRoot(`service docker ${action} 2>&1`)}`,
        { timeoutMs: 25_000 }
      );
      await refreshHostDocker(currentTab, false);
    } finally {
      setServiceBusy(false);
    }
  };

  const handleToggleDockerAutostart = async () => {
    if (!currentTab || !currentSessionId || currentCache.env?.autoStartEnabled === null) return;
    setServiceBusy(true);
    const action = currentCache.env?.autoStartEnabled ? 'disable' : 'enable';
    const runAsRoot = (cmd: string) =>
      `if [ "$(id -u)" = "0" ]; then ${cmd}; else ${buildElevatedExec(cmd, currentElevation)}; fi`;
    try {
      await transport.exec(
        currentSessionId,
        runAsRoot(`systemctl ${action} docker 2>&1`),
        { timeoutMs: 15_000 }
      );
      await refreshHostDocker(currentTab, false);
    } finally {
      setServiceBusy(false);
    }
  };

  const handleToggleContainer = async (c: DockerContainerInfo) => {
    if (!currentTab || !currentSessionId || togglingContainerIds.has(c.id)) return;
    setTogglingContainerIds((prev) => new Set(prev).add(c.id));
    try {
      const action = c.state === 'running' ? 'stop' : 'start';
      await transport.exec(
        currentSessionId,
        `export PATH="/usr/local/bin:/usr/sbin:/sbin:$PATH"; ${cmdPrefix} ${action} ${shQuote(c.id)}`,
        { timeoutMs: 25_000 }
      );
      await refreshHostDocker(currentTab, false);
    } finally {
      setTogglingContainerIds((prev) => {
        const next = new Set(prev);
        next.delete(c.id);
        return next;
      });
    }
  };

  const handleRestartContainer = async (c: DockerContainerInfo) => {
    if (!currentTab || !currentSessionId || togglingContainerIds.has(c.id)) return;
    setTogglingContainerIds((prev) => new Set(prev).add(c.id));
    try {
      await transport.exec(
        currentSessionId,
        `export PATH="/usr/local/bin:/usr/sbin:/sbin:$PATH"; ${cmdPrefix} restart ${shQuote(c.id)}`,
        { timeoutMs: 25_000 }
      );
      await refreshHostDocker(currentTab, false);
    } finally {
      setTogglingContainerIds((prev) => {
        const next = new Set(prev);
        next.delete(c.id);
        return next;
      });
    }
  };

  const handleDeleteContainer = async (c: DockerContainerInfo) => {
    if (!currentTab || !currentSessionId) return;
    const ok = await dialog.confirm({
      title: isEn ? 'Delete Container' : '删除容器',
      message: isEn
        ? `Force remove container "${c.name}"?`
        : `确定强制删除容器「${c.name}」吗？`,
      confirmText: isEn ? 'Delete' : '删除',
      danger: true,
    });
    if (!ok) return;
    await transport.exec(
      currentSessionId,
      `export PATH="/usr/local/bin:/usr/sbin:/sbin:$PATH"; ${cmdPrefix} rm -f ${shQuote(c.id)}`,
      { timeoutMs: 20_000 }
    );
    await refreshHostDocker(currentTab, false);
  };

  const handleViewLogs = async (c: { id: string; name: string }, tail = 300) => {
    if (!currentSessionId) return;
    setLogsModal({ containerId: c.id, name: c.name, content: '', loading: true, tail });
    try {
      const res = await transport.exec(
        currentSessionId,
        `export PATH="/usr/local/bin:/usr/sbin:/sbin:$PATH"; ${cmdPrefix} logs --tail ${tail} --timestamps ${shQuote(c.id)} 2>&1`,
        { timeoutMs: 20_000 }
      );
      const combined = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
      setLogsModal({
        containerId: c.id,
        name: c.name,
        content: combined || (isEn ? '(No logs yet)' : '（该容器暂无输出日志）'),
        loading: false,
        tail,
      });
    } catch (err) {
      setLogsModal({
        containerId: c.id,
        name: c.name,
        content: err instanceof Error ? err.message : String(err),
        loading: false,
        tail,
      });
    }
  };

  const handleDuplicateContainer = async (c: DockerContainerInfo) => {
    if (!currentSessionId) return;
    try {
      const detail = await inspectContainer(transport, currentSessionId, cmdPrefix, c.id);
      setAddContainerModal({
        name: `${detail.name}-copy`,
        image: detail.image,
        ports: detail.ports
          .map((p) => (p.hostPort ? `${p.hostPort}:${p.containerPort}` : p.containerPort))
          .join(', '),
        volumes: detail.mounts.map((m) => `${m.source}:${m.destination}`).join(', '),
        env: detail.env
          .filter((e) => !e.key.startsWith('PATH'))
          .map((e) => `${e.key}=${e.value}`)
          .join('\n'),
        restart: detail.restartPolicy || 'unless-stopped',
      });
    } catch {
      setAddContainerModal({
        name: `${c.name}-copy`,
        image: c.image,
        ports: '',
        volumes: '',
        env: '',
        restart: 'unless-stopped',
      });
    }
  };

  const handleExportContainer = async (c: DockerContainerInfo) => {
    if (!currentSessionId) return;
    const targetPath = await dialog.prompt({
      title: isEn ? `Export Container "${c.name}"` : `导出容器「${c.name}」`,
      defaultValue: `/tmp/${c.name}.tar`,
      placeholder: '/tmp/container.tar',
      confirmText: isEn ? 'Export' : '导出',
    });
    if (!targetPath?.trim()) return;
    openCommandModal(
      isEn ? `Export Container: ${c.name}` : `导出容器: ${c.name}`,
      `${cmdPrefix} export -o ${shQuote(targetPath.trim())} ${shQuote(c.id)} && ls -lh ${shQuote(targetPath.trim())}`
    );
  };

  const handleUpdateContainer = async (c: DockerContainerInfo) => {
    if (!currentSessionId) return;
    if (c.project) {
      const matchedProject = currentCache.projects.find((p) => p.name === c.project);
      const cfgFiles = matchedProject ? parseComposeFiles(matchedProject.configFiles) : [];
      if (cfgFiles.length > 0) {
        const fArgs = cfgFiles.map((f) => `-f ${shQuote(f)}`).join(' ');
        const projFlag = `-p ${shQuote(c.project)}`;
        openCommandModal(
          isEn ? `Update Container: ${c.name}` : `更新容器: ${c.name}`,
          `${cmdPrefix} compose ${projFlag} ${fArgs} pull && ${cmdPrefix} compose ${projFlag} ${fArgs} up -d`
        );
        return;
      }
    }

    try {
      const detail = await inspectContainer(transport, currentSessionId, cmdPrefix, c.id);
      const rebuildCmd = buildSafeRebuildCommand(cmdPrefix, detail.name, detail);
      openCommandModal(
        isEn ? `Update Container: ${c.name}` : `更新容器: ${c.name}`,
        `${cmdPrefix} pull ${shQuote(detail.image)} && ${rebuildCmd}`
      );
    } catch (err) {
      setDockerNotice({
        kind: 'err',
        text: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleRunAddContainer = () => {
    if (!addContainerModal || !addContainerModal.image.trim()) return;
    const args: string[] = [`${cmdPrefix} run -d`];
    if (addContainerModal.name.trim()) {
      args.push(`--name ${shQuote(addContainerModal.name.trim())}`);
    }
    if (addContainerModal.restart && addContainerModal.restart !== 'no') {
      args.push(`--restart ${shQuote(addContainerModal.restart)}`);
    }
    for (const p of addContainerModal.ports.split(/[,\n]/).map((s) => s.trim()).filter(Boolean)) {
      args.push(`-p ${shQuote(p)}`);
    }
    for (const v of addContainerModal.volumes.split(/[,\n]/).map((s) => s.trim()).filter(Boolean)) {
      args.push(`-v ${shQuote(v)}`);
    }
    for (const e of addContainerModal.env.split('\n').map((s) => s.trim()).filter(Boolean)) {
      args.push(`-e ${shQuote(e)}`);
    }
    args.push(shQuote(addContainerModal.image.trim()));
    const cmd = args.join(' ');
    const title = isEn
      ? `Create Container: ${addContainerModal.name || addContainerModal.image}`
      : `创建容器: ${addContainerModal.name || addContainerModal.image}`;
    setAddContainerModal(null);
    openCommandModal(title, cmd);
  };

  const handleParseAndInstall = () => {
    const parsed = normalizeDockerCommand(installCmdInput);
    if (!parsed.normalizedCommand) return;
    let finalCmd = parsed.normalizedCommand;
    if (cmdPrefix !== 'docker' && /^docker\b/.test(finalCmd)) {
      finalCmd = finalCmd.replace(/^docker\b/, cmdPrefix);
    }
    openCommandModal(
      isEn ? `Install: ${parsed.summary}` : `解析并安装: ${parsed.summary}`,
      finalCmd
    );
  };

  const handleSearchRegistry = useCallback(
    async (page = 1, pageSize = registryPageSize, queryOverride?: string) => {
      if (!currentSessionId) return;
      const q = (queryOverride ?? registryQuery).trim();
      setSearchingRegistry(true);
      try {
        const res = await searchDockerRegistry(
          transport,
          currentSessionId,
          cmdPrefix,
          q,
          page,
          pageSize
        );
        if (res.results.length === 0 && !q) {
          setRegistryResults(POPULAR_IMAGES);
          setRegistryTotal(POPULAR_IMAGES.length);
          setRegistryPage(1);
        } else {
          setRegistryResults(res.results);
          setRegistryTotal(res.count);
          setRegistryPage(res.page);
          setRegistryPageSize(res.pageSize);
        }
      } catch {
        if (!q) {
          setRegistryResults(POPULAR_IMAGES);
          setRegistryTotal(POPULAR_IMAGES.length);
          setRegistryPage(1);
        } else {
          setRegistryResults([]);
          setRegistryTotal(0);
        }
      } finally {
        setSearchingRegistry(false);
      }
    },
    [cmdPrefix, currentSessionId, registryPageSize, registryQuery, transport]
  );

  // Auto-load popular Docker Hub catalog (page 1) once when entering Registry sub-tab
  const registryLoadedSessionRef = useRef<string | null>(null);
  useEffect(() => {
    if (subTab !== 'registry' || !currentSessionId || !currentCache.env?.installed) return;
    if (registryLoadedSessionRef.current === currentSessionId) return;
    registryLoadedSessionRef.current = currentSessionId;
    void handleSearchRegistry(1, registryPageSize, registryQuery);
  }, [subTab, currentSessionId, currentCache.env?.installed, handleSearchRegistry, registryPageSize, registryQuery]);

  const parseComposeFiles = (configFiles: string): string[] =>
    configFiles
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

  const handleOpenComposeEditor = async (project: DockerComposeProject) => {
    if (!currentSessionId) return;
    const firstFile = parseComposeFiles(project.configFiles)[0];
    if (!firstFile) return;
    setComposeEditor({
      mode: 'edit',
      projectName: project.name,
      filePath: firstFile,
      content: '',
      loading: true,
    });
    const res = await transport.exec(
      currentSessionId,
      `cat ${shQuote(firstFile)} 2>/dev/null || ${buildElevatedExec(`cat ${shQuote(firstFile)}`, currentElevation)} 2>/dev/null`,
      { timeoutMs: 10_000 }
    );
    setComposeEditor({
      mode: 'edit',
      projectName: project.name,
      filePath: firstFile,
      content: res.stdout,
      loading: false,
    });
  };

  const handleToggleComposeProject = (project: DockerComposeProject) => {
    const cfgFiles = parseComposeFiles(project.configFiles);
    const firstFile = cfgFiles[0];
    const dir = firstFile && firstFile.includes('/') ? firstFile.slice(0, firstFile.lastIndexOf('/')) || '/' : '';
    const fArgs = cfgFiles.map((f) => `-f ${shQuote(f)}`).join(' ');
    const projFlag = `-p ${shQuote(project.name)}`;

    if (project.running) {
      // Stop ALL containers belonging to this compose project (by compose project + label fallback)
      const parts = [
        'export PATH="/usr/local/bin:/usr/sbin:/sbin:$PATH"',
        firstFile
          ? `(if [ -f ${shQuote(firstFile)} ]; then cd ${shQuote(dir)} && ${cmdPrefix} compose ${projFlag} ${fArgs} stop; else ${cmdPrefix} compose ${projFlag} stop; fi) || true`
          : `${cmdPrefix} compose ${projFlag} stop || true`,
        `IDS=$(${cmdPrefix} ps -q --filter label=com.docker.compose.project=${shQuote(project.name)})`,
        `if [ -n "$IDS" ]; then ${cmdPrefix} stop $IDS; fi`,
      ];
      openCommandModal(
        isEn ? `Stop Project: ${project.name}` : `停止项目: ${project.name}`,
        parts.join('\n')
      );
    } else {
      // Start ALL containers belonging to this compose project
      const fallbackStart = `IDS=$(${cmdPrefix} ps -aq --filter label=com.docker.compose.project=${shQuote(project.name)}); if [ -n "$IDS" ]; then ${cmdPrefix} start $IDS; fi`;
      const parts = [
        'export PATH="/usr/local/bin:/usr/sbin:/sbin:$PATH"',
        firstFile
          ? `if [ -f ${shQuote(firstFile)} ]; then cd ${shQuote(dir)} && ${cmdPrefix} compose ${projFlag} ${fArgs} up -d; else ${cmdPrefix} compose ${projFlag} start || (${fallbackStart}); fi`
          : `${cmdPrefix} compose ${projFlag} start || (${fallbackStart})`,
      ];
      openCommandModal(
        isEn ? `Start Project: ${project.name}` : `启动项目: ${project.name}`,
        parts.join('\n')
      );
    }
  };

  const handleDeleteComposeProject = async (project: DockerComposeProject) => {
    const cfgFiles = parseComposeFiles(project.configFiles);
    const firstFile = cfgFiles[0];
    const dir = firstFile && firstFile.includes('/') ? firstFile.slice(0, firstFile.lastIndexOf('/')) || '/' : '';
    const filesNote =
      cfgFiles.length > 0
        ? isEn
          ? `\nYAML file(s) to remove:\n${cfgFiles.join('\n')}`
          : `\n同时将删除以下配置文件：\n${cfgFiles.join('\n')}`
        : '';

    const ok = await dialog.confirm({
      title: isEn ? 'Delete Compose Project' : '彻底删除 Compose 项目',
      message: isEn
        ? `Permanently delete Compose project "${project.name}" and ALL its containers (${project.containerCount}), networks, volumes, and YAML files?${filesNote}`
        : `确定彻底删除 Compose 项目「${project.name}」吗？\n将停止并删除全部关联容器（${project.containerCount} 个）、网络、数据卷以及 YAML 配置文件，此操作不可恢复！${filesNote}`,
      confirmText: isEn ? 'Delete Completely' : '彻底删除',
      danger: true,
    });
    if (!ok) return;

    const fArgs = cfgFiles.map((f) => `-f ${shQuote(f)}`).join(' ');
    const projFlag = `-p ${shQuote(project.name)}`;
    const lines: string[] = [
      'export PATH="/usr/local/bin:/usr/sbin:/sbin:$PATH"',
      firstFile
        ? `(if [ -f ${shQuote(firstFile)} ]; then cd ${shQuote(dir)} && ${cmdPrefix} compose ${projFlag} ${fArgs} down -v --remove-orphans; else ${cmdPrefix} compose ${projFlag} down -v --remove-orphans; fi) || true`
        : `${cmdPrefix} compose ${projFlag} down -v --remove-orphans || true`,
      `IDS=$(${cmdPrefix} ps -aq --filter label=com.docker.compose.project=${shQuote(project.name)})`,
      `if [ -n "$IDS" ]; then ${cmdPrefix} rm -f -v $IDS || true; fi`,
      `NETS=$(${cmdPrefix} network ls -q --filter label=com.docker.compose.project=${shQuote(project.name)})`,
      `if [ -n "$NETS" ]; then ${cmdPrefix} network rm $NETS || true; fi`,
    ];

    for (const f of cfgFiles) {
      lines.push(
        `rm -f ${shQuote(f)} 2>/dev/null || ${buildElevatedExec(`rm -f ${shQuote(f)}`, currentElevation)} 2>/dev/null || true`
      );
      const parentDir = f.includes('/') ? f.slice(0, f.lastIndexOf('/')) || '/' : '';
      if (parentDir && parentDir !== '/' && parentDir !== '/root' && parentDir !== '/home' && parentDir !== '/opt') {
        lines.push(
          `if [ -d ${shQuote(parentDir)} ] && [ ${shQuote(parentDir)} != "$HOME" ]; then rmdir ${shQuote(parentDir)} 2>/dev/null || ${buildElevatedExec(`rmdir ${shQuote(parentDir)}`, currentElevation)} 2>/dev/null || true; fi`
        );
      }
    }

    openCommandModal(
      isEn ? `Delete Project: ${project.name}` : `彻底删除项目: ${project.name}`,
      lines.join('\n')
    );
  };

  const handleOpenComposeFolderPicker = async () => {
    if (!currentSessionId) return;
    let initialDir = '';
    if (composeEditor?.filePath) {
      initialDir = composeEditor.filePath.replace(/\/[^/]+$/, '') || '/';
    } else {
      const cachedHome = homeDirBySessionRef.current.get(currentSessionId);
      if (cachedHome) {
        initialDir = cachedHome;
      } else {
        try {
          const res = await transport.exec(currentSessionId, 'printf "%s" "$HOME"', {
            timeoutMs: 8_000,
          });
          const home = res.stdout.trim();
          initialDir = home.startsWith('/') ? home : '/';
          homeDirBySessionRef.current.set(currentSessionId, initialDir);
        } catch {
          initialDir = '/';
        }
      }
    }
    setComposeFolderPicker({ initialPath: initialDir, currentPath: initialDir });
  };

  const handleSaveComposeAndDeploy = () => {
    if (!composeEditor || !composeEditor.filePath.trim()) return;
    const b64 = btoa(unescape(encodeURIComponent(composeEditor.content)));
    const file = composeEditor.filePath.trim();
    const dir = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) || '/' : '.';
    const cmd = [
      `mkdir -p ${shQuote(dir)}`,
      `printf '%s' ${shQuote(b64)} | base64 -d > ${shQuote(file)}`,
      `cd ${shQuote(dir)} && ${cmdPrefix} compose -f ${shQuote(file)} up -d`,
    ].join(' && ');
    const title = isEn
      ? `Deploy Compose: ${composeEditor.projectName || dir}`
      : `部署 Compose 项目: ${composeEditor.projectName || dir}`;
    setComposeEditor(null);
    openCommandModal(title, cmd);
  };

  const handleCreateNetwork = async () => {
    if (!currentTab || !currentSessionId) return;
    const name = await dialog.prompt({
      title: isEn ? 'Create Docker Network' : '新增 Docker 网络',
      placeholder: isEn ? 'Network name (e.g. app-net)' : '输入网络名称（如 app-net）',
      confirmText: isEn ? 'Create' : '创建',
    });
    if (!name?.trim()) return;
    openCommandModal(
      isEn ? `Create Network: ${name.trim()}` : `新增网络: ${name.trim()}`,
      `${cmdPrefix} network create ${shQuote(name.trim())}`
    );
  };

  const navItems: Array<{ id: DockerSubTab; zh: string; en: string; icon: typeof LayoutGrid }> = [
    { id: 'overview', zh: '概览', en: 'Overview', icon: LayoutGrid },
    { id: 'containers', zh: '容器', en: 'Containers', icon: Box },
    { id: 'compose', zh: 'Compose', en: 'Compose', icon: Layers },
    { id: 'images', zh: '本地镜像', en: 'Local Images', icon: Container },
    { id: 'registry', zh: '镜像仓库', en: 'Registry', icon: Store },
    { id: 'networks', zh: '网络', en: 'Networks', icon: Network },
  ];
  const subTabIds: DockerSubTab[] = [
    'overview',
    'containers',
    'compose',
    'images',
    'registry',
    'networks',
  ];
  const activeSubTabIdx = Math.max(0, subTabIds.indexOf(subTab));

  const prefersReducedMotion =
    typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const PAGER_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';

  const snapTrackToIndex = useCallback(
    (idx: number, durationMs = 280) => {
      const track = pagerTrackRef.current;
      if (!track) return;
      const ms = prefersReducedMotion ? 0 : durationMs;
      track.style.transition = ms > 0 ? `transform ${ms}ms ${PAGER_EASE}` : 'none';
      track.style.transform = `translate3d(${-idx * 100}%, 0, 0)`;
    },
    [prefersReducedMotion]
  );

  const switchSubTab = useCallback(
    (nextTab: DockerSubTab) => {
      if (nextTab === subTabRef.current) {
        panelRefs.current[nextTab]?.scrollTo({ top: 0, behavior: 'smooth' });
        return;
      }
      const nextIdx = subTabIds.indexOf(nextTab);
      if (nextIdx !== -1) {
        snapTrackToIndex(nextIdx, 280);
      }
      setSubTab(nextTab);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [snapTrackToIndex]
  );

  // Keep the active sub-tab pill visible inside the horizontally scrollable mobile tab bar
  useEffect(() => {
    const bar = subTabBarRef.current;
    const btn = subTabBtnRefs.current[subTab];
    if (!bar || !btn) return;
    if (bar.scrollWidth <= bar.clientWidth + 1) return;

    const pad = 16;
    const barLeft = bar.scrollLeft;
    const barRight = barLeft + bar.clientWidth;
    const btnLeft = btn.offsetLeft;
    const btnRight = btnLeft + btn.offsetWidth;
    const behavior: ScrollBehavior = prefersReducedMotion ? 'auto' : 'smooth';

    if (btnRight + pad > barRight) {
      bar.scrollTo({ left: btnRight + pad - bar.clientWidth, behavior });
    } else if (btnLeft - pad < barLeft) {
      bar.scrollTo({ left: Math.max(0, btnLeft - pad), behavior });
    }
  }, [subTab, prefersReducedMotion]);

  useEffect(() => {
    const viewport = pagerViewportEl;
    if (!viewport || !isTouch) return;

    const shouldIgnoreTarget = (target: EventTarget | null) => {
      let el = target as HTMLElement | null;
      while (el && el !== viewport) {
        const tag = el.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
          return true;
        }
        if (el.scrollWidth > el.clientWidth + 4) {
          const ox = window.getComputedStyle(el).overflowX;
          if (ox === 'auto' || ox === 'scroll') {
            return true;
          }
        }
        el = el.parentElement;
      }
      return false;
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) {
        swipeDragRef.current = null;
        return;
      }
      const touch = e.touches[0];
      // Preserve OS edge-back gestures on Android/iOS
      if (touch.clientX < 24 || touch.clientX > window.innerWidth - 24) {
        swipeDragRef.current = null;
        return;
      }
      if (shouldIgnoreTarget(e.target)) {
        swipeDragRef.current = null;
        return;
      }
      const width = viewport.clientWidth || window.innerWidth || 1;
      const startIdx = Math.max(0, subTabIds.indexOf(subTabRef.current));
      const now = performance.now();
      swipeDragRef.current = {
        startX: touch.clientX,
        startY: touch.clientY,
        startAt: now,
        lastX: touch.clientX,
        lastAt: now,
        vx: 0,
        width,
        startIdx,
        axis: 'pending',
      };
    };

    const onTouchMove = (e: TouchEvent) => {
      const drag = swipeDragRef.current;
      if (!drag || e.touches.length !== 1) return;
      const touch = e.touches[0];
      const dx = touch.clientX - drag.startX;
      const dy = touch.clientY - drag.startY;

      if (drag.axis === 'pending') {
        if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
        if (Math.abs(dx) > Math.abs(dy) * 1.15) {
          drag.axis = 'x';
        } else {
          drag.axis = 'y';
          return;
        }
      }

      if (drag.axis !== 'x') return;

      // Prevent vertical scroll drift while actively dragging horizontally
      if (e.cancelable) {
        e.preventDefault();
      }

      const now = performance.now();
      const dt = Math.max(1, now - drag.lastAt);
      const instantVx = (touch.clientX - drag.lastX) / dt;
      // Exponential smoothing for stable flick velocity
      drag.vx = drag.vx * 0.65 + instantVx * 0.35;
      drag.lastX = touch.clientX;
      drag.lastAt = now;

      const atLeftEdge = drag.startIdx === 0 && dx > 0;
      const atRightEdge = drag.startIdx === subTabIds.length - 1 && dx < 0;
      const effectiveDx = atLeftEdge || atRightEdge ? dx * 0.28 : dx;

      const track = pagerTrackRef.current;
      if (track) {
        track.style.transition = 'none';
        track.style.transform = `translate3d(calc(${-drag.startIdx * 100}% + ${effectiveDx}px), 0, 0)`;
      }
    };

    const finishDrag = (cancelled: boolean, endX?: number) => {
      const drag = swipeDragRef.current;
      swipeDragRef.current = null;
      if (!drag || drag.axis !== 'x') return;

      let targetIdx = drag.startIdx;
      let durationMs = 260;

      if (!cancelled) {
        const finalX = endX ?? drag.lastX;
        const dx = finalX - drag.startX;
        const distanceThreshold = Math.min(drag.width * 0.22, 110);
        const fastFlick = Math.abs(drag.vx) > 0.35 && Math.abs(dx) > 22;

        if (dx < -distanceThreshold || (fastFlick && drag.vx < 0)) {
          targetIdx = Math.min(subTabIds.length - 1, drag.startIdx + 1);
        } else if (dx > distanceThreshold || (fastFlick && drag.vx > 0)) {
          targetIdx = Math.max(0, drag.startIdx - 1);
        }

        if (fastFlick && targetIdx !== drag.startIdx) {
          durationMs = 200;
        }
      }

      snapTrackToIndex(targetIdx, durationMs);
      const nextTab = subTabIds[targetIdx];
      if (nextTab && nextTab !== subTabRef.current) {
        setSubTab(nextTab);
      }
    };

    const onTouchEnd = (e: TouchEvent) => {
      const touch = e.changedTouches[0];
      finishDrag(false, touch?.clientX);
    };
    const onTouchCancel = () => {
      finishDrag(true);
    };

    viewport.addEventListener('touchstart', onTouchStart, { passive: true });
    viewport.addEventListener('touchmove', onTouchMove, { passive: false });
    viewport.addEventListener('touchend', onTouchEnd, { passive: true });
    viewport.addEventListener('touchcancel', onTouchCancel, { passive: true });

    return () => {
      viewport.removeEventListener('touchstart', onTouchStart);
      viewport.removeEventListener('touchmove', onTouchMove);
      viewport.removeEventListener('touchend', onTouchEnd);
      viewport.removeEventListener('touchcancel', onTouchCancel);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pagerViewportEl, isTouch, snapTrackToIndex]);

  const isContainerErrorExit = (c: DockerContainerInfo) =>
    c.state === 'dead' ||
    (c.state === 'exited' && !/Exited \(0\)/.test(c.status)) ||
    (c.state === 'restarting' && !/Restarting \(0\)/.test(c.status));

  // Derived stats for Overview
  const runningContainers = currentCache.containers.filter((c) => c.state === 'running').length;
  const errorContainers = currentCache.containers.filter(isContainerErrorExit).length;
  const exitedContainers = currentCache.containers.length - runningContainers - errorContainers;
  const runningProjects = currentCache.projects.filter((p) => p.running).length;
  const abnormalProjects = currentCache.projects.length - runningProjects;
  const usedImagesCount = currentCache.images.filter((i) => i.inUse).length;
  const unusedImagesCount = currentCache.images.length - usedImagesCount;
  const hasAnyError = errorContainers > 0 || abnormalProjects > 0;

  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-[#090d14] text-xs text-slate-200">
      {/* Top Multi-Host Switcher Bar */}
      <div className="flex shrink-0 flex-col gap-2 border-b border-white/10 bg-[#0d121c] px-3 py-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:px-4 sm:py-2.5">
        <div className="flex items-center justify-between gap-2 sm:hidden">
          <div className="flex items-center gap-1.5 text-sm font-semibold text-white">
            <Container className="h-4 w-4 text-sky-400" />
            <span>Docker</span>
          </div>
          {currentTab && currentTab.status === 'connected' && currentCache.env?.installed && (
            <button
              type="button"
              onClick={() => void refreshHostDocker(currentTab, true)}
              className="jelly-press inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 text-slate-300 hover:bg-white/10 hover:text-white"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${manualRefreshing ? 'animate-spin text-sky-400' : ''}`} />
              <span>{isEn ? 'Refresh' : '刷新'}</span>
            </button>
          )}
        </div>

        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 sm:flex-nowrap sm:gap-2 sm:overflow-x-auto">
          <div className="hidden shrink-0 items-center gap-1.5 pr-1 text-sm font-semibold text-white sm:flex">
            <Container className="h-4 w-4 text-sky-400" />
            <span>Docker</span>
          </div>
          <div className="hidden h-4 w-px shrink-0 bg-white/10 sm:block" />
          {sshTabs.map((tab) => {
            const isTabActive = tab.tabId === selectedTabId;
            const isConnecting = tab.status === 'connecting';
            return (
              <div
                key={tab.tabId}
                className={`flex shrink-0 items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                  isTabActive
                    ? 'border-sky-500/50 bg-sky-500/18 text-sky-200'
                    : 'border-white/10 bg-white/[0.04] text-slate-400 hover:bg-white/8 hover:text-slate-200'
                }`}
              >
                <button
                  type="button"
                  onClick={() => setSelectedTabId(tab.tabId)}
                  className="flex min-w-0 items-center gap-1.5"
                >
                  <span
                    className={`h-2 w-2 shrink-0 rounded-full ${
                      isConnecting ? 'animate-pulse bg-amber-400' : 'bg-emerald-400'
                    }`}
                  />
                  <span className="max-w-[160px] truncate">{tab.displayName ?? tab.host.name}</span>
                </button>
                {onCloseTab && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onCloseTab(tab.tabId);
                    }}
                    className="-mr-1 flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-slate-400 transition hover:bg-white/15 hover:text-white"
                    title={isEn ? 'Disconnect host' : '断开并关闭主机'}
                    aria-label={isEn ? 'Disconnect host' : '断开并关闭主机'}
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            );
          })}

          {/* Quick-connect another saved SSH host (Portal dropdown so overflow-x-auto never clips it) */}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              const rect = e.currentTarget.getBoundingClientRect();
              setConnectMenuPos((prev) =>
                prev
                  ? null
                  : {
                      left: Math.min(rect.left, Math.max(8, window.innerWidth - 272)),
                      top: rect.bottom + 6,
                    }
              );
            }}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-dashed border-white/20 px-2 py-1 text-[11px] text-slate-300 hover:border-sky-400/50 hover:text-sky-300"
          >
            <Plus className="h-3 w-3" />
            <span>{isEn ? 'Connect Host' : '连接主机'}</span>
          </button>
        </div>

        {currentTab && currentTab.status === 'connected' && currentCache.env?.installed && (
          <button
            type="button"
            onClick={() => void refreshHostDocker(currentTab, true)}
            className="jelly-press hidden shrink-0 items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 text-slate-300 hover:bg-white/10 hover:text-white sm:inline-flex"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${manualRefreshing ? 'animate-spin text-sky-400' : ''}`} />
            <span>{isEn ? 'Refresh' : '刷新'}</span>
          </button>
        )}
      </div>

      {/* Main Content Area */}
      {!currentTab ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-4 p-6 text-center">
          <div className="flex h-14 w-14 items-center justify-center rounded-2xl border border-white/10 bg-white/[0.03] text-sky-400">
            <Container className="h-7 w-7" />
          </div>
          <div>
            <h2 className="text-sm font-semibold text-white">
              {isEn ? 'Select a host to connect' : '选择一个主机连接'}
            </h2>
          </div>
          {savedSshHosts.length > 0 && (
            <div className="mt-2 grid w-full max-w-2xl grid-cols-1 gap-2 sm:grid-cols-2">
              {savedSshHosts.slice(0, 8).map((h) => (
                <button
                  key={h.id}
                  type="button"
                  onClick={() => {
                    void Promise.resolve(onConnectHost(h)).then((newTid) => {
                      if (typeof newTid === 'string') {
                        pendingSelectTabIdRef.current = newTid;
                        setSelectedTabId(newTid);
                      }
                    });
                  }}
                  className="jelly-press flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-[#0e1420] px-3.5 py-2.5 text-left transition hover:border-sky-500/40 hover:bg-[#111827]"
                >
                  <div className="min-w-0">
                    <div className="truncate font-semibold text-white">{h.name}</div>
                    <div className="truncate font-mono text-[11px] text-slate-400">
                      {h.username}@{h.host}:{h.port}
                    </div>
                  </div>
                  <span className="shrink-0 rounded-md bg-emerald-500/20 px-2.5 py-1 text-[11px] font-medium text-emerald-300">
                    {isEn ? 'Connect' : '连接'}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      ) : currentTab.status === 'connecting' || !currentTab.sessionId ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-slate-400">
          <Loader2 className="h-4 w-4 animate-spin text-amber-400" />
          <span>
            {isEn
              ? `Connecting to ${currentTab.displayName ?? currentTab.host.name}...`
              : `正在连接主机 ${currentTab.displayName ?? currentTab.host.name}...`}
          </span>
        </div>
      ) : !currentCache.loaded ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-slate-400">
          <Loader2 className="h-4 w-4 animate-spin text-sky-400" />
          <span>{isEn ? 'Detecting Docker status on target host...' : '正在检测目标主机 Docker 状态...'}</span>
        </div>
      ) : !currentCache.env?.installed ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <div className="flex h-14 w-14 items-center justify-center rounded-2xl border border-white/10 bg-white/[0.03] text-slate-400">
            <Container className="h-7 w-7 opacity-60" />
          </div>
          <div className="text-sm font-semibold text-slate-200">
            {isEn ? 'Docker is not installed on the target host' : '目标主机未安装 Docker'}
          </div>
          <div className="font-mono text-[11px] text-slate-500">
            {currentTab.host.username}@{currentTab.host.host}
          </div>
        </div>
      ) : !currentCache.env.hasPermission ? (
        currentCache.env.needsSudoPassword || currentCache.env.canFallbackRoot ? (
          <div className="flex flex-1 flex-col items-center justify-center p-6">
            <form
              onSubmit={(e) => void handleSubmitElevation(e)}
              className="w-full max-w-xs rounded-2xl border border-white/10 bg-[#111827] p-5 shadow-xl"
            >
              <div className="mb-3.5 flex flex-col items-center gap-2 text-center">
                <div
                  className={`flex h-11 w-11 items-center justify-center rounded-xl border ${
                    activeElevationMode === 'sudo'
                      ? 'border-sky-500/25 bg-sky-500/10 text-sky-400'
                      : 'border-amber-500/25 bg-amber-500/10 text-amber-400'
                  }`}
                >
                  <Lock className="h-5 w-5" />
                </div>
                <div className="text-sm font-semibold text-white">
                  {isEn ? 'Elevate Docker Permission' : 'Docker 权限提权'}
                </div>
                <p className="text-[11px] leading-relaxed text-slate-400">
                  {currentCache.env.canFallbackRoot && activeElevationMode === 'su'
                    ? isEn
                      ? `User ${currentCache.env.currentUser || currentTab.host.username} lacks sudo access. Elevate in-session with root password.`
                      : `当前用户「${currentCache.env.currentUser || currentTab.host.username}」无 sudo 权限，可在当前连接内使用 root 密码提权。`
                    : isEn
                      ? `Elevate in-session for ${currentCache.env.currentUser || currentTab.host.username} without opening a new connection.`
                      : `在当前连接内为「${currentCache.env.currentUser || currentTab.host.username}」无感提权，无需新开连接。`}
                </p>
              </div>

              {/* Mode toggle: sudo (preferred) vs root */}
              <div className="mb-3 grid grid-cols-2 gap-1 rounded-xl border border-white/10 bg-[#0b1019] p-1">
                <button
                  type="button"
                  disabled={elevationSubmitting}
                  onClick={() => {
                    setElevationModeByTab((prev) => ({ ...prev, [currentTab.tabId]: 'sudo' }));
                    setElevationError(null);
                  }}
                  className={`flex items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-[11px] font-medium transition ${
                    activeElevationMode === 'sudo'
                      ? 'bg-sky-500 text-white shadow-sm'
                      : 'text-slate-400 hover:bg-white/5 hover:text-slate-200'
                  }`}
                >
                  <span>{isEn ? 'sudo' : 'sudo 密码'}</span>
                  {!currentCache.env.canFallbackRoot && (
                    <span
                      className={`rounded px-1 py-0.5 text-[9px] leading-none ${
                        activeElevationMode === 'sudo'
                          ? 'bg-white/20 text-white'
                          : 'bg-sky-500/15 text-sky-400'
                      }`}
                    >
                      {isEn ? 'Rec' : '推荐'}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  disabled={elevationSubmitting}
                  onClick={() => {
                    setElevationModeByTab((prev) => ({ ...prev, [currentTab.tabId]: 'su' }));
                    setElevationError(null);
                  }}
                  className={`flex items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-[11px] font-medium transition ${
                    activeElevationMode === 'su'
                      ? 'bg-amber-500 text-white shadow-sm'
                      : 'text-slate-400 hover:bg-white/5 hover:text-slate-200'
                  }`}
                >
                  <span>{isEn ? 'root' : 'root 密码'}</span>
                </button>
              </div>

              <div className="relative">
                <input
                  type={elevationShowPassword ? 'text' : 'password'}
                  value={elevationInput}
                  onChange={(e) => {
                    setElevationInput(e.target.value);
                    if (elevationError) setElevationError(null);
                  }}
                  placeholder={
                    activeElevationMode === 'sudo'
                      ? isEn
                        ? 'Enter sudo password'
                        : '请输入 sudo 密码'
                      : isEn
                        ? 'Enter root password'
                        : '请输入 root 密码'
                  }
                  autoFocus
                  disabled={elevationSubmitting}
                  className="w-full rounded-xl border border-white/10 bg-[#0b1019] py-2 pl-3 pr-9 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500/50 focus:outline-none disabled:opacity-60"
                />
                <button
                  type="button"
                  onClick={() => setElevationShowPassword((v) => !v)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200"
                  tabIndex={-1}
                >
                  {elevationShowPassword ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                </button>
              </div>
              {elevationError && (
                <div className="mt-2 text-center text-xs text-rose-400">{elevationError}</div>
              )}
              <button
                type="submit"
                disabled={elevationSubmitting || !elevationInput}
                className={`jelly-press mt-3.5 flex w-full items-center justify-center gap-1.5 rounded-xl px-3 py-2 text-xs font-medium text-white transition disabled:cursor-not-allowed disabled:opacity-50 ${
                  activeElevationMode === 'sudo'
                    ? 'bg-sky-500 hover:bg-sky-400'
                    : 'bg-amber-500 hover:bg-amber-400'
                }`}
              >
                {elevationSubmitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>{isEn ? 'Confirm' : '确认提权'}</span>
              </button>
            </form>
          </div>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <AlertTriangle className="h-8 w-8 text-amber-400" />
            <div className="text-sm font-semibold text-white">
              {isEn ? 'Insufficient permission to access Docker daemon' : '当前 SSH 用户无权访问 Docker 服务'}
            </div>
            <p className="max-w-md text-xs text-slate-400">
              {currentCache.env.error ||
                (isEn
                  ? 'Add this user to the docker group or configure passwordless sudo.'
                  : '请将当前用户加入 docker 用户组，或使用 root / 免密 sudo 账号连接。')}
            </p>
          </div>
        )
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-row">
          {/* Left Secondary Sidebar (single scrollable row on phone, left sidebar on tablet/PC) */}
          <aside
            ref={subTabBarRef}
            className="relative flex shrink-0 flex-nowrap gap-1.5 overflow-x-auto border-b border-white/10 bg-[#0c111b] px-3 py-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden md:w-44 md:flex-col md:gap-1 md:overflow-x-visible md:border-b-0 md:border-r md:p-2"
          >
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = subTab === item.id;
              return (
                <button
                  key={item.id}
                  ref={(el) => {
                    subTabBtnRefs.current[item.id] = el;
                  }}
                  type="button"
                  onClick={() => switchSubTab(item.id)}
                  className={`jelly-press flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-2.5 py-1.5 text-xs font-medium transition md:gap-2.5 md:px-3 md:py-2 ${
                    active
                      ? 'bg-sky-500/18 text-sky-300 ring-1 ring-sky-500/35'
                      : 'bg-white/[0.03] text-slate-400 hover:bg-white/5 hover:text-slate-100 md:bg-transparent'
                  }`}
                >
                  <Icon className={`h-3.5 w-3.5 shrink-0 md:h-4 md:w-4 ${active ? 'text-sky-400' : 'text-slate-400'}`} />
                  <span>{isEn ? item.en : item.zh}</span>
                </button>
              );
            })}
          </aside>

          {/* Right Sub-Tab Content (1:1 finger-following horizontal pager) */}
          <div
            ref={setPagerViewportEl}
            className="min-h-0 flex-1 overflow-hidden touch-pan-y"
          >
            <div
              ref={pagerTrackRef}
              className="flex h-full w-full will-change-transform"
              style={{
                transform: `translate3d(${-activeSubTabIdx * 100}%, 0, 0)`,
                transition: prefersReducedMotion ? 'none' : `transform 280ms ${PAGER_EASE}`,
              }}
            >
            {/* 1. OVERVIEW */}
            <div
              ref={(el) => {
                panelRefs.current.overview = el;
              }}
              className="h-full w-full shrink-0 overflow-y-auto overflow-x-hidden p-3 pb-6 sm:p-4"
            >
              <div className="space-y-4">
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                  {/* Health Summary Card */}
                  <div
                    className={`rounded-2xl border p-4 ${
                      !currentCache.env.running
                        ? 'border-rose-500/35 bg-rose-500/10'
                        : hasAnyError
                          ? 'border-amber-500/35 bg-amber-500/10'
                          : 'border-emerald-500/30 bg-emerald-500/10'
                    }`}
                  >
                    <div className="flex items-start justify-between">
                      <div>
                        <div className="text-base font-bold text-white">
                          {!currentCache.env.running
                            ? isEn
                              ? 'Docker Service Stopped'
                              : 'Docker 服务已停止'
                            : hasAnyError
                              ? isEn
                                ? 'Attention Needed'
                                : '运行出错'
                              : isEn
                                ? 'Running Healthy'
                                : '运行正常'}
                        </div>
                        {currentCache.env.running && (
                          <div className="mt-0.5 text-[11px] text-slate-300">
                            {hasAnyError
                              ? isEn
                                ? 'Some containers or Compose projects need attention'
                                : '部分服务运行状态异常'
                              : isEn
                                ? `Docker Engine ${currentCache.env.serverVersion}`
                                : `Docker Engine ${currentCache.env.serverVersion} 稳定运行中`}
                          </div>
                        )}
                      </div>
                      {hasAnyError || !currentCache.env.running ? (
                        <AlertTriangle className="h-7 w-7 shrink-0 text-amber-400/80" />
                      ) : (
                        <CheckCircle2 className="h-7 w-7 shrink-0 text-emerald-400/80" />
                      )}
                    </div>
                    <div className="mt-4 space-y-1.5 text-xs text-slate-200">
                      <div className="flex items-center gap-2">
                        <Layers className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                        <span>
                          {isEn
                            ? `${currentCache.projects.length} projects; ${runningProjects} running; ${abnormalProjects} stopped/error`
                            : `共 ${currentCache.projects.length} 个项目；${runningProjects} 运行中；${abnormalProjects} 异常/已停止`}
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        <Container className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                        <span>
                          {isEn
                            ? `${currentCache.images.length} images; ${usedImagesCount} in use; ${unusedImagesCount} unused`
                            : `共 ${currentCache.images.length} 个镜像；${usedImagesCount} 个已使用；${unusedImagesCount} 个未使用`}
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        <Box className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                        <span>
                          {isEn
                            ? `${currentCache.containers.length} containers; ${errorContainers} error; ${runningContainers} running; ${exitedContainers} exited`
                            : `共 ${currentCache.containers.length} 个容器；${errorContainers} 个错误退出；${runningContainers} 运行中；${exitedContainers} 个已退出`}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Docker Service Control Card */}
                  <div className="space-y-3 rounded-2xl border border-white/10 bg-[#0e1420] p-4">
                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <div className="text-sm font-semibold text-white">
                          {isEn ? 'Docker Service' : 'Docker 服务'}
                        </div>
                        <div className="mt-0.5 text-[11px] text-slate-400">
                          {isEn ? 'Start or stop the Docker daemon on this host' : '启动或关闭Docker服务'}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={serviceBusy}
                        onClick={() => void handleToggleDockerService()}
                        className={`relative h-6 w-11 shrink-0 rounded-full transition ${
                          currentCache.env.running ? 'bg-sky-500' : 'bg-white/15'
                        }`}
                      >
                        <span
                          className={`absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition ${
                            currentCache.env.running ? 'left-[22px]' : 'left-0.5'
                          }`}
                        />
                      </button>
                    </div>

                    <div className="flex items-center justify-between gap-3 rounded-xl border border-white/8 bg-white/[0.03] px-3 py-2">
                      <span className="shrink-0 text-slate-400">{isEn ? 'Data Root' : '存储位置'}</span>
                      <span className="flex min-w-0 items-center gap-1.5 break-all text-right font-mono text-[11px] text-slate-200">
                        <HardDrive className="h-3.5 w-3.5 shrink-0 text-sky-400" />
                        <span>{currentCache.env.dockerRootDir || '/var/lib/docker'}</span>
                      </span>
                    </div>

                    {currentCache.env.autoStartEnabled !== null && (
                      <div className="flex items-center justify-between rounded-xl border border-white/8 bg-white/[0.03] px-3 py-2">
                        <span className="text-slate-300">
                          {isEn ? 'Start on Boot' : '开机自动开启'}
                        </span>
                        <button
                          type="button"
                          disabled={serviceBusy}
                          onClick={() => void handleToggleDockerAutostart()}
                          className={`relative h-5 w-9 rounded-full transition ${
                            currentCache.env.autoStartEnabled ? 'bg-sky-500' : 'bg-white/15'
                          }`}
                        >
                          <span
                            className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition ${
                              currentCache.env.autoStartEnabled ? 'left-[18px]' : 'left-0.5'
                            }`}
                          />
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                {/* Aggregated Container Monitor Charts (fnOS-style smooth curves, 2s polling) */}
                <div className="space-y-4 rounded-2xl border border-white/10 bg-[#0e1420] p-4">
                  <div className="flex items-center justify-between">
                    <div className="text-sm font-semibold text-white">
                      {isEn ? 'Container Resource Monitor' : '信息监控'}
                    </div>
                  </div>
                  <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                    <DockerSmoothChart
                      title={isEn ? 'CPU Usage (%)' : 'CPU使用率(%)'}
                      maxY={100}
                      unit="%"
                      height={118}
                      series={[
                        {
                          label: 'CPU',
                          color: '#2563eb',
                          data: currentCache.cpuHistory,
                          currentLabel: `${(currentCache.cpuHistory[currentCache.cpuHistory.length - 1] ?? 0).toFixed(2)}%`,
                        },
                      ]}
                    />
                    <DockerSmoothChart
                      title={isEn ? 'Memory Usage (%)' : '内存使用率(%)'}
                      maxY={100}
                      unit="%"
                      height={118}
                      series={[
                        {
                          label: isEn ? 'Mem' : '内存',
                          color: '#38bdf8',
                          data: currentCache.memHistory,
                          currentLabel: `${(currentCache.memHistory[currentCache.memHistory.length - 1] ?? 0).toFixed(2)}%`,
                        },
                      ]}
                    />
                  </div>
                  <DockerSmoothChart
                    title={isEn ? 'Real-time Network' : '网络实时状态'}
                    unit="KB/s"
                    height={128}
                    series={[
                      {
                        label: isEn ? 'Download' : '下载',
                        color: '#10b981',
                        data: currentCache.netRxHistory,
                        currentLabel: `${(currentCache.netRxHistory[currentCache.netRxHistory.length - 1] ?? 0).toFixed(2)} KB/s`,
                      },
                      {
                        label: isEn ? 'Upload' : '上传',
                        color: '#2563eb',
                        data: currentCache.netTxHistory,
                        currentLabel: `${(currentCache.netTxHistory[currentCache.netTxHistory.length - 1] ?? 0).toFixed(2)} KB/s`,
                      },
                    ]}
                  />
                </div>
              </div>
            </div>

            {/* 2. CONTAINERS */}
            <div
              ref={(el) => {
                panelRefs.current.containers = el;
              }}
              className="h-full w-full shrink-0 overflow-y-auto overflow-x-hidden p-3 pb-6 sm:p-4"
            >
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-white">
                    {isEn ? 'Containers' : '容器'} ({currentCache.containers.length})
                  </h2>
                  <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
                    <div className="relative min-w-0 flex-1 sm:w-52 sm:flex-none">
                      <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
                      <input
                        value={containerQuery}
                        onChange={(e) => setContainerQuery(e.target.value)}
                        placeholder={isEn ? 'Search containers...' : '搜索容器...'}
                        className="w-full rounded-lg border border-white/10 bg-white/5 py-1.5 pl-8 pr-2.5 text-xs outline-none focus:border-sky-500"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        setAddContainerModal({
                          name: '',
                          image: '',
                          ports: '',
                          volumes: '',
                          env: '',
                          restart: 'unless-stopped',
                        })
                      }
                      className="jelly-press inline-flex items-center gap-1 rounded-lg bg-sky-500 px-3 py-1.5 font-medium text-white hover:bg-sky-400"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>{isEn ? 'Add Container' : '添加容器'}</span>
                    </button>
                  </div>
                </div>

                <div className="space-y-2">
                  {(() => {
                    const filteredContainers = currentCache.containers.filter((c) => {
                      const q = containerQuery.trim().toLowerCase();
                      if (!q) return true;
                      return (
                        c.name.toLowerCase().includes(q) ||
                        c.image.toLowerCase().includes(q) ||
                        (c.project ?? '').toLowerCase().includes(q)
                      );
                    });
                    if (filteredContainers.length === 0) {
                      return (
                        <div className="rounded-2xl border border-dashed border-white/10 bg-[#0e1420]/60 py-10 text-center text-xs text-slate-500">
                          {containerQuery.trim()
                            ? isEn
                              ? 'No matching containers'
                              : '无匹配的容器'
                            : isEn
                              ? 'No containers on this host'
                              : '当前主机暂无容器'}
                        </div>
                      );
                    }
                    return filteredContainers.map((c) => {
                      const running = c.state === 'running';
                      const isErrExit = isContainerErrorExit(c);
                      const menuOpen = containerMenu?.container.id === c.id;
                      const toggling = togglingContainerIds.has(c.id);
                      if (isPhone) {
                        return (
                          <div
                            key={c.id}
                            className={`space-y-2.5 rounded-2xl border bg-[#0e1420] p-3.5 transition ${
                              isErrExit
                                ? 'border-rose-500/35'
                                : 'border-white/10'
                            }`}
                          >
                            {/* Top: Icon + Full Name + Status Badge */}
                            <div className="flex items-start justify-between gap-2.5">
                              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                                <DockerAppIcon
                                  name={c.name}
                                  image={c.image}
                                  statusDot={running ? 'running' : isErrExit ? 'error' : 'stopped'}
                                />
                                <div className="min-w-0 flex-1">
                                  <div className="break-all text-[13px] font-semibold leading-snug text-white">
                                    {c.name}
                                  </div>
                                  <div className="mt-0.5 break-all font-mono text-[11px] text-slate-400">
                                    {c.image}
                                  </div>
                                </div>
                              </div>
                              <span
                                className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                                  running
                                    ? 'bg-emerald-500/15 text-emerald-400'
                                    : isErrExit
                                      ? 'bg-rose-500/15 text-rose-400'
                                      : 'bg-slate-500/15 text-slate-400'
                                }`}
                              >
                                {running
                                  ? isEn
                                    ? 'Running'
                                    : '运行中'
                                  : isErrExit
                                    ? isEn
                                      ? 'Error Exit'
                                      : '错误退出'
                                    : c.state === 'created'
                                      ? isEn
                                        ? 'Not Started'
                                        : '未启动'
                                      : isEn
                                        ? 'Stopped'
                                        : '已停止'}
                              </span>
                            </div>

                            {/* Middle: Project + Metrics Grid or Status */}
                            <div className="space-y-1.5 text-[11px]">
                              {c.project && (
                                <div className="flex items-center gap-1.5 text-slate-400">
                                  <span className="shrink-0 text-slate-500">
                                    {isEn ? 'Project:' : '项目:'}
                                  </span>
                                  <span className="break-all text-slate-200">{c.project}</span>
                                </div>
                              )}
                              {running ? (
                                <div className="grid grid-cols-2 gap-1.5 rounded-xl border border-white/8 bg-white/[0.02] p-2">
                                  <div className="flex items-center justify-between gap-1">
                                    <span className="text-slate-400">CPU</span>
                                    <span className="font-mono text-slate-200">
                                      {c.cpuPercent.toFixed(2)}%
                                    </span>
                                  </div>
                                  <div className="flex items-center justify-between gap-1">
                                    <span className="text-slate-400">
                                      {isEn ? 'Mem' : '内存'}
                                    </span>
                                    <span className="truncate font-mono text-slate-200">
                                      {c.memUsage || '--'}
                                    </span>
                                  </div>
                                  <div className="flex items-center justify-between gap-1">
                                    <span className="text-slate-400">{isEn ? 'Up' : '上传'}</span>
                                    <span className="font-mono text-sky-400">
                                      ↑ {formatKBps(c.netTxBytesPerSec)}
                                    </span>
                                  </div>
                                  <div className="flex items-center justify-between gap-1">
                                    <span className="text-slate-400">{isEn ? 'Down' : '下载'}</span>
                                    <span className="font-mono text-emerald-400">
                                      ↓ {formatKBps(c.netRxBytesPerSec)}
                                    </span>
                                  </div>
                                </div>
                              ) : (
                                <div
                                  className={`rounded-lg bg-white/[0.02] px-2.5 py-1.5 ${
                                    isErrExit ? 'text-rose-400' : 'text-slate-400'
                                  }`}
                                >
                                  {c.status || c.state}
                                </div>
                              )}
                            </div>

                            {/* Bottom: Action Bar */}
                            <div className="flex items-center justify-end gap-2 border-t border-white/8 pt-2.5">
                              <button
                                type="button"
                                disabled={toggling}
                                onClick={() => void handleToggleContainer(c)}
                                className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition disabled:opacity-50 ${
                                  running
                                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                                    : 'border-white/10 bg-white/5 text-slate-200'
                                }`}
                              >
                                {toggling ? (
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                ) : running ? (
                                  <Power className="h-3.5 w-3.5" />
                                ) : (
                                  <Play className="h-3.5 w-3.5" />
                                )}
                                <span>{running ? (isEn ? 'Stop' : '停止') : isEn ? 'Start' : '启动'}</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => setDetailContainer(c)}
                                className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-xs text-slate-200 hover:bg-white/10"
                              >
                                <span>{isEn ? 'Details' : '详情'}</span>
                              </button>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (menuOpen) {
                                    setContainerMenu(null);
                                    return;
                                  }
                                  const rect = e.currentTarget.getBoundingClientRect();
                                  const menuHeight = 256;
                                  const left = Math.max(
                                    8,
                                    Math.min(rect.right - 164, window.innerWidth - 172)
                                  );
                                  const top =
                                    rect.bottom + menuHeight > window.innerHeight
                                      ? Math.max(8, rect.top - menuHeight - 4)
                                      : rect.bottom + 4;
                                  setContainerMenu({ container: c, left, top });
                                }}
                                className="inline-flex items-center justify-center rounded-lg border border-white/10 bg-white/5 p-1.5 text-slate-300 hover:bg-white/10"
                                title={isEn ? 'More' : '更多'}
                              >
                                <MoreHorizontal className="h-4 w-4" />
                              </button>
                            </div>
                          </div>
                        );
                      }

                      return (
                        <div
                          key={c.id}
                          className={`flex items-center justify-between gap-3 rounded-xl border bg-[#0e1420] px-4 py-3 transition ${
                            isErrExit
                              ? 'border-rose-500/35 hover:border-rose-500/55'
                              : 'border-white/10 hover:border-white/20'
                          }`}
                        >
                          <div className="flex min-w-0 flex-1 items-center gap-3">
                            <DockerAppIcon
                              name={c.name}
                              image={c.image}
                              statusDot={running ? 'running' : isErrExit ? 'error' : 'stopped'}
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2">
                                <span className="truncate text-xs font-semibold text-white">
                                  {c.name}
                                </span>
                                <span
                                  className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                                    running
                                      ? 'bg-emerald-500/15 text-emerald-400'
                                      : isErrExit
                                        ? 'bg-rose-500/15 text-rose-400'
                                        : 'bg-slate-500/15 text-slate-400'
                                  }`}
                                >
                                  {running
                                    ? isEn
                                      ? 'Running'
                                      : '运行中'
                                    : isErrExit
                                      ? isEn
                                        ? 'Error Exit'
                                        : '错误退出'
                                      : c.state === 'created'
                                        ? isEn
                                          ? 'Not Started'
                                          : '未启动'
                                        : isEn
                                          ? 'Stopped'
                                          : '已停止'}
                                </span>
                              </div>
                              <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-slate-400">
                                {c.project && (
                                  <span>
                                    {isEn ? 'Project:' : '项目:'} {c.project}
                                  </span>
                                )}
                                {running ? (
                                  <>
                                    <span>
                                      {isEn ? 'Mem:' : '内存:'} {c.memUsage || '--'}
                                    </span>
                                    <span>CPU: {c.cpuPercent.toFixed(2)}%</span>
                                    <span className="font-mono text-sky-400">
                                      ↑ {formatKBps(c.netTxBytesPerSec)}
                                    </span>
                                    <span className="font-mono text-emerald-400">
                                      ↓ {formatKBps(c.netRxBytesPerSec)}
                                    </span>
                                  </>
                                ) : (
                                  <span className={isErrExit ? 'text-rose-400' : 'text-slate-400'}>
                                    {c.status || c.state}
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              disabled={toggling}
                              onClick={() => void handleToggleContainer(c)}
                              className={`rounded-lg p-2 transition hover:bg-white/10 disabled:opacity-50 ${
                                running ? 'text-emerald-400' : 'text-slate-400 hover:text-white'
                              }`}
                              title={running ? (isEn ? 'Stop' : '停止') : isEn ? 'Start' : '启动'}
                            >
                              {toggling ? (
                                <Loader2 className="h-4 w-4 animate-spin text-sky-400" />
                              ) : running ? (
                                <Power className="h-4 w-4" />
                              ) : (
                                <Play className="h-4 w-4" />
                              )}
                            </button>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                if (menuOpen) {
                                  setContainerMenu(null);
                                  return;
                                }
                                const rect = e.currentTarget.getBoundingClientRect();
                                const menuHeight = 256;
                                const left = Math.max(
                                  8,
                                  Math.min(rect.right - 164, window.innerWidth - 172)
                                );
                                const top =
                                  rect.bottom + menuHeight > window.innerHeight
                                    ? Math.max(8, rect.top - menuHeight - 4)
                                    : rect.bottom + 4;
                                setContainerMenu({ container: c, left, top });
                              }}
                              className="rounded-lg p-2 text-slate-400 hover:bg-white/10 hover:text-white"
                              title={isEn ? 'More' : '更多'}
                            >
                              <MoreHorizontal className="h-4 w-4" />
                            </button>
                          </div>
                        </div>
                      );
                    });
                  })()}
                </div>
              </div>
            </div>

            {/* 3. COMPOSE */}
            <div
              ref={(el) => {
                panelRefs.current.compose = el;
              }}
              className="h-full w-full shrink-0 overflow-y-auto overflow-x-hidden p-3 pb-6 sm:p-4"
            >
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-white">
                    {isEn ? 'Compose Projects' : '项目管理'} ({currentCache.projects.length})
                  </h2>
                  <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
                    <div className="relative min-w-0 flex-1 sm:w-52 sm:flex-none">
                      <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
                      <input
                        value={composeQuery}
                        onChange={(e) => setComposeQuery(e.target.value)}
                        placeholder={isEn ? 'Search projects...' : '搜索项目...'}
                        className="w-full rounded-lg border border-white/10 bg-white/5 py-1.5 pl-8 pr-2.5 text-xs outline-none focus:border-sky-500"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        setComposeEditor({
                          mode: 'create',
                          projectName: '',
                          filePath: '',
                          content:
                            "services:\n  app:\n    image: nginx:alpine\n    restart: unless-stopped\n    ports:\n      - '8080:80'\n",
                          loading: false,
                        })
                      }
                      className="jelly-press inline-flex items-center gap-1 rounded-lg bg-sky-500 px-3 py-1.5 font-medium text-white hover:bg-sky-400"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>{isEn ? 'New Project' : '新增项目'}</span>
                    </button>
                  </div>
                </div>

                <div className="space-y-2">
                  {(() => {
                    const filteredProjects = currentCache.projects.filter((p) => {
                      const q = composeQuery.trim().toLowerCase();
                      return !q || p.name.toLowerCase().includes(q);
                    });
                    if (filteredProjects.length === 0) {
                      return (
                        <div className="rounded-2xl border border-dashed border-white/10 bg-[#0e1420]/60 py-10 text-center text-xs text-slate-500">
                          {composeQuery.trim()
                            ? isEn
                              ? 'No matching Compose projects'
                              : '无匹配的 Compose 项目'
                            : isEn
                              ? 'No Compose projects found'
                              : '当前主机暂无 Compose 项目'}
                        </div>
                      );
                    }
                    return filteredProjects.map((p) => {
                      const cfgFiles = parseComposeFiles(p.configFiles);
                      const cfgFile = cfgFiles[0];
                      const fArgs = cfgFiles.map((f) => `-f ${shQuote(f)}`).join(' ');
                      if (isPhone) {
                        return (
                          <div
                            key={p.name}
                            className="space-y-2.5 rounded-2xl border border-white/10 bg-[#0e1420] p-3.5"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="flex min-w-0 flex-1 items-center gap-2">
                                <span
                                  className={`h-2.5 w-2.5 shrink-0 rounded-full ${
                                    p.running
                                      ? 'bg-emerald-400'
                                      : p.failed
                                        ? 'bg-rose-400'
                                        : 'bg-slate-500'
                                  }`}
                                />
                                <span className="break-all text-[13px] font-semibold text-white">
                                  {p.name}
                                </span>
                              </div>
                              <span className="shrink-0 rounded-full bg-white/8 px-2 py-0.5 text-[10px] text-slate-300">
                                {isEn ? `${p.containerCount} containers` : `${p.containerCount} 个容器`}
                              </span>
                            </div>

                            <div className="space-y-1 text-[11px] text-slate-400">
                              <div>{p.status}</div>
                              {cfgFile && (
                                <div className="break-all rounded-lg bg-white/[0.02] px-2.5 py-1.5 font-mono text-[11px] text-slate-300">
                                  {cfgFile}
                                </div>
                              )}
                            </div>

                            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-white/8 pt-2.5">
                              <button
                                type="button"
                                onClick={() => handleToggleComposeProject(p)}
                                className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium ${
                                  p.running
                                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                                    : 'border-white/10 bg-white/5 text-slate-200'
                                }`}
                              >
                                {p.running ? (
                                  <Power className="h-3.5 w-3.5" />
                                ) : (
                                  <Play className="h-3.5 w-3.5" />
                                )}
                                <span>{p.running ? (isEn ? 'Stop' : '停止') : isEn ? 'Start' : '启动'}</span>
                              </button>
                              {cfgFile && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => void handleOpenComposeEditor(p)}
                                    className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-white/10"
                                  >
                                    <FileCode2 className="h-3.5 w-3.5" />
                                    <span>YAML</span>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      openCommandModal(
                                        isEn ? `Update Project: ${p.name}` : `拉取并更新项目: ${p.name}`,
                                        `${cmdPrefix} compose -p ${shQuote(p.name)} ${fArgs} pull && ${cmdPrefix} compose -p ${shQuote(p.name)} ${fArgs} up -d`
                                      )
                                    }
                                    className="inline-flex items-center gap-1 rounded-lg border border-sky-500/30 bg-sky-500/10 px-2.5 py-1.5 text-xs text-sky-300 hover:bg-sky-500/20"
                                  >
                                    <UploadCloud className="h-3.5 w-3.5" />
                                    <span>{isEn ? 'Update' : '更新'}</span>
                                  </button>
                                </>
                              )}
                              <button
                                type="button"
                                onClick={() => void handleDeleteComposeProject(p)}
                                className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1.5 text-xs text-slate-300 hover:border-rose-500/40 hover:bg-rose-500/15 hover:text-rose-300"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                                <span>{isEn ? 'Delete' : '删除'}</span>
                              </button>
                            </div>
                          </div>
                        );
                      }

                      return (
                        <div
                          key={p.name}
                          className="flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-[#0e1420] px-4 py-3"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span
                                className={`h-2.5 w-2.5 shrink-0 rounded-full ${
                                  p.running
                                    ? 'bg-emerald-400'
                                    : p.failed
                                      ? 'bg-rose-400'
                                      : 'bg-slate-500'
                                }`}
                              />
                              <span className="truncate font-semibold text-white">{p.name}</span>
                            </div>
                            <div className="mt-0.5 flex flex-wrap gap-x-3 text-[11px] text-slate-400">
                              <span>{p.status}</span>
                              <span>
                                {isEn ? 'Containers:' : '容器:'} {p.containerCount}
                              </span>
                              {cfgFile && <span className="truncate font-mono">{cfgFile}</span>}
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              onClick={() => handleToggleComposeProject(p)}
                              className={`rounded-lg p-2 hover:bg-white/10 ${
                                p.running ? 'text-emerald-400' : 'text-slate-400 hover:text-white'
                              }`}
                              title={p.running ? (isEn ? 'Stop all containers' : '停止全部容器') : isEn ? 'Start all containers' : '启动全部容器'}
                            >
                              {p.running ? <Power className="h-4 w-4" /> : <Play className="h-4 w-4" />}
                            </button>
                            {cfgFile && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => void handleOpenComposeEditor(p)}
                                  className="rounded-lg p-2 text-slate-300 hover:bg-white/10 hover:text-white"
                                  title={isEn ? 'Edit YAML' : '编辑 docker-compose.yml'}
                                >
                                  <FileCode2 className="h-4 w-4" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    openCommandModal(
                                      isEn ? `Update Project: ${p.name}` : `拉取并更新项目: ${p.name}`,
                                      `${cmdPrefix} compose -p ${shQuote(p.name)} ${fArgs} pull && ${cmdPrefix} compose -p ${shQuote(p.name)} ${fArgs} up -d`
                                    )
                                  }
                                  className="rounded-lg p-2 text-sky-400 hover:bg-white/10"
                                  title={isEn ? 'Pull & Rebuild' : '一键拉取更新'}
                                >
                                  <UploadCloud className="h-4 w-4" />
                                </button>
                              </>
                            )}
                            <button
                              type="button"
                              onClick={() => void handleDeleteComposeProject(p)}
                              className="rounded-lg p-2 text-slate-400 hover:bg-rose-500/15 hover:text-rose-400"
                              title={isEn ? 'Delete project & files' : '彻底删除项目及文件'}
                            >
                              <Trash2 className="h-4 w-4" />
                            </button>
                          </div>
                        </div>
                      );
                    });
                  })()}
                </div>
              </div>
            </div>

            {/* 4. LOCAL IMAGES */}
            <div
              ref={(el) => {
                panelRefs.current.images = el;
              }}
              className="h-full w-full shrink-0 overflow-y-auto overflow-x-hidden p-3 pb-6 sm:p-4"
            >
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-white">
                    {isEn ? 'Local Images' : '镜像管理'} ({currentCache.images.length})
                  </h2>
                  <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
                    <div className="relative min-w-0 flex-1 sm:w-48 sm:flex-none">
                      <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
                      <input
                        value={imageQuery}
                        onChange={(e) => setImageQuery(e.target.value)}
                        placeholder={isEn ? 'Search images...' : '搜索镜像...'}
                        className="w-full rounded-lg border border-white/10 bg-white/5 py-1.5 pl-8 pr-2.5 text-xs outline-none focus:border-sky-500"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        openCommandModal(
                          isEn ? 'Prune Unused Images' : '清理未使用镜像',
                          `${cmdPrefix} image prune -f`
                        )
                      }
                      className="rounded-lg border border-white/10 bg-white/5 px-2.5 py-1.5 text-slate-300 hover:bg-white/10"
                    >
                      {isEn ? 'Prune Unused' : '清理未用'}
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        const imgName = await dialog.prompt({
                          title: isEn ? 'Pull Docker Image' : '添加 / 拉取镜像',
                          placeholder: 'nginx:latest',
                          confirmText: isEn ? 'Pull' : '拉取',
                        });
                        if (imgName?.trim()) {
                          openCommandModal(
                            isEn ? `Pull Image: ${imgName.trim()}` : `拉取镜像: ${imgName.trim()}`,
                            `${cmdPrefix} pull ${shQuote(imgName.trim())}`
                          );
                        }
                      }}
                      className="jelly-press inline-flex items-center gap-1 rounded-lg bg-sky-500 px-3 py-1.5 font-medium text-white hover:bg-sky-400"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>{isEn ? 'Pull Image' : '添加镜像'}</span>
                    </button>
                  </div>
                </div>

                <div className="space-y-2">
                  {(() => {
                    const filteredImages = currentCache.images.filter((img) => {
                      const q = imageQuery.trim().toLowerCase();
                      return (
                        !q ||
                        img.repository.toLowerCase().includes(q) ||
                        img.tag.toLowerCase().includes(q)
                      );
                    });
                    if (filteredImages.length === 0) {
                      return (
                        <div className="rounded-2xl border border-dashed border-white/10 bg-[#0e1420]/60 py-10 text-center text-xs text-slate-500">
                          {imageQuery.trim()
                            ? isEn
                              ? 'No matching local images'
                              : '无匹配的本地镜像'
                            : isEn
                              ? 'No local images found'
                              : '当前主机暂无本地镜像'}
                        </div>
                      );
                    }
                    return filteredImages.map((img) => {
                      const fullRef =
                        img.tag && img.tag !== '<none>'
                          ? `${img.repository}:${img.tag}`
                          : img.repository;
                      if (isPhone) {
                        return (
                          <div
                            key={`${img.id}-${img.tag}`}
                            className="space-y-2.5 rounded-2xl border border-white/10 bg-[#0e1420] p-3.5"
                          >
                            <div className="flex items-start justify-between gap-2.5">
                              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                                <DockerAppIcon
                                  name={img.repository}
                                  image={img.repository}
                                  statusDot={img.inUse ? 'inUse' : 'unused'}
                                />
                                <div className="min-w-0 flex-1">
                                  <div className="break-all text-[13px] font-semibold leading-snug text-white">
                                    {img.repository}
                                  </div>
                                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-400">
                                    <span className="rounded bg-white/8 px-1.5 py-0.5 font-mono text-[10px] text-sky-300">
                                      {img.tag}
                                    </span>
                                    <span>{img.size}</span>
                                    <span>·</span>
                                    <span>{img.createdSince}</span>
                                  </div>
                                </div>
                              </div>
                              <span
                                className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                                  img.inUse
                                    ? 'bg-sky-500/15 text-sky-300'
                                    : 'bg-slate-500/15 text-slate-400'
                                }`}
                              >
                                {img.inUse ? (isEn ? 'In Use' : '使用中') : isEn ? 'Unused' : '未使用'}
                              </span>
                            </div>

                            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-white/8 pt-2.5">
                              {img.repository !== '<none>' && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    openCommandModal(
                                      isEn ? `Update Image: ${fullRef}` : `一键更新镜像: ${fullRef}`,
                                      `${cmdPrefix} pull ${shQuote(fullRef)}`
                                    )
                                  }
                                  className="inline-flex items-center gap-1 rounded-lg border border-sky-500/30 bg-sky-500/10 px-2.5 py-1.5 text-xs text-sky-300 hover:bg-sky-500/20"
                                >
                                  <UploadCloud className="h-3.5 w-3.5" />
                                  <span>{isEn ? 'Update' : '更新'}</span>
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() =>
                                  setAddContainerModal({
                                    name: '',
                                    image: fullRef,
                                    ports: '',
                                    volumes: '',
                                    env: '',
                                    restart: 'unless-stopped',
                                  })
                                }
                                className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 text-xs text-emerald-300 hover:bg-emerald-500/20"
                              >
                                <Play className="h-3.5 w-3.5" />
                                <span>{isEn ? 'Run' : '创建容器'}</span>
                              </button>
                              <button
                                type="button"
                                onClick={async () => {
                                  const ok = await dialog.confirm({
                                    title: isEn ? 'Delete Image' : '删除镜像',
                                    message: isEn
                                      ? `Delete image "${fullRef}"?`
                                      : `确定删除镜像「${fullRef}」吗？`,
                                    confirmText: isEn ? 'Delete' : '删除',
                                    danger: true,
                                  });
                                  if (ok && currentSessionId) {
                                    openCommandModal(
                                      isEn ? `Delete Image: ${fullRef}` : `删除镜像: ${fullRef}`,
                                      `${cmdPrefix} rmi ${shQuote(img.id)}`
                                    );
                                  }
                                }}
                                className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1.5 text-xs text-slate-300 hover:border-rose-500/40 hover:bg-rose-500/15 hover:text-rose-300"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                                <span>{isEn ? 'Delete' : '删除'}</span>
                              </button>
                            </div>
                          </div>
                        );
                      }

                      return (
                        <div
                          key={`${img.id}-${img.tag}`}
                          className="flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-[#0e1420] px-4 py-3"
                        >
                          <div className="flex min-w-0 flex-1 items-center gap-3">
                            <DockerAppIcon
                              name={img.repository}
                              image={img.repository}
                              statusDot={img.inUse ? 'inUse' : 'unused'}
                            />
                            <div className="min-w-0 flex-1">
                              <div className="truncate font-semibold text-white">
                                {img.repository}
                              </div>
                              <div className="mt-0.5 flex flex-wrap gap-x-3 text-[11px] text-slate-400">
                                <span>
                                  {isEn ? 'Tag:' : '标签:'} {img.tag}
                                </span>
                                <span>
                                  {isEn ? 'Size:' : '大小:'} {img.size}
                                </span>
                                <span>{img.createdSince}</span>
                              </div>
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            {img.repository !== '<none>' && (
                              <button
                                type="button"
                                onClick={() =>
                                  openCommandModal(
                                    isEn ? `Update Image: ${fullRef}` : `一键更新镜像: ${fullRef}`,
                                    `${cmdPrefix} pull ${shQuote(fullRef)}`
                                  )
                                }
                                className="rounded-lg p-2 text-sky-400 hover:bg-white/10"
                                title={isEn ? 'Pull latest version' : '一键更新镜像'}
                              >
                                <UploadCloud className="h-4 w-4" />
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() =>
                                setAddContainerModal({
                                  name: '',
                                  image: fullRef,
                                  ports: '',
                                  volumes: '',
                                  env: '',
                                  restart: 'unless-stopped',
                                })
                              }
                              className="rounded-lg p-2 text-emerald-400 hover:bg-white/10"
                              title={isEn ? 'Run container from this image' : '从此镜像创建容器'}
                            >
                              <Play className="h-4 w-4" />
                            </button>
                            <button
                              type="button"
                              onClick={async () => {
                                const ok = await dialog.confirm({
                                  title: isEn ? 'Delete Image' : '删除镜像',
                                  message: isEn
                                    ? `Delete image "${fullRef}"?`
                                    : `确定删除镜像「${fullRef}」吗？`,
                                  confirmText: isEn ? 'Delete' : '删除',
                                  danger: true,
                                });
                                if (ok && currentSessionId) {
                                  openCommandModal(
                                    isEn ? `Delete Image: ${fullRef}` : `删除镜像: ${fullRef}`,
                                    `${cmdPrefix} rmi ${shQuote(img.id)}`
                                  );
                                }
                              }}
                              className="rounded-lg p-2 text-slate-400 hover:bg-rose-500/15 hover:text-rose-400"
                              title={isEn ? 'Delete' : '删除'}
                            >
                              <Trash2 className="h-4 w-4" />
                            </button>
                          </div>
                        </div>
                      );
                    });
                  })()}
                </div>
              </div>
            </div>

            {/* 5. REGISTRY + MULTI-LINE COMMAND PARSE & INSTALL + MIRROR/PROXY SETTINGS */}
            <div
              ref={(el) => {
                panelRefs.current.registry = el;
              }}
              className="h-full w-full shrink-0 overflow-y-auto overflow-x-hidden p-3 pb-6 sm:p-4"
            >
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-white">
                    {isEn ? 'Image Registry' : '镜像仓库'}
                  </h2>
                  <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
                    <div className="flex min-w-0 flex-1 items-center gap-1 sm:flex-none">
                      <div className="relative min-w-0 flex-1 sm:w-52 sm:flex-none">
                        <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
                        <input
                          value={registryQuery}
                          onChange={(e) => setRegistryQuery(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') void handleSearchRegistry(1, registryPageSize);
                          }}
                          placeholder={isEn ? 'Search Docker Hub...' : '搜索镜像仓库...'}
                          className="w-full rounded-lg border border-white/10 bg-white/5 py-1.5 pl-8 pr-2.5 text-xs outline-none focus:border-sky-500"
                        />
                      </div>
                      <button
                        type="button"
                        disabled={searchingRegistry}
                        onClick={() => void handleSearchRegistry(1, registryPageSize)}
                        className="rounded-lg bg-sky-500/20 px-3 py-1.5 text-sky-300 hover:bg-sky-500/30 disabled:opacity-50"
                      >
                        {searchingRegistry ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : isEn ? (
                          'Search'
                        ) : (
                          '搜索'
                        )}
                      </button>
                    </div>

                    {/* Registry Settings Dropdown (加速源设置 / 代理设置) */}
                    <div className="relative">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setRegistrySettingsMenuOpen((v) => !v);
                        }}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-slate-200 hover:bg-white/10"
                      >
                        <Settings className="h-3.5 w-3.5 text-slate-400" />
                        <span>{isEn ? 'Settings' : '设置'}</span>
                      </button>
                      {registrySettingsMenuOpen && (
                        <div
                          onClick={(e) => e.stopPropagation()}
                          className="jelly-modal-enter absolute right-0 top-full z-50 mt-1.5 w-40 rounded-xl border border-white/15 bg-[#121826] py-1 shadow-2xl"
                        >
                          <button
                            type="button"
                            onClick={() => {
                              setRegistrySettingsMenuOpen(false);
                              setRegistrySettingsMode('mirrors');
                            }}
                            className="flex w-full items-center gap-2 px-3 py-2 text-left text-slate-200 hover:bg-white/10"
                          >
                            <Server className="h-3.5 w-3.5 text-sky-400" />
                            <span>{isEn ? 'Registry Mirrors' : '加速源设置'}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setRegistrySettingsMenuOpen(false);
                              setRegistrySettingsMode('proxy');
                            }}
                            className="flex w-full items-center gap-2 px-3 py-2 text-left text-slate-200 hover:bg-white/10"
                          >
                            <Globe className="h-3.5 w-3.5 text-emerald-400" />
                            <span>{isEn ? 'Proxy Settings' : '代理设置'}</span>
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                </div>

                {/* Multi-Line Command Parse & Install Box */}
                <div className="rounded-2xl border border-sky-500/25 bg-[#0e1420] p-3.5">
                  <div className="mb-2 flex items-center justify-between">
                    <div className="flex items-center gap-2 text-xs font-semibold text-white">
                      <Terminal className="h-3.5 w-3.5 text-emerald-400" />
                      <span>
                        {isEn
                          ? 'Command Parse'
                          : '命令解析'}
                      </span>
                    </div>
                    {installCmdInput.trim() && (
                      <button
                        type="button"
                        onClick={() => setInstallCmdInput('')}
                        className="text-[11px] text-slate-400 hover:text-white"
                      >
                        {isEn ? 'Clear' : '清空'}
                      </button>
                    )}
                  </div>
                  <textarea
                    rows={3}
                    value={installCmdInput}
                    onChange={(e) => setInstallCmdInput(e.target.value)}
                    placeholder={
                      isEn
                        ? 'Enter docker command'
                        : '输入docker命令'
                    }
                    className="w-full resize-y rounded-xl border border-white/10 bg-[#080c13] p-2.5 font-mono text-xs text-slate-100 placeholder-slate-500 outline-none focus:border-sky-500"
                  />
                  <div className="mt-2 flex items-center justify-end gap-2">
                    <button
                      type="button"
                      disabled={!installCmdInput.trim()}
                      onClick={handleParseAndInstall}
                      className="jelly-press inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-emerald-400 disabled:opacity-40"
                    >
                      <Play className="h-3.5 w-3.5" />
                      <span>{isEn ? 'Parse & Install' : '解析并安装'}</span>
                    </button>
                  </div>
                </div>

                {/* Registry Search Results */}
                {searchingRegistry && registryResults.length === 0 ? (
                  <div className="flex items-center justify-center gap-2 py-10 text-slate-400">
                    <Loader2 className="h-4 w-4 animate-spin text-sky-400" />
                    <span>{isEn ? 'Searching Docker Hub...' : '正在搜索 Docker 镜像仓库...'}</span>
                  </div>
                ) : registryResults.length === 0 ? (
                  <div className="rounded-xl border border-white/10 bg-[#0e1420] py-10 text-center text-slate-400">
                    {isEn ? 'No matching images found' : '未找到匹配的镜像'}
                  </div>
                ) : (
                  <div className="space-y-2">
                    {registryResults.map((item) => {
                      const hubUrl = item.hubUrl || getDockerHubUrl(item.name, item.isOfficial);
                      const pullLabel = formatPullCount(item.pullCount);
                      if (isPhone) {
                        return (
                          <div
                            key={item.name}
                            className="space-y-2.5 rounded-2xl border border-white/10 bg-[#0e1420] p-3.5"
                          >
                            <div className="flex items-start justify-between gap-2.5">
                              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                                <DockerAppIcon
                                  name={item.name}
                                  image={item.name}
                                  logoUrl={item.logoUrl}
                                />
                                <div className="min-w-0 flex-1">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="break-all text-[13px] font-semibold text-white">
                                      {item.name}
                                    </span>
                                    {item.isOfficial && (
                                      <span className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300">
                                        Official
                                      </span>
                                    )}
                                  </div>
                                  <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-slate-400">
                                    {pullLabel && (
                                      <span className="inline-flex items-center gap-1 font-mono text-slate-300">
                                        <Download className="h-3 w-3 text-slate-400" />
                                        {pullLabel}
                                      </span>
                                    )}
                                    <span className="font-mono text-slate-300">
                                      ★ {item.starCount}
                                    </span>
                                  </div>
                                </div>
                              </div>
                            </div>

                            {item.description && (
                              <p className="line-clamp-3 text-[11px] leading-relaxed text-slate-400">
                                {item.description}
                              </p>
                            )}

                            <div className="flex items-center justify-end gap-2 border-t border-white/8 pt-2.5">
                              <button
                                type="button"
                                onClick={() => setTagPickerImage(item.name)}
                                className="jelly-press inline-flex items-center gap-1.5 rounded-lg border border-sky-500/30 bg-sky-500/10 px-3 py-1.5 text-xs font-medium text-sky-300 hover:bg-sky-500/20"
                              >
                                <Download className="h-3.5 w-3.5" />
                                <span>{isEn ? 'Select Tag & Pull' : '选择标签下载'}</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => window.open(hubUrl, '_blank', 'noopener,noreferrer')}
                                className="jelly-press inline-flex items-center gap-1 rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-xs text-slate-300 hover:bg-white/10 hover:text-white"
                              >
                                <ExternalLink className="h-3.5 w-3.5" />
                                <span>{isEn ? 'Hub' : '主页'}</span>
                              </button>
                            </div>
                          </div>
                        );
                      }

                      return (
                        <div
                          key={item.name}
                          className="flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-[#0e1420] px-4 py-3 transition hover:border-white/20"
                        >
                          <div className="flex min-w-0 flex-1 items-center gap-3">
                            <DockerAppIcon
                              name={item.name}
                              image={item.name}
                              logoUrl={item.logoUrl}
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="truncate text-xs font-semibold text-white">
                                  {item.name}
                                </span>
                                {item.isOfficial && (
                                  <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300">
                                    Official
                                  </span>
                                )}
                              </div>
                              <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-slate-400">
                                {pullLabel && (
                                  <span className="inline-flex shrink-0 items-center gap-1 font-mono text-slate-300">
                                    <Download className="h-3 w-3 text-slate-400" />
                                    {pullLabel}
                                  </span>
                                )}
                                <span className="shrink-0 font-mono text-slate-300">
                                  ★ {item.starCount}
                                </span>
                                <span className="line-clamp-2 min-w-0 flex-1 text-slate-400">
                                  {item.description || '--'}
                                </span>
                              </div>
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              onClick={() => setTagPickerImage(item.name)}
                              className="jelly-press rounded-lg p-2 text-sky-400 transition hover:bg-sky-500/15 hover:text-sky-300"
                              title={isEn ? 'Select tag & download' : '选择标签并下载'}
                            >
                              <Download className="h-4 w-4" />
                            </button>
                            <button
                              type="button"
                              onClick={() => window.open(hubUrl, '_blank', 'noopener,noreferrer')}
                              className="jelly-press rounded-lg p-2 text-slate-400 transition hover:bg-white/10 hover:text-white"
                              title={isEn ? 'Open image page' : '跳转到镜像仓库页面'}
                            >
                              <ExternalLink className="h-4 w-4" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* fnOS-style Pagination Bar */}
                {registryTotal > 0 && (() => {
                  const totalPages = Math.max(1, Math.ceil(registryTotal / registryPageSize));
                  const pageItems = buildPaginationItems(registryPage, totalPages);
                  return (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/10 bg-[#0e1420] px-3 py-2 text-[11px] text-slate-400">
                      <span>
                        {isEn ? `${registryTotal} items` : `共 ${registryTotal} 项`}
                      </span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          disabled={searchingRegistry || registryPage <= 1}
                          onClick={() => void handleSearchRegistry(registryPage - 1, registryPageSize)}
                          className="rounded-lg border border-white/10 p-1 text-slate-300 hover:bg-white/10 disabled:opacity-35"
                        >
                          <ChevronLeft className="h-3.5 w-3.5" />
                        </button>
                        {pageItems.map((p, idx) =>
                          p === '...' ? (
                            <span key={`e-${idx}`} className="px-1 text-slate-500">
                              ...
                            </span>
                          ) : (
                            <button
                              key={p}
                              type="button"
                              disabled={searchingRegistry}
                              onClick={() => void handleSearchRegistry(p, registryPageSize)}
                              className={`min-w-[26px] rounded-lg border px-1.5 py-1 text-center font-mono transition ${
                                p === registryPage
                                  ? 'border-sky-500 bg-sky-500 font-semibold text-white'
                                  : 'border-white/10 text-slate-300 hover:bg-white/10'
                              }`}
                            >
                              {p}
                            </button>
                          )
                        )}
                        <button
                          type="button"
                          disabled={searchingRegistry || registryPage >= totalPages}
                          onClick={() => void handleSearchRegistry(registryPage + 1, registryPageSize)}
                          className="rounded-lg border border-white/10 p-1 text-slate-300 hover:bg-white/10 disabled:opacity-35"
                        >
                          <ChevronRight className="h-3.5 w-3.5" />
                        </button>

                        <select
                          value={registryPageSize}
                          onChange={(e) => {
                            const nextSize = Number(e.target.value) || 20;
                            void handleSearchRegistry(1, nextSize);
                          }}
                          className="ml-1 rounded-lg border border-white/10 bg-[#090d14] px-2 py-1 text-[11px] text-slate-200 outline-none"
                        >
                          <option value={20}>{isEn ? '20 / page' : '每页条数: 20'}</option>
                          <option value={50}>{isEn ? '50 / page' : '每页条数: 50'}</option>
                        </select>

                        <div className="ml-1 hidden items-center gap-1 sm:flex">
                          <span>{isEn ? 'Go to' : '跳至'}</span>
                          <input
                            value={registryJumpInput}
                            onChange={(e) => setRegistryJumpInput(e.target.value.replace(/\D/g, ''))}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                const target = Math.min(
                                  totalPages,
                                  Math.max(1, Number(registryJumpInput) || 1)
                                );
                                setRegistryJumpInput('');
                                void handleSearchRegistry(target, registryPageSize);
                              }
                            }}
                            className="w-11 rounded-lg border border-white/10 bg-[#090d14] px-1.5 py-0.5 text-center font-mono text-[11px] text-slate-100 outline-none focus:border-sky-500"
                          />
                          <span>{isEn ? '' : '页'}</span>
                        </div>
                      </div>
                    </div>
                  );
                })()}
              </div>
            </div>

            {/* 6. NETWORKS */}
            <div
              ref={(el) => {
                panelRefs.current.networks = el;
              }}
              className="h-full w-full shrink-0 overflow-y-auto overflow-x-hidden p-3 pb-6 sm:p-4"
            >
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-semibold text-white">
                    {isEn ? 'Networks' : '网络'} ({currentCache.networks.length})
                  </h2>
                  <button
                    type="button"
                    onClick={() => void handleCreateNetwork()}
                    className="jelly-press inline-flex items-center gap-1 rounded-lg bg-sky-500 px-3 py-1.5 font-medium text-white hover:bg-sky-400"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>{isEn ? 'New Network' : '新增网络'}</span>
                  </button>
                </div>

                <div className="space-y-2">
                  {currentCache.networks.map((net) => {
                    const expanded = expandedNetworks.has(net.id);
                    const isBuiltin = ['bridge', 'host', 'none'].includes(net.name);
                    return (
                      <div
                        key={net.id}
                        className="overflow-hidden rounded-xl border border-white/10 bg-[#0e1420]"
                      >
                        <div
                          onClick={() =>
                            setExpandedNetworks((prev) => {
                              const next = new Set(prev);
                              if (next.has(net.id)) next.delete(net.id);
                              else next.add(net.id);
                              return next;
                            })
                          }
                          className={`cursor-pointer px-4 py-3 hover:bg-white/[0.03] ${
                            isPhone
                              ? 'space-y-1.5'
                              : 'flex items-center justify-between gap-3'
                          }`}
                        >
                          <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
                            <div className="flex min-w-0 flex-1 items-center gap-2">
                              {expanded ? (
                                <ChevronDown className="h-4 w-4 shrink-0 text-slate-400" />
                              ) : (
                                <ChevronRight className="h-4 w-4 shrink-0 text-slate-400" />
                              )}
                              <span className="break-all font-semibold text-white">{net.name}</span>
                              <span className="shrink-0 rounded bg-white/8 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                                {net.driver}
                              </span>
                              {!isPhone && net.subnet && (
                                <span className="font-mono text-[11px] text-slate-500">
                                  {net.subnet}
                                </span>
                              )}
                            </div>
                            {isPhone && !isBuiltin && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openCommandModal(
                                    isEn ? `Remove Network: ${net.name}` : `删除网络: ${net.name}`,
                                    `${cmdPrefix} network rm ${shQuote(net.id)}`
                                  );
                                }}
                                className="shrink-0 rounded p-1 text-slate-400 hover:bg-rose-500/15 hover:text-rose-400"
                                title={isEn ? 'Remove Network' : '删除网络'}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </div>
                          <div
                            className={`flex shrink-0 items-center gap-3 ${
                              isPhone ? 'pl-6 text-[11px] text-slate-400' : ''
                            }`}
                          >
                            {isPhone && net.subnet && (
                              <span className="font-mono text-slate-400">{net.subnet}</span>
                            )}
                            <span className="text-[11px] text-slate-400">
                              {isEn
                                ? `${net.containers.length} containers`
                                : `关联容器: ${net.containers.length}`}
                            </span>
                            {!isPhone && !isBuiltin && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openCommandModal(
                                    isEn ? `Remove Network: ${net.name}` : `删除网络: ${net.name}`,
                                    `${cmdPrefix} network rm ${shQuote(net.id)}`
                                  );
                                }}
                                className="rounded p-1 text-slate-400 hover:bg-rose-500/15 hover:text-rose-400"
                                title={isEn ? 'Remove Network' : '删除网络'}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </div>
                        </div>
                        {expanded && (
                          <div className="border-t border-white/8 bg-black/20 px-4 py-2.5 text-[11px]">
                            {net.containers.length === 0 ? (
                              <div className="text-slate-500">
                                {isEn ? 'No containers attached' : '暂无关联容器'}
                              </div>
                            ) : (
                              <div className="space-y-1">
                                {net.containers.map((c) => (
                                  <div key={c.id} className="flex items-center justify-between font-mono">
                                    <span className="text-slate-200">{c.name}</span>
                                    <span className="text-sky-300">{c.ipv4 || '-'}</span>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
            </div>
          </div>
        </div>
      )}

      {/* Windowed Real-Time Command Terminal Modal */}
      {cmdModal && currentSessionId && currentTab && (
        <DockerCommandModal
          open={true}
          title={cmdModal.title}
          sessionId={currentSessionId}
          hostLabel={`${currentTab.host.username}@${currentTab.host.host}`}
          command={cmdModal.command}
          transport={transport}
          onClose={() => setCmdModal(null)}
          onSuccess={() => {
            if (currentTab) void refreshHostDocker(currentTab, false);
          }}
        />
      )}

      {/* Container Detail / Settings / Safe Rebuild Modal */}
      {detailContainer && currentSessionId && (
        <DockerContainerDetailModal
          open={true}
          container={
            currentCache.containers.find((x) => x.id === detailContainer.id) ?? detailContainer
          }
          sessionId={currentSessionId}
          cmdPrefix={cmdPrefix}
          transport={transport}
          availableNetworks={currentCache.networks.map((n) => n.name)}
          powerBusy={togglingContainerIds.has(detailContainer.id)}
          onClose={() => setDetailContainer(null)}
          onTogglePower={(c) => void handleToggleContainer(c)}
          onRunCommand={openCommandModal}
        />
      )}

      {/* Docker group / status notice toast */}
      {dockerNotice &&
        typeof document !== 'undefined' &&
        createPortal(
          <div className="pointer-events-none fixed bottom-5 left-1/2 z-[160] -translate-x-1/2 px-4">
            <div
              className={`pointer-events-auto flex items-center gap-2 rounded-xl border px-3.5 py-2 text-xs shadow-2xl ${
                dockerNotice.kind === 'ok'
                  ? 'border-emerald-500/35 bg-[#111827] text-emerald-300'
                  : 'border-rose-500/35 bg-[#111827] text-rose-300'
              }`}
            >
              {dockerNotice.kind === 'ok' ? (
                <CheckCircle2 className="h-4 w-4 shrink-0" />
              ) : (
                <AlertTriangle className="h-4 w-4 shrink-0" />
              )}
              <span>{dockerNotice.text}</span>
              <button
                type="button"
                onClick={() => setDockerNotice(null)}
                className="ml-1 text-slate-400 hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>,
          document.body
        )}

      {/* Grant docker / sudo group permissions modal after elevation */}
      {grantModal &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            onClick={() => {
              if (!grantModal.busy) setGrantModal(null);
            }}
            className="fixed inset-0 z-[155] flex items-center justify-center bg-black/65 p-4 backdrop-blur-sm"
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="jelly-modal-enter w-full max-w-xs rounded-2xl border border-white/15 bg-[#111827] p-5 shadow-2xl"
            >
              <div className="text-sm font-semibold text-white">
                {isEn
                  ? `Grant permissions to ${grantModal.targetUser}`
                  : `为 ${grantModal.targetUser} 授予权限`}
              </div>
              <div className="mt-3.5 space-y-2.5">
                <label className="flex cursor-pointer items-center gap-2.5 rounded-xl border border-white/10 bg-[#0b1019] px-3 py-2.5 text-xs text-slate-200 hover:border-white/20">
                  <input
                    type="checkbox"
                    checked={grantModal.addDocker}
                    disabled={grantModal.busy}
                    onChange={(e) =>
                      setGrantModal((prev) => (prev ? { ...prev, addDocker: e.target.checked } : null))
                    }
                    className="h-3.5 w-3.5 rounded accent-sky-500"
                  />
                  <span>{isEn ? 'Add to docker group' : '加入 docker 组'}</span>
                </label>
                <label className="flex cursor-pointer items-center gap-2.5 rounded-xl border border-white/10 bg-[#0b1019] px-3 py-2.5 text-xs text-slate-200 hover:border-white/20">
                  <input
                    type="checkbox"
                    checked={grantModal.addSudo}
                    disabled={grantModal.busy}
                    onChange={(e) =>
                      setGrantModal((prev) => (prev ? { ...prev, addSudo: e.target.checked } : null))
                    }
                    className="h-3.5 w-3.5 rounded accent-sky-500"
                  />
                  <span>{isEn ? 'Add to sudo group' : '加入 sudo 组'}</span>
                </label>
              </div>
              <div className="mt-3 text-[11px] text-slate-400">
                {isEn
                  ? `Takes effect on next SSH login as ${grantModal.targetUser}`
                  : `下次使用 ${grantModal.targetUser} 重连后生效`}
              </div>
              <div className="mt-4 flex items-center gap-2">
                <button
                  type="button"
                  disabled={grantModal.busy}
                  onClick={() => setGrantModal(null)}
                  className="jelly-press flex-1 rounded-xl border border-white/10 bg-white/[0.04] px-3 py-2 text-xs font-medium text-slate-300 transition hover:bg-white/10 disabled:opacity-50"
                >
                  {isEn ? 'Not now' : '暂不'}
                </button>
                <button
                  type="button"
                  disabled={grantModal.busy || (!grantModal.addDocker && !grantModal.addSudo)}
                  onClick={() => void handleConfirmGrantPermissions()}
                  className="jelly-press flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-sky-500 px-3 py-2 text-xs font-medium text-white transition hover:bg-sky-400 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {grantModal.busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>{isEn ? 'Confirm' : '确定'}</span>
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* Registry Mirrors / Proxy Settings Modal */}
      {registrySettingsMode && currentSessionId && (
        <DockerRegistrySettingsModal
          open={true}
          mode={registrySettingsMode}
          sessionId={currentSessionId}
          transport={transport}
          sudoPassword={currentElevation}
          onClose={() => setRegistrySettingsMode(null)}
          onSaved={() => {
            if (currentTab) void refreshHostDocker(currentTab, false);
          }}
        />
      )}

      {/* Container Logs Modal (Portal + data-terminal-surface so Light Mode text is always legible) */}
      {logsModal &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            onClick={() => setLogsModal(null)}
            className="fixed inset-0 z-[140] flex items-end justify-center bg-black/65 p-0 backdrop-blur-sm sm:items-center sm:p-4"
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="jelly-modal-enter flex h-[84dvh] w-full flex-col overflow-hidden rounded-t-2xl border-t border-white/15 bg-[#0c111b] pb-[env(safe-area-inset-bottom)] shadow-2xl sm:h-[78vh] sm:max-w-3xl sm:rounded-2xl sm:border sm:pb-0"
            >
              <div className="flex items-center justify-between gap-2 border-b border-white/10 bg-[#121826] px-4 py-2.5">
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <ScrollText className="h-4 w-4 shrink-0 text-sky-400" />
                  <span className="truncate text-sm font-semibold text-white">
                    {isEn ? `Logs: ${logsModal.name}` : `运行日志: ${logsModal.name}`}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <select
                    value={logsModal.tail}
                    onChange={(e) => {
                      const nextTail = Number(e.target.value) || 300;
                      void handleViewLogs(
                        { id: logsModal.containerId, name: logsModal.name },
                        nextTail
                      );
                    }}
                    className="rounded-lg border border-white/10 bg-[#090d14] px-2 py-1 text-[11px] text-slate-200 outline-none"
                  >
                    <option value={200}>{isEn ? 'Last 200' : '200 行'}</option>
                    <option value={500}>{isEn ? 'Last 500' : '500 行'}</option>
                    <option value={1000}>{isEn ? 'Last 1000' : '1000 行'}</option>
                  </select>
                  <button
                    type="button"
                    disabled={logsModal.loading}
                    onClick={() =>
                      void handleViewLogs(
                        { id: logsModal.containerId, name: logsModal.name },
                        logsModal.tail
                      )
                    }
                    className="rounded-lg p-1.5 text-slate-300 hover:bg-white/10 hover:text-white disabled:opacity-40"
                    title={isEn ? 'Refresh logs' : '刷新日志'}
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${logsModal.loading ? 'animate-spin' : ''}`} />
                  </button>
                  <button
                    type="button"
                    onClick={() => void navigator.clipboard?.writeText(logsModal.content)}
                    className="rounded-lg p-1.5 text-slate-300 hover:bg-white/10 hover:text-white"
                    title={isEn ? 'Copy logs' : '复制日志'}
                  >
                    <Copy className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setLogsModal(null)}
                    className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              </div>
              <div
                data-terminal-surface="true"
                className="min-h-0 flex-1 overflow-auto bg-[#070a10] p-4 font-mono text-[11.5px] leading-relaxed text-slate-200 select-text"
              >
                {logsModal.loading ? (
                  <div className="flex items-center gap-2 text-slate-400">
                    <Loader2 className="h-4 w-4 animate-spin text-sky-400" />
                    <span>{isEn ? 'Loading logs...' : '正在获取日志...'}</span>
                  </div>
                ) : (
                  <pre className="m-0 whitespace-pre-wrap break-all text-slate-200">
                    {logsModal.content}
                  </pre>
                )}
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* Registry Tag Picker Modal */}
      {tagPickerImage && currentSessionId && (
        <DockerTagPickerModal
          open={true}
          imageName={tagPickerImage}
          sessionId={currentSessionId}
          transport={transport}
          onClose={() => setTagPickerImage(null)}
          onConfirmPull={(imageWithTag) => {
            setTagPickerImage(null);
            openCommandModal(
              isEn ? `Pull Image: ${imageWithTag}` : `下载镜像: ${imageWithTag}`,
              `${cmdPrefix} pull ${shQuote(imageWithTag)}`
            );
          }}
        />
      )}

      {/* Connect Host Dropdown Portal */}
      {connectMenuPos &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            onClick={(e) => e.stopPropagation()}
            style={{ left: connectMenuPos.left, top: connectMenuPos.top }}
            className="jelly-modal-enter fixed z-[135] w-64 overflow-hidden rounded-xl border border-white/15 bg-[#121826] p-1.5 text-xs text-slate-200 shadow-2xl"
          >
            {savedSshHosts.length === 0 ? (
              <div className="px-3 py-4 text-center text-[11px] text-slate-400">
                {isEn ? 'No saved SSH hosts' : '暂无已保存的 SSH 主机'}
              </div>
            ) : (
              <div className="max-h-64 overflow-y-auto">
                {savedSshHosts.map((h) => {
                  const connectedTab = sshTabs.find((t) => t.host.id === h.id);
                  return (
                    <button
                      key={h.id}
                      type="button"
                      onClick={() => {
                        setConnectMenuPos(null);
                        if (connectedTab) {
                          setSelectedTabId(connectedTab.tabId);
                        } else {
                          void Promise.resolve(onConnectHost(h)).then((newTid) => {
                            if (typeof newTid === 'string') {
                              pendingSelectTabIdRef.current = newTid;
                              setSelectedTabId(newTid);
                            }
                          });
                        }
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-white/10"
                    >
                      <div className="min-w-0">
                        <div className="truncate text-xs font-medium text-slate-100">{h.name}</div>
                        <div className="truncate font-mono text-[10px] text-slate-400">
                          {h.username}@{h.host}:{h.port}
                        </div>
                      </div>
                      {connectedTab ? (
                        <span className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-300">
                          {isEn ? 'Active' : '已连接'}
                        </span>
                      ) : (
                        <Play className="h-3 w-3 shrink-0 text-emerald-400" />
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>,
          document.body
        )}

      {/* Container More Actions Dropdown / Mobile Bottom Action Sheet Portal */}
      {containerMenu &&
        currentTab &&
        typeof document !== 'undefined' &&
        createPortal(
          isPhone ? (
            <div
              onClick={() => setContainerMenu(null)}
              className="fixed inset-0 z-[135] flex items-end justify-center bg-black/60 backdrop-blur-sm"
            >
              <div
                onClick={(e) => e.stopPropagation()}
                className="jelly-modal-enter w-full rounded-t-2xl border-t border-white/15 bg-[#121826] p-3 pb-[max(0.85rem,env(safe-area-inset-bottom))] text-xs shadow-2xl"
              >
                <div className="mb-2 flex items-center justify-between border-b border-white/10 px-1 pb-2.5">
                  <div className="min-w-0">
                    <div className="truncate text-sm font-semibold text-white">
                      {containerMenu.container.name}
                    </div>
                    <div className="truncate font-mono text-[11px] text-slate-400">
                      {containerMenu.container.image}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setContainerMenu(null)}
                    className="rounded-lg p-1 text-slate-400 hover:bg-white/10 hover:text-white"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      const target = containerMenu.container;
                      setContainerMenu(null);
                      void handleRestartContainer(target);
                    }}
                    className="flex items-center gap-2 rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2.5 text-left text-slate-200 active:bg-white/10"
                  >
                    <RotateCw className="h-4 w-4 shrink-0 text-slate-400" />
                    <span>{isEn ? 'Restart' : '重启'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const target = containerMenu.container;
                      setContainerMenu(null);
                      setDetailContainer(target);
                    }}
                    className="flex items-center gap-2 rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2.5 text-left text-slate-200 active:bg-white/10"
                  >
                    <Info className="h-4 w-4 shrink-0 text-slate-400" />
                    <span>{isEn ? 'Details' : '详情与设置'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const target = containerMenu.container;
                      setContainerMenu(null);
                      void handleViewLogs(target);
                    }}
                    className="flex items-center gap-2 rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2.5 text-left text-slate-200 active:bg-white/10"
                  >
                    <ScrollText className="h-4 w-4 shrink-0 text-sky-400" />
                    <span>{isEn ? 'Logs' : '运行日志'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const target = containerMenu.container;
                      setContainerMenu(null);
                      onOpenContainerTerminal(
                        currentTab.tabId,
                        buildInteractiveExecCmd(target.name)
                      );
                    }}
                    className="flex items-center gap-2 rounded-xl border border-emerald-500/25 bg-emerald-500/10 px-3 py-2.5 text-left text-emerald-300 active:bg-emerald-500/20"
                  >
                    <Terminal className="h-4 w-4 shrink-0" />
                    <span>{isEn ? 'Terminal' : '进入终端'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const target = containerMenu.container;
                      setContainerMenu(null);
                      void handleUpdateContainer(target);
                    }}
                    className="flex items-center gap-2 rounded-xl border border-sky-500/25 bg-sky-500/10 px-3 py-2.5 text-left text-sky-300 active:bg-sky-500/20"
                  >
                    <UploadCloud className="h-4 w-4 shrink-0" />
                    <span>{isEn ? 'Update' : '更新容器'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const target = containerMenu.container;
                      setContainerMenu(null);
                      void handleDuplicateContainer(target);
                    }}
                    className="flex items-center gap-2 rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2.5 text-left text-slate-200 active:bg-white/10"
                  >
                    <Copy className="h-4 w-4 shrink-0 text-slate-400" />
                    <span>{isEn ? 'Duplicate' : '复制容器'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const target = containerMenu.container;
                      setContainerMenu(null);
                      void handleExportContainer(target);
                    }}
                    className="flex items-center gap-2 rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2.5 text-left text-slate-200 active:bg-white/10"
                  >
                    <FolderOutput className="h-4 w-4 shrink-0 text-slate-400" />
                    <span>{isEn ? 'Export' : '导出容器'}</span>
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => {
                    const target = containerMenu.container;
                    setContainerMenu(null);
                    void handleDeleteContainer(target);
                  }}
                  className="mt-2 flex w-full items-center justify-center gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2.5 font-medium text-rose-300 active:bg-rose-500/20"
                >
                  <Trash2 className="h-4 w-4 shrink-0" />
                  <span>{isEn ? 'Delete Container' : '删除容器'}</span>
                </button>
              </div>
            </div>
          ) : (
            <div
              onClick={(e) => e.stopPropagation()}
              style={{ left: containerMenu.left, top: containerMenu.top }}
              className="jelly-modal-enter fixed z-[135] w-40 rounded-xl border border-white/15 bg-[#121826] py-1 text-xs shadow-2xl"
            >
              <button
                type="button"
                onClick={() => {
                  const target = containerMenu.container;
                  setContainerMenu(null);
                  void handleRestartContainer(target);
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-white/10"
              >
                <RotateCw className="h-3.5 w-3.5 text-slate-400" />
                {isEn ? 'Restart' : '重启'}
              </button>
              <button
                type="button"
                onClick={() => {
                  const target = containerMenu.container;
                  setContainerMenu(null);
                  void handleUpdateContainer(target);
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sky-300 hover:bg-sky-500/10"
              >
                <UploadCloud className="h-3.5 w-3.5 text-sky-400" />
                {isEn ? 'Update' : '更新容器'}
              </button>
              <button
                type="button"
                onClick={() => {
                  const target = containerMenu.container;
                  setContainerMenu(null);
                  setDetailContainer(target);
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-white/10"
              >
                <Info className="h-3.5 w-3.5 text-slate-400" />
                {isEn ? 'Details & Settings' : '详情'}
              </button>
              <button
                type="button"
                onClick={() => {
                  const target = containerMenu.container;
                  setContainerMenu(null);
                  void handleViewLogs(target);
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-white/10"
              >
                <ScrollText className="h-3.5 w-3.5 text-slate-400" />
                {isEn ? 'Logs' : '运行日志'}
              </button>
              <button
                type="button"
                onClick={() => {
                  const target = containerMenu.container;
                  setContainerMenu(null);
                  void handleDuplicateContainer(target);
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-white/10"
              >
                <Copy className="h-3.5 w-3.5 text-slate-400" />
                {isEn ? 'Duplicate' : '复制容器'}
              </button>
              <button
                type="button"
                onClick={() => {
                  const target = containerMenu.container;
                  setContainerMenu(null);
                  void handleExportContainer(target);
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-slate-200 hover:bg-white/10"
              >
                <FolderOutput className="h-3.5 w-3.5 text-slate-400" />
                {isEn ? 'Export' : '导出容器'}
              </button>
              <button
                type="button"
                onClick={() => {
                  const target = containerMenu.container;
                  setContainerMenu(null);
                  onOpenContainerTerminal(
                    currentTab.tabId,
                    buildInteractiveExecCmd(target.name)
                  );
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-emerald-300 hover:bg-white/10"
              >
                <Terminal className="h-3.5 w-3.5" />
                {isEn ? 'Terminal' : '终端'}
              </button>
              <div className="my-1 border-t border-white/10" />
              <button
                type="button"
                onClick={() => {
                  const target = containerMenu.container;
                  setContainerMenu(null);
                  void handleDeleteContainer(target);
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-rose-400 hover:bg-rose-500/15"
              >
                <Trash2 className="h-3.5 w-3.5" />
                {isEn ? 'Delete' : '删除容器'}
              </button>
            </div>
          ),
          document.body
        )}

      {/* Compose YAML Editor Modal */}
      {composeEditor && (
        <div
          onClick={() => {
            setComposeFolderPicker(null);
            setComposeEditor(null);
          }}
          className="fixed inset-0 z-[125] flex items-end justify-center bg-black/65 p-0 backdrop-blur-sm sm:items-center sm:p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="jelly-modal-enter flex h-[86dvh] w-full flex-col overflow-hidden rounded-t-2xl border-t border-white/15 bg-[#111827] pb-[env(safe-area-inset-bottom)] text-xs text-slate-200 shadow-2xl sm:h-[78vh] sm:max-w-2xl sm:rounded-2xl sm:border sm:pb-0"
          >
            <div className="flex shrink-0 items-center justify-between border-b border-white/10 px-4 py-3">
              <span className="truncate text-sm font-semibold text-white">
                {composeEditor.mode === 'create'
                  ? isEn
                    ? 'New Compose Project'
                    : '新增 Compose 项目'
                  : `Compose: ${composeEditor.projectName}`}
              </span>
              <button
                type="button"
                onClick={() => {
                  setComposeFolderPicker(null);
                  setComposeEditor(null);
                }}
                className="rounded-lg p-1 text-slate-400 hover:bg-white/10 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex min-h-0 flex-1 flex-col gap-3 p-4">
              <div>
                <label className="mb-1.5 block text-[11px] text-slate-400">
                  {isEn ? 'Compose File Path' : 'docker-compose.yml 路径'}
                  {composeEditor.mode === 'create' && (
                    <span className="ml-1 text-rose-400">*</span>
                  )}
                </label>
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                  <div
                    className={`flex min-h-[34px] min-w-0 flex-1 items-center rounded-lg border px-3 py-1.5 font-mono text-xs ${
                      composeEditor.filePath
                        ? 'border-white/10 bg-black/25 text-slate-200'
                        : 'border-amber-500/35 bg-amber-500/5 text-amber-300/90'
                    }`}
                  >
                    <span className="break-all">
                      {composeEditor.filePath ||
                        (isEn
                          ? 'Please select a target folder...'
                          : '请先选择目标文件夹...')}
                    </span>
                  </div>
                  {composeEditor.mode === 'create' && (
                    <button
                      type="button"
                      onClick={() => void handleOpenComposeFolderPicker()}
                      className="jelly-press inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-medium text-sky-300 hover:bg-sky-500/25"
                    >
                      <FolderOpen className="h-3.5 w-3.5 shrink-0" />
                      <span>{isEn ? 'Select Path' : '选择路径'}</span>
                    </button>
                  )}
                </div>
              </div>
              <textarea
                value={composeEditor.content}
                onChange={(e) => setComposeEditor({ ...composeEditor, content: e.target.value })}
                className="min-h-0 flex-1 resize-none rounded-xl border border-white/10 bg-[#080c13] p-3 font-mono text-xs text-slate-100 outline-none focus:border-sky-500"
                spellCheck={false}
              />
            </div>
            <div className="flex shrink-0 justify-end gap-2 border-t border-white/10 bg-[#0e1420] px-4 py-3">
              <button
                type="button"
                onClick={() => {
                  setComposeFolderPicker(null);
                  setComposeEditor(null);
                }}
                className="shrink-0 whitespace-nowrap rounded-lg border border-white/10 px-4 py-1.5 text-slate-300 hover:bg-white/5"
              >
                {isEn ? 'Cancel' : '取消'}
              </button>
              <button
                type="button"
                disabled={!composeEditor.filePath.trim() || composeEditor.loading}
                onClick={handleSaveComposeAndDeploy}
                className="jelly-press shrink-0 whitespace-nowrap rounded-lg bg-emerald-500 px-4 py-1.5 font-medium text-white hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {isEn ? 'Save & Deploy (up -d)' : '保存并部署 (up -d)'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Remote Folder Picker Modal for New Compose Project */}
      {composeFolderPicker && currentSessionId && (
        <div
          onClick={() => setComposeFolderPicker(null)}
          className="fixed inset-0 z-[135] flex items-end justify-center bg-black/70 p-0 backdrop-blur-sm sm:items-center sm:p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="jelly-modal-enter flex max-h-[82dvh] w-full flex-col overflow-hidden rounded-t-2xl border-t border-white/15 bg-[#111827] pb-[env(safe-area-inset-bottom)] text-xs text-slate-200 shadow-2xl sm:max-w-lg sm:rounded-2xl sm:border sm:pb-0"
          >
            <div className="flex shrink-0 items-center justify-between border-b border-white/10 px-4 py-3">
              <div className="flex items-center gap-2 text-sm font-semibold text-white">
                <FolderOpen className="h-4 w-4 text-sky-400" />
                <span>{isEn ? 'Select Target Folder' : '选择目标文件夹'}</span>
              </div>
              <button
                type="button"
                onClick={() => setComposeFolderPicker(null)}
                className="rounded-lg p-1 text-slate-400 hover:bg-white/10 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-3 pt-2">
              <RemoteFolderPicker
                sessionId={currentSessionId}
                initialPath={composeFolderPicker.initialPath}
                transport={transport}
                cache={(() => {
                  let map = folderCacheBySessionRef.current.get(currentSessionId);
                  if (!map) {
                    map = new Map<string, SftpEntry[]>();
                    folderCacheBySessionRef.current.set(currentSessionId, map);
                  }
                  return map;
                })()}
                listHeightClass="h-60 sm:h-64"
                onSelectPath={(path) => {
                  setComposeFolderPicker((prev) => (prev ? { ...prev, currentPath: path } : null));
                }}
                onCreateFolder={async (parentPath) => {
                  const name = await dialog.prompt({
                    title: isEn ? 'New Folder' : '新建文件夹',
                    placeholder: isEn ? 'Folder name (e.g. my-app)' : '输入文件夹名称（如 my-app）',
                    confirmText: isEn ? 'Create' : '创建',
                  });
                  const clean = name?.trim().replace(/^\/+|\/+$/g, '');
                  if (!clean || clean.includes('/')) return null;
                  const target =
                    parentPath === '/' ? `/${clean}` : `${parentPath.replace(/\/+$/, '')}/${clean}`;
                  await transport.sftpMkdir(currentSessionId, target);
                  return target;
                }}
              />
              <div className="mt-2.5 rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2 font-mono text-[11px] text-slate-300">
                <span className="text-slate-500">
                  {isEn ? 'Target file: ' : '生成路径：'}
                </span>
                <span className="break-all text-sky-300">
                  {composeFolderPicker.currentPath === '/'
                    ? '/docker-compose.yml'
                    : `${composeFolderPicker.currentPath.replace(/\/+$/, '')}/docker-compose.yml`}
                </span>
              </div>
            </div>

            <div className="flex shrink-0 justify-end gap-2 border-t border-white/10 bg-[#0e1420] px-4 py-3">
              <button
                type="button"
                onClick={() => setComposeFolderPicker(null)}
                className="shrink-0 whitespace-nowrap rounded-lg border border-white/10 px-4 py-1.5 text-slate-300 hover:bg-white/5"
              >
                {isEn ? 'Cancel' : '取消'}
              </button>
              <button
                type="button"
                onClick={() => {
                  const cleanDir = composeFolderPicker.currentPath.replace(/\/+$/, '') || '/';
                  const fullYaml =
                    cleanDir === '/' ? '/docker-compose.yml' : `${cleanDir}/docker-compose.yml`;
                  const folderName =
                    cleanDir === '/' ? 'compose' : cleanDir.split('/').filter(Boolean).pop() || 'compose';
                  setComposeEditor((prev) =>
                    prev ? { ...prev, filePath: fullYaml, projectName: folderName } : null
                  );
                  setComposeFolderPicker(null);
                }}
                className="jelly-press shrink-0 whitespace-nowrap rounded-lg bg-sky-500 px-4 py-1.5 font-medium text-white hover:bg-sky-400"
              >
                {isEn ? 'Confirm Folder' : '确认选择此文件夹'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Quick Add Container Modal */}
      {addContainerModal && (
        <div
          onClick={() => setAddContainerModal(null)}
          className="fixed inset-0 z-[125] flex items-end justify-center bg-black/65 p-0 backdrop-blur-sm sm:items-center sm:p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="jelly-modal-enter flex max-h-[88dvh] w-full flex-col overflow-hidden rounded-t-2xl border-t border-white/15 bg-[#111827] pb-[env(safe-area-inset-bottom)] text-xs text-slate-200 shadow-2xl sm:max-w-lg sm:rounded-2xl sm:border sm:pb-0"
          >
            <div className="flex shrink-0 items-center justify-between border-b border-white/10 px-4 py-3">
              <span className="text-sm font-semibold text-white">
                {isEn ? 'Create Container' : '添加容器'}
              </span>
              <button
                type="button"
                onClick={() => setAddContainerModal(null)}
                className="rounded-lg p-1 text-slate-400 hover:bg-white/10 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-[11px] text-slate-400">
                    {isEn ? 'Container Name' : '容器名称'}
                  </label>
                  <input
                    value={addContainerModal.name}
                    onChange={(e) => setAddContainerModal({ ...addContainerModal, name: e.target.value })}
                    placeholder="my-nginx"
                    className="w-full rounded-lg border border-white/10 bg-black/25 px-2.5 py-1.5 font-mono text-xs outline-none focus:border-sky-500"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-slate-400">
                    {isEn ? 'Image *' : '镜像名称 *'}
                  </label>
                  <input
                    value={addContainerModal.image}
                    onChange={(e) => setAddContainerModal({ ...addContainerModal, image: e.target.value })}
                    placeholder="nginx:alpine"
                    className="w-full rounded-lg border border-white/10 bg-black/25 px-2.5 py-1.5 font-mono text-xs outline-none focus:border-sky-500"
                  />
                </div>
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-slate-400">
                  {isEn ? 'Port Mappings (comma separated)' : '端口映射（逗号分隔，如 8080:80）'}
                </label>
                <input
                  value={addContainerModal.ports}
                  onChange={(e) => setAddContainerModal({ ...addContainerModal, ports: e.target.value })}
                  placeholder="8080:80, 8443:443"
                  className="w-full rounded-lg border border-white/10 bg-black/25 px-2.5 py-1.5 font-mono text-xs outline-none focus:border-sky-500"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-slate-400">
                  {isEn ? 'Volume Mounts (comma separated)' : '存储挂载（逗号分隔，如 /data:/app/data）'}
                </label>
                <input
                  value={addContainerModal.volumes}
                  onChange={(e) => setAddContainerModal({ ...addContainerModal, volumes: e.target.value })}
                  placeholder="/opt/data:/data"
                  className="w-full rounded-lg border border-white/10 bg-black/25 px-2.5 py-1.5 font-mono text-xs outline-none focus:border-sky-500"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-slate-400">
                  {isEn ? 'Environment Variables (one KEY=VALUE per line)' : '环境变量（每行一个 KEY=VALUE）'}
                </label>
                <textarea
                  rows={3}
                  value={addContainerModal.env}
                  onChange={(e) => setAddContainerModal({ ...addContainerModal, env: e.target.value })}
                  placeholder="TZ=Asia/Shanghai"
                  className="w-full rounded-lg border border-white/10 bg-black/25 p-2 font-mono text-xs outline-none focus:border-sky-500"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-slate-400">
                  {isEn ? 'Restart Policy' : '重启策略'}
                </label>
                <select
                  value={addContainerModal.restart}
                  onChange={(e) => setAddContainerModal({ ...addContainerModal, restart: e.target.value })}
                  className="w-full rounded-lg border border-white/10 bg-[#0d121c] px-2.5 py-1.5 text-xs outline-none"
                >
                  <option value="unless-stopped">unless-stopped</option>
                  <option value="always">always</option>
                  <option value="on-failure">on-failure</option>
                  <option value="no">no</option>
                </select>
              </div>
            </div>
            <div className="flex justify-end gap-2 border-t border-white/10 bg-[#0e1420] px-4 py-3">
              <button
                type="button"
                onClick={() => setAddContainerModal(null)}
                className="rounded-lg border border-white/10 px-4 py-1.5 text-slate-300 hover:bg-white/5"
              >
                {isEn ? 'Cancel' : '取消'}
              </button>
              <button
                type="button"
                disabled={!addContainerModal.image.trim()}
                onClick={handleRunAddContainer}
                className="jelly-press rounded-lg bg-sky-500 px-4 py-1.5 font-medium text-white hover:bg-sky-400 disabled:opacity-40"
              >
                {isEn ? 'Create & Run' : '创建并运行'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
