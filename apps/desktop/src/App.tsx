import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { emit, listen } from '@tauri-apps/api/event';
import {
  Bot,
  Cloud,
  CloudOff,
  Crown,
  Download,
  FolderTree,
  Moon,
  Palette,
  PanelLeft,
  Plus,
  Server,
  Settings,
  Sun,
  Terminal as TerminalIcon,
  TerminalSquare,
  User,
  X,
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
} from './components/TerminalPane';
import { TerminalCommandInput } from './components/TerminalCommandInput';
import { CustomSelect } from './components/CustomSelect';
import { MetricsSidebar } from './components/MetricsSidebar';
import { ConnectModal } from './components/ConnectModal';
import { SavedCommandsPane } from './components/SavedCommandsPane';
import { ProcessManagerPane } from './components/ProcessManagerPane';
import { FileManagerPane } from './components/FileManagerPane';
import { HostsManagerPane } from './components/HostsManagerPane';
import { inferCountryCode, inferCountryFromTimezone, inferOsType } from './components/HostBadges';
import { AiSidebar } from './components/AiSidebar';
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
import {
  checkAppUpdate,
  type UpdateCheckResult,
} from './utils/appVersion';
import { dispatchBackStack } from './utils/backStack';
import {
  readFeatureFlags,
  writeFeatureFlags,
  type FeatureFlags,
} from './utils/featureFlags';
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
  sessionId: string | null;
  status: ConnectionStatus;
  error?: string;
  cwd: string;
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
  const [hosts, setHosts] = useState<HostConfig[]>(loadSavedHosts);
  const [tabs, setTabs] = useState<SessionTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [connectModalOpen, setConnectModalOpen] = useState(false);
  const [editingHost, setEditingHost] = useState<HostConfig | null>(null);
  const [ptySize, setPtySize] = useState<PtySize>({ cols: 100, rows: 30 });
  const [metrics, setMetrics] = useState<SystemMetrics | null>(null);
  const termContextMapRef = useRef<Map<string, TerminalContextHandle>>(new Map());
  const [themeId, setThemeId] = useState<string>(
    () => localStorage.getItem(THEME_STORAGE_KEY) ?? 'tokyo-night'
  );
  const [bottomTab, setBottomTab] = useState<'files' | 'commands'>('files');
  const [processTabIds, setProcessTabIds] = useState<string[]>([]);
  const [activeView, setActiveView] = useState<'hosts' | 'terminal' | 'process'>('hosts');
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
  const [showAi, setShowAi] = useState(false);
  const [showDownload, setShowDownload] = useState(false);
  const [aiSettings, setAiSettings] = useState<AiSettingsState>(loadAiSettings);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('providers');
  const [uiMode, setUiMode] = useState<'dark' | 'light'>(
    () => (localStorage.getItem(UI_MODE_STORAGE_KEY) as 'dark' | 'light') ?? 'dark'
  );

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

        const [pulled, pulledThreadsRes] = await Promise.all([
          pullCloudProfile(),
          pullCloudThreads(0),
        ]);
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
      if (err instanceof CloudApiError && err.status === 401) {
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
  const currentTheme = getTerminalThemeById(themeId);

  const buildConnectedContexts = () =>
    tabs
      .filter((t) => t.status === 'connected' && t.sessionId)
      .map((t) => {
        const ctxHandle = termContextMapRef.current.get(t.tabId);
        return {
          sessionId: t.sessionId!,
          targetName: t.host.name,
          hostLabel: `${t.host.username}@${t.host.host}:${t.host.port}`,
          host: t.host.host,
          port: t.host.port,
          username: t.host.username,
          cwd: t.cwd,
          osName: t.tabId === activeTab?.tabId ? metrics?.osName : undefined,
          metrics: t.tabId === activeTab?.tabId ? metrics : undefined,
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
    setMetrics(null);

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

  const handleConnect = async (host: HostConfig) => {
    const tabId = crypto.randomUUID();
    const newTab: SessionTab = {
      tabId,
      host,
      sessionId: null,
      status: 'connecting',
      cwd: '~',
    };
    setTabs((prev) => [...prev, newTab]);
    setActiveTabId(tabId);
    setActiveView('terminal');
    setMobileTab('terminal');
    setMetrics(null);

    await connectHostToTab(tabId, host);
  };
  connectRef.current = handleConnect;

  const handleReconnect = (tab: SessionTab) => {
    // Drop the dead session (cleans up its listeners) then reconnect in-place using latest host config
    if (tab.sessionId) {
      void appTransport.disconnect(tab.sessionId).catch(() => {});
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
    const win = window as Window & {
      ISSHAndroidKeepAlive?: { setActiveSessions: (count: number) => void };
    };
    const activeCount = tabs.filter(
      (t) => t.status === 'connected' || t.status === 'connecting'
    ).length;
    win.ISSHAndroidKeepAlive?.setActiveSessions(activeCount);
  }, [tabs]);

  const handleCloseTab = async (tab: SessionTab) => {
    if (tab.sessionId) {
      await appTransport.disconnect(tab.sessionId).catch(() => {});
    }
    setTabs((prev) => {
      const remaining = prev.filter((t) => t.tabId !== tab.tabId);
      if (activeTabId === tab.tabId) {
        const fallback = remaining[remaining.length - 1]?.tabId ?? null;
        setActiveTabId(fallback);
        if (!fallback) setActiveView('hosts');
      }
      return remaining;
    });
  };

  // Auto-reconnect sessions dropped while the app was backgrounded, AND actively probe
  // sessions still marked 'connected' (mobile OSes often freeze sockets silently in the
  // background, leaving stale 'connected' UI even though the SSH/WS session is already dead).
  useEffect(() => {
    let hiddenAt = 0;
    const checkingIds = new Set<string>();

    const verifyAndRecover = async () => {
      if (document.visibilityState !== 'visible') {
        hiddenAt = Date.now();
        return;
      }
      const awayMs = hiddenAt > 0 ? Date.now() - hiddenAt : 0;
      hiddenAt = 0;

      // On Web mode, seamlessly re-attach WebSocket to server-side persisted SSH sessions first
      // (keeps running tasks alive in background without creating a new shell!)
      if ('resumeSessions' in appTransport && typeof appTransport.resumeSessions === 'function') {
        await appTransport.resumeSessions();
      }

      for (const t of tabsRef.current) {
        if (t.status === 'disconnected' || t.status === 'error') {
          reconnectRef.current(t);
          continue;
        }
        // If we came back from background (or after >1.5s away), run a fast liveness check
        if (t.status === 'connected' && t.sessionId && awayMs >= 1500) {
          const sid = t.sessionId;
          if (checkingIds.has(sid)) continue;
          checkingIds.add(sid);
          void appTransport
            .exec(sid, 'true', { timeoutMs: 3500 })
            .catch(() => {
              // Session is dead on the server/network — reconnect seamlessly
              const cur = tabsRef.current.find((x) => x.tabId === t.tabId);
              if (cur && cur.sessionId === sid && cur.status === 'connected') {
                reconnectRef.current(cur);
              }
            })
            .finally(() => {
              checkingIds.delete(sid);
            });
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

  // Poll zero-intrusion system metrics every 1.5s for the active connected tab (skipped when metrics disabled)
  useEffect(() => {
    const sid =
      features.metrics && activeTab?.status === 'connected'
        ? activeTab.sessionId
        : null;
    if (!sid) {
      setMetrics(null);
      return;
    }

    let cancelled = false;
    const poll = async () => {
      try {
        const data = await appTransport.fetchMetrics(sid);
        if (!cancelled) {
          setMetrics(data);
          // Auto-detect and persist OS icon onto host config when first connected
          if (data.osName && activeTab?.host && !activeTab.host.osType) {
            const detectedOs = inferOsType(data.osName);
            if (detectedOs && detectedOs !== 'linux') {
              const targetId = activeTab.host.id;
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
            activeTab?.host &&
            !activeTab.host.countryCode &&
            !inferCountryCode(activeTab.host)
          ) {
            const detectedCountry = inferCountryFromTimezone(data.timezone);
            if (detectedCountry) {
              const targetId = activeTab.host.id;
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
        }
      } catch {
        // ignore transient poll errors
      }
    };

    void poll();
    const timer = setInterval(poll, 1500);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [activeTab?.sessionId, activeTab?.status, features.metrics]);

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
          terminalTheme={currentTheme.theme}
          transport={appTransport}
          onReadyPty={setPtySize}
          onRegisterTermContext={(tabId, handle) => {
            termContextMapRef.current.set(tabId, handle);
          }}
          connectedContexts={buildConnectedContexts()}
          aiSettings={aiSettings}
          onChangeAiSettings={handleUpdateAiSettings}
          onConnectHost={(h) => void handleConnect(h)}
          onReconnectTab={handleReconnect}
          onDisconnectTab={handleDisconnectTab}
          onNewHost={() => {
            setEditingHost(null);
            setConnectModalOpen(true);
          }}
          onEditHost={(h) => {
            setEditingHost(h);
            setConnectModalOpen(true);
          }}
          onDuplicateHost={duplicateHost}
          onDeleteHost={deleteHost}
          onSendCommand={handleSendCommand}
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
          onChangeSettings={handleUpdateAiSettings}
          onChangeUiMode={setUiMode}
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

        {showDownload ? (
          <DownloadPage onClose={() => setShowDownload(false)} />
        ) : null}
      </>
    );
  }

  return (
    <div className="flex h-screen w-screen flex-col bg-[#0b0f17] text-slate-200">
      {/* Top Tab Bar (hidden in terminal fullscreen) */}
      {!terminalFullscreen && (
      <header className="flex h-10 shrink-0 items-center justify-between border-b border-white/10 bg-[#101622]/90 px-3 backdrop-blur-md">
        <div className="flex min-w-0 items-center gap-1.5 overflow-x-auto">
          <button
            type="button"
            onClick={() => setActiveView('hosts')}
            className={`flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition ${
              activeView === 'hosts' || tabs.length === 0
                ? 'border-sky-500/40 bg-sky-500/20 text-sky-300'
                : 'border-white/10 bg-white/5 text-slate-300 hover:bg-white/10'
            }`}
            title="打开主机管理（分组 / 标签）"
          >
            <Server className="h-3.5 w-3.5" />
            <span>主机管理</span>
          </button>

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
                    <span className="max-w-[140px] truncate">{tab.host.name}</span>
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
                      进程-{tab.host.name}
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
            onClick={() => {
              setEditingHost(null);
              setConnectModalOpen(true);
            }}
            className="flex shrink-0 items-center gap-1 rounded-md border border-dashed border-white/15 px-2 py-1 text-xs text-slate-400 transition hover:border-sky-400/50 hover:text-sky-300"
            title="新建主机"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>新建主机</span>
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-2 text-xs text-slate-400">
          {activeView !== 'hosts' && tabs.length > 0 && (
            <button
              type="button"
              onClick={() => setShowMetrics((v) => !v)}
              className={`rounded-md border p-1 transition ${
                showMetrics
                  ? 'border-sky-500/40 bg-sky-500/15 text-sky-300'
                  : 'border-white/10 bg-white/5 text-slate-400 hover:text-white'
              }`}
              title="显示/隐藏左侧监控栏"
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
            title="展开/收起 AI 助手"
          >
            <Bot className="h-3.5 w-3.5 text-violet-400" />
            <span>AI</span>
          </button>
          <CustomSelect
            value={themeId}
            align="right"
            title="切换终端主题"
            icon={<Palette className="h-3.5 w-3.5 shrink-0 text-sky-400" />}
            className="h-7 rounded-md px-2 py-0.5"
            options={TERMINAL_THEMES.map((t) => ({
              value: t.id,
              label: t.name,
              dotColor: t.theme.background,
            }))}
            onChange={handleThemeChange}
          />
          <button
            type="button"
            onClick={() => setUiMode((m) => (m === 'dark' ? 'light' : 'dark'))}
            className="rounded-md border border-white/10 bg-white/5 p-1.5 text-slate-300 transition hover:bg-white/10"
            title={uiMode === 'dark' ? '切换到亮色模式' : '切换到暗色模式'}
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
              className="flex items-center gap-1 rounded-md border border-white/10 bg-white/5 px-2 py-1 text-xs text-slate-300 transition hover:border-sky-500/40 hover:bg-sky-500/10 hover:text-sky-300"
              title="下载 Windows / 安卓客户端"
            >
              <Download className="h-3.5 w-3.5" />
              <span>下载</span>
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => openSettings(updateInfo?.hasUpdate ? 'about' : 'providers')}
            className="relative rounded-md border border-white/10 bg-white/5 p-1.5 text-slate-300 transition hover:bg-white/10 hover:text-white"
            title={
              updateInfo?.hasUpdate
                ? `发现新版本 ${updateInfo.tagName}（点击查看）`
                : '软件设置 (AI 模型 / Skills / 权限 / 外观 / 账号 / 关于)'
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
                    : 'VIP 无感云同步已开启'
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
        {/* Left: Real-time System Metrics (hidden in Hosts Manager view, fullscreen, or when disabled in settings) */}
        {!terminalFullscreen && features.metrics && activeView !== 'hosts' && tabs.length > 0 && showMetrics && (
          <>
            <MetricsSidebar
              metrics={metrics}
              connected={activeTab?.status === 'connected'}
              width={metricsWidth}
              onOpenProcessManager={handleOpenProcessManager}
            />
            <div
              role="separator"
              aria-orientation="vertical"
              title="左右拖动调整侧栏宽度（双击恢复默认）"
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
        )}

        {/* Center: Hosts Manager / Process Manager / Terminal+File Pane */}
        {(activeView === 'hosts' || tabs.length === 0) && (
          <main className="flex min-w-0 flex-1 flex-col">
            <HostsManagerPane
              hosts={hosts}
              onConnect={(h) => void handleConnect(h)}
              onNewHost={() => {
                setEditingHost(null);
                setConnectModalOpen(true);
              }}
              onEditHost={(h) => {
                setEditingHost(h);
                setConnectModalOpen(true);
              }}
              onDuplicateHost={duplicateHost}
              onDeleteHost={deleteHost}
            />
          </main>
        )}
        {activeView === 'process' && activeTab?.sessionId && (
          <main className="flex min-w-0 flex-1 flex-col">
            <ProcessManagerPane
              sessionId={activeTab.sessionId}
              transport={appTransport}
            />
          </main>
        )}
        <main
          ref={terminalMainRef}
          className={`min-w-0 flex-1 flex-col ${
            activeView !== 'terminal' || tabs.length === 0 ? 'hidden' : 'flex'
          }`}
        >
          {/* Terminal Pane */}
          <section className="flex min-h-0 flex-1 flex-col bg-[#090d14]">
            <div className="flex items-center justify-between border-b border-white/5 px-3 py-1.5 text-xs text-slate-400">
              <div className="flex items-center gap-2">
                <TerminalIcon className="h-3.5 w-3.5 text-emerald-400" />
                <span>
                  {activeTab
                    ? `${activeTab.host.username}@${activeTab.host.host}`
                    : 'SSH 终端 (xterm.js WebGL)'}
                </span>
              </div>
              {activeTab?.error && (
                <span className="truncate text-rose-400">{activeTab.error}</span>
              )}
            </div>

            <div className="min-h-0 flex-1">
              {tabs.length > 0 ? (
                tabs.map((tab) => (
                  <TerminalPane
                    key={tab.tabId}
                    sessionId={tab.sessionId}
                    status={tab.status}
                    error={tab.error}
                    hostLabel={`${tab.host.username}@${tab.host.host}:${tab.host.port}`}
                    active={tab.tabId === activeTabId}
                    disableAutoFocus={features.commandInput}
                    theme={currentTheme.theme}
                    transport={appTransport}
                    onReady={setPtySize}
                    onRegisterContext={(handle) => {
                      termContextMapRef.current.set(tab.tabId, handle);
                    }}
                    onReconnect={() => handleReconnect(tab)}
                  />
                ))
              ) : (
                <div className="flex h-full flex-col items-center justify-center gap-3 text-xs text-slate-500">
                  <p>点击上方「新建连接」开始连接你的 Linux 服务器</p>
                  <button
                    type="button"
                    onClick={() => setConnectModalOpen(true)}
                    className="rounded-lg bg-sky-500/20 px-3.5 py-2 text-sky-300 transition hover:bg-sky-500/30"
                  >
                    + 添加 / 选择主机
                  </button>
                </div>
              )}
            </div>
            {features.commandInput && (
              <TerminalCommandInput
                disabled={activeTab?.status !== 'connected'}
                isMobile={false}
                terminalBg={currentTheme.theme.background ?? '#090d14'}
                connectionStatus={activeTab?.status}
                bottomVisible={showBottomPane}
                isFullscreen={terminalFullscreen}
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
                onEditHost={() => {
                  if (!activeTab) return;
                  const latest = hosts.find((h) => h.id === activeTab.host.id) ?? activeTab.host;
                  setEditingHost(latest);
                  setConnectModalOpen(true);
                }}
                onToggleBottom={() => setShowBottomPane((v) => !v)}
                onToggleFullscreen={() => setTerminalFullscreen((v) => !v)}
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
          </section>

          {/* Horizontal Resize Handle + File Manager / Commands (hidden when bottom bar toggled off or fullscreen) */}
          {showBottomPane && !terminalFullscreen && (
          <>
          <div
            role="separator"
            aria-orientation="horizontal"
            title="上下拖动调整终端与文件区高度（双击恢复默认）"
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
            className="flex min-h-0 shrink-0 flex-col overflow-hidden bg-[#0d121c]"
          >
            <div className="flex items-center justify-between border-b border-white/5 px-3 py-1 text-xs text-slate-400">
              <div className="flex items-center gap-1">
                {features.fileManager && (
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
                    <span>文件管理</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setBottomTab('commands')}
                  className={`flex items-center gap-1.5 rounded px-2.5 py-1 transition ${
                    bottomTab === 'commands' || !features.fileManager
                      ? 'bg-white/10 text-slate-100'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <TerminalSquare className="h-3.5 w-3.5 text-sky-400" />
                  <span>命令</span>
                </button>
              </div>
              <span className="font-mono text-slate-400">
                {activeTab?.cwd ?? '~'}
              </span>
            </div>
            <div className="min-h-0 flex-1">
              {features.fileManager && (
                <div className={`h-full ${bottomTab === 'files' ? 'block' : 'hidden'}`}>
                  <FileManagerPane
                    sessionId={activeTab?.sessionId ?? null}
                    terminalCwd={activeTab?.cwd ?? '~'}
                    transport={appTransport}
                  />
                </div>
              )}
              <div
                className={`h-full ${
                  bottomTab === 'commands' || !features.fileManager ? 'block' : 'hidden'
                }`}
              >
                <SavedCommandsPane
                  connected={activeTab?.status === 'connected'}
                  onSendCommand={handleSendCommand}
                />
              </div>
            </div>
          </section>
          </>
          )}
        </main>

        {/* Right: Global Multi-Thread / Multi-Host AI Copilot (collapsed by default) */}
        {showAi && !terminalFullscreen && (
          <AiSidebar
            activeSessionId={activeTab?.sessionId ?? null}
            connectedContexts={buildConnectedContexts()}
            savedHosts={hosts}
            onConnectHost={(h) => void handleConnect(h)}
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
        )}
      </div>

      <SettingsModal
        open={settingsOpen}
        initialTab={settingsTab}
        settings={aiSettings}
        uiMode={uiMode}
        terminalThemeId={themeId}
        features={features}
        onChangeSettings={handleUpdateAiSettings}
        onChangeUiMode={setUiMode}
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

      {showDownload ? (
        <DownloadPage onClose={() => setShowDownload(false)} />
      ) : null}
    </div>
  );
}

export default App;
