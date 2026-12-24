import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { invoke } from '@tauri-apps/api/core';
import { emit, listen } from '@tauri-apps/api/event';
import {
  ArrowLeftRight,
  BookOpen,
  Bot,
  Cloud,
  CloudOff,
  Container,
  Crown,
  Download,
  FolderTree,
  Globe,
  KeyRound,
  Languages,
  LayoutGrid,
  Moon,
  NotebookPen,
  Palette,
  PanelLeft,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  RefreshCw,
  ScrollText,
  Server,
  Settings,
  Sun,
  Terminal as TerminalIcon,
  TerminalSquare,
  Unplug,
  User,
  X,
  Zap,
} from 'lucide-react';
import type {
  ConnectionStatus,
  HostConfig,
  PtySize,
  SystemMetrics,
} from '@issh/core';
import { appTransport } from './transport';
import { isTauriRuntime } from './transport/runtime';
import {
  TerminalPane,
  type TerminalContextHandle,
  type TerminalEncoding,
} from './components/TerminalPane';
import { TerminalRightRail } from './components/TerminalRightRail';
import {
  WorkspaceModal,
  type WorkspaceLayoutId,
  type WorkspaceTarget,
} from './components/WorkspaceModal';
import { HostKeyTrustModal } from './components/HostKeyTrustModal';
import { AuthPromptModal } from './components/AuthPromptModal';
import { ImportHostsModal } from './components/ImportHostsModal';
import { SshKeyManager } from './components/SshKeyManager';
import { JumpRoutesPane } from './components/JumpRoutesPane';
import { PortForwardPane } from './components/PortForwardPane';
import { KnownHostsPane } from './components/KnownHostsPane';
import { SessionLogsPane } from './components/SessionLogsPane';
import { NotesPane } from './components/NotesPane';
import { RdpPane } from './components/RdpPane';
import { applyCloseToTrayToNative } from './utils/shellPrefs';
import {
  listLocalShells,
  spawnLocalShell,
  type LocalShellInfo,
} from './transport/localShell';
import { TerminalCommandInput } from './components/TerminalCommandInput';
import { CustomSelect } from './components/CustomSelect';
import { MetricsSidebar } from './components/MetricsSidebar';
import { ConnectModal } from './components/ConnectModal';
import { SavedCommandsPane } from './components/SavedCommandsPane';
import { ProcessManagerPane } from './components/ProcessManagerPane';
import { DockerManagerPane } from './components/DockerManagerPane';
import { FileManagerPane } from './components/FileManagerPane';
import { HostsManagerPane } from './components/HostsManagerPane';
import { inferCountryCode, inferCountryFromTimezone, inferOsType } from './components/HostBadges';
import { AiSidebar } from './components/AiSidebar';
import { setActiveSshSessionCount } from './utils/keepAlive';
import { useDeviceLayout } from './hooks/useDeviceLayout';
import { MobileShell, type MobileNavTab } from './mobile/MobileShell';
import type { AiContextSyncPayload } from './components/AiStandaloneWindow';
import { SettingsModal, type SettingsTab } from './components/SettingsModal';
import { AccountAuthModal } from './components/AccountAuthModal';
import { DownloadPage } from './components/DownloadPage';
import {
  SyncConflictModal,
  type ConflictStrategy,
} from './components/SyncConflictModal';
import type { SyncStatusState } from './components/AccountSyncPanel';
import {
  exportUserProfile,
  importUserProfile,
  type IsshUserProfileBundle,
} from './ai/profileBundle';
import {
  CloudApiError,
  fetchMe,
  fetchSyncHeartbeat,
  getCachedCloudUser,
  getCloudToken,
  getSyncMeta,
  logoutCloudAccount,
  pullCloudProfile,
  pullCloudThreads,
  pushCloudProfile,
  pushCloudThreads,
  resolveAvatarUrl,
  setSyncMeta,
  type CloudUser,
} from './cloud/cloudClient';
import {
  AI_THREAD_DELETED_EVENT,
  AI_THREADS_LOCAL_CHANGED_EVENT,
  PROFILE_LOCAL_CHANGED_EVENT,
  SAVED_COMMANDS_UPDATED_EVENT,
  applyCloudThreadRecords,
  clearThreadSyncTracking,
  getDirtyThreadsToPush,
  markThreadsPushed,
  mergeAiThreads,
  mergeUserProfiles,
  readLocalThreads,
  writeLocalThreads,
  type LocalAiThread,
} from './cloud/syncEngine';
import { E2eeAuthRequiredError } from './cloud/e2eeCrypto';
import {
  checkAppUpdate,
  type UpdateCheckResult,
} from './utils/appVersion';
import { dispatchBackStack } from './utils/backStack';
import { appendSessionLogChunk } from './utils/sessionLogs';
import {
  readFeatureFlags,
  writeFeatureFlags,
  type FeatureFlags,
} from './utils/featureFlags';
import {
  readAppPreferences,
  resolveEffectiveTheme,
  writeAppPreferences,
  type AppPreferences,
} from './utils/appPreferences';
import { useI18n } from './i18n';
import {
  loadAiSettings,
  saveAiSettings,
  type AiSettingsState,
} from './ai/settingsStore';
import { resolveHostForConnect } from './keys/sshKeyStore';
import {
  TERMINAL_THEMES,
  getTerminalThemeById,
} from './themes/terminalThemes';

interface SessionTab {
  tabId: string;
  host: HostConfig;
  /** Disambiguated display label when the same host/shell is opened multiple times (e.g. CMD, CMD(1), CMD(2)) */
  displayName?: string;
  sessionId: string | null;
  status: ConnectionStatus;
  error?: string;
  cwd: string;
  localShell?: LocalShellInfo;
}

function allocateTabDisplayName(baseName: string, existingTabs: SessionTab[]): string {
  const used = new Set(existingTabs.map((t) => t.displayName ?? t.host.name));
  if (!used.has(baseName)) return baseName;
  let idx = 1;
  while (used.has(`${baseName}(${idx})`)) {
    idx += 1;
  }
  return `${baseName}(${idx})`;
}

const HOSTS_STORAGE_KEY = 'issh.hosts.v1';
const THEME_STORAGE_KEY = 'issh.terminal_theme.v1';
const UI_MODE_STORAGE_KEY = 'issh.ui_mode.v1';
const PROFILE_DIRTY_KEY = 'issh.cloud.profile_dirty.v1';
const METRICS_WIDTH_KEY = 'issh.metrics_width.v1';
const DEFAULT_METRICS_WIDTH = 256;
const MIN_METRICS_WIDTH = 180;
const MAX_METRICS_WIDTH = 480;
const BOTTOM_PANE_HEIGHT_KEY = 'issh.bottom_pane_height.v1';
const DEFAULT_BOTTOM_PANE_HEIGHT = 280;
const MIN_BOTTOM_PANE_HEIGHT = 36;

function loadMetricsWidth(): number {
  try {
    const n = Number(localStorage.getItem(METRICS_WIDTH_KEY));
    if (Number.isFinite(n) && n >= MIN_METRICS_WIDTH && n <= MAX_METRICS_WIDTH) {
      return n;
    }
  } catch {
    // ignore
  }
  return DEFAULT_METRICS_WIDTH;
}

function loadBottomPaneHeight(): number {
  try {
    const n = Number(localStorage.getItem(BOTTOM_PANE_HEIGHT_KEY));
    if (Number.isFinite(n) && n >= MIN_BOTTOM_PANE_HEIGHT && n <= 1200) {
      return n;
    }
  } catch {
    // ignore
  }
  return DEFAULT_BOTTOM_PANE_HEIGHT;
}

function isLocalProfileDirty(): boolean {
  try {
    return localStorage.getItem(PROFILE_DIRTY_KEY) === '1';
  } catch {
    return false;
  }
}

function setLocalProfileDirty(dirty: boolean) {
  try {
    if (dirty) localStorage.setItem(PROFILE_DIRTY_KEY, '1');
    else localStorage.removeItem(PROFILE_DIRTY_KEY);
  } catch {
    // ignore
  }
}

function loadSavedHosts(): HostConfig[] {
  try {
    const raw = localStorage.getItem(HOSTS_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as HostConfig[]) : [];
  } catch {
    return [];
  }
}

export function App() {
  const { locale, setLocale, t } = useI18n();
  const [appPrefs, setAppPrefs] = useState<AppPreferences>(readAppPreferences);
  const [hosts, setHosts] = useState<HostConfig[]>(loadSavedHosts);
  const [tabs, setTabs] = useState<SessionTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [connectModalOpen, setConnectModalOpen] = useState(false);
  const [editingHost, setEditingHost] = useState<HostConfig | null>(null);
  const [newTabMenuPos, setNewTabMenuPos] = useState<{ left: number; top: number } | null>(null);
  const [newTabQuery, setNewTabQuery] = useState('');
  const [ptySize, setPtySize] = useState<PtySize>({ cols: 100, rows: 30 });
  const [metricsByTab, setMetricsByTab] = useState<Record<string, SystemMetrics>>({});
  const termContextMapRef = useRef<Map<string, TerminalContextHandle>>(new Map());
  const [themeId, setThemeId] = useState<string>(
    () => localStorage.getItem(THEME_STORAGE_KEY) ?? 'tokyo-night'
  );
  const [bottomTab, setBottomTab] = useState<'files' | 'commands'>('files');
  const [processTabIds, setProcessTabIds] = useState<string[]>([]);
  const [activeView, setActiveView] = useState<
    | 'hosts'
    | 'docker'
    | 'sessionLogs'
    | 'keychain'
    | 'jumpRoutes'
    | 'portForward'
    | 'knownHosts'
    | 'snippets'
    | 'notes'
    | 'terminal'
    | 'process'
  >('hosts');
  const handleSetJumpHost = (targetHostId: string, jumpHostId: string | undefined) => {
    setHosts((prev) => {
      const next = prev.map((h) =>
        h.id === targetHostId ? { ...h, jumpHostId } : h
      );
      localStorage.setItem(HOSTS_STORAGE_KEY, JSON.stringify(next));
      return next;
    });
  };
  const connectedSessionByHostId: Record<string, string> = {};
  for (const tab of tabs) {
    if (tab.status === 'connected' && tab.sessionId) {
      connectedSessionByHostId[tab.host.id] = tab.sessionId;
    }
  }
  const [navCollapsed, setNavCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('issh.nav_collapsed.v1') === '1';
    } catch {
      return false;
    }
  });
  const toggleNavCollapsed = () => {
    setNavCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('issh.nav_collapsed.v1', next ? '1' : '0');
      } catch {
        // ignore
      }
      return next;
    });
  };
  const {
    mode: deviceMode,
    isMobileOrTablet,
    keyboardOpen,
    viewportHeight,
    viewportOffsetTop,
  } = useDeviceLayout();
  const [mobileTab, setMobileTab] = useState<MobileNavTab>('hosts');
  const [features, setFeatures] = useState<FeatureFlags>(readFeatureFlags);
  const [showMetrics, setShowMetrics] = useState(true);
  const [metricsWidth, setMetricsWidth] = useState<number>(loadMetricsWidth);
  const [resizingMetrics, setResizingMetrics] = useState(false);
  const metricsResizeRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const [bottomPaneHeight, setBottomPaneHeight] = useState<number>(loadBottomPaneHeight);
  const [resizingBottom, setResizingBottom] = useState(false);
  const bottomResizeRef = useRef<{ startY: number; startHeight: number; maxHeight: number } | null>(null);
  const terminalMainRef = useRef<HTMLElement>(null);
  const [showBottomPane, setShowBottomPane] = useState(true);
  const [terminalFullscreen, setTerminalFullscreen] = useState(false);
  const [recordingByTab, setRecordingByTab] = useState<Record<string, boolean>>({});
  const [hasRecordingByTab, setHasRecordingByTab] = useState<Record<string, boolean>>({});
  const [encodingByTab, setEncodingByTab] = useState<Record<string, TerminalEncoding>>({});
  const [moshActiveBySession, setMoshActiveBySession] = useState<Record<string, boolean>>({});
  const [moshFallbackNotice, setMoshFallbackNotice] = useState<{
    reason: 'not_installed' | 'udp_timeout';
  } | null>(null);
  const [localShells, setLocalShells] = useState<LocalShellInfo[]>([]);
  const [localMenuOpen, setLocalMenuOpen] = useState(false);
  const localBtnRef = useRef<HTMLButtonElement>(null);
  const [localMenuPos, setLocalMenuPos] = useState<{ top: number; left: number }>({
    top: 120,
    left: 200,
  });
  const [workspaceModalOpen, setWorkspaceModalOpen] = useState(false);
  const [importHostsOpen, setImportHostsOpen] = useState(false);
  const [splitLayout, setSplitLayout] = useState<WorkspaceLayoutId>('single');
  const [splitTabIds, setSplitTabIds] = useState<string[]>([]);

  const fitSplitLayoutToCount = (
    layout: WorkspaceLayoutId,
    count: number
  ): WorkspaceLayoutId => {
    if (count <= 1) return 'single';
    if (count === 2) {
      if (layout === 'cols-3' || layout === 'main-right') return 'cols-2';
      if (layout === 'main-bottom') return 'rows-2';
    }
    return layout;
  };

  useEffect(() => {
    if (splitLayout === 'single' && splitTabIds.length === 0) return;
    const valid = splitTabIds.filter((id) =>
      tabs.some((t) => t.tabId === id && t.host.protocol !== 'rdp')
    );
    if (valid.length <= 1) {
      if (splitLayout !== 'single') setSplitLayout('single');
      if (splitTabIds.length > 0) setSplitTabIds([]);
    } else {
      const nextLayout = fitSplitLayoutToCount(splitLayout, valid.length);
      if (nextLayout !== splitLayout) setSplitLayout(nextLayout);
      if (valid.length !== splitTabIds.length) setSplitTabIds(valid);
    }
  }, [tabs, splitLayout, splitTabIds]);

  useEffect(() => {
    if (terminalFullscreen && (activeView !== 'terminal' || tabs.length === 0)) {
      setTerminalFullscreen(false);
    }
  }, [terminalFullscreen, activeView, tabs.length]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let unlisten: (() => void) | null = null;
    void listen<{
      sessionId: string;
      active: boolean;
      fallbackReason?: string | null;
      logMessage?: string | null;
    }>('ssh-mosh-status', (ev) => {
      const { sessionId, active, fallbackReason, logMessage } = ev.payload;
      setMoshActiveBySession((prev) => ({ ...prev, [sessionId]: active }));
      if (!active && fallbackReason) {
        const logLine =
          logMessage ||
          'Mosh SSH startup failed: no MOSH CONNECT from mosh-server (UDP client not started)';
        console.warn(`[ISSH][Mosh] ${logLine}`);
        const matched = tabsRef.current.find((t) => t.sessionId === sessionId);
        appendSessionLogChunk(
          sessionId,
          {
            hostId: matched?.host.id,
            hostName: matched?.host.name ?? 'SSH',
            address: matched
              ? `${matched.host.username}@${matched.host.host}:${matched.host.port}`
              : sessionId,
          },
          `[ISSH] ${logLine}\n`
        );
        setMoshFallbackNotice({
          reason: fallbackReason === 'udp_timeout' ? 'udp_timeout' : 'not_installed',
        });
      }
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    void listLocalShells().then(setLocalShells);
  }, []);
  const [showAi, setShowAi] = useState(false);
  const [showDownload, setShowDownload] = useState(false);
  const [aiSettings, setAiSettings] = useState<AiSettingsState>(loadAiSettings);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('general');
  const [uiMode, setUiMode] = useState<'dark' | 'light'>(() =>
    resolveEffectiveTheme(readAppPreferences().appearanceMode)
  );

  const handleUpdateAppPrefs = (next: AppPreferences) => {
    setAppPrefs(next);
    writeAppPreferences(next);
    setUiMode(resolveEffectiveTheme(next.appearanceMode));
  };

  useEffect(() => {
    if (appPrefs.appearanceMode !== 'system') return;
    const mq = window.matchMedia?.('(prefers-color-scheme: light)');
    if (!mq) return;
    const onChange = () => setUiMode(mq.matches ? 'light' : 'dark');
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, [appPrefs.appearanceMode]);

  // Cloud Account & VIP Heartbeat Sync state
  const [cloudUser, setCloudUser] = useState<CloudUser | null>(getCachedCloudUser);
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [syncStatus, setSyncStatus] = useState<SyncStatusState>('idle');
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<number>(() => getSyncMeta().lastSyncedAt);
  const [conflictState, setConflictState] = useState<{
    localProfile: IsshUserProfileBundle;
    cloudProfile: IsshUserProfileBundle;
    localThreads: LocalAiThread[];
    cloudThreads: LocalAiThread[];
    cloudProfileVersion: number;
    cloudThreadsMaxVer: number;
  } | null>(null);
  const [resolvingConflict, setResolvingConflict] = useState(false);
  const suppressNextPushRef = useRef(false);
  const syncReadyForUserRef = useRef<string | null>(null);
  const syncInFlightRef = useRef(false);
  const pendingResyncRef = useRef(false);
  const pushTimerRef = useRef<number | null>(null);
  const [profileChangeTick, setProfileChangeTick] = useState(0);

  const applyBundleToState = (bundle: IsshUserProfileBundle) => {
    suppressNextPushRef.current = true;
    const localUiMode = localStorage.getItem(UI_MODE_STORAGE_KEY);
    importUserProfile(JSON.stringify(bundle));
    // Keep per-device light/dark preference local so cloud sync never flips theme unexpectedly
    if (localUiMode === 'dark' || localUiMode === 'light') {
      localStorage.setItem(UI_MODE_STORAGE_KEY, localUiMode);
    }
    setHosts(bundle.hosts);
    setAiSettings(bundle.aiSettings);
    setThemeId(bundle.appearance.terminalThemeId);
    setFeatures(readFeatureFlags());
    // Notify SavedCommandsPane & other localStorage-backed panes to refresh immediately
    window.dispatchEvent(new CustomEvent(SAVED_COMMANDS_UPDATED_EVENT));
    window.setTimeout(() => {
      suppressNextPushRef.current = false;
    }, 300);
  };

  const runSyncCycle = async (
    interactiveOnDivergence = false,
    userOverride?: CloudUser | null,
    silent = false,
    forcePull = false
  ) => {
    const activeUser = userOverride !== undefined ? userOverride : cloudUser;
    if (!activeUser || !getCloudToken()) return;
    if (syncInFlightRef.current) {
      pendingResyncRef.current = true;
      return;
    }
    syncInFlightRef.current = true;
    if (!silent) setSyncStatus('syncing');
    try {
      const hb = await fetchSyncHeartbeat();
      if (
        hb.vipActive !== activeUser.vipActive ||
        hb.vipExpireAt !== activeUser.vipExpireAt
      ) {
        const refreshed = {
          ...activeUser,
          vipActive: hb.vipActive,
          vipExpireAt: hb.vipExpireAt,
        };
        setCloudUser(refreshed);
      }

      if (!hb.vipActive) {
        setSyncStatus('vip_expired');
        return;
      }

      const meta = getSyncMeta();
      const isDifferentOrInitial =
        meta.userId !== activeUser.id || meta.profileVersion === 0;

      // If VIP renewed or first login and both cloud & local have data -> ask user (Cloud / Local / Merge)
      if (interactiveOnDivergence && hb.hasCloudProfile && isDifferentOrInitial) {
        const localProfile = exportUserProfile(true);
        const localThreads = readLocalThreads();
        const hasLocalData =
          localProfile.hosts.length > 0 ||
          (localProfile.sshKeys?.length ?? 0) > 0 ||
          localThreads.some((t) => (t.messages?.length ?? 0) > 0);

        // Pull profile first so E2EE DEK is unwrapped before decrypting AI threads
        const pulled = await pullCloudProfile();
        const pulledThreadsRes = await pullCloudThreads(0);
        const cloudThreads = pulledThreadsRes.threads
          .filter((t) => !t.deleted && t.data)
          .map((t) => t.data as LocalAiThread);

        if (pulled.exists && pulled.profile && hasLocalData) {
          setConflictState({
            localProfile,
            cloudProfile: pulled.profile,
            localThreads,
            cloudThreads,
            cloudProfileVersion: pulled.version,
            cloudThreadsMaxVer: pulledThreadsRes.maxVersion,
          });
          setSyncStatus('idle');
          return;
        }
        if (pulled.exists && pulled.profile) {
          applyBundleToState(pulled.profile);
          const applied = applyCloudThreadRecords([], pulledThreadsRes.threads);
          if (applied.threads.length > 0) writeLocalThreads(applied.threads);
          const now = Date.now();
          setSyncMeta({
            userId: activeUser.id,
            profileVersion: pulled.version,
            threadsMaxVersion: pulledThreadsRes.maxVersion,
            lastSyncedAt: now,
          });
          setLastSyncedAt(now);
          setSyncStatus('synced');
          syncReadyForUserRef.current = activeUser.id;
          return;
        }
      }

      let nextProfileVer = meta.profileVersion;
      let nextThreadsVer = meta.threadsMaxVersion;
      const localDirty = isLocalProfileDirty();

      // Pull newer cloud profile if available (or forcePull right after login)
      if (hb.hasCloudProfile && (forcePull || hb.profileVersion > meta.profileVersion)) {
        const pulled = await pullCloudProfile();
        if (pulled.exists && pulled.profile) {
          if (localDirty) {
            // Both local (e.g. newly uploaded SSH key / edited host) and cloud changed:
            // 3-way merge so neither device's keys or hosts are ever overwritten.
            const merged = mergeUserProfiles(exportUserProfile(true), pulled.profile);
            applyBundleToState(merged);
            const pushed = await pushCloudProfile(merged);
            nextProfileVer = pushed.version;
            setLocalProfileDirty(false);
          } else {
            applyBundleToState(pulled.profile);
            nextProfileVer = pulled.version;
          }
        }
      } else if (!hb.hasCloudProfile || localDirty) {
        // Push local profile on first sync OR whenever an earlier debounced push failed/was skipped
        const pushed = await pushCloudProfile(exportUserProfile(true));
        nextProfileVer = pushed.version;
        setLocalProfileDirty(false);
      }

      // Pull incremental AI threads & deletion tombstones if cloud is ahead (or forcePull on login)
      if (forcePull || hb.threadsMaxVersion > meta.threadsMaxVersion) {
        const pulledT = await pullCloudThreads(forcePull ? 0 : meta.threadsMaxVersion);
        if (pulledT.threads.length > 0) {
          const applied = applyCloudThreadRecords(readLocalThreads(), pulledT.threads);
          if (applied.changed) {
            writeLocalThreads(applied.threads);
          }
        }
        if (pulledT.maxVersion > nextThreadsVer) {
          nextThreadsVer = pulledT.maxVersion;
        }
      }

      // Push ONLY locally created/modified threads & newly deleted tombstones (no redundant re-pushes!)
      const dirtyThreads = getDirtyThreadsToPush();
      if (dirtyThreads.length > 0) {
        const pt = await pushCloudThreads(
          dirtyThreads.map((t) => ({
            threadId: t.threadId,
            deleted: t.deleted,
            updatedAt: t.updatedAt,
            data: t.data,
          }))
        );
        markThreadsPushed(dirtyThreads);
        if (pt.maxVersion > nextThreadsVer) {
          nextThreadsVer = pt.maxVersion;
        }
      }

      const now = Date.now();
      setSyncMeta({
        userId: activeUser.id,
        profileVersion: nextProfileVer,
        threadsMaxVersion: nextThreadsVer,
        lastSyncedAt: now,
      });
      setLastSyncedAt(now);
      syncReadyForUserRef.current = activeUser.id;
      if (!silent) setSyncStatus('synced');
    } catch (err) {
      if (err instanceof E2eeAuthRequiredError) {
        if (!silent) {
          setSyncStatus('error');
          setAuthModalOpen(true);
        }
      } else if (err instanceof CloudApiError && err.status === 401) {
        // 账号被封禁/禁用或登录已失效：强制下线并清空会话，前端回到登录态
        logoutCloudAccount();
        setCloudUser(null);
        setSyncStatus('idle');
        syncReadyForUserRef.current = null;
        clearThreadSyncTracking();
        setSyncMeta({ userId: '', profileVersion: 0, threadsMaxVersion: 0, lastSyncedAt: 0 });
      } else if (!silent) {
        setSyncStatus('error');
      }
    } finally {
      syncInFlightRef.current = false;
      if (pendingResyncRef.current) {
        pendingResyncRef.current = false;
        void runSyncCycle(false, activeUser, true, false);
      }
    }
  };

  const handleResolveConflict = async (strategy: ConflictStrategy) => {
    if (!conflictState || !cloudUser) return;
    setResolvingConflict(true);
    try {
      let finalProfile: IsshUserProfileBundle;
      let finalThreads: LocalAiThread[];

      if (strategy === 'cloud') {
        finalProfile = conflictState.cloudProfile;
        finalThreads = conflictState.cloudThreads;
      } else if (strategy === 'local') {
        finalProfile = conflictState.localProfile;
        finalThreads = conflictState.localThreads;
      } else {
        finalProfile = mergeUserProfiles(
          conflictState.localProfile,
          conflictState.cloudProfile
        );
        finalThreads = mergeAiThreads(
          conflictState.localThreads,
          conflictState.cloudThreads
        );
      }

      applyBundleToState(finalProfile);
      writeLocalThreads(finalThreads);
      setLocalProfileDirty(false);

      let profileVer = conflictState.cloudProfileVersion;
      let threadsVer = conflictState.cloudThreadsMaxVer;
      if (strategy !== 'cloud') {
        const pushed = await pushCloudProfile(finalProfile);
        profileVer = pushed.version;
        if (finalThreads.length > 0) {
          const pushedT = await pushCloudThreads(
            finalThreads.map((t) => ({
              threadId: t.id,
              deleted: false,
              updatedAt: t.updatedAt ?? Date.now(),
              data: t,
            }))
          );
          threadsVer = pushedT.maxVersion;
        }
      }

      const now = Date.now();
      setSyncMeta({
        userId: cloudUser.id,
        profileVersion: profileVer,
        threadsMaxVersion: threadsVer,
        lastSyncedAt: now,
      });
      setLastSyncedAt(now);
      syncReadyForUserRef.current = cloudUser.id;
      setSyncStatus('synced');
      setConflictState(null);
    } catch {
      setSyncStatus('error');
    } finally {
      setResolvingConflict(false);
    }
  };

  useEffect(() => {
    if (!resizingMetrics) return;
    const onMouseMove = (e: MouseEvent) => {
      const state = metricsResizeRef.current;
      if (!state) return;
      const next = Math.min(
        MAX_METRICS_WIDTH,
        Math.max(MIN_METRICS_WIDTH, state.startWidth + (e.clientX - state.startX))
      );
      setMetricsWidth(next);
    };
    const onMouseUp = () => {
      metricsResizeRef.current = null;
      setResizingMetrics(false);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    return () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
  }, [resizingMetrics]);

  useEffect(() => {
    try {
      localStorage.setItem(METRICS_WIDTH_KEY, String(metricsWidth));
    } catch {
      // ignore
    }
  }, [metricsWidth]);

  useEffect(() => {
    if (!resizingBottom) return;
    const onMouseMove = (e: MouseEvent) => {
      const state = bottomResizeRef.current;
      if (!state) return;
      // Dragging UP (negative deltaY) increases bottom pane height; dragging DOWN decreases it
      const next = Math.min(
        state.maxHeight,
        Math.max(MIN_BOTTOM_PANE_HEIGHT, state.startHeight - (e.clientY - state.startY))
      );
      setBottomPaneHeight(next);
    };
    const onMouseUp = () => {
      bottomResizeRef.current = null;
      setResizingBottom(false);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    document.body.style.cursor = 'row-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    return () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
  }, [resizingBottom]);

  useEffect(() => {
    try {
      localStorage.setItem(BOTTOM_PANE_HEIGHT_KEY, String(bottomPaneHeight));
    } catch {
      // ignore
    }
  }, [bottomPaneHeight]);

  // Press Esc to exit terminal fullscreen (when no modal is open)
  useEffect(() => {
    if (!terminalFullscreen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !connectModalOpen && !settingsOpen && !authModalOpen) {
        e.preventDefault();
        setTerminalFullscreen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [terminalFullscreen, connectModalOpen, settingsOpen, authModalOpen]);

  // Silent startup update check (Desktop & Android only; Web updates are controlled by Admin)
  useEffect(() => {
    if (!isTauriRuntime()) return;
    void checkAppUpdate(false)
      .then((res) => setUpdateInfo(res))
      .catch(() => {});
  }, []);

  // Refresh user profile on startup if logged in
  useEffect(() => {
    if (!getCloudToken()) return;
    fetchMe()
      .then((u) => {
        setCloudUser(u);
        void runSyncCycle(false, u, true);
      })
      .catch(() => {
        // offline or token expired; keep local usage unrestricted
      });
  }, []);

  // 30-second silent background heartbeat sync (no UI flicker; also syncs AI threads)
  // Plus immediate silent pull when returning to foreground / focusing app,
  // and immediate tombstone push when user deletes an AI thread.
  useEffect(() => {
    if (!cloudUser) return;
    const timer = window.setInterval(() => {
      void runSyncCycle(false, undefined, true);
    }, 30_000);
    const onForeground = () => {
      if (document.visibilityState === 'visible') {
        void runSyncCycle(false, undefined, true);
      }
    };
    let threadSyncTimer: number | null = null;
    const onThreadChanged = () => {
      // AI 对话变更（新增/编辑消息、删除对话）立即推送云端（300ms 去抖）。
      // 注意：这里刻意不做 syncReadyForUserRef 守卫 —— 脏线程/tombstone 推送是"增量追加"，
      // 不像 profile 那样会用本地空数据覆盖云端，所以即使首次拉取尚未完成也安全。
      if (!cloudUser?.vipActive) return;
      if (threadSyncTimer) window.clearTimeout(threadSyncTimer);
      threadSyncTimer = window.setTimeout(() => {
        void runSyncCycle(false, undefined, true);
      }, 300);
    };
    const onProfileLocalChanged = () => {
      setProfileChangeTick((n) => n + 1);
    };
    window.addEventListener('focus', onForeground);
    document.addEventListener('visibilitychange', onForeground);
    window.addEventListener(AI_THREAD_DELETED_EVENT, onThreadChanged);
    window.addEventListener(AI_THREADS_LOCAL_CHANGED_EVENT, onThreadChanged);
    window.addEventListener(PROFILE_LOCAL_CHANGED_EVENT, onProfileLocalChanged);
    return () => {
      window.clearInterval(timer);
      if (threadSyncTimer) window.clearTimeout(threadSyncTimer);
      window.removeEventListener('focus', onForeground);
      document.removeEventListener('visibilitychange', onForeground);
      window.removeEventListener(AI_THREAD_DELETED_EVENT, onThreadChanged);
      window.removeEventListener(AI_THREADS_LOCAL_CHANGED_EVENT, onThreadChanged);
      window.removeEventListener(PROFILE_LOCAL_CHANGED_EVENT, onProfileLocalChanged);
    };
  }, [cloudUser]);

  // Track whether this is the initial mount so we don't mark profile dirty on boot
  const profileEffectMountedRef = useRef(false);

  // Immediate silent push (~300ms debounce) when VIP user modifies hosts/sshKeys/saved commands/AI settings/theme/features.
  // Also persists a local dirty flag so if a push fails or runs before initial sync completes,
  // the next heartbeat/foreground sync will merge & push it instead of dropping or overwriting it.
  useEffect(() => {
    if (!profileEffectMountedRef.current) {
      profileEffectMountedRef.current = true;
      return;
    }
    if (!suppressNextPushRef.current) {
      setLocalProfileDirty(true);
    }
    if (
      !cloudUser?.vipActive ||
      syncReadyForUserRef.current !== cloudUser.id ||
      suppressNextPushRef.current ||
      conflictState
    ) {
      return;
    }
    if (pushTimerRef.current) window.clearTimeout(pushTimerRef.current);
    pushTimerRef.current = window.setTimeout(async () => {
      try {
        const pushed = await pushCloudProfile(exportUserProfile(true));
        setLocalProfileDirty(false);
        const now = Date.now();
        setSyncMeta({
          userId: cloudUser.id,
          profileVersion: pushed.version,
          threadsMaxVersion: getSyncMeta().threadsMaxVersion,
          lastSyncedAt: now,
        });
        setLastSyncedAt(now);
      } catch {
        // Keep local dirty flag set; next heartbeat / foreground sync will retry & merge
      }
    }, 300);
    return () => {
      if (pushTimerRef.current) window.clearTimeout(pushTimerRef.current);
    };
  }, [hosts, aiSettings, themeId, features, profileChangeTick]);

  const handleUpdateAiSettings = (next: AiSettingsState) => {
    setAiSettings(next);
    saveAiSettings(next);
  };

  const handleUpdateFeatures = (next: FeatureFlags) => {
    setFeatures(next);
    writeFeatureFlags(next);
    if (!next.fileManager && bottomTab === 'files') {
      setBottomTab('commands');
    }
  };

  const openSettings = (tab: SettingsTab = 'providers') => {
    setSettingsTab(tab);
    setSettingsOpen(true);
  };

  // Android hardware/gesture back button handler (returns true if consumed, false to trigger double-back exit)
  useEffect(() => {
    const win = window as Window & {
      __isshHandleBack?: () => boolean;
      __isshSettingsBack?: () => boolean;
    };
    win.__isshHandleBack = () => {
      if (dispatchBackStack()) return true;
      if (win.__isshSettingsBack?.()) return true;
      if (conflictState) {
        setConflictState(null);
        return true;
      }
      if (connectModalOpen) {
        setConnectModalOpen(false);
        setEditingHost(null);
        return true;
      }
      if (authModalOpen) {
        setAuthModalOpen(false);
        return true;
      }
      if (settingsOpen) {
        setSettingsOpen(false);
        return true;
      }
      if (isMobileOrTablet && mobileTab !== 'hosts') {
        setMobileTab('hosts');
        return true;
      }
      return false;
    };
    return () => {
      delete win.__isshHandleBack;
    };
  }, [
    conflictState,
    connectModalOpen,
    authModalOpen,
    settingsOpen,
    isMobileOrTablet,
    mobileTab,
  ]);

  useEffect(() => {
    const root = document.documentElement;
    if (uiMode === 'light') {
      root.classList.remove('dark');
      root.classList.add('light');
    } else {
      root.classList.remove('light');
      root.classList.add('dark');
    }
    localStorage.setItem(UI_MODE_STORAGE_KEY, uiMode);
  }, [uiMode]);

  const activeTab = tabs.find((t) => t.tabId === activeTabId) ?? null;
  const metrics = activeTab ? (metricsByTab[activeTab.tabId] ?? null) : null;
  const currentTheme = getTerminalThemeById(themeId);

  const buildConnectedContexts = () =>
    tabs
      .filter((t) => t.status === 'connected' && t.sessionId)
      .map((t) => {
        const ctxHandle = termContextMapRef.current.get(t.tabId);
        return {
          sessionId: t.sessionId!,
          targetName: t.host.name,
          protocol: t.host.protocol ?? 'ssh',
          hostLabel: `${t.host.username}@${t.host.host}:${t.host.port}`,
          host: t.host.host,
          port: t.host.port,
          username: t.host.username,
          cwd: t.cwd,
          osName: metricsByTab[t.tabId]?.osName,
          metrics: metricsByTab[t.tabId],
          selectedText: ctxHandle?.getSelection(),
          recentOutput: ctxHandle?.getRecentOutput(150),
        };
      });

  const buildContextsRef = useRef(buildConnectedContexts);
  buildContextsRef.current = buildConnectedContexts;
  const syncMetaRef = useRef({
    activeSessionId: activeTab?.sessionId ?? null,
    uiMode,
    themeId,
  });
  syncMetaRef.current = {
    activeSessionId: activeTab?.sessionId ?? null,
    uiMode,
    themeId,
  };

  // Broadcast live SSH contexts & UI theme to the standalone AI OS window (Desktop only)
  useEffect(() => {
    if (!isTauriRuntime()) return;
    const payload: AiContextSyncPayload = {
      activeSessionId: activeTab?.sessionId ?? null,
      connectedContexts: buildConnectedContexts(),
      uiMode,
      terminalThemeId: themeId,
    };
    void emit('issh-ai-context-sync', payload);
  }, [tabs, activeTabId, metrics, uiMode, themeId]);

  // Handle requests & redock events from the standalone AI OS window + localStorage sync
  const hostsRef = useRef(hosts);
  hostsRef.current = hosts;
  const connectRef = useRef<(host: HostConfig) => Promise<void>>(async () => {});
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const reconnectRef = useRef<(tab: SessionTab) => void>(() => {});

  useEffect(() => {
    let unlistenReq: (() => void) | null = null;
    let unlistenRedock: (() => void) | null = null;
    let unlistenConnect: (() => void) | null = null;

    if (isTauriRuntime()) {
      void listen('issh-ai-request-context', () => {
        const payload: AiContextSyncPayload = {
          activeSessionId: syncMetaRef.current.activeSessionId,
          connectedContexts: buildContextsRef.current(),
          uiMode: syncMetaRef.current.uiMode,
          terminalThemeId: syncMetaRef.current.themeId,
        };
        void emit('issh-ai-context-sync', payload);
      }).then((fn) => {
        unlistenReq = fn;
      });

      void listen('issh-ai-redock', () => {
        setShowAi(true);
      }).then((fn) => {
        unlistenRedock = fn;
      });

      void listen<{ hostId: string }>('issh-ai-connect-host', (event) => {
        const target = hostsRef.current.find((h) => h.id === event.payload.hostId);
        if (target) {
          void connectRef.current(target);
        }
      }).then((fn) => {
        unlistenConnect = fn;
      });
    }

    const onStorage = (e: StorageEvent) => {
      if (e.key === 'issh.ai_settings.v1') {
        setAiSettings(loadAiSettings());
      } else if (e.key === UI_MODE_STORAGE_KEY && (e.newValue === 'dark' || e.newValue === 'light')) {
        setUiMode(e.newValue);
      } else if (e.key === THEME_STORAGE_KEY && e.newValue) {
        setThemeId(e.newValue);
      } else if (e.key === HOSTS_STORAGE_KEY) {
        setHosts(loadSavedHosts());
      }
    };
    window.addEventListener('storage', onStorage);

    return () => {
      unlistenReq?.();
      unlistenRedock?.();
      unlistenConnect?.();
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  // Disable default browser context menu & Ctrl+Shift+C/I DevTools shortcut
  useEffect(() => {
    const onCtx = (e: MouseEvent) => {
      const el = e.target as HTMLElement | null;
      if (
        el?.tagName === 'INPUT' ||
        el?.tagName === 'TEXTAREA' ||
        el?.closest('[data-native-select]')
      ) {
        return;
      }
      e.preventDefault();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.shiftKey && (e.code === 'KeyC' || e.code === 'KeyI')) {
        e.preventDefault();
      }
    };
    window.addEventListener('contextmenu', onCtx);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('contextmenu', onCtx);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, []);

  const handleThemeChange = (id: string) => {
    setThemeId(id);
    localStorage.setItem(THEME_STORAGE_KEY, id);
  };

  const handleOpenProcessManager = () => {
    if (!activeTab?.sessionId) return;
    if (!processTabIds.includes(activeTab.tabId)) {
      setProcessTabIds((prev) => [...prev, activeTab.tabId]);
    }
    setActiveView('process');
  };

  const handleCloseProcessTab = (tabId: string) => {
    setProcessTabIds((prev) => prev.filter((id) => id !== tabId));
    if (activeTabId === tabId) {
      setActiveView('terminal');
    }
  };

  const handleSendCommand = (command: string, execute: boolean) => {
    if (!activeTab?.sessionId) return;
    void appTransport.writePty(
      activeTab.sessionId,
      execute ? `${command}\r` : command
    );
  };

  const saveHost = (host: HostConfig) => {
    setHosts((prev) => {
      const idx = prev.findIndex((h) => h.id === host.id);
      const next =
        idx >= 0
          ? prev.map((h) => (h.id === host.id ? host : h))
          : [host, ...prev];
      localStorage.setItem(HOSTS_STORAGE_KEY, JSON.stringify(next));
      return next;
    });
  };

  const duplicateHost = (host: HostConfig) => {
    const now = Date.now();
    saveHost({
      ...host,
      id: crypto.randomUUID(),
      name: `${host.name} (副本)`,
      createdAt: now,
      updatedAt: now,
    });
  };

  const deleteHost = (id: string) => {
    setHosts((prev) => {
      const next = prev.filter((h) => h.id !== id);
      localStorage.setItem(HOSTS_STORAGE_KEY, JSON.stringify(next));
      return next;
    });
  };

  const connectHostToTab = async (tabId: string, host: HostConfig) => {
    setTabs((prev) =>
      prev.map((t) =>
        t.tabId === tabId
          ? { ...t, status: 'connecting', error: undefined }
          : t
      )
    );
    setMetricsByTab((prev) => {
      if (!(tabId in prev)) return prev;
      const next = { ...prev };
      delete next[tabId];
      return next;
    });

    try {
      const resolvedHost = resolveHostForConnect(host);
      const sessionId = await appTransport.connect(resolvedHost, ptySize);
      setTabs((prev) =>
        prev.map((t) =>
          t.tabId === tabId
            ? { ...t, sessionId, status: 'connected', error: undefined }
            : t
        )
      );

      appTransport.onStatusChange(sessionId, (status, error) => {
        setTabs((prev) =>
          prev.map((t) => (t.tabId === tabId ? { ...t, status, error } : t))
        );
      });

      appTransport.onCwdChange(sessionId, (cwd) => {
        setTabs((prev) =>
          prev.map((t) => (t.tabId === tabId ? { ...t, cwd } : t))
        );
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setTabs((prev) =>
        prev.map((t) =>
          t.tabId === tabId ? { ...t, status: 'error', error: msg } : t
        )
      );
    }
  };

  // Sync Android Wi-Fi / Ethernet NetworkHandles to Rust so LAN TCP sockets bypass VPN/cellular misrouting
  useEffect(() => {
    if (!isTauriRuntime()) return;
    const syncHandles = (handles: Array<string | number>) => {
      if (!Array.isArray(handles)) return;
      const asStrings = handles.map((h) => String(h)).filter((s) => s.length > 0 && s !== '0');
      void invoke('set_android_lan_network_handles', { handles: asStrings }).catch(() => {});
    };
    const w = window as unknown as {
      ISSHAndroidSystemUI?: { getLanNetHandles?: () => string };
      __isshOnAndroidLanNetHandles?: (handles: Array<string | number>) => void;
    };
    w.__isshOnAndroidLanNetHandles = syncHandles;
    try {
      const raw = w.ISSHAndroidSystemUI?.getLanNetHandles?.();
      if (raw) {
        const parsed = JSON.parse(raw) as Array<string | number>;
        syncHandles(parsed);
      }
    } catch {
      // ignore
    }
    return () => {
      if (w.__isshOnAndroidLanNetHandles === syncHandles) {
        delete w.__isshOnAndroidLanNetHandles;
      }
    };
  }, []);

  const handleConnect = async (
    host: HostConfig,
    options?: { silent?: boolean }
  ): Promise<string> => {
    // Desktop Tauri: launch RDP in a dedicated standalone OS window (Windows App style)
    if (host.protocol === 'rdp' && !isMobileOrTablet && isTauriRuntime()) {
      try {
        localStorage.setItem(`issh.rdp_launch.${host.id}`, JSON.stringify(host));
      } catch {
        // ignore
      }
      void invoke('open_rdp_window', {
        hostId: host.id,
        title: host.name || host.host,
      });
      return `rdp-win-${host.id}`;
    }

    const tabId = crypto.randomUUID();
    setTabs((prev) => {
      const displayName = allocateTabDisplayName(host.name, prev);
      const newTab: SessionTab = {
        tabId,
        host,
        displayName,
        sessionId: null,
        status: 'connecting',
        cwd: '~',
      };
      return [...prev, newTab];
    });
    setActiveTabId(tabId);
    if (!options?.silent) {
      setActiveView('terminal');
      setMobileTab('terminal');
    }

    if (host.protocol !== 'rdp') {
      void connectHostToTab(tabId, host);
    }
    return tabId;
  };
  connectRef.current = async (host: HostConfig) => {
    await handleConnect(host, { silent: true });
  };

  const connectLocalShellToTab = async (tabId: string, shell: LocalShellInfo) => {
    setTabs((prev) =>
      prev.map((t) =>
        t.tabId === tabId
          ? { ...t, sessionId: null, status: 'connecting', error: undefined }
          : t
      )
    );
    try {
      const sid = await spawnLocalShell(shell, ptySize);
      setTabs((prev) =>
        prev.map((t) =>
          t.tabId === tabId ? { ...t, sessionId: sid, status: 'connected' } : t
        )
      );
      appTransport.onStatusChange(sid, (status, error) => {
        setTabs((prev) =>
          prev.map((t) =>
            t.tabId === tabId ? { ...t, status, error } : t
          )
        );
      });
    } catch (err) {
      setTabs((prev) =>
        prev.map((t) =>
          t.tabId === tabId
            ? {
                ...t,
                status: 'error',
                error: err instanceof Error ? err.message : String(err),
              }
            : t
        )
      );
    }
  };

  const handleOpenLocalShell = async (shell: LocalShellInfo): Promise<string> => {
    const tabId = crypto.randomUUID();
    const now = Date.now();
    const localHost: HostConfig = {
      id: `local-${shell.id}`,
      name: shell.name,
      host: 'localhost',
      port: 0,
      username: shell.kind,
      auth: { type: 'password', password: '' },
      createdAt: now,
      updatedAt: now,
    };
    setTabs((prev) => {
      const displayName = allocateTabDisplayName(shell.name, prev);
      const newTab: SessionTab = {
        tabId,
        host: localHost,
        displayName,
        sessionId: null,
        status: 'connecting',
        cwd: '~',
        localShell: shell,
      };
      return [...prev, newTab];
    });
    setActiveTabId(tabId);
    setActiveView('terminal');
    void connectLocalShellToTab(tabId, shell);
    return tabId;
  };

  const handleSplitActive = async (direction: 'cols-2' | 'rows-2') => {
    if (!activeTab || activeTab.host.protocol === 'rdp') return;
    const validSplitIds = splitTabIds.filter((id) =>
      tabs.some((t) => t.tabId === id && t.host.protocol !== 'rdp')
    );
    const isCurrentlyThisSplit = splitLayout === direction && validSplitIds.length >= 2;

    // Toggle OFF: close secondary split pane(s) and return to primary single view
    if (isCurrentlyThisSplit) {
      const primaryId = validSplitIds[0] ?? activeTab.tabId;
      const toCloseIds = validSplitIds.slice(1);
      setSplitLayout('single');
      setSplitTabIds([]);
      setActiveTabId(primaryId);
      for (const id of toCloseIds) {
        const target = tabs.find((t) => t.tabId === id);
        if (target) {
          void handleCloseTab(target);
        }
      }
      return;
    }

    // If already in another 2-pane split (e.g. cols-2 -> rows-2), just flip orientation without spawning new tabs
    if (validSplitIds.length >= 2) {
      setSplitLayout(direction);
      setSplitTabIds(validSplitIds.slice(0, 2));
      return;
    }

    // Toggle ON: spawn exactly 1 companion pane and arrange as 2-pane split
    const primaryId = activeTab.tabId;
    const newTabId = activeTab.localShell
      ? await handleOpenLocalShell(activeTab.localShell)
      : await handleConnect(activeTab.host);
    setSplitLayout(direction);
    setSplitTabIds([primaryId, newTabId]);
  };

  const handleLaunchWorkspace = async (
    layout: WorkspaceLayoutId,
    targets: WorkspaceTarget[]
  ) => {
    const createdIds: string[] = [];
    for (const target of targets) {
      if (target.kind === 'local') {
        const tid = await handleOpenLocalShell(target.shell);
        if (tid) createdIds.push(tid);
      } else if ((target.host.protocol ?? 'ssh') !== 'rdp') {
        const tid = await handleConnect(target.host);
        if (tid) createdIds.push(tid);
      }
    }
    if (createdIds.length > 0) {
      setActiveTabId(createdIds[0]);
      setActiveView('terminal');
      const nextLayout =
        layout === 'single' ? 'single' : fitSplitLayoutToCount(layout, createdIds.length);
      setSplitLayout(nextLayout);
      setSplitTabIds(nextLayout === 'single' ? [] : createdIds);
    }
  };

  const handleReconnect = (tab: SessionTab) => {
    if (tab.sessionId) {
      void appTransport.disconnect(tab.sessionId).catch(() => {});
    }
    if (tab.localShell) {
      void connectLocalShellToTab(tab.tabId, tab.localShell);
      return;
    }
    const latestHost = hostsRef.current.find((h) => h.id === tab.host.id) ?? tab.host;
    if (latestHost !== tab.host) {
      setTabs((prev) =>
        prev.map((t) => (t.tabId === tab.tabId ? { ...t, host: latestHost } : t))
      );
    }
    void connectHostToTab(tab.tabId, latestHost);
  };
  reconnectRef.current = handleReconnect;

  const handleDisconnectTab = (tab: SessionTab) => {
    if (tab.sessionId) {
      void appTransport.disconnect(tab.sessionId).catch(() => {});
    }
    setTabs((prev) =>
      prev.map((t) =>
        t.tabId === tab.tabId
          ? { ...t, sessionId: null, status: 'disconnected', error: undefined }
          : t
      )
    );
  };

  // Notify Android native foreground keep-alive service whenever active SSH session count changes
  useEffect(() => {
    const activeCount = tabs.filter(
      (t) => t.status === 'connected' || t.status === 'connecting'
    ).length;
    setActiveSshSessionCount(activeCount);
  }, [tabs]);

  const handleCloseTab = async (tab: SessionTab) => {
    if (tab.sessionId) {
      await appTransport.disconnect(tab.sessionId).catch(() => {});
    }
    termContextMapRef.current.delete(tab.tabId);
    setProcessTabIds((prev) => prev.filter((id) => id !== tab.tabId));
    setMetricsByTab((prev) => {
      if (!(tab.tabId in prev)) return prev;
      const next = { ...prev };
      delete next[tab.tabId];
      return next;
    });
    setSplitTabIds((prev) => {
      if (!prev.includes(tab.tabId)) return prev;
      const next = prev.filter((id) => id !== tab.tabId);
      if (next.length <= 1) {
        setSplitLayout('single');
        return [];
      }
      return next;
    });
    setTabs((prev) => {
      const remaining = prev.filter((t) => t.tabId !== tab.tabId);
      if (activeTabId === tab.tabId) {
        const fallback = remaining[remaining.length - 1]?.tabId ?? null;
        setActiveTabId(fallback);
        if (!fallback) {
          setActiveView((cur) => (cur === 'docker' ? 'docker' : 'hosts'));
          setTerminalFullscreen(false);
        }
      }
      return remaining;
    });
  };

  // Auto-reconnect sessions genuinely dropped while backgrounded, without falsely
  // killing live SSH connections when returning from a brief app switch (e.g. copying commands).
  useEffect(() => {
    let hiddenAt = 0;
    const checkingIds = new Set<string>();
    const sleep = (ms: number) => new Promise((r) => window.setTimeout(r, ms));

    const verifyAndRecover = async () => {
      if (document.visibilityState !== 'visible') {
        if (hiddenAt === 0) hiddenAt = Date.now();
        return;
      }
      const awayMs = hiddenAt > 0 ? Date.now() - hiddenAt : 0;
      hiddenAt = 0;

      // On Web mode, seamlessly re-attach WebSocket to server-side persisted SSH sessions first
      // (keeps running tasks alive in background without creating a new shell!)
      if ('resumeSessions' in appTransport && typeof appTransport.resumeSessions === 'function') {
        await appTransport.resumeSessions();
      }

      // Let mobile radio / WebView IPC finish waking up before probing liveness
      if (awayMs > 0) {
        await sleep(700);
        if (document.visibilityState !== 'visible') return;
      }

      for (const t of tabsRef.current) {
        if (t.status === 'disconnected' || t.status === 'error') {
          reconnectRef.current(t);
          continue;
        }
        // Only run an active probe after a longer background absence (>= 5s), and require
        // two consecutive failures with generous timeout before concluding the socket is dead.
        if (t.status === 'connected' && t.sessionId && awayMs >= 5000) {
          const sid = t.sessionId;
          if (checkingIds.has(sid)) continue;
          checkingIds.add(sid);
          void (async () => {
            try {
              await appTransport.exec(sid, 'true', { timeoutMs: 6000 });
            } catch {
              await sleep(1500);
              const stillSame = tabsRef.current.find((x) => x.tabId === t.tabId);
              if (!stillSame || stillSame.sessionId !== sid || stillSame.status !== 'connected') {
                return;
              }
              try {
                await appTransport.exec(sid, 'true', { timeoutMs: 6000 });
              } catch {
                const cur = tabsRef.current.find((x) => x.tabId === t.tabId);
                if (cur && cur.sessionId === sid && cur.status === 'connected') {
                  reconnectRef.current(cur);
                }
              }
            } finally {
              checkingIds.delete(sid);
            }
          })();
        }
      }
    };

    const onWake = () => {
      void verifyAndRecover();
    };

    document.addEventListener('visibilitychange', onWake);
    window.addEventListener('focus', onWake);
    window.addEventListener('pageshow', onWake);
    return () => {
      document.removeEventListener('visibilitychange', onWake);
      window.removeEventListener('focus', onWake);
      window.removeEventListener('pageshow', onWake);
    };
  }, []);

  // Poll ultra-lightweight system metrics sequentially every 3s for ALL connected SSH tabs
  // so every connected host keeps live metrics & network waveform running in the background.
  const connectedSshPollKey = tabs
    .filter(
      (t) =>
        t.status === 'connected' &&
        Boolean(t.sessionId) &&
        !t.localShell &&
        (t.host.protocol ?? 'ssh') === 'ssh'
    )
    .map((t) => `${t.tabId}:${t.sessionId}`)
    .join(',');

  useEffect(() => {
    if (!features.metrics || !connectedSshPollKey) {
      return;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const scheduleNext = () => {
      if (cancelled) return;
      timer = setTimeout(() => {
        void runPoll();
      }, 3000);
    };

    const runPoll = async () => {
      if (cancelled) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        scheduleNext();
        return;
      }
      const targets = tabsRef.current.filter(
        (t) =>
          t.status === 'connected' &&
          Boolean(t.sessionId) &&
          !t.localShell &&
          (t.host.protocol ?? 'ssh') === 'ssh'
      );
      try {
        await Promise.all(
          targets.map(async (tab) => {
            if (cancelled || !tab.sessionId) return;
            try {
              const data = await appTransport.fetchMetrics(tab.sessionId);
              if (cancelled) return;
              setMetricsByTab((prev) => ({ ...prev, [tab.tabId]: data }));

              // Auto-detect and persist OS icon onto host config when first connected
              if (data.osName && !tab.host.osType) {
                const detectedOs = inferOsType(data.osName);
                if (detectedOs && detectedOs !== 'linux') {
                  const targetId = tab.host.id;
                  setHosts((prev) => {
                    const exists = prev.find((h) => h.id === targetId);
                    if (!exists || exists.osType) return prev;
                    const next = prev.map((h) =>
                      h.id === targetId ? { ...h, osType: detectedOs } : h
                    );
                    localStorage.setItem(HOSTS_STORAGE_KEY, JSON.stringify(next));
                    return next;
                  });
                  setTabs((prev) =>
                    prev.map((t) =>
                      t.host.id === targetId
                        ? { ...t, host: { ...t.host, osType: detectedOs } }
                        : t
                    )
                  );
                }
              }

              // Auto-detect and persist country flag from server timezone when not yet set
              if (
                data.timezone &&
                !tab.host.countryCode &&
                !inferCountryCode(tab.host)
              ) {
                const detectedCountry = inferCountryFromTimezone(data.timezone);
                if (detectedCountry) {
                  const targetId = tab.host.id;
                  setHosts((prev) => {
                    const exists = prev.find((h) => h.id === targetId);
                    if (!exists || exists.countryCode) return prev;
                    const next = prev.map((h) =>
                      h.id === targetId ? { ...h, countryCode: detectedCountry } : h
                    );
                    localStorage.setItem(HOSTS_STORAGE_KEY, JSON.stringify(next));
                    return next;
                  });
                  setTabs((prev) =>
                    prev.map((t) =>
                      t.host.id === targetId
                        ? { ...t, host: { ...t.host, countryCode: detectedCountry } }
                        : t
                    )
                  );
                }
              }
            } catch {
              // ignore transient poll errors per host
            }
          })
        );
      } finally {
        scheduleNext();
      }
    };

    void runPoll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [connectedSshPollKey, features.metrics]);

  useEffect(() => {
    void applyCloseToTrayToNative();
  }, []);

  // Keep mobile tab in sync when resizing browser window between Desktop and Phone/Tablet layouts
  useEffect(() => {
    if (!isMobileOrTablet) return;
    if (activeView === 'docker') setMobileTab('docker');
    else if (activeView === 'terminal') setMobileTab('terminal');
    else if (activeView === 'snippets') setMobileTab('snippets');
    else if (activeView === 'hosts') setMobileTab('hosts');
  }, [isMobileOrTablet]);

  // On Web browser, require login before entering workspace (Desktop stays 100% free & offline)
  if (!isTauriRuntime() && !cloudUser) {
    return (
      <div className="flex h-screen w-screen items-center justify-center bg-[#0b0f17] text-slate-200">
        <AccountAuthModal
          open={true}
          required={true}
          hideServerUrl={true}
          onClose={() => {}}
          onAuthenticated={(u) => {
            setCloudUser(u);
            if (!u.vipActive) {
              setHosts([]);
            } else {
              void runSyncCycle(true, u, false, true);
            }
          }}
        />
        <button
          type="button"
          onClick={() => setShowDownload(true)}
          className="fixed bottom-6 left-1/2 z-[60] flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-white/15 bg-[#101622]/95 px-4 py-2 text-xs text-slate-300 shadow-lg transition hover:border-sky-500/40 hover:text-sky-300"
          title="下载 Windows / 安卓客户端"
        >
          <Download className="h-3.5 w-3.5" />
          下载 Windows / 安卓客户端
        </button>
        <WorkspaceModal
        open={workspaceModalOpen}
        hosts={hosts}
        localShells={localShells}
        onClose={() => setWorkspaceModalOpen(false)}
        onLaunch={(layout, targets) => void handleLaunchWorkspace(layout, targets)}
      />

      <ImportHostsModal
        open={importHostsOpen}
        existingHosts={hosts}
        onImport={(imported) => {
          setHosts((prev) => {
            const next = [...prev, ...imported];
            localStorage.setItem(HOSTS_STORAGE_KEY, JSON.stringify(next));
            return next;
          });
        }}
        onClose={() => setImportHostsOpen(false)}
      />

      <HostKeyTrustModal />
      <AuthPromptModal />

      {moshFallbackNotice && (
        <div
          onClick={() => setMoshFallbackNotice(null)}
          className="fixed inset-0 z-[130] flex items-center justify-center bg-black/55 p-4 backdrop-blur-sm"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="jelly-modal-enter w-full max-w-sm overflow-hidden rounded-2xl border border-white/15 bg-[#121826] p-4 text-xs text-slate-200 shadow-2xl"
          >
            <div className="mb-2 flex items-center justify-between">
              <span className="text-sm font-semibold text-white">
                {locale === 'en' ? 'Mosh Notice' : 'Mosh 提示'}
              </span>
              <button
                type="button"
                onClick={() => setMoshFallbackNotice(null)}
                className="rounded p-1 text-slate-400 hover:bg-white/10 hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            <p className="leading-relaxed text-slate-300">
              {moshFallbackNotice.reason === 'udp_timeout'
                ? locale === 'en'
                  ? 'Mosh UDP port (60000–61000) did not respond. Automatically fell back to standard SSH.'
                  : '目标主机 Mosh UDP 端口（60000–61000）无响应，已自动回退为普通 SSH 连接。'
                : locale === 'en'
                  ? 'mosh-server is not installed on the target host. Automatically fell back to standard SSH.'
                  : '目标主机未安装 mosh-server，已自动回退为普通 SSH 连接。'}
            </p>
            <div className="mt-4 flex justify-end">
              <button
                type="button"
                onClick={() => setMoshFallbackNotice(null)}
                className="jelly-press rounded-lg bg-emerald-500 px-4 py-1.5 text-xs font-medium text-white transition hover:bg-emerald-400"
              >
                {locale === 'en' ? 'OK' : '知道了'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showDownload ? (
          <DownloadPage onClose={() => setShowDownload(false)} />
        ) : null}
      </div>
    );
  }

  // Dedicated Termius-style Touch Shell for Android/iOS Phones & Tablets
  if (isMobileOrTablet) {
    return (
      <>
        <MobileShell
          isTablet={deviceMode === 'tablet'}
          keyboardOpen={keyboardOpen}
          viewportHeight={viewportHeight}
          viewportOffsetTop={viewportOffsetTop}
          features={features}
          activeTab={mobileTab}
          onChangeTab={setMobileTab}
          hosts={hosts}
          tabs={tabs}
          activeSessionTabId={activeTabId}
          onSelectSessionTab={(id) => {
            setActiveTabId(id);
            setActiveView('terminal');
          }}
          onCloseSessionTab={(tabId) => {
            const target = tabs.find((t) => t.tabId === tabId);
            if (target) void handleCloseTab(target);
          }}
          metrics={metrics}
          metricsByTab={metricsByTab}
          terminalTheme={currentTheme.theme}
          transport={appTransport}
          onReadyPty={setPtySize}
          onRegisterTermContext={(tabId, handle) => {
            termContextMapRef.current.set(tabId, handle);
          }}
          connectedContexts={buildConnectedContexts()}
          aiSettings={aiSettings}
          onChangeAiSettings={handleUpdateAiSettings}
          onConnectHost={(h, opts) => handleConnect(h, opts)}
          onReconnectTab={handleReconnect}
          onDisconnectTab={handleDisconnectTab}
          onNewHost={() => {
            setEditingHost(null);
            setConnectModalOpen(true);
          }}
          onImportHosts={() => setImportHostsOpen(true)}
          onEditHost={(h) => {
            setEditingHost(h);
            setConnectModalOpen(true);
          }}
          onDuplicateHost={duplicateHost}
          onDeleteHost={deleteHost}
          onSendCommand={handleSendCommand}
          onSetJumpHost={handleSetJumpHost}
          uiMode={uiMode}
          onToggleUiMode={() =>
            setUiMode((m) => (m === 'dark' ? 'light' : 'dark'))
          }
          onOpenSettings={openSettings}
          onOpenAuth={() => setAuthModalOpen(true)}
          cloudUser={cloudUser}
          updateInfo={updateInfo}
          onOpenDownload={
            !isTauriRuntime() ? () => setShowDownload(true) : undefined
          }
        />

        <SettingsModal
          open={settingsOpen}
          initialTab={settingsTab}
          settings={aiSettings}
          uiMode={uiMode}
          terminalThemeId={themeId}
          features={features}
          appPrefs={appPrefs}
          onChangeAppPrefs={handleUpdateAppPrefs}
          onChangeSettings={handleUpdateAiSettings}
          onChangeUiMode={(mode) => {
            setUiMode(mode);
            handleUpdateAppPrefs({ ...appPrefs, appearanceMode: mode });
          }}
          onChangeTerminalTheme={handleThemeChange}
          onChangeFeatures={handleUpdateFeatures}
          onProfileImported={(bundle: IsshUserProfileBundle) => {
            setHosts(bundle.hosts);
            setAiSettings(bundle.aiSettings);
            setUiMode(bundle.appearance.uiMode);
            setThemeId(bundle.appearance.terminalThemeId);
          }}
          cloudUser={cloudUser}
          syncStatus={syncStatus}
          lastSyncedAt={lastSyncedAt}
          onOpenAuth={() => setAuthModalOpen(true)}
          onCloudUserChange={(nextUser) => {
            setCloudUser(nextUser);
            if (!nextUser) {
              setSyncStatus('idle');
              syncReadyForUserRef.current = null;
              clearThreadSyncTracking();
              setSyncMeta({ userId: '', profileVersion: 0, threadsMaxVersion: 0, lastSyncedAt: 0 });
            }
          }}
          onManualSync={() => void runSyncCycle(true)}
          updateInfo={updateInfo}
          onUpdateChecked={setUpdateInfo}
          onClose={() => setSettingsOpen(false)}
        />

        <AccountAuthModal
          open={authModalOpen}
          onClose={() => setAuthModalOpen(false)}
          onAuthenticated={(u) => {
            syncReadyForUserRef.current = null;
            setCloudUser(u);
            void runSyncCycle(true, u, false, true);
          }}
        />

        {conflictState && (
          <SyncConflictModal
            open={true}
            localProfile={conflictState.localProfile}
            cloudProfile={conflictState.cloudProfile}
            localThreadsCount={conflictState.localThreads.length}
            cloudThreadsCount={conflictState.cloudThreads.length}
            busy={resolvingConflict}
            onResolve={(strategy) => void handleResolveConflict(strategy)}
            onCancel={() => setConflictState(null)}
          />
        )}

        {/* New Tab Existing-Host Picker Popover (rendered outside header stacking context) */}
      {newTabMenuPos && (
        <>
          <div className="fixed inset-0 z-[110]" onClick={() => setNewTabMenuPos(null)} />
          <div
            className="jelly-modal-enter fixed z-[120] w-72 overflow-hidden rounded-xl border border-white/15 bg-[#121826] shadow-2xl"
            style={{ left: newTabMenuPos.left, top: newTabMenuPos.top }}
          >
            <div className="border-b border-white/10 p-2">
              <input
                type="text"
                autoFocus
                value={newTabQuery}
                onChange={(e) => setNewTabQuery(e.target.value)}
                placeholder={locale === 'en' ? 'Search saved hosts to open a new tab...' : '搜索已有主机以打开新标签页...'}
                className="w-full rounded-lg border border-white/10 bg-black/20 px-2.5 py-1.5 text-xs text-slate-100 placeholder-slate-400 outline-none focus:border-emerald-500/50"
              />
            </div>
            <div className="max-h-72 overflow-y-auto p-1.5">
              {(() => {
                const q = newTabQuery.trim().toLowerCase();
                const filtered = hosts.filter((h) => {
                  if (!q) return true;
                  return (
                    h.name.toLowerCase().includes(q) ||
                    h.host.toLowerCase().includes(q) ||
                    (h.group ?? '').toLowerCase().includes(q) ||
                    (h.protocol ?? 'ssh').toLowerCase().includes(q)
                  );
                });
                if (filtered.length === 0) {
                  return (
                    <div className="px-3 py-5 text-center text-xs text-slate-400">
                      {hosts.length === 0
                        ? locale === 'en'
                          ? 'No saved hosts yet'
                          : '暂无已保存主机'
                        : locale === 'en'
                          ? 'No matching hosts found'
                          : '未找到匹配主机'}
                    </div>
                  );
                }
                return filtered.map((h) => {
                  const proto = (h.protocol ?? 'ssh').toUpperCase();
                  return (
                    <button
                      key={h.id}
                      type="button"
                      onClick={() => {
                        setNewTabMenuPos(null);
                        void handleConnect(h);
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-white/10"
                    >
                      <div className="min-w-0">
                        <div className="truncate text-xs font-medium text-slate-100">
                          {h.name}
                        </div>
                        <div className="truncate font-mono text-[10.5px] text-slate-400">
                          {h.username ? `${h.username}@` : ''}
                          {h.host}:{h.port}
                        </div>
                      </div>
                      <span
                        className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-medium ${
                          proto === 'RDP'
                            ? 'bg-sky-500/20 text-sky-300'
                            : proto === 'VNC'
                              ? 'bg-violet-500/20 text-violet-300'
                              : 'bg-emerald-500/20 text-emerald-300'
                        }`}
                      >
                        {proto}
                      </span>
                    </button>
                  );
                });
              })()}
            </div>
            <div className="border-t border-white/10 p-1.5">
              <button
                type="button"
                onClick={() => {
                  setNewTabMenuPos(null);
                  setActiveView('hosts');
                }}
                className="flex w-full items-center justify-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] text-slate-400 transition hover:bg-white/10 hover:text-slate-100"
              >
                <span>{locale === 'en' ? 'Go to Hosts tab to manage / add hosts' : '前往主机列表管理 / 添加新主机'}</span>
              </button>
            </div>
          </div>
        </>
      )}

      <ConnectModal
          open={connectModalOpen}
          editingHost={editingHost}
          existingGroups={Array.from(
            new Set(hosts.map((h) => h.group?.trim()).filter(Boolean) as string[])
          )}
          onClose={() => {
            setConnectModalOpen(false);
            setEditingHost(null);
          }}
          onSaveHost={(h, connectNow) => {
            saveHost(h);
            if (connectNow) void handleConnect(h);
          }}
        />

        <WorkspaceModal
        open={workspaceModalOpen}
        hosts={hosts}
        localShells={localShells}
        onClose={() => setWorkspaceModalOpen(false)}
        onLaunch={(layout, targets) => void handleLaunchWorkspace(layout, targets)}
      />

      <ImportHostsModal
        open={importHostsOpen}
        existingHosts={hosts}
        onImport={(imported) => {
          setHosts((prev) => {
            const next = [...prev, ...imported];
            localStorage.setItem(HOSTS_STORAGE_KEY, JSON.stringify(next));
            return next;
          });
        }}
        onClose={() => setImportHostsOpen(false)}
      />

      <HostKeyTrustModal />
      <AuthPromptModal />

      {moshFallbackNotice && (
        <div
          onClick={() => setMoshFallbackNotice(null)}
          className="fixed inset-0 z-[130] flex items-center justify-center bg-black/55 p-4 backdrop-blur-sm"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="jelly-modal-enter w-full max-w-sm overflow-hidden rounded-2xl border border-white/15 bg-[#121826] p-4 text-xs text-slate-200 shadow-2xl"
          >
            <div className="mb-2 flex items-center justify-between">
              <span className="text-sm font-semibold text-white">
                {locale === 'en' ? 'Mosh Notice' : 'Mosh 提示'}
              </span>
              <button
                type="button"
                onClick={() => setMoshFallbackNotice(null)}
                className="rounded p-1 text-slate-400 hover:bg-white/10 hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            <p className="leading-relaxed text-slate-300">
              {moshFallbackNotice.reason === 'udp_timeout'
                ? locale === 'en'
                  ? 'Mosh UDP port (60000–61000) did not respond. Automatically fell back to standard SSH.'
                  : '目标主机 Mosh UDP 端口（60000–61000）无响应，已自动回退为普通 SSH 连接。'
                : locale === 'en'
                  ? 'mosh-server is not installed on the target host. Automatically fell back to standard SSH.'
                  : '目标主机未安装 mosh-server，已自动回退为普通 SSH 连接。'}
            </p>
            <div className="mt-4 flex justify-end">
              <button
                type="button"
                onClick={() => setMoshFallbackNotice(null)}
                className="jelly-press rounded-lg bg-emerald-500 px-4 py-1.5 text-xs font-medium text-white transition hover:bg-emerald-400"
              >
                {locale === 'en' ? 'OK' : '知道了'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showDownload ? (
          <DownloadPage onClose={() => setShowDownload(false)} />
        ) : null}
      </>
    );
  }

  const validSplitTabIds =
    splitLayout !== 'single'
      ? splitTabIds.filter((id) => tabs.some((t) => t.tabId === id && t.host.protocol !== 'rdp'))
      : [];
  const isSplitActive = validSplitTabIds.length > 1;

  const isRemoteDesktopActive =
    activeView === 'terminal' && Boolean(activeTab && activeTab.host.protocol === 'rdp');

  return (
    <div className="flex h-screen w-screen flex-col bg-[#0b0f17] text-slate-200">
      {/* Top Tab Bar (hidden in terminal fullscreen) */}
      {!terminalFullscreen && (
      <header className="flex h-10 shrink-0 items-center justify-between border-b border-white/10 bg-[#101622]/90 px-3 backdrop-blur-md">
        <div className="flex min-w-0 items-center gap-1.5 overflow-x-auto">
          {activeView !== 'docker' && (
            <>
              {isRemoteDesktopActive && (
                <button
                  type="button"
                  onClick={() => setActiveView('hosts')}
                  className="jelly-press flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-white/10 bg-white/5 text-slate-300 transition hover:border-white/20 hover:bg-white/10 hover:text-white"
                  title="返回主机列表"
                >
                  <LayoutGrid className="h-3.5 w-3.5" />
                </button>
              )}
              {tabs.map((tab) => {
                const isActive = tab.tabId === activeTabId && activeView === 'terminal';
                const dotColor =
                  tab.status === 'connected'
                    ? 'bg-emerald-400'
                    : tab.status === 'connecting'
                      ? 'bg-amber-400 animate-pulse'
                      : 'bg-rose-400';

                return (
                  <div key={tab.tabId} className="flex shrink-0 items-center gap-1.5">
                    <div
                      className={`flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition ${
                        isActive
                          ? 'border-sky-500/40 bg-white/10 text-white'
                          : 'border-white/10 bg-white/5 text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          if (tab.status === 'disconnected' || tab.status === 'error') {
                            handleReconnect(tab);
                          }
                          setActiveTabId(tab.tabId);
                          setActiveView('terminal');
                        }}
                        className="flex items-center gap-1.5"
                      >
                        <span className={`h-2 w-2 rounded-full ${dotColor}`} />
                        <span className="max-w-[140px] truncate">{tab.displayName ?? tab.host.name}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleCloseTab(tab)}
                        className="rounded p-0.5 text-slate-400 hover:bg-white/10 hover:text-white"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>

                    {processTabIds.includes(tab.tabId) && (
                      <div
                        className={`flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition ${
                          tab.tabId === activeTabId && activeView === 'process'
                            ? 'border-rose-500/40 bg-rose-500/15 text-rose-200'
                            : 'border-white/10 bg-white/5 text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setActiveTabId(tab.tabId);
                            setActiveView('process');
                          }}
                        >
                          进程-{tab.displayName ?? tab.host.name}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleCloseProcessTab(tab.tabId)}
                          className="rounded p-0.5 text-slate-400 hover:bg-white/10 hover:text-white"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}

              <button
                type="button"
                onClick={(e) => {
                  if (newTabMenuPos) {
                    setNewTabMenuPos(null);
                    return;
                  }
                  const r = e.currentTarget.getBoundingClientRect();
                  setNewTabQuery('');
                  setNewTabMenuPos({
                    left: Math.min(r.left, Math.max(12, window.innerWidth - 296)),
                    top: r.bottom + 6,
                  });
                }}
                className={`jelly-press flex h-7 w-7 shrink-0 items-center justify-center rounded-md border transition ${
                  newTabMenuPos
                    ? 'border-white/25 bg-white/15 text-white'
                    : 'border-white/10 bg-white/5 text-slate-300 hover:border-white/20 hover:bg-white/10 hover:text-white'
                }`}
                title={locale === 'en' ? 'New Tab' : '新标签页'}
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2 text-xs text-slate-400">
          {(activeView === 'terminal' || activeView === 'process') &&
            tabs.length > 0 &&
            !activeTab?.localShell &&
            (activeTab?.host.protocol ?? 'ssh') === 'ssh' && (
            <button
              type="button"
              onClick={() => setShowMetrics((v) => !v)}
              className={`rounded-md border p-1 transition ${
                showMetrics
                  ? 'border-sky-500/40 bg-sky-500/15 text-sky-300'
                  : 'border-white/10 bg-white/5 text-slate-400 hover:text-white'
              }`}
              title={locale === 'en' ? 'Show / Hide Metrics Sidebar' : '显示/隐藏左侧监控栏'}
            >
              <PanelLeft className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowAi((v) => !v)}
            className={`flex items-center gap-1 rounded-md border px-2 py-0.5 transition ${
              showAi
                ? 'border-violet-500/40 bg-violet-500/20 text-violet-300'
                : 'border-white/10 bg-white/5 text-slate-300 hover:bg-white/10'
            }`}
            title={locale === 'en' ? 'Toggle AI Assistant' : '展开/收起 AI 助手'}
          >
            <Bot className="h-3.5 w-3.5 text-violet-400" />
            <span>AI</span>
          </button>
          {activeView === 'terminal' && tabs.length > 0 && !isRemoteDesktopActive && (
            <CustomSelect
              value={themeId}
              align="right"
              title={locale === 'en' ? 'Switch Terminal Theme' : '切换终端主题'}
              icon={<Palette className="h-3.5 w-3.5 shrink-0 text-sky-400" />}
              className="h-7 rounded-md px-2 py-0.5"
              options={TERMINAL_THEMES.map((t) => ({
                value: t.id,
                label: t.name,
                dotColor: t.theme.background,
              }))}
              onChange={handleThemeChange}
            />
          )}
          <button
            type="button"
            onClick={() => setLocale(locale === 'zh-CN' ? 'en' : 'zh-CN')}
            className="jelly-press flex items-center gap-1 rounded-md border border-white/10 bg-white/5 px-2 py-1 text-[11px] font-medium text-slate-300 transition hover:bg-white/10 hover:text-white"
            title={t('app.langToggle')}
          >
            <Languages className="h-3.5 w-3.5 text-emerald-400" />
            <span>{locale === 'zh-CN' ? '中' : 'EN'}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              const nextMode = uiMode === 'dark' ? 'light' : 'dark';
              setUiMode(nextMode);
              handleUpdateAppPrefs({ ...appPrefs, appearanceMode: nextMode });
            }}
            className="jelly-press rounded-md border border-white/10 bg-white/5 p-1.5 text-slate-300 transition hover:bg-white/10"
            title={t('app.themeToggle')}
          >
            {uiMode === 'light' ? (
              <Sun className="h-3.5 w-3.5 text-amber-400" />
            ) : (
              <Moon className="h-3.5 w-3.5 text-indigo-400" />
            )}
          </button>
          {!isTauriRuntime() ? (
            <button
              type="button"
              onClick={() => setShowDownload(true)}
              className="jelly-press flex items-center gap-1 rounded-md border border-white/10 bg-white/5 px-2 py-1 text-xs text-slate-300 transition hover:border-emerald-500/40 hover:bg-emerald-500/10 hover:text-emerald-300"
              title="下载 Windows / 安卓客户端"
            >
              <Download className="h-3.5 w-3.5" />
              <span>下载</span>
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => openSettings(updateInfo?.hasUpdate ? 'about' : 'general')}
            className="jelly-press relative rounded-md border border-white/10 bg-white/5 p-1.5 text-slate-300 transition hover:bg-white/10 hover:text-white"
            title={
              updateInfo?.hasUpdate
                ? `发现新版本 ${updateInfo.tagName}（点击查看）`
                : t('app.settings')
            }
          >
            <Settings className="h-3.5 w-3.5" />
            {updateInfo?.hasUpdate && (
              <span className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-rose-500 ring-2 ring-[#101622]" />
            )}
          </button>

          {/* Compact User Avatar + VIP Badge + Sync Indicator Pill */}
          {cloudUser ? (
            <button
              type="button"
              onClick={() => openSettings('sync')}
              className="flex h-7 items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.04] pl-1 pr-2.5 text-[11px] text-slate-200 transition hover:border-white/20 hover:bg-white/[0.08]"
              title={
                cloudUser.vipActive
                  ? syncStatus === 'syncing'
                    ? '云同步中...'
                    : '云同步已开启'
                  : '普通用户 / VIP 已过期（点击管理账号与激活卡密）'
              }
            >
              {cloudUser.avatarUrl ? (
                <img
                  src={resolveAvatarUrl(cloudUser.avatarUrl)}
                  alt=""
                  className="h-5 w-5 rounded-full object-cover"
                />
              ) : (
                <span className="flex h-5 w-5 items-center justify-center rounded-full bg-sky-500/25 text-[10px] font-semibold text-sky-300">
                  {(cloudUser.nickname || cloudUser.email)[0]?.toUpperCase()}
                </span>
              )}
              <span className="max-w-[72px] truncate font-medium">
                {cloudUser.nickname || cloudUser.email}
              </span>
              {cloudUser.vipActive ? (
                <span className="inline-flex items-center gap-0.5 rounded-full border border-amber-400/35 bg-amber-500/15 px-1.5 py-[1px] text-[9px] font-semibold leading-none text-amber-300">
                  <Crown className="h-2.5 w-2.5" />
                  VIP
                </span>
              ) : null}
              {cloudUser.vipActive ? (
                <Cloud
                  className={`h-3 w-3 ${
                    syncStatus === 'syncing'
                      ? 'animate-pulse text-sky-400'
                      : syncStatus === 'error'
                        ? 'text-rose-400'
                        : 'text-emerald-400'
                  }`}
                />
              ) : (
                <CloudOff className="h-3 w-3 text-slate-500" />
              )}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setAuthModalOpen(true)}
              className="flex h-7 items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.04] px-2.5 text-[11px] text-slate-300 transition hover:border-sky-500/40 hover:bg-sky-500/10 hover:text-sky-300"
              title="登录云账号（本地功能免费无限制）"
            >
              <User className="h-3.5 w-3.5" />
              <span>登录</span>
            </button>
          )}
        </div>
      </header>
      )}

      {/* Main Workspace */}
      <div className="flex min-h-0 flex-1">
        {/* Left: Motty-style Collapsible Vertical Navigation Sidebar (auto-hidden in RDP/VNC for a pure desktop view) */}
        {!terminalFullscreen && !isRemoteDesktopActive && (
          <aside
            className={`relative z-30 flex shrink-0 flex-col border-r border-white/10 bg-[#0d121c] transition-[width] duration-200 ease-out select-none ${
              navCollapsed ? 'w-14' : 'w-48'
            }`}
          >
            {/* Brand Header + Expand/Collapse Toggle */}
            <div
              className={`flex h-12 shrink-0 items-center border-b border-white/10 ${
                navCollapsed ? 'justify-center px-2' : 'justify-between px-3'
              }`}
            >
              {!navCollapsed && (
                <button
                  type="button"
                  onClick={() => setActiveView('hosts')}
                  className="flex items-center gap-2 text-left"
                >
                  <div className="flex h-7 w-7 items-center justify-center rounded-xl bg-[#5B6AF0]/20 text-[#7B87F5] ring-1 ring-[#7B87F5]/35">
                    <TerminalIcon className="h-4 w-4" />
                  </div>
                  <span className="text-sm font-bold tracking-wide text-slate-100">
                    ISSH
                  </span>
                </button>
              )}
              <button
                type="button"
                onClick={toggleNavCollapsed}
                className="jelly-press flex h-7 w-7 items-center justify-center rounded-md text-slate-400 transition hover:bg-white/10 hover:text-slate-100"
                title={
                  navCollapsed
                    ? locale === 'en'
                      ? 'Expand sidebar'
                      : '展开侧边栏'
                    : locale === 'en'
                      ? 'Collapse sidebar'
                      : '收起侧边栏'
                }
              >
                {navCollapsed ? (
                  <PanelLeftOpen className="h-4 w-4" />
                ) : (
                  <PanelLeftClose className="h-4 w-4" />
                )}
              </button>
            </div>

            {/* Primary Vertical Tabs */}
            <nav className="flex-1 space-y-1 overflow-y-auto px-2 py-2.5">
              {/* 主机 */}
              {(() => {
                const isHostsActive =
                  activeView === 'hosts' ||
                  ((activeView === 'terminal' || activeView === 'process') &&
                    tabs.length === 0);
                return (
                  <button
                    type="button"
                    onClick={() => setActiveView('hosts')}
                    title={locale === 'en' ? 'Hosts' : '主机'}
                    className={`jelly-press flex w-full items-center rounded-lg py-2 text-xs font-medium transition ${
                      navCollapsed ? 'justify-center px-0' : 'gap-2.5 px-2.5'
                    } ${
                      isHostsActive
                        ? 'bg-[#5B6AF0]/18 text-[#7B87F5] font-semibold ring-1 ring-[#7B87F5]/35'
                        : 'text-slate-300 hover:bg-white/6 hover:text-white'
                    }`}
                  >
                    <Server
                      className={`h-4 w-4 shrink-0 ${isHostsActive ? 'jelly-icon-active text-emerald-400' : 'text-slate-400'}`}
                    />
                    {!navCollapsed && (
                      <span className="truncate">{locale === 'en' ? 'Hosts' : '主机'}</span>
                    )}
                  </button>
                );
              })()}

              {/* 工作区 */}
              <button
                type="button"
                onClick={() => setWorkspaceModalOpen(true)}
                title={locale === 'en' ? 'Workspace' : '工作区'}
                className={`jelly-press flex w-full items-center rounded-lg py-2 text-xs font-medium transition ${
                  navCollapsed ? 'justify-center px-0' : 'gap-2.5 px-2.5'
                } ${
                  isSplitActive
                    ? 'bg-[#5B6AF0]/18 text-[#7B87F5] font-semibold ring-1 ring-[#7B87F5]/35'
                    : 'text-slate-300 hover:bg-white/6 hover:text-white'
                }`}
              >
                <LayoutGrid
                  className={`h-4 w-4 shrink-0 ${
                    isSplitActive
                      ? 'text-emerald-400'
                      : 'text-slate-400'
                  }`}
                />
                {!navCollapsed && (
                  <span className="truncate">{locale === 'en' ? 'Workspace' : '工作区'}</span>
                )}
              </button>

              {/* Docker 管理 */}
              <button
                type="button"
                onClick={() => setActiveView('docker')}
                title={locale === 'en' ? 'Docker' : 'Docker 管理'}
                className={`jelly-press flex w-full items-center rounded-lg py-2 text-xs font-medium transition ${
                  navCollapsed ? 'justify-center px-0' : 'gap-2.5 px-2.5'
                } ${
                  activeView === 'docker'
                    ? 'bg-[#5B6AF0]/18 text-[#7B87F5] font-semibold ring-1 ring-[#7B87F5]/35'
                    : 'text-slate-300 hover:bg-white/6 hover:text-white'
                }`}
              >
                <Container
                  className={`h-4 w-4 shrink-0 ${
                    activeView === 'docker'
                      ? 'jelly-icon-active text-emerald-400'
                      : 'text-slate-400'
                  }`}
                />
                {!navCollapsed && (
                  <span className="truncate">{locale === 'en' ? 'Docker' : 'Docker 管理'}</span>
                )}
              </button>

              {/* 本地终端 / WSL */}
              {localShells.length > 0 && (
                <div className="relative">
                  <button
                    ref={localBtnRef}
                    type="button"
                    onClick={() => {
                      const rect = localBtnRef.current?.getBoundingClientRect();
                      if (rect) {
                        setLocalMenuPos({
                          top: Math.max(8, Math.min(rect.top, window.innerHeight - 260)),
                          left: rect.right + 8,
                        });
                      }
                      setLocalMenuOpen((v) => !v);
                    }}
                    title={locale === 'en' ? 'Local Terminal / WSL' : '本地终端 / WSL'}
                    className={`jelly-press flex w-full items-center rounded-lg py-2 text-xs font-medium transition ${
                      navCollapsed ? 'justify-center px-0' : 'gap-2.5 px-2.5'
                    } ${
                      localMenuOpen
                        ? 'bg-white/10 text-white'
                        : 'text-slate-300 hover:bg-white/6 hover:text-white'
                    }`}
                  >
                    <TerminalIcon className="h-4 w-4 shrink-0 text-emerald-400" />
                    {!navCollapsed && (
                      <span className="truncate">
                        {locale === 'en' ? 'Local Shell' : '本地终端'}
                      </span>
                    )}
                  </button>
                  {localMenuOpen &&
                    createPortal(
                      <>
                        <div
                          className="fixed inset-0 z-[90]"
                          onClick={() => setLocalMenuOpen(false)}
                        />
                        <div
                          style={{ top: localMenuPos.top, left: localMenuPos.left }}
                          className="jelly-modal-enter fixed z-[95] w-56 overflow-hidden rounded-[var(--issh-radius-card)] border border-[var(--issh-line)] bg-[var(--issh-surface)] p-1.5 shadow-2xl"
                        >
                          <div className="px-2 py-1 text-[10.5px] font-semibold text-[var(--issh-muted)]">
                            {locale === 'en' ? 'Local Shells & WSL' : '本地终端与 WSL'}
                          </div>
                          {localShells.map((shell) => (
                            <button
                              key={shell.id}
                              type="button"
                              onClick={() => {
                                setLocalMenuOpen(false);
                                void handleOpenLocalShell(shell);
                              }}
                              className="jelly-press flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-xs text-[var(--issh-text)] hover:bg-[var(--issh-surface-soft)]"
                            >
                              <TerminalIcon className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                              <div className="min-w-0">
                                <div className="truncate font-medium">{shell.name}</div>
                                <div className="truncate font-mono text-[10px] text-[var(--issh-muted)]">
                                  {shell.subtitle}
                                </div>
                              </div>
                            </button>
                          ))}
                        </div>
                      </>,
                      document.body
                    )}
                </div>
              )}

              {/* 会话日志 */}
              <button
                type="button"
                onClick={() => setActiveView('sessionLogs')}
                title={locale === 'en' ? 'Session Logs' : '会话日志'}
                className={`jelly-press flex w-full items-center rounded-lg py-2 text-xs font-medium transition ${
                  navCollapsed ? 'justify-center px-0' : 'gap-2.5 px-2.5'
                } ${
                  activeView === 'sessionLogs'
                    ? 'bg-[#5B6AF0]/18 text-[#7B87F5] font-semibold ring-1 ring-[#7B87F5]/35'
                    : 'text-slate-300 hover:bg-white/6 hover:text-white'
                }`}
              >
                <ScrollText
                  className={`h-4 w-4 shrink-0 ${
                    activeView === 'sessionLogs' ? 'jelly-icon-active text-emerald-400' : 'text-slate-400'
                  }`}
                />
                {!navCollapsed && (
                  <span className="truncate">{locale === 'en' ? 'Session Logs' : '会话日志'}</span>
                )}
              </button>

              {/* 密钥链 */}
              <button
                type="button"
                onClick={() => setActiveView('keychain')}
                title={locale === 'en' ? 'Keychain' : '密钥链'}
                className={`jelly-press flex w-full items-center rounded-lg py-2 text-xs font-medium transition ${
                  navCollapsed ? 'justify-center px-0' : 'gap-2.5 px-2.5'
                } ${
                  activeView === 'keychain'
                    ? 'bg-[#5B6AF0]/18 text-[#7B87F5] font-semibold ring-1 ring-[#7B87F5]/35'
                    : 'text-slate-300 hover:bg-white/6 hover:text-white'
                }`}
              >
                <KeyRound
                  className={`h-4 w-4 shrink-0 ${
                    activeView === 'keychain' ? 'jelly-icon-active text-emerald-400' : 'text-slate-400'
                  }`}
                />
                {!navCollapsed && (
                  <span className="truncate">{locale === 'en' ? 'Keychain' : '密钥链'}</span>
                )}
              </button>

              {/* 跳板路由 */}
              <button
                type="button"
                onClick={() => setActiveView('jumpRoutes')}
                title={locale === 'en' ? 'Jump Routes' : '跳板路由'}
                className={`jelly-press flex w-full items-center rounded-lg py-2 text-xs font-medium transition ${
                  navCollapsed ? 'justify-center px-0' : 'gap-2.5 px-2.5'
                } ${
                  activeView === 'jumpRoutes'
                    ? 'bg-[#5B6AF0]/18 text-[#7B87F5] font-semibold ring-1 ring-[#7B87F5]/35'
                    : 'text-slate-300 hover:bg-white/6 hover:text-white'
                }`}
              >
                <Globe
                  className={`h-4 w-4 shrink-0 ${
                    activeView === 'jumpRoutes' ? 'jelly-icon-active text-emerald-400' : 'text-slate-400'
                  }`}
                />
                {!navCollapsed && (
                  <span className="truncate">{locale === 'en' ? 'Jump Routes' : '跳板路由'}</span>
                )}
              </button>

              {/* 端口转发 */}
              <button
                type="button"
                onClick={() => setActiveView('portForward')}
                title={locale === 'en' ? 'Port Forwarding' : '端口转发'}
                className={`jelly-press flex w-full items-center rounded-lg py-2 text-xs font-medium transition ${
                  navCollapsed ? 'justify-center px-0' : 'gap-2.5 px-2.5'
                } ${
                  activeView === 'portForward'
                    ? 'bg-[#5B6AF0]/18 text-[#7B87F5] font-semibold ring-1 ring-[#7B87F5]/35'
                    : 'text-slate-300 hover:bg-white/6 hover:text-white'
                }`}
              >
                <ArrowLeftRight
                  className={`h-4 w-4 shrink-0 ${
                    activeView === 'portForward' ? 'jelly-icon-active text-emerald-400' : 'text-slate-400'
                  }`}
                />
                {!navCollapsed && (
                  <span className="truncate">{locale === 'en' ? 'Port Forward' : '端口转发'}</span>
                )}
              </button>

              {/* 已知主机 */}
              <button
                type="button"
                onClick={() => setActiveView('knownHosts')}
                title={locale === 'en' ? 'Known Hosts' : '已知主机'}
                className={`jelly-press flex w-full items-center rounded-lg py-2 text-xs font-medium transition ${
                  navCollapsed ? 'justify-center px-0' : 'gap-2.5 px-2.5'
                } ${
                  activeView === 'knownHosts'
                    ? 'bg-[#5B6AF0]/18 text-[#7B87F5] font-semibold ring-1 ring-[#7B87F5]/35'
                    : 'text-slate-300 hover:bg-white/6 hover:text-white'
                }`}
              >
                <BookOpen
                  className={`h-4 w-4 shrink-0 ${
                    activeView === 'knownHosts' ? 'jelly-icon-active text-emerald-400' : 'text-slate-400'
                  }`}
                />
                {!navCollapsed && (
                  <span className="truncate">{locale === 'en' ? 'Known Hosts' : '已知主机'}</span>
                )}
              </button>

              {/* 快捷命令 */}
              <button
                type="button"
                onClick={() => setActiveView('snippets')}
                title={locale === 'en' ? 'Snippets' : '快捷命令'}
                className={`jelly-press flex w-full items-center rounded-lg py-2 text-xs font-medium transition ${
                  navCollapsed ? 'justify-center px-0' : 'gap-2.5 px-2.5'
                } ${
                  activeView === 'snippets'
                    ? 'bg-[#5B6AF0]/18 text-[#7B87F5] font-semibold ring-1 ring-[#7B87F5]/35'
                    : 'text-slate-300 hover:bg-white/6 hover:text-white'
                }`}
              >
                <Zap
                  className={`h-4 w-4 shrink-0 ${
                    activeView === 'snippets' ? 'jelly-icon-active text-emerald-400' : 'text-slate-400'
                  }`}
                />
                {!navCollapsed && (
                  <span className="truncate">{locale === 'en' ? 'Snippets' : '快捷命令'}</span>
                )}
              </button>

              {/* 笔记 */}
              <button
                type="button"
                onClick={() => setActiveView('notes')}
                title={locale === 'en' ? 'Ops Notes' : '笔记'}
                className={`jelly-press flex w-full items-center rounded-lg py-2 text-xs font-medium transition ${
                  navCollapsed ? 'justify-center px-0' : 'gap-2.5 px-2.5'
                } ${
                  activeView === 'notes'
                    ? 'bg-[#5B6AF0]/18 text-[#7B87F5] font-semibold ring-1 ring-[#7B87F5]/35'
                    : 'text-slate-300 hover:bg-white/6 hover:text-white'
                }`}
              >
                <NotebookPen
                  className={`h-4 w-4 shrink-0 ${
                    activeView === 'notes' ? 'jelly-icon-active text-emerald-400' : 'text-slate-400'
                  }`}
                />
                {!navCollapsed && (
                  <span className="truncate">{locale === 'en' ? 'Notes' : '笔记'}</span>
                )}
              </button>
            </nav>

            {/* Bottom Pinned: Settings */}
            <div className="border-t border-white/10 p-2">
              <button
                type="button"
                onClick={() => openSettings(updateInfo?.hasUpdate ? 'about' : 'general')}
                title={locale === 'en' ? 'Settings' : '设置'}
                className={`jelly-press relative flex w-full items-center rounded-lg py-2 text-xs font-medium text-slate-300 transition hover:bg-white/6 hover:text-white ${
                  navCollapsed ? 'justify-center px-0' : 'gap-2.5 px-2.5'
                }`}
              >
                <Settings className="h-4 w-4 shrink-0 text-slate-400" />
                {!navCollapsed && (
                  <span className="truncate">{locale === 'en' ? 'Settings' : '设置'}</span>
                )}
                {updateInfo?.hasUpdate && (
                  <span
                    className={`h-2 w-2 rounded-full bg-rose-500 ${
                      navCollapsed ? 'absolute right-2.5 top-2' : 'ml-auto'
                    }`}
                  />
                )}
              </button>
            </div>
          </aside>
        )}

        {/* Left: Real-time System Metrics (mounted per SSH tab and hidden via CSS so switching tabs never reloads) */}
        {features.metrics && (() => {
          const metricsSidebarVisible =
            !terminalFullscreen &&
            (activeView === 'terminal' || activeView === 'process') &&
            tabs.length > 0 &&
            !activeTab?.localShell &&
            (activeTab?.host.protocol ?? 'ssh') === 'ssh' &&
            showMetrics;
          const sshTabs = tabs.filter(
            (t) => !t.localShell && (t.host.protocol ?? 'ssh') === 'ssh'
          );
          return (
            <>
              <div
                style={{ width: metricsWidth }}
                className={`h-full shrink-0 overflow-hidden ${
                  metricsSidebarVisible ? 'flex' : 'hidden'
                }`}
              >
                {sshTabs.map((tab) => (
                  <div
                    key={tab.tabId}
                    className={`h-full w-full ${
                      tab.tabId === activeTabId ? 'flex' : 'hidden'
                    }`}
                  >
                    <MetricsSidebar
                      sessionId={tab.sessionId}
                      metrics={metricsByTab[tab.tabId] ?? null}
                      connected={tab.status === 'connected'}
                      width={metricsWidth}
                      onOpenProcessManager={handleOpenProcessManager}
                    />
                  </div>
                ))}
              </div>
              <div
                role="separator"
                aria-orientation="vertical"
                title={
                  locale === 'en'
                    ? 'Drag to resize sidebar width (double-click to reset)'
                    : '左右拖动调整侧栏宽度（双击恢复默认）'
                }
                onMouseDown={(e) => {
                  e.preventDefault();
                  metricsResizeRef.current = {
                    startX: e.clientX,
                    startWidth: metricsWidth,
                  };
                  setResizingMetrics(true);
                }}
                onDoubleClick={() => setMetricsWidth(DEFAULT_METRICS_WIDTH)}
                className={`group relative z-20 w-1.5 shrink-0 cursor-col-resize border-r border-white/10 transition-colors ${
                  metricsSidebarVisible ? '' : 'hidden'
                } ${
                  resizingMetrics ? 'bg-sky-500/40' : 'bg-transparent hover:bg-sky-500/30'
                }`}
              >
                <div
                  className={`pointer-events-none absolute inset-y-0 right-0 w-[2px] transition-opacity ${
                    resizingMetrics
                      ? 'bg-sky-400 opacity-100'
                      : 'bg-sky-400 opacity-0 group-hover:opacity-100'
                  }`}
                />
              </div>
            </>
          );
        })()}

        {/* Center: Hosts Manager / Keychain / Jump Routes / Port Forward / Known Hosts / Snippets / Process / Terminal */}
        {(activeView === 'hosts' ||
          ((activeView === 'terminal' || activeView === 'process') &&
            tabs.length === 0)) && (
          <main className="flex min-w-0 flex-1 flex-col">
            <HostsManagerPane
              hosts={hosts}
              onConnect={(h) => void handleConnect(h)}
              onNewHost={() => {
                setEditingHost(null);
                setConnectModalOpen(true);
              }}
              onImportHosts={() => setImportHostsOpen(true)}
              onEditHost={(h) => {
                setEditingHost(h);
                setConnectModalOpen(true);
              }}
              onDuplicateHost={duplicateHost}
              onDeleteHost={deleteHost}
            />
          </main>
        )}
        {activeView === 'keychain' && (
          <main className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-[var(--issh-workspace)] p-6">
            <div className="mx-auto max-w-4xl">
              <div className="mb-4 flex items-center gap-2.5">
                <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-400">
                  <KeyRound className="h-4 w-4" />
                </div>
                <div>
                  <h1 className="text-base font-semibold text-[var(--issh-text)]">
                    {t('settings.tab.keys')}
                  </h1>
                  <p className="text-xs text-[var(--issh-muted)]">
                    {t('settings.tab.keysDesc')}
                  </p>
                </div>
              </div>
              <SshKeyManager />
            </div>
          </main>
        )}
        {activeView === 'jumpRoutes' && (
          <main className="flex min-h-0 min-w-0 flex-1 flex-col">
            <JumpRoutesPane
              hosts={hosts}
              onSetJumpHost={handleSetJumpHost}
              onConnectHost={(h) => void handleConnect(h)}
              onNewHost={() => {
                setEditingHost(null);
                setConnectModalOpen(true);
              }}
            />
          </main>
        )}
        {activeView === 'portForward' && (
          <main className="flex min-h-0 min-w-0 flex-1 flex-col">
            <PortForwardPane
              hosts={hosts}
              connectedSessionByHostId={connectedSessionByHostId}
              onConnectHost={(h) => void handleConnect(h)}
            />
          </main>
        )}
        {activeView === 'sessionLogs' && (
          <main className="flex min-h-0 min-w-0 flex-1 flex-col">
            <SessionLogsPane />
          </main>
        )}
        {activeView === 'knownHosts' && (
          <main className="flex min-h-0 min-w-0 flex-1 flex-col">
            <KnownHostsPane />
          </main>
        )}
        {activeView === 'notes' && (
          <main className="flex min-h-0 min-w-0 flex-1 flex-col">
            <NotesPane
              hosts={hosts}
              connected={activeTab?.status === 'connected'}
              onSendCommand={(cmd, exec) => {
                handleSendCommand(cmd, exec);
                if (activeTab?.status === 'connected') {
                  setActiveView('terminal');
                }
              }}
            />
          </main>
        )}
        {activeView === 'snippets' && (
          <main className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--issh-workspace)] p-6">
            <div className="mx-auto flex min-h-0 w-full max-w-4xl flex-1 flex-col">
              <div className="mb-4 flex items-center gap-2.5">
                <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-400">
                  <Zap className="h-4 w-4" />
                </div>
                <div>
                  <h1 className="text-base font-semibold text-[var(--issh-text)]">
                    {locale === 'en' ? 'Snippets' : '快捷命令'}
                  </h1>
                  <p className="text-xs text-[var(--issh-muted)]">
                    {locale === 'en'
                      ? 'Save reusable commands and run them directly in the active terminal'
                      : '管理常用命令片段，一键发送到当前已连接的终端执行'}
                  </p>
                </div>
              </div>
              <div className="min-h-0 flex-1 overflow-hidden rounded-xl border border-white/10 bg-[#0d121c]">
                <SavedCommandsPane
                  connected={activeTab?.status === 'connected'}
                  onSendCommand={(cmd, exec) => {
                    handleSendCommand(cmd, exec);
                    if (activeTab?.status === 'connected') {
                      setActiveView('terminal');
                    }
                  }}
                />
              </div>
            </div>
          </main>
        )}
        {/* Keep Docker Manager mounted so switching between Docker / Terminal / Hosts never reloads */}
        <main
          className={`min-h-0 min-w-0 flex-1 flex-col ${
            activeView === 'docker' ? 'flex' : 'hidden'
          }`}
        >
          <DockerManagerPane
            active={activeView === 'docker'}
            tabs={tabs}
            activeTabId={activeTabId}
            savedHosts={hosts}
            transport={appTransport}
            onConnectHost={(h) => handleConnect(h, { silent: true })}
            onCloseTab={(tabId) => {
              const target = tabs.find((t) => t.tabId === tabId);
              if (target) void handleCloseTab(target);
            }}
            onOpenContainerTerminal={(tabId, cmd) => {
              const target = tabs.find((t) => t.tabId === tabId);
              if (target?.sessionId) {
                setActiveTabId(tabId);
                setActiveView('terminal');
                void appTransport.writePty(target.sessionId, cmd);
              }
            }}
          />
        </main>

        {processTabIds.length > 0 && (
          <main
            className={`min-h-0 min-w-0 flex-1 flex-col ${
              activeView === 'process' && activeTab?.sessionId ? 'flex' : 'hidden'
            }`}
          >
            {tabs
              .filter((tab) => processTabIds.includes(tab.tabId) && Boolean(tab.sessionId))
              .map((tab) => {
                const isProcActive = activeView === 'process' && tab.tabId === activeTabId;
                return (
                  <div
                    key={tab.tabId}
                    className={`min-h-0 flex-1 flex-col ${isProcActive ? 'flex' : 'hidden'}`}
                  >
                    <ProcessManagerPane
                      sessionId={tab.sessionId!}
                      transport={appTransport}
                    />
                  </div>
                );
              })}
          </main>
        )}
        <main
          ref={terminalMainRef}
          className={`min-w-0 flex-1 flex-col ${
            activeView !== 'terminal' || tabs.length === 0 ? 'hidden' : 'flex'
          }`}
        >
          {/* Terminal / RDP Pane */}
          <section className="flex min-h-0 flex-1 flex-col bg-[#090d14]">
            {activeTab?.host.protocol !== 'rdp' && (
            <div className="flex items-center justify-between border-b border-white/5 px-3 py-1.5 text-xs text-slate-400">
              <div className="flex min-w-0 items-center gap-2">
                <TerminalIcon className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                <span className="truncate">
                  {activeTab
                    ? `${activeTab.host.username}@${activeTab.host.host}`
                    : 'SSH 终端 (xterm.js WebGL)'}
                </span>
                {activeTab && (
                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                      activeTab.status === 'connected'
                        ? 'bg-emerald-500/15 text-emerald-400'
                        : activeTab.status === 'connecting'
                          ? 'bg-amber-500/15 text-amber-300'
                          : 'bg-rose-500/15 text-rose-400'
                    }`}
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        activeTab.status === 'connected'
                          ? 'bg-emerald-400'
                          : activeTab.status === 'connecting'
                            ? 'animate-pulse bg-amber-400'
                            : 'bg-rose-400'
                      }`}
                    />
                    {activeTab.status === 'connected'
                      ? t('common.connected')
                      : activeTab.status === 'connecting'
                        ? t('common.connecting')
                        : t('common.disconnected')}
                  </span>
                )}
                {activeTab?.sessionId && moshActiveBySession[activeTab.sessionId] && (
                  <span className="inline-flex items-center rounded-full border border-emerald-500/35 bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
                    MOSH
                  </span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {activeTab?.error && (
                  <span className="max-w-[240px] truncate text-rose-400">{activeTab.error}</span>
                )}
                {activeTab && activeTab.status === 'connected' && activeTab.sessionId && (
                  <button
                    type="button"
                    onClick={() => {
                      const sid = activeTab.sessionId;
                      if (sid) {
                        void appTransport.disconnect(sid).catch(() => {});
                      }
                      setTabs((prev) =>
                        prev.map((item) =>
                          item.tabId === activeTab.tabId
                            ? { ...item, status: 'disconnected', sessionId: null }
                            : item
                        )
                      );
                    }}
                    className="jelly-press inline-flex items-center gap-1 rounded-md border border-rose-500/35 bg-rose-500/15 px-2 py-0.5 text-[11px] font-medium text-rose-300 transition hover:bg-rose-500 hover:text-white"
                    title={t('app.disconnectSession')}
                  >
                    <Unplug className="h-3 w-3" />
                    <span>{t('common.disconnect')}</span>
                  </button>
                )}
                {activeTab && activeTab.status !== 'connected' && activeTab.status !== 'connecting' && (
                  <button
                    type="button"
                    onClick={() => handleReconnect(activeTab)}
                    className="jelly-press inline-flex items-center gap-1 rounded-md border border-emerald-500/40 bg-emerald-500/18 px-2 py-0.5 text-[11px] font-medium text-emerald-300 transition hover:bg-emerald-500 hover:text-white"
                    title={t('app.reconnectSession')}
                  >
                    <RefreshCw className="h-3 w-3" />
                    <span>{t('common.reconnect')}</span>
                  </button>
                )}
              </div>
            </div>
            )}

            <div className="flex min-h-0 flex-1 overflow-hidden">
              <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              {(() => {
                const visibleSplitIds = validSplitTabIds;
                const inSplitMode = isSplitActive;
                const gridCls =
                  splitLayout === 'cols-3'
                    ? 'grid grid-cols-3 auto-rows-fr gap-1 bg-[var(--issh-shell)] p-1'
                    : splitLayout === 'rows-2'
                      ? 'grid grid-rows-2 auto-rows-fr gap-1 bg-[var(--issh-shell)] p-1'
                      : splitLayout === 'main-right'
                        ? 'grid grid-cols-3 grid-rows-2 gap-1 bg-[var(--issh-shell)] p-1'
                        : splitLayout === 'main-bottom'
                          ? 'grid grid-cols-2 grid-rows-3 gap-1 bg-[var(--issh-shell)] p-1'
                          : 'grid grid-cols-2 auto-rows-fr gap-1 bg-[var(--issh-shell)] p-1';

                return (
                  <div
                    className={`min-h-0 min-w-0 flex-1 ${
                      inSplitMode ? gridCls : 'relative'
                    }`}
                  >
                    {tabs.length > 0 ? (
                      tabs.map((tab) => {
                        const splitIdx = visibleSplitIds.indexOf(tab.tabId);
                        const isVisible = inSplitMode
                          ? splitIdx !== -1
                          : tab.tabId === activeTabId;
                        const isFocused = tab.tabId === activeTabId;
                        const spanCls =
                          inSplitMode && splitIdx === 0 && splitLayout === 'main-right'
                            ? 'col-span-2 row-span-2'
                            : inSplitMode && splitIdx === 0 && splitLayout === 'main-bottom'
                              ? 'col-span-2 row-span-2'
                              : '';

                        return (
                          <div
                            key={tab.tabId}
                            onMouseDown={() => {
                              if (activeTabId !== tab.tabId) {
                                setActiveTabId(tab.tabId);
                              }
                            }}
                            className={`${
                              isVisible ? 'flex flex-col' : 'hidden'
                            } ${
                              inSplitMode
                                ? `min-h-0 min-w-0 overflow-hidden rounded-md border ${
                                    isFocused
                                      ? 'border-emerald-500/60'
                                      : 'border-white/10'
                                  } ${spanCls}`
                                : 'h-full w-full'
                            }`}
                          >
                            {inSplitMode && (
                              <div className="flex h-6 shrink-0 items-center justify-between border-b border-white/10 bg-[var(--issh-shell)] px-2 text-[11px]">
                                <span className="flex min-w-0 items-center gap-1.5 truncate">
                                  <span
                                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                      tab.status === 'connected'
                                        ? 'bg-emerald-400'
                                        : tab.status === 'connecting'
                                          ? 'animate-pulse bg-amber-400'
                                          : 'bg-rose-400'
                                    }`}
                                  />
                                  <span
                                    className={`truncate ${
                                      isFocused ? 'font-medium text-emerald-300' : 'text-slate-400'
                                    }`}
                                  >
                                    {tab.displayName ?? tab.host.name}
                                  </span>
                                </span>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    const remaining = visibleSplitIds.filter(
                                      (id) => id !== tab.tabId
                                    );
                                    if (remaining.length <= 1) {
                                      setSplitLayout('single');
                                      setSplitTabIds([]);
                                    } else {
                                      setSplitLayout((prev) =>
                                        fitSplitLayoutToCount(prev, remaining.length)
                                      );
                                      setSplitTabIds(remaining);
                                    }
                                    if (activeTabId === tab.tabId && remaining[0]) {
                                      setActiveTabId(remaining[0]);
                                    }
                                  }}
                                  className="rounded p-0.5 text-slate-400 hover:bg-white/10 hover:text-white"
                                  title={locale === 'en' ? 'Remove from split' : '移出分屏'}
                                >
                                  <X className="h-3 w-3" />
                                </button>
                              </div>
                            )}
                            <div className="min-h-0 flex-1">
                              {tab.host.protocol === 'rdp' ? (
                                <RdpPane
                                  host={tab.host}
                                  active={isVisible && activeView === 'terminal'}
                                  isMobile={false}
                                  onStatusChange={(st, err) => {
                                    setTabs((prev) => {
                                      const existing = prev.find((item) => item.tabId === tab.tabId);
                                      if (existing && existing.status === st && existing.error === err) {
                                        return prev;
                                      }
                                      return prev.map((item) =>
                                        item.tabId === tab.tabId
                                          ? { ...item, status: st, error: err }
                                          : item
                                      );
                                    });
                                  }}
                                  onCloseTab={() => void handleCloseTab(tab)}
                                />
                              ) : (
                                <TerminalPane
                                  sessionId={tab.sessionId}
                                  status={tab.status}
                                  error={tab.error}
                                  hostLabel={
                                    tab.localShell
                                      ? tab.localShell.name
                                      : `${tab.host.username}@${tab.host.host}:${tab.host.port}`
                                  }
                                  active={isVisible}
                                  disableAutoFocus={features.commandInput || (inSplitMode && !isFocused)}
                                  theme={currentTheme.theme}
                                  transport={appTransport}
                                  onReady={setPtySize}
                                  onRegisterContext={(handle) => {
                                    termContextMapRef.current.set(tab.tabId, handle);
                                  }}
                                  onReconnect={() => handleReconnect(tab)}
                                />
                              )}
                            </div>
                          </div>
                        );
                      })
                    ) : (
                      <div className="flex h-full flex-col items-center justify-center gap-3 text-xs text-slate-500">
                        <p>{t('app.emptyHint')}</p>
                        <button
                          type="button"
                          onClick={() => setConnectModalOpen(true)}
                          className="jelly-press rounded-lg bg-emerald-500/20 px-3.5 py-2 text-emerald-300 transition hover:bg-emerald-500/30"
                        >
                          + {t('app.newConnection')}
                        </button>
                      </div>
                    )}
                  </div>
                );
              })()}

                {features.commandInput && activeTab?.host.protocol !== 'rdp' && (
                  <TerminalCommandInput
                    disabled={activeTab?.status !== 'connected'}
                    isMobile={false}
                    terminalBg={
                      tabs.length > 0 ? (currentTheme.theme.background ?? '#090d14') : undefined
                    }
                    connectionStatus={activeTab?.status}
                    onToggleConnection={() => {
                      if (!activeTab) return;
                      if (activeTab.status === 'connected') {
                        handleDisconnectTab(activeTab);
                      } else if (activeTab.status !== 'connecting') {
                        handleReconnect(activeTab);
                      }
                    }}
                    onCopy={() => {
                      if (activeTab) termContextMapRef.current.get(activeTab.tabId)?.copySelection();
                    }}
                    onPaste={() => {
                      if (activeTab) termContextMapRef.current.get(activeTab.tabId)?.pasteFromClipboard();
                    }}
                    onSearch={() => {
                      if (activeTab) termContextMapRef.current.get(activeTab.tabId)?.openSearch();
                    }}
                    focusKey={
                      activeView === 'terminal' && activeTab?.status === 'connected'
                        ? activeTab.tabId
                        : null
                    }
                    onExecute={(payload) => {
                      if (activeTab?.sessionId) {
                        void appTransport.writePty(activeTab.sessionId, payload);
                      }
                    }}
                  />
                )}
              </div>

              {activeTab && activeTab.host.protocol !== 'rdp' && (
                <TerminalRightRail
                  sessionId={activeTab.sessionId}
                  isLocalSession={
                    Boolean(activeTab.localShell) ||
                    Boolean(activeTab.host.protocol && activeTab.host.protocol !== 'ssh')
                  }
                  hostLabel={
                    activeTab.localShell
                      ? activeTab.localShell.name
                      : activeTab.host.protocol === 'serial'
                        ? `${activeTab.host.serial?.portName ?? activeTab.host.host} · ${activeTab.host.serial?.baudRate ?? 115200}`
                        : activeTab.host.protocol === 'telnet'
                          ? `telnet://${activeTab.host.host}:${activeTab.host.port}`
                          : `${activeTab.host.username}@${activeTab.host.host}:${activeTab.host.port}`
                  }
                  metricsOn={features.metrics && showMetrics}
                  onToggleMetrics={() => {
                    if (!features.metrics) {
                      handleUpdateFeatures({ ...features, metrics: true });
                      setShowMetrics(true);
                    } else if (showMetrics) {
                      setShowMetrics(false);
                      handleUpdateFeatures({ ...features, metrics: false });
                    } else {
                      setShowMetrics(true);
                    }
                  }}
                  bottomVisible={showBottomPane}
                  onToggleBottom={() => {
                    if (!showBottomPane && !features.fileManager) {
                      handleUpdateFeatures({ ...features, fileManager: true });
                    }
                    setShowBottomPane((v) => !v);
                  }}
                  commandInputOn={features.commandInput}
                  onToggleCommandInput={() =>
                    handleUpdateFeatures({
                      ...features,
                      commandInput: !features.commandInput,
                    })
                  }
                  isFullscreen={terminalFullscreen}
                  onToggleFullscreen={() => setTerminalFullscreen((v) => !v)}
                  onEditHost={() => {
                    const latest = hosts.find((h) => h.id === activeTab.host.id) ?? activeTab.host;
                    setEditingHost(latest);
                    setConnectModalOpen(true);
                  }}
                  splitLayout={isSplitActive ? splitLayout : 'single'}
                  isSplitActive={isSplitActive}
                  onSplitRight={() => void handleSplitActive('cols-2')}
                  onSplitDown={() => void handleSplitActive('rows-2')}
                  onOpenWorkspace={() => setWorkspaceModalOpen(true)}
                  recording={Boolean(recordingByTab[activeTab.tabId])}
                  hasRecording={Boolean(hasRecordingByTab[activeTab.tabId])}
                  onToggleRecording={() => {
                    const handle = termContextMapRef.current.get(activeTab.tabId);
                    if (!handle) return;
                    const isRec = Boolean(recordingByTab[activeTab.tabId]);
                    if (isRec) {
                      setRecordingByTab((prev) => ({ ...prev, [activeTab.tabId]: false }));
                      void handle.stopRecording().then((hasData) => {
                        if (hasData) {
                          setHasRecordingByTab((prev) => ({ ...prev, [activeTab.tabId]: true }));
                        }
                      });
                    } else {
                      handle.startRecording();
                      setRecordingByTab((prev) => ({ ...prev, [activeTab.tabId]: true }));
                    }
                  }}
                  onExportRecording={() => {
                    const handle = termContextMapRef.current.get(activeTab.tabId);
                    if (!handle) return;
                    if (recordingByTab[activeTab.tabId]) {
                      setRecordingByTab((prev) => ({ ...prev, [activeTab.tabId]: false }));
                      void handle.stopRecording().then((hasData) => {
                        if (hasData) {
                          setHasRecordingByTab((prev) => ({ ...prev, [activeTab.tabId]: true }));
                        }
                        handle.exportRecording();
                      });
                    } else {
                      handle.exportRecording();
                    }
                  }}
                  onSaveOutputText={() => {
                    termContextMapRef.current.get(activeTab.tabId)?.saveOutputAsText();
                  }}
                  encoding={encodingByTab[activeTab.tabId] ?? 'utf-8'}
                  onChangeEncoding={(enc) => {
                    termContextMapRef.current.get(activeTab.tabId)?.setEncoding(enc);
                    setEncodingByTab((prev) => ({ ...prev, [activeTab.tabId]: enc }));
                  }}
                  onSendProxyCommand={
                    activeTab.sessionId
                      ? (cmd) => {
                          if (activeTab.sessionId) {
                            void appTransport.writePty(activeTab.sessionId, cmd);
                          }
                        }
                      : undefined
                  }
                />
              )}
            </div>
          </section>

          {/* Horizontal Resize Handle + File Manager / Commands (hidden with CSS instead of unmounting so SFTP state persists) */}
          <div
            role="separator"
            aria-orientation="horizontal"
            title={locale === 'en' ? 'Drag to resize terminal / files height (double-click to reset)' : '上下拖动调整终端与文件区高度（双击恢复默认）'}
            onMouseDown={(e) => {
              e.preventDefault();
              const containerH = terminalMainRef.current?.clientHeight ?? window.innerHeight - 60;
              bottomResizeRef.current = {
                startY: e.clientY,
                startHeight: bottomPaneHeight,
                maxHeight: Math.max(200, containerH - 120),
              };
              setResizingBottom(true);
            }}
            onDoubleClick={() => setBottomPaneHeight(DEFAULT_BOTTOM_PANE_HEIGHT)}
            className={`group relative z-20 h-1.5 shrink-0 cursor-row-resize border-y border-white/10 transition-colors ${
              !showBottomPane || terminalFullscreen || activeTab?.host.protocol === 'rdp'
                ? 'hidden'
                : ''
            } ${
              resizingBottom ? 'bg-sky-500/40' : 'bg-transparent hover:bg-sky-500/30'
            }`}
          >
            <div
              className={`pointer-events-none absolute inset-x-0 top-1/2 h-[2px] -translate-y-1/2 transition-opacity ${
                resizingBottom
                  ? 'bg-sky-400 opacity-100'
                  : 'bg-sky-400 opacity-0 group-hover:opacity-100'
              }`}
            />
          </div>

          {/* File Manager & Saved Commands Pane */}
          <section
            style={{ height: bottomPaneHeight }}
            className={`min-h-0 shrink-0 flex-col overflow-hidden bg-[#0d121c] ${
              !showBottomPane || terminalFullscreen || activeTab?.host.protocol === 'rdp'
                ? 'hidden'
                : 'flex'
            }`}
          >
            <div className="flex items-center justify-between border-b border-white/5 px-3 py-1 text-xs text-slate-400">
              <div className="flex items-center gap-1">
                {features.fileManager && !activeTab?.localShell && (activeTab?.host.protocol ?? 'ssh') === 'ssh' && (
                  <button
                    type="button"
                    onClick={() => setBottomTab('files')}
                    className={`flex items-center gap-1.5 rounded px-2.5 py-1 transition ${
                      bottomTab === 'files'
                        ? 'bg-white/10 text-slate-100'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    <FolderTree className="h-3.5 w-3.5 text-amber-400" />
                    <span>{locale === 'en' ? 'Files' : '文件管理'}</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setBottomTab('commands')}
                  className={`flex items-center gap-1.5 rounded px-2.5 py-1 transition ${
                    bottomTab === 'commands' ||
                    !features.fileManager ||
                    Boolean(activeTab?.localShell) ||
                    (activeTab?.host.protocol ?? 'ssh') !== 'ssh'
                      ? 'bg-white/10 text-slate-100'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <TerminalSquare className="h-3.5 w-3.5 text-sky-400" />
                  <span>{locale === 'en' ? 'Commands' : '命令'}</span>
                </button>
              </div>
              <span className="font-mono text-slate-400">
                {activeTab?.cwd ?? '~'}
              </span>
            </div>
            <div className="min-h-0 flex-1">
              {features.fileManager && (
                <div
                  className={`h-full ${
                    bottomTab === 'files' &&
                    !activeTab?.localShell &&
                    (activeTab?.host.protocol ?? 'ssh') === 'ssh'
                      ? 'block'
                      : 'hidden'
                  }`}
                >
                  {tabs
                    .filter((tab) => !tab.localShell && (tab.host.protocol ?? 'ssh') === 'ssh')
                    .map((tab) => {
                      const isFilePaneActive =
                        activeView === 'terminal' &&
                        showBottomPane &&
                        !terminalFullscreen &&
                        bottomTab === 'files' &&
                        tab.tabId === activeTabId;
                      return (
                        <div
                          key={tab.tabId}
                          className={`h-full ${
                            tab.tabId === activeTabId ? 'block' : 'hidden'
                          }`}
                        >
                          <FileManagerPane
                            sessionId={tab.sessionId}
                            terminalCwd={tab.cwd}
                            transport={appTransport}
                            active={isFilePaneActive}
                          />
                        </div>
                      );
                    })}
                </div>
              )}
              <div
                className={`h-full ${
                  bottomTab === 'commands' ||
                  !features.fileManager ||
                  Boolean(activeTab?.localShell) ||
                  (activeTab?.host.protocol ?? 'ssh') !== 'ssh'
                    ? 'block'
                    : 'hidden'
                }`}
              >
                <SavedCommandsPane
                  connected={activeTab?.status === 'connected'}
                  onSendCommand={handleSendCommand}
                />
              </div>
            </div>
          </section>
        </main>

        {/* Right: Global Multi-Thread / Multi-Host AI Copilot (kept mounted so collapsing never aborts running tasks) */}
        <div
          className={
            showAi && !terminalFullscreen ? 'flex h-full shrink-0' : 'hidden'
          }
        >
          <AiSidebar
            visible={showAi && !terminalFullscreen}
            activeSessionId={activeTab?.sessionId ?? null}
            connectedContexts={buildConnectedContexts()}
            savedHosts={hosts}
            onConnectHost={(h) => void handleConnect(h, { silent: true })}
            settings={aiSettings}
            transport={appTransport}
            onChangeSettings={handleUpdateAiSettings}
            onOpenSettings={openSettings}
            onInsertCommand={(cmd) => {
              if (activeTab?.sessionId) {
                void appTransport.writePty(activeTab.sessionId, cmd);
              }
            }}
            onDetachWindow={
              isTauriRuntime()
                ? () => {
                    setShowAi(false);
                    void invoke('open_ai_window', { dark: uiMode === 'dark' });
                  }
                : undefined
            }
            onClose={() => setShowAi(false)}
          />
        </div>
      </div>

      <SettingsModal
        open={settingsOpen}
        initialTab={settingsTab}
        settings={aiSettings}
        uiMode={uiMode}
        terminalThemeId={themeId}
        features={features}
        appPrefs={appPrefs}
        onChangeAppPrefs={handleUpdateAppPrefs}
        onChangeSettings={handleUpdateAiSettings}
        onChangeUiMode={(mode) => {
          setUiMode(mode);
          handleUpdateAppPrefs({ ...appPrefs, appearanceMode: mode });
        }}
        onChangeTerminalTheme={handleThemeChange}
        onChangeFeatures={handleUpdateFeatures}
        onProfileImported={(bundle: IsshUserProfileBundle) => {
          setHosts(bundle.hosts);
          setAiSettings(bundle.aiSettings);
          setUiMode(bundle.appearance.uiMode);
          setThemeId(bundle.appearance.terminalThemeId);
          setFeatures(readFeatureFlags());
        }}
        cloudUser={cloudUser}
        syncStatus={syncStatus}
        lastSyncedAt={lastSyncedAt}
        onOpenAuth={() => setAuthModalOpen(true)}
        onCloudUserChange={(nextUser) => {
          setCloudUser(nextUser);
          if (!nextUser) {
            setSyncStatus('idle');
            syncReadyForUserRef.current = null;
            clearThreadSyncTracking();
            setSyncMeta({ userId: '', profileVersion: 0, threadsMaxVersion: 0, lastSyncedAt: 0 });
          }
        }}
        onManualSync={() => void runSyncCycle(true)}
        updateInfo={updateInfo}
        onUpdateChecked={setUpdateInfo}
        onClose={() => setSettingsOpen(false)}
      />

      <AccountAuthModal
        open={authModalOpen}
        onClose={() => setAuthModalOpen(false)}
        onAuthenticated={(u) => {
          setCloudUser(u);
          void runSyncCycle(true, u);
        }}
      />

      {conflictState && (
        <SyncConflictModal
          open={true}
          localProfile={conflictState.localProfile}
          cloudProfile={conflictState.cloudProfile}
          localThreadsCount={conflictState.localThreads.length}
          cloudThreadsCount={conflictState.cloudThreads.length}
          busy={resolvingConflict}
          onResolve={(strategy) => void handleResolveConflict(strategy)}
          onCancel={() => setConflictState(null)}
        />
      )}

      {/* New Tab Existing-Host Picker Popover (rendered outside header stacking context) */}
      {newTabMenuPos && (
        <>
          <div className="fixed inset-0 z-[110]" onClick={() => setNewTabMenuPos(null)} />
          <div
            className="jelly-modal-enter fixed z-[120] w-72 overflow-hidden rounded-xl border border-white/15 bg-[#121826] shadow-2xl"
            style={{ left: newTabMenuPos.left, top: newTabMenuPos.top }}
          >
            <div className="border-b border-white/10 p-2">
              <input
                type="text"
                autoFocus
                value={newTabQuery}
                onChange={(e) => setNewTabQuery(e.target.value)}
                placeholder={locale === 'en' ? 'Search saved hosts to open a new tab...' : '搜索已有主机以打开新标签页...'}
                className="w-full rounded-lg border border-white/10 bg-black/20 px-2.5 py-1.5 text-xs text-slate-100 placeholder-slate-400 outline-none focus:border-emerald-500/50"
              />
            </div>
            <div className="max-h-72 overflow-y-auto p-1.5">
              {(() => {
                const q = newTabQuery.trim().toLowerCase();
                const filtered = hosts.filter((h) => {
                  if (!q) return true;
                  return (
                    h.name.toLowerCase().includes(q) ||
                    h.host.toLowerCase().includes(q) ||
                    (h.group ?? '').toLowerCase().includes(q) ||
                    (h.protocol ?? 'ssh').toLowerCase().includes(q)
                  );
                });
                if (filtered.length === 0) {
                  return (
                    <div className="px-3 py-5 text-center text-xs text-slate-400">
                      {hosts.length === 0
                        ? locale === 'en'
                          ? 'No saved hosts yet'
                          : '暂无已保存主机'
                        : locale === 'en'
                          ? 'No matching hosts found'
                          : '未找到匹配主机'}
                    </div>
                  );
                }
                return filtered.map((h) => {
                  const proto = (h.protocol ?? 'ssh').toUpperCase();
                  return (
                    <button
                      key={h.id}
                      type="button"
                      onClick={() => {
                        setNewTabMenuPos(null);
                        void handleConnect(h);
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition hover:bg-white/10"
                    >
                      <div className="min-w-0">
                        <div className="truncate text-xs font-medium text-slate-100">
                          {h.name}
                        </div>
                        <div className="truncate font-mono text-[10.5px] text-slate-400">
                          {h.username ? `${h.username}@` : ''}
                          {h.host}:{h.port}
                        </div>
                      </div>
                      <span
                        className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-medium ${
                          proto === 'RDP'
                            ? 'bg-sky-500/20 text-sky-300'
                            : proto === 'VNC'
                              ? 'bg-violet-500/20 text-violet-300'
                              : 'bg-emerald-500/20 text-emerald-300'
                        }`}
                      >
                        {proto}
                      </span>
                    </button>
                  );
                });
              })()}
            </div>
            <div className="border-t border-white/10 p-1.5">
              <button
                type="button"
                onClick={() => {
                  setNewTabMenuPos(null);
                  setActiveView('hosts');
                }}
                className="flex w-full items-center justify-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] text-slate-400 transition hover:bg-white/10 hover:text-slate-100"
              >
                <span>{locale === 'en' ? 'Go to Hosts tab to manage / add hosts' : '前往主机列表管理 / 添加新主机'}</span>
              </button>
            </div>
          </div>
        </>
      )}

      <ConnectModal
        open={connectModalOpen}
        editingHost={editingHost}
        allHosts={hosts}
        existingGroups={Array.from(
          new Set(hosts.map((h) => h.group?.trim()).filter(Boolean) as string[])
        )}
        onClose={() => {
          setConnectModalOpen(false);
          setEditingHost(null);
        }}
        onSaveHost={(h, connectNow) => {
          saveHost(h);
          if (connectNow) void handleConnect(h);
        }}
      />

      <WorkspaceModal
        open={workspaceModalOpen}
        hosts={hosts}
        localShells={localShells}
        onClose={() => setWorkspaceModalOpen(false)}
        onLaunch={(layout, targets) => void handleLaunchWorkspace(layout, targets)}
      />

      <ImportHostsModal
        open={importHostsOpen}
        existingHosts={hosts}
        onImport={(imported) => {
          setHosts((prev) => {
            const next = [...prev, ...imported];
            localStorage.setItem(HOSTS_STORAGE_KEY, JSON.stringify(next));
            return next;
          });
        }}
        onClose={() => setImportHostsOpen(false)}
      />

      <HostKeyTrustModal />
      <AuthPromptModal />

      {moshFallbackNotice && (
        <div
          onClick={() => setMoshFallbackNotice(null)}
          className="fixed inset-0 z-[130] flex items-center justify-center bg-black/55 p-4 backdrop-blur-sm"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="jelly-modal-enter w-full max-w-sm overflow-hidden rounded-2xl border border-white/15 bg-[#121826] p-4 text-xs text-slate-200 shadow-2xl"
          >
            <div className="mb-2 flex items-center justify-between">
              <span className="text-sm font-semibold text-white">
                {locale === 'en' ? 'Mosh Notice' : 'Mosh 提示'}
              </span>
              <button
                type="button"
                onClick={() => setMoshFallbackNotice(null)}
                className="rounded p-1 text-slate-400 hover:bg-white/10 hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            <p className="leading-relaxed text-slate-300">
              {moshFallbackNotice.reason === 'udp_timeout'
                ? locale === 'en'
                  ? 'Mosh UDP port (60000–61000) did not respond. Automatically fell back to standard SSH.'
                  : '目标主机 Mosh UDP 端口（60000–61000）无响应，已自动回退为普通 SSH 连接。'
                : locale === 'en'
                  ? 'mosh-server is not installed on the target host. Automatically fell back to standard SSH.'
                  : '目标主机未安装 mosh-server，已自动回退为普通 SSH 连接。'}
            </p>
            <div className="mt-4 flex justify-end">
              <button
                type="button"
                onClick={() => setMoshFallbackNotice(null)}
                className="jelly-press rounded-lg bg-emerald-500 px-4 py-1.5 text-xs font-medium text-white transition hover:bg-emerald-400"
              >
                {locale === 'en' ? 'OK' : '知道了'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showDownload ? (
        <DownloadPage onClose={() => setShowDownload(false)} />
      ) : null}
    </div>
  );
}

export default App;
