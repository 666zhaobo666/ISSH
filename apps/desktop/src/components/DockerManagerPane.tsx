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
  FileCode2,
  FolderOutput,
  Globe,
  HardDrive,
  Info,
  Layers,
  LayoutGrid,
  Loader2,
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
import type { ConnectionStatus, HostConfig } from '@issh/core';
import type { AppSshTransport } from '../transport';
import {
  formatPullCount,
  getDockerHubUrl,
  inspectContainer,
  listComposeProjects,
  listContainers,
  listImages,
  listNetworks,
  normalizeDockerCommand,
  probeDockerEnv,
  searchDockerRegistry,
  shQuote,
  type DockerComposeProject,
  type DockerContainerInfo,
  type DockerEnvStatus,
  type DockerImageInfo,
  type DockerNetworkInfo,
  type DockerRegistrySearchItem,
} from '../docker/dockerClient';
import { DockerCommandModal } from './DockerCommandModal';
import { DockerContainerDetailModal } from './DockerContainerDetailModal';
import { DockerRegistrySettingsModal } from './DockerRegistrySettingsModal';
import { DockerAppIcon, DockerSmoothChart, DockerTagPickerModal } from './DockerVisuals';
import { useDialog } from './DialogProvider';
import { useI18n } from '../i18n';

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

  const [selectedTabId, setSelectedTabId] = useState<string | null>(null);
  const pendingSelectTabIdRef = useRef<string | null>(null);
  const [subTab, setSubTab] = useState<DockerSubTab>('overview');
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

  // Compose YAML editor modal
  const [composeEditor, setComposeEditor] = useState<{
    mode: 'edit' | 'create';
    projectName: string;
    filePath: string;
    content: string;
    loading: boolean;
  } | null>(null);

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

  // Service toggle busy indicator
  const [serviceBusy, setServiceBusy] = useState(false);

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

  const refreshHostDocker = useCallback(
    async (tab: DockerHostTabRef, manual = false) => {
      if (!tab.sessionId || tab.status !== 'connected') return;
      if (!manual && pollingTabsRef.current.has(tab.tabId)) return;
      pollingTabsRef.current.add(tab.tabId);
      if (manual) setManualRefreshing(true);
      try {
        const env = await probeDockerEnv(transport, tab.sessionId);
        if (!env.installed || !env.running || !env.hasPermission) {
          setCacheByTab((prev) => ({
            ...prev,
            [tab.tabId]: {
              ...(prev[tab.tabId] ?? EMPTY_CACHE),
              env,
              loaded: true,
            },
          }));
          return;
        }

        const [rawContainers, projects, networks] = await Promise.all([
          listContainers(transport, tab.sessionId, env.cmdPrefix, true),
          listComposeProjects(transport, tab.sessionId, env.cmdPrefix),
          listNetworks(transport, tab.sessionId, env.cmdPrefix),
        ]);
        const images = await listImages(transport, tab.sessionId, env.cmdPrefix, rawContainers);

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
      } catch (err) {
        setCacheByTab((prev) => ({
          ...prev,
          [tab.tabId]: {
            ...(prev[tab.tabId] ?? EMPTY_CACHE),
            env: {
              installed: false,
              running: false,
              hasPermission: false,
              cmdPrefix: 'docker',
              dockerRootDir: '',
              serverVersion: '',
              autoStartEnabled: null,
              hasSystemd: false,
              error: err instanceof Error ? err.message : String(err),
            },
            loaded: true,
          },
        }));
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

  // Silent background heartbeat every 2s for the active Docker host when Docker view is open
  useEffect(() => {
    if (
      !active ||
      !currentTab ||
      currentTab.status !== 'connected' ||
      !currentTab.sessionId ||
      !currentCache.env?.running
    ) {
      return;
    }
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void refreshHostDocker(currentTab, false);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [active, currentTab, currentCache.env?.running, refreshHostDocker]);

  const cmdPrefix = currentCache.env?.cmdPrefix || 'docker';

  const openCommandModal = (title: string, command: string) => {
    setCmdModal({ title, command });
  };

  const handleToggleDockerService = async () => {
    if (!currentTab || !currentSessionId || !currentCache.env) return;
    setServiceBusy(true);
    const action = currentCache.env.running ? 'stop' : 'start';
    try {
      await transport.exec(
        currentSessionId,
        `SUDO=""; [ "$(id -u)" != "0" ] && SUDO="sudo -n"; $SUDO systemctl ${action} docker 2>&1 || $SUDO service docker ${action} 2>&1`,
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
    try {
      await transport.exec(
        currentSessionId,
        `SUDO=""; [ "$(id -u)" != "0" ] && SUDO="sudo -n"; $SUDO systemctl ${action} docker 2>&1`,
        { timeoutMs: 15_000 }
      );
      await refreshHostDocker(currentTab, false);
    } finally {
      setServiceBusy(false);
    }
  };

  const handleToggleContainer = async (c: DockerContainerInfo) => {
    if (!currentTab || !currentSessionId) return;
    const action = c.state === 'running' ? 'stop' : 'start';
    await transport.exec(
      currentSessionId,
      `export PATH="/usr/local/bin:/usr/sbin:/sbin:$PATH"; ${cmdPrefix} ${action} ${shQuote(c.id)}`,
      { timeoutMs: 25_000 }
    );
    await refreshHostDocker(currentTab, false);
  };

  const handleRestartContainer = async (c: DockerContainerInfo) => {
    if (!currentTab || !currentSessionId) return;
    await transport.exec(
      currentSessionId,
      `export PATH="/usr/local/bin:/usr/sbin:/sbin:$PATH"; ${cmdPrefix} restart ${shQuote(c.id)}`,
      { timeoutMs: 25_000 }
    );
    await refreshHostDocker(currentTab, false);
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

  const handleOpenComposeEditor = async (project: DockerComposeProject) => {
    if (!currentSessionId) return;
    const firstFile = project.configFiles.split(',')[0]?.trim();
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
      `cat ${shQuote(firstFile)} 2>/dev/null || sudo -n cat ${shQuote(firstFile)} 2>/dev/null`,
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
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-[#0d121c] px-3 py-2 sm:px-4 sm:py-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto">
          <div className="flex shrink-0 items-center gap-1.5 pr-1 text-sm font-semibold text-white">
            <Container className="h-4 w-4 text-sky-400" />
            <span>Docker</span>
          </div>
          <div className="h-4 w-px shrink-0 bg-white/10" />
          {sshTabs.map((tab) => {
            const isTabActive = tab.tabId === selectedTabId;
            const isConnecting = tab.status === 'connecting';
            return (
              <button
                key={tab.tabId}
                type="button"
                onClick={() => setSelectedTabId(tab.tabId)}
                className={`jelly-press flex shrink-0 items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                  isTabActive
                    ? 'border-sky-500/50 bg-sky-500/18 text-sky-200'
                    : 'border-white/10 bg-white/[0.04] text-slate-400 hover:bg-white/8 hover:text-slate-200'
                }`}
              >
                <span
                  className={`h-2 w-2 rounded-full ${
                    isConnecting ? 'animate-pulse bg-amber-400' : 'bg-emerald-400'
                  }`}
                />
                <span className="max-w-[160px] truncate">{tab.displayName ?? tab.host.name}</span>
              </button>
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
            className="jelly-press inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 text-slate-300 hover:bg-white/10 hover:text-white"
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
              {isEn ? 'Select an SSH Host to Manage Docker' : '选择一个 SSH / Mosh 主机以管理 Docker'}
            </h2>
            <p className="mt-1 text-xs text-slate-400">
              {isEn
                ? 'Docker management works over your existing SSH / Mosh connection with zero agent installation.'
                : '直接通过 SSH / Mosh 通道管理目标主机 Docker，无需安装任何第三方客户端。'}
            </p>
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
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-row">
          {/* Left Secondary Sidebar (horizontal scrollable pills on phone, left sidebar on tablet/PC) */}
          <aside className="flex shrink-0 gap-1 overflow-x-auto border-b border-white/10 bg-[#0c111b] px-2.5 py-2 md:w-44 md:flex-col md:border-b-0 md:border-r md:p-2">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = subTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setSubTab(item.id)}
                  className={`jelly-press flex shrink-0 items-center gap-2 whitespace-nowrap rounded-xl px-3 py-2 text-xs font-medium transition md:gap-2.5 ${
                    active
                      ? 'bg-sky-500/18 text-sky-300 ring-1 ring-sky-500/35'
                      : 'text-slate-400 hover:bg-white/5 hover:text-slate-100'
                  }`}
                >
                  <Icon className={`h-4 w-4 shrink-0 ${active ? 'text-sky-400' : 'text-slate-400'}`} />
                  <span>{isEn ? item.en : item.zh}</span>
                </button>
              );
            })}
          </aside>

          {/* Right Sub-Tab Content */}
          <div className="min-h-0 flex-1 overflow-y-auto p-3 pb-6 sm:p-4">
            {/* 1. OVERVIEW */}
            {subTab === 'overview' && (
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
                        <div className="mt-0.5 text-[11px] text-slate-300">
                          {!currentCache.env.running
                            ? isEn
                              ? 'Enable the Docker service switch on the right to start'
                              : '请在右侧开启 Docker 服务开关'
                            : hasAnyError
                              ? isEn
                                ? 'Some containers or Compose projects need attention'
                                : '部分服务运行状态异常'
                              : isEn
                                ? `Docker Engine ${currentCache.env.serverVersion}`
                                : `Docker Engine ${currentCache.env.serverVersion} 稳定运行中`}
                        </div>
                      </div>
                      {hasAnyError || !currentCache.env.running ? (
                        <AlertTriangle className="h-7 w-7 text-amber-400/80" />
                      ) : (
                        <CheckCircle2 className="h-7 w-7 text-emerald-400/80" />
                      )}
                    </div>
                    <div className="mt-4 space-y-1.5 text-xs text-slate-200">
                      <div className="flex items-center gap-2">
                        <Layers className="h-3.5 w-3.5 text-slate-400" />
                        <span>
                          {isEn
                            ? `${currentCache.projects.length} projects; ${runningProjects} running; ${abnormalProjects} stopped/error`
                            : `共 ${currentCache.projects.length} 个项目；${runningProjects} 运行中；${abnormalProjects} 异常/已停止`}
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        <Container className="h-3.5 w-3.5 text-slate-400" />
                        <span>
                          {isEn
                            ? `${currentCache.images.length} images; ${usedImagesCount} in use; ${unusedImagesCount} unused`
                            : `共 ${currentCache.images.length} 个镜像；${usedImagesCount} 个已使用；${unusedImagesCount} 个未使用`}
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        <Box className="h-3.5 w-3.5 text-slate-400" />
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
                    <div className="flex items-center justify-between">
                      <div>
                        <div className="text-sm font-semibold text-white">
                          {isEn ? 'Docker Service' : 'Docker 服务'}
                        </div>
                        <div className="mt-0.5 text-[11px] text-slate-400">
                          {isEn ? 'Start or stop the Docker daemon on this host' : '可以启动或者关闭 Docker 服务'}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={serviceBusy}
                        onClick={() => void handleToggleDockerService()}
                        className={`relative h-6 w-11 rounded-full transition ${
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

                    <div className="flex items-center justify-between rounded-xl border border-white/8 bg-white/[0.03] px-3 py-2">
                      <span className="text-slate-400">{isEn ? 'Data Root' : '存储位置'}</span>
                      <span className="flex items-center gap-1.5 font-mono text-[11px] text-slate-200">
                        <HardDrive className="h-3.5 w-3.5 text-sky-400" />
                        {currentCache.env.dockerRootDir || '/var/lib/docker'}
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
                    <span className="text-[10.5px] text-slate-500">
                      {isEn ? 'Updates every 2s' : '每 2 秒自动刷新'}
                    </span>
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
            )}

            {/* 2. CONTAINERS */}
            {subTab === 'containers' && (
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
                  {currentCache.containers
                    .filter((c) => {
                      const q = containerQuery.trim().toLowerCase();
                      if (!q) return true;
                      return (
                        c.name.toLowerCase().includes(q) ||
                        c.image.toLowerCase().includes(q) ||
                        (c.project ?? '').toLowerCase().includes(q)
                      );
                    })
                    .map((c) => {
                      const running = c.state === 'running';
                      const isErrExit = isContainerErrorExit(c);
                      const menuOpen = containerMenu?.container.id === c.id;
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
                              onClick={() => void handleToggleContainer(c)}
                              className={`rounded-lg p-2 transition hover:bg-white/10 ${
                                running ? 'text-emerald-400' : 'text-slate-400 hover:text-white'
                              }`}
                              title={running ? (isEn ? 'Stop' : '停止') : isEn ? 'Start' : '启动'}
                            >
                              {running ? <Power className="h-4 w-4" /> : <Play className="h-4 w-4" />}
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
                    })}
                </div>
              </div>
            )}

            {/* 3. COMPOSE */}
            {subTab === 'compose' && (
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
                          projectName: 'my-app',
                          filePath: '/opt/docker/my-app/docker-compose.yml',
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
                  {currentCache.projects
                    .filter((p) => {
                      const q = composeQuery.trim().toLowerCase();
                      return !q || p.name.toLowerCase().includes(q);
                    })
                    .map((p) => {
                      const cfgFile = p.configFiles.split(',')[0]?.trim();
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
                                      `${cmdPrefix} compose -f ${shQuote(cfgFile)} pull && ${cmdPrefix} compose -f ${shQuote(cfgFile)} up -d`
                                    )
                                  }
                                  className="rounded-lg p-2 text-sky-400 hover:bg-white/10"
                                  title={isEn ? 'Pull & Rebuild' : '一键拉取更新'}
                                >
                                  <UploadCloud className="h-4 w-4" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    openCommandModal(
                                      p.running
                                        ? isEn
                                          ? `Stop Project: ${p.name}`
                                          : `停止项目: ${p.name}`
                                        : isEn
                                          ? `Start Project: ${p.name}`
                                          : `启动项目: ${p.name}`,
                                      `${cmdPrefix} compose -f ${shQuote(cfgFile)} ${p.running ? 'stop' : 'up -d'}`
                                    )
                                  }
                                  className={`rounded-lg p-2 hover:bg-white/10 ${
                                    p.running ? 'text-emerald-400' : 'text-slate-400 hover:text-white'
                                  }`}
                                  title={p.running ? (isEn ? 'Stop' : '停止') : isEn ? 'Start' : '启动'}
                                >
                                  {p.running ? <Square className="h-3.5 w-3.5" /> : <Play className="h-4 w-4" />}
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      );
                    })}
                </div>
              </div>
            )}

            {/* 4. LOCAL IMAGES */}
            {subTab === 'images' && (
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
                  {currentCache.images
                    .filter((img) => {
                      const q = imageQuery.trim().toLowerCase();
                      return (
                        !q ||
                        img.repository.toLowerCase().includes(q) ||
                        img.tag.toLowerCase().includes(q)
                      );
                    })
                    .map((img) => {
                      const fullRef =
                        img.tag && img.tag !== '<none>'
                          ? `${img.repository}:${img.tag}`
                          : img.repository;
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
                    })}
                </div>
              </div>
            )}

            {/* 5. REGISTRY + MULTI-LINE COMMAND PARSE & INSTALL + MIRROR/PROXY SETTINGS */}
            {subTab === 'registry' && (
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
                          ? 'One-Click Command Parse & Install (supports multi-line \\ continuations)'
                          : '一键命令解析并安装（兼容多行复制与 \\ 续行）'}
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
                        ? 'Paste docker run / docker pull / docker compose command here (multi-line supported)...'
                        : '粘贴教程中的 docker run / docker pull 等安装命令（支持跨行与 \\ 续行）...'
                    }
                    className="w-full resize-y rounded-xl border border-white/10 bg-[#080c13] p-2.5 font-mono text-xs text-slate-100 placeholder-slate-500 outline-none focus:border-sky-500"
                  />
                  <div className="mt-2 flex items-center justify-between gap-2">
                    <span className="text-[11px] text-slate-400">
                      {isEn
                        ? 'Opens a windowed terminal showing real-time pull & installation progress.'
                        : '点击后将弹出窗口化命令终端，实时展示镜像拉取与容器安装进度。'}
                    </span>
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
            )}

            {/* 6. NETWORKS */}
            {subTab === 'networks' && (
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
                          className="flex cursor-pointer items-center justify-between gap-3 px-4 py-3 hover:bg-white/[0.03]"
                        >
                          <div className="flex min-w-0 flex-1 items-center gap-2">
                            {expanded ? (
                              <ChevronDown className="h-4 w-4 text-slate-400" />
                            ) : (
                              <ChevronRight className="h-4 w-4 text-slate-400" />
                            )}
                            <span className="truncate font-semibold text-white">{net.name}</span>
                            <span className="rounded bg-white/8 px-1.5 py-0.5 font-mono text-[10px] text-slate-400">
                              {net.driver}
                            </span>
                            {net.subnet && (
                              <span className="hidden font-mono text-[11px] text-slate-500 sm:inline">
                                {net.subnet}
                              </span>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-3">
                            <span className="text-[11px] text-slate-400">
                              {isEn
                                ? `${net.containers.length} containers`
                                : `关联容器: ${net.containers.length}`}
                            </span>
                            {!isBuiltin && (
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
            )}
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
          container={detailContainer}
          sessionId={currentSessionId}
          cmdPrefix={cmdPrefix}
          transport={transport}
          onClose={() => setDetailContainer(null)}
          onTogglePower={(c) => void handleToggleContainer(c)}
          onRunCommand={openCommandModal}
        />
      )}

      {/* Registry Mirrors / Proxy Settings Modal */}
      {registrySettingsMode && currentSessionId && (
        <DockerRegistrySettingsModal
          open={true}
          mode={registrySettingsMode}
          sessionId={currentSessionId}
          transport={transport}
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
            className="fixed inset-0 z-[140] flex items-center justify-center bg-black/65 p-3 backdrop-blur-sm sm:p-4"
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="jelly-modal-enter flex h-[78vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-white/15 bg-[#0c111b] shadow-2xl"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-[#121826] px-4 py-2.5">
                <div className="flex min-w-0 items-center gap-2">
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
                    <option value={200}>{isEn ? 'Last 200' : '最近 200 行'}</option>
                    <option value={500}>{isEn ? 'Last 500' : '最近 500 行'}</option>
                    <option value={1000}>{isEn ? 'Last 1000' : '最近 1000 行'}</option>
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

      {/* Container More Actions Dropdown Portal */}
      {containerMenu &&
        currentTab &&
        typeof document !== 'undefined' &&
        createPortal(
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
                  `${cmdPrefix} exec -it ${shQuote(target.name)} sh -c 'command -v bash >/dev/null && exec bash || exec sh'\n`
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
          </div>,
          document.body
        )}

      {/* Compose YAML Editor Modal */}
      {composeEditor && (
        <div
          onClick={() => setComposeEditor(null)}
          className="fixed inset-0 z-[125] flex items-center justify-center bg-black/65 p-4 backdrop-blur-sm"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="jelly-modal-enter flex h-[78vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-white/15 bg-[#111827] text-xs text-slate-200 shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-white/10 px-4 py-3">
              <span className="text-sm font-semibold text-white">
                {composeEditor.mode === 'create'
                  ? isEn
                    ? 'New Compose Project'
                    : '新增 Compose 项目'
                  : `Compose: ${composeEditor.projectName}`}
              </span>
              <button
                type="button"
                onClick={() => setComposeEditor(null)}
                className="rounded-lg p-1 text-slate-400 hover:bg-white/10 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex min-h-0 flex-1 flex-col gap-2.5 p-4">
              <div>
                <label className="mb-1 block text-[11px] text-slate-400">
                  {isEn ? 'Compose File Path' : 'docker-compose.yml 路径'}
                </label>
                <input
                  value={composeEditor.filePath}
                  onChange={(e) => setComposeEditor({ ...composeEditor, filePath: e.target.value })}
                  className="w-full rounded-lg border border-white/10 bg-black/25 px-3 py-1.5 font-mono text-xs outline-none focus:border-sky-500"
                />
              </div>
              <textarea
                value={composeEditor.content}
                onChange={(e) => setComposeEditor({ ...composeEditor, content: e.target.value })}
                className="min-h-0 flex-1 resize-none rounded-xl border border-white/10 bg-[#080c13] p-3 font-mono text-xs text-slate-100 outline-none focus:border-sky-500"
                spellCheck={false}
              />
            </div>
            <div className="flex justify-end gap-2 border-t border-white/10 bg-[#0e1420] px-4 py-3">
              <button
                type="button"
                onClick={() => setComposeEditor(null)}
                className="rounded-lg border border-white/10 px-4 py-1.5 text-slate-300 hover:bg-white/5"
              >
                {isEn ? 'Cancel' : '取消'}
              </button>
              <button
                type="button"
                onClick={handleSaveComposeAndDeploy}
                className="jelly-press rounded-lg bg-emerald-500 px-4 py-1.5 font-medium text-white hover:bg-emerald-400"
              >
                {isEn ? 'Save & Deploy (up -d)' : '保存并部署 (up -d)'}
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
