import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  ArrowLeftRight,
  BookOpen,
  Bot,
  CircleDot,
  Crown,
  Download,
  FileText,
  FolderTree,
  Globe,
  KeyRound,
  LayoutGrid,
  Maximize2,
  Minimize2,
  Moon,
  NotebookPen,
  PanelLeftClose,
  PanelLeftOpen,
  Play,
  Plus,
  RefreshCw,
  ScrollText,
  Search,
  Server,
  Settings,
  Square,
  Sun,
  Terminal as TerminalIcon,
  Unplug,
  User,
  Wrench,
  X,
  Zap,
} from 'lucide-react';
import type { ITheme } from '@xterm/xterm';
import type {
  ConnectionStatus,
  HostConfig,
  PtySize,
  SystemMetrics,
} from '@issh/core';
import type { AppSshTransport } from '../transport';
import type { AiSettingsState } from '../ai/settingsStore';
import type { TerminalSnapshotContext } from '../ai/aiClient';
import {
  resolveAvatarUrl,
  type CloudUser,
} from '../cloud/cloudClient';
import type { UpdateCheckResult } from '../utils/appVersion';
import type { SettingsTab } from '../components/SettingsModal';
import {
  TerminalPane,
  type TerminalContextHandle,
  type TerminalEncoding,
} from '../components/TerminalPane';
import { SshKeyManager } from '../components/SshKeyManager';
import { JumpRoutesPane } from '../components/JumpRoutesPane';
import { PortForwardPane } from '../components/PortForwardPane';
import { KnownHostsPane } from '../components/KnownHostsPane';
import { SessionLogsPane } from '../components/SessionLogsPane';
import { NotesPane } from '../components/NotesPane';
import { RdpPane } from '../components/RdpPane';
import { StreamPane } from '../components/StreamPane';
import {
  TerminalKeybar,
  applyTerminalModifiers,
  type ModifierMode,
  type ModifierUsedRef,
} from '../components/TerminalKeybar';
import { TerminalCommandInput } from '../components/TerminalCommandInput';
import { SavedCommandsPane } from '../components/SavedCommandsPane';
import { AiSidebar } from '../components/AiSidebar';
import { MobileHostsView } from './MobileHostsView';
import { MobileFileManager } from './MobileFileManager';
import { MobileMonitorView } from './MobileMonitorView';
import { pushBackHandler } from '../utils/backStack';
import type { FeatureFlags } from '../utils/featureFlags';
import { useI18n } from '../i18n';

export type MobileNavTab =
  | 'hosts'
  | 'terminal'
  | 'files'
  | 'metrics'
  | 'sessionLogs'
  | 'keychain'
  | 'jumpRoutes'
  | 'portForward'
  | 'knownHosts'
  | 'snippets'
  | 'notes'
  | 'ai';

export interface MobileSessionTab {
  tabId: string;
  host: HostConfig;
  displayName?: string;
  sessionId: string | null;
  status: ConnectionStatus;
  error?: string;
  cwd: string;
}

interface MobileShellProps {
  isTablet: boolean;
  keyboardOpen: boolean;
  viewportHeight: number;
  viewportOffsetTop: number;
  features: FeatureFlags;
  activeTab: MobileNavTab;
  onChangeTab: (tab: MobileNavTab) => void;
  hosts: HostConfig[];
  tabs: MobileSessionTab[];
  activeSessionTabId: string | null;
  onSelectSessionTab: (tabId: string) => void;
  onCloseSessionTab: (tabId: string) => void;
  metrics: SystemMetrics | null;
  terminalTheme: ITheme;
  transport: AppSshTransport;
  onReadyPty: (size: PtySize) => void;
  onRegisterTermContext: (tabId: string, handle: TerminalContextHandle) => void;
  connectedContexts: TerminalSnapshotContext[];
  aiSettings: AiSettingsState;
  onChangeAiSettings: (next: AiSettingsState) => void;
  onConnectHost: (host: HostConfig) => void;
  onReconnectTab: (tab: MobileSessionTab) => void;
  onDisconnectTab: (tab: MobileSessionTab) => void;
  onNewHost: () => void;
  onImportHosts?: () => void;
  onEditHost: (host: HostConfig) => void;
  onDuplicateHost: (host: HostConfig) => void;
  onDeleteHost: (id: string) => void;
  onSendCommand: (cmd: string, autoExecute: boolean) => void;
  onSetJumpHost: (targetHostId: string, jumpHostId: string | undefined) => void;
  uiMode: 'dark' | 'light';
  onToggleUiMode: () => void;
  onOpenSettings: (tab?: SettingsTab) => void;
  onOpenAuth: () => void;
  cloudUser: CloudUser | null;
  updateInfo: UpdateCheckResult | null;
  /** 仅在 web 端传入：打开下载页（Android 原生 App 不传，不显示下载入口） */
  onOpenDownload?: () => void;
}

const NAV_ITEMS: Array<{
  id: MobileNavTab;
  zhLabel: string;
  enLabel: string;
  zhDesc?: string;
  enDesc?: string;
  inToolbox?: boolean;
  icon: typeof Server;
}> = [
  { id: 'hosts', zhLabel: '主机', enLabel: 'Hosts', icon: Server },
  { id: 'terminal', zhLabel: '终端', enLabel: 'Terminal', icon: TerminalIcon },
  { id: 'files', zhLabel: '文件', enLabel: 'Files', icon: FolderTree },
  { id: 'ai', zhLabel: 'AI', enLabel: 'AI', icon: Bot },
  {
    id: 'metrics',
    zhLabel: '实时监控',
    enLabel: 'Metrics',
    zhDesc: 'CPU / 内存 / 网卡流量与进程',
    enDesc: 'CPU, memory, network & processes',
    inToolbox: true,
    icon: Activity,
  },
  {
    id: 'sessionLogs',
    zhLabel: '会话日志',
    enLabel: 'Session Logs',
    zhDesc: '自动记录终端输出，支持检索与导出',
    enDesc: 'Search & export terminal logs',
    inToolbox: true,
    icon: ScrollText,
  },
  {
    id: 'keychain',
    zhLabel: '密钥链',
    enLabel: 'Keychain',
    zhDesc: '管理 SSH 私钥与公钥一键部署',
    enDesc: 'Manage & deploy SSH keys',
    inToolbox: true,
    icon: KeyRound,
  },
  {
    id: 'jumpRoutes',
    zhLabel: '跳板路由',
    enLabel: 'Jump Routes',
    zhDesc: '串联跳板机直连内网主机',
    enDesc: 'Chain bastion hops',
    inToolbox: true,
    icon: Globe,
  },
  {
    id: 'portForward',
    zhLabel: '端口转发',
    enLabel: 'Port Forward',
    zhDesc: '本地 (-L) / 远程 (-R) / SOCKS5 (-D)',
    enDesc: 'Local, remote & SOCKS5 tunnels',
    inToolbox: true,
    icon: ArrowLeftRight,
  },
  {
    id: 'knownHosts',
    zhLabel: '已知主机',
    enLabel: 'Known Hosts',
    zhDesc: '管理已信任的 SSH 主机指纹',
    enDesc: 'Trusted SSH fingerprints',
    inToolbox: true,
    icon: BookOpen,
  },
  {
    id: 'notes',
    zhLabel: '运维笔记',
    enLabel: 'Notes',
    zhDesc: 'Markdown 笔记与服务器排障手册',
    enDesc: 'Markdown runbooks & notes',
    inToolbox: true,
    icon: NotebookPen,
  },
  {
    id: 'snippets',
    zhLabel: '快捷命令',
    enLabel: 'Snippets',
    zhDesc: '一键发送常用命令片段',
    enDesc: 'Reusable command snippets',
    inToolbox: true,
    icon: Zap,
  },
];

export function MobileShell({
  isTablet,
  keyboardOpen,
  viewportHeight,
  viewportOffsetTop,
  features,
  activeTab,
  onChangeTab,
  hosts,
  tabs,
  activeSessionTabId,
  onSelectSessionTab,
  onCloseSessionTab,
  metrics,
  terminalTheme,
  transport,
  onReadyPty,
  onRegisterTermContext,
  connectedContexts,
  aiSettings,
  onChangeAiSettings,
  onConnectHost,
  onReconnectTab,
  onDisconnectTab,
  onNewHost,
  onImportHosts,
  onEditHost,
  onDuplicateHost,
  onDeleteHost,
  onSendCommand,
  onSetJumpHost,
  uiMode,
  onToggleUiMode,
  onOpenSettings,
  onOpenAuth,
  cloudUser,
  updateInfo,
  onOpenDownload,
}: MobileShellProps) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const [commandsOpen, setCommandsOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [toolboxOpen, setToolboxOpen] = useState(false);
  const [ctrlMode, setCtrlMode] = useState<ModifierMode>('off');
  const [altMode, setAltMode] = useState<ModifierMode>('off');
  const [ctrlHeld, setCtrlHeld] = useState(false);
  const [altHeld, setAltHeld] = useState(false);
  const modifierUsedRef = useRef<ModifierUsedRef>({ ctrl: false, alt: false });
  const modifierStateRef = useRef({ ctrl: ctrlMode, alt: altMode, ctrlHeld, altHeld });
  modifierStateRef.current = { ctrl: ctrlMode, alt: altMode, ctrlHeld, altHeld };

  const transformTerminalInput = (data: string): string => {
    const cur = modifierStateRef.current;
    const { output, consumeCtrl, consumeAlt } = applyTerminalModifiers(data, cur);
    if (consumeCtrl) {
      if (cur.ctrlHeld) modifierUsedRef.current.ctrl = true;
      if (cur.ctrl === 'sticky') setCtrlMode('off');
    }
    if (consumeAlt) {
      if (cur.altHeld) modifierUsedRef.current.alt = true;
      if (cur.alt === 'sticky') setAltMode('off');
    }
    return output;
  };
  const [recordingByTab, setRecordingByTab] = useState<Record<string, boolean>>({});
  const [hasRecordingByTab, setHasRecordingByTab] = useState<Record<string, boolean>>({});
  const [encodingByTab, setEncodingByTab] = useState<Record<string, TerminalEncoding>>({});
  const [tabMenuTarget, setTabMenuTarget] = useState<MobileSessionTab | null>(null);
  const [mobileFullscreen, setMobileFullscreen] = useState(false);
  const [tabletNavCollapsed, setTabletNavCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('issh.tablet_nav_collapsed.v1') === '1';
    } catch {
      return false;
    }
  });
  const toggleTabletNavCollapsed = () => {
    setTabletNavCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('issh.tablet_nav_collapsed.v1', next ? '1' : '0');
      } catch {
        // ignore
      }
      return next;
    });
  };
  const localTermHandlesRef = useRef<Map<string, TerminalContextHandle>>(new Map());
  const tabLongPressRef = useRef<number | null>(null);
  const tabLongPressedRef = useRef(false);
  const currentSessionTab =
    tabs.find((t) => t.tabId === activeSessionTabId) ?? null;

  useEffect(() => {
    if (activeTab !== 'terminal' && mobileFullscreen) {
      setMobileFullscreen(false);
    }
  }, [activeTab, mobileFullscreen]);

  useEffect(() => {
    if (!mobileFullscreen) return;
    return pushBackHandler(() => {
      setMobileFullscreen(false);
      return true;
    });
  }, [mobileFullscreen]);

  useEffect(() => {
    if (!tabMenuTarget) return;
    return pushBackHandler(() => {
      setTabMenuTarget(null);
      return true;
    });
  }, [tabMenuTarget]);

  useEffect(() => {
    if (!toolsOpen) return;
    return pushBackHandler(() => {
      setToolsOpen(false);
      return true;
    });
  }, [toolsOpen]);

  useEffect(() => {
    if (!toolboxOpen) return;
    return pushBackHandler(() => {
      setToolboxOpen(false);
      return true;
    });
  }, [toolboxOpen]);

  const visibleNavItems = NAV_ITEMS.filter((item) => {
    if (item.id === 'files' && !features.fileManager) return false;
    if (item.id === 'metrics' && !features.metrics) return false;
    return true;
  });
  const primaryNavItems = visibleNavItems.filter((item) => !item.inToolbox);
  const toolboxItems = visibleNavItems.filter((item) => item.inToolbox);
  const isToolboxTabActive = toolboxItems.some((item) => item.id === activeTab);
  const connectedSessionByHostId: Record<string, string> = {};
  for (const t of tabs) {
    if (t.status === 'connected' && t.sessionId) {
      connectedSessionByHostId[t.host.id] = t.sessionId;
    }
  }

  useEffect(() => {
    if (activeTab === 'files' && !features.fileManager) onChangeTab('terminal');
    if (activeTab === 'metrics' && !features.metrics) onChangeTab('terminal');
  }, [activeTab, features.fileManager, features.metrics, onChangeTab]);

  const clearTabLongPress = () => {
    if (tabLongPressRef.current) {
      window.clearTimeout(tabLongPressRef.current);
      tabLongPressRef.current = null;
    }
  };

  return (
    <div
      style={{
        height: viewportHeight > 0 ? `${viewportHeight}px` : '100dvh',
        top: `${viewportOffsetTop}px`,
      }}
      className="fixed inset-x-0 flex w-screen flex-col overflow-hidden bg-[#0b0f17] pt-[env(safe-area-inset-top)] text-slate-100"
    >
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* TABLET LEFT NAVIGATION SIDEBAR (Motty-style collapsible & scrollable, hidden in fullscreen) */}
        {isTablet && !mobileFullscreen && (
          <aside
            className={`flex shrink-0 flex-col border-r border-white/10 bg-[#0d121c] transition-[width] duration-200 ease-out select-none ${
              tabletNavCollapsed ? 'w-16' : 'w-44'
            }`}
          >
            {/* Top Brand + Expand/Collapse Toggle */}
            <div
              className={`flex h-14 shrink-0 items-center border-b border-white/10 ${
                tabletNavCollapsed ? 'justify-center px-2' : 'justify-between px-3'
              }`}
            >
              {!tabletNavCollapsed && (
                <button
                  type="button"
                  onClick={() => onChangeTab('hosts')}
                  className="flex items-center gap-2 text-left"
                >
                  <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-emerald-500/20 text-emerald-400 ring-1 ring-emerald-500/35">
                    <TerminalIcon className="h-4 w-4" />
                  </div>
                  <span className="text-sm font-bold tracking-wide text-slate-100">
                    ISSH
                  </span>
                </button>
              )}
              <button
                type="button"
                onClick={toggleTabletNavCollapsed}
                className="jelly-press flex h-9 w-9 items-center justify-center rounded-xl text-slate-400 transition active:bg-white/10 hover:bg-white/10 hover:text-slate-100"
                aria-label={
                  tabletNavCollapsed
                    ? isEn
                      ? 'Expand sidebar'
                      : '展开侧边栏'
                    : isEn
                      ? 'Collapse sidebar'
                      : '收起侧边栏'
                }
              >
                {tabletNavCollapsed ? (
                  <PanelLeftOpen className="h-5 w-5" />
                ) : (
                  <PanelLeftClose className="h-5 w-5" />
                )}
              </button>
            </div>

            {/* Scrollable Primary Nav Items + Toolbox */}
            <nav className="min-h-0 flex-1 space-y-1.5 overflow-y-auto px-2 py-2.5">
              {primaryNavItems.map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                const label = isEn ? item.enLabel : item.zhLabel;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onChangeTab(item.id)}
                    title={label}
                    className={`jelly-press flex w-full items-center rounded-xl py-2.5 text-[13px] font-medium transition ${
                      tabletNavCollapsed ? 'justify-center px-0' : 'gap-3 px-3'
                    } ${
                      active
                        ? 'bg-emerald-500/18 text-emerald-300 ring-1 ring-emerald-500/40'
                        : 'text-slate-300 active:bg-white/5 hover:bg-white/6 hover:text-white'
                    }`}
                  >
                    <Icon
                      className={`h-5 w-5 shrink-0 ${
                        active ? 'jelly-icon-active text-emerald-400' : 'text-slate-400'
                      }`}
                    />
                    {!tabletNavCollapsed && (
                      <span className="truncate">{label}</span>
                    )}
                  </button>
                );
              })}

              {/* Toolbox Entry (Monitor / Keychain / Jump Routes / Port Forward / Known Hosts / Snippets) */}
              <button
                type="button"
                onClick={() => setToolboxOpen(true)}
                title={isEn ? 'Toolbox' : '工具箱'}
                className={`jelly-press flex w-full items-center rounded-xl py-2.5 text-[13px] font-medium transition ${
                  tabletNavCollapsed ? 'justify-center px-0' : 'gap-3 px-3'
                } ${
                  isToolboxTabActive
                    ? 'bg-emerald-500/18 text-emerald-300 ring-1 ring-emerald-500/40'
                    : 'text-slate-300 active:bg-white/5 hover:bg-white/6 hover:text-white'
                }`}
              >
                <LayoutGrid
                  className={`h-5 w-5 shrink-0 ${
                    isToolboxTabActive ? 'jelly-icon-active text-emerald-400' : 'text-slate-400'
                  }`}
                />
                {!tabletNavCollapsed && (
                  <span className="truncate">{isEn ? 'Toolbox' : '工具箱'}</span>
                )}
              </button>
            </nav>

            {/* Bottom Pinned Controls: Theme, Download (Web), Settings, Account Avatar */}
            <div className="shrink-0 space-y-1 border-t border-white/10 p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
              <button
                type="button"
                onClick={onToggleUiMode}
                title={t('app.themeToggle')}
                className={`jelly-press flex w-full items-center rounded-xl py-2 text-[13px] font-medium text-slate-300 transition active:bg-white/5 hover:bg-white/6 hover:text-white ${
                  tabletNavCollapsed ? 'justify-center px-0' : 'gap-3 px-3'
                }`}
              >
                {uiMode === 'light' ? (
                  <Sun className="h-5 w-5 shrink-0 text-amber-400" />
                ) : (
                  <Moon className="h-5 w-5 shrink-0 text-indigo-400" />
                )}
                {!tabletNavCollapsed && (
                  <span className="truncate">
                    {uiMode === 'light'
                      ? isEn
                        ? 'Light'
                        : '浅色模式'
                      : isEn
                        ? 'Dark'
                        : '深色模式'}
                  </span>
                )}
              </button>

              {onOpenDownload && (
                <button
                  type="button"
                  onClick={onOpenDownload}
                  title={isEn ? 'Download App' : '下载客户端'}
                  className={`jelly-press flex w-full items-center rounded-xl py-2 text-[13px] font-medium text-slate-300 transition active:bg-white/5 hover:bg-white/6 hover:text-white ${
                    tabletNavCollapsed ? 'justify-center px-0' : 'gap-3 px-3'
                  }`}
                >
                  <Download className="h-5 w-5 shrink-0 text-slate-400" />
                  {!tabletNavCollapsed && (
                    <span className="truncate">{isEn ? 'Download' : '下载客户端'}</span>
                  )}
                </button>
              )}

              <button
                type="button"
                onClick={() => onOpenSettings(updateInfo?.hasUpdate ? 'about' : 'general')}
                title={t('app.settings')}
                className={`jelly-press relative flex w-full items-center rounded-xl py-2 text-[13px] font-medium text-slate-300 transition active:bg-white/5 hover:bg-white/6 hover:text-white ${
                  tabletNavCollapsed ? 'justify-center px-0' : 'gap-3 px-3'
                }`}
              >
                <Settings className="h-5 w-5 shrink-0 text-slate-400" />
                {!tabletNavCollapsed && (
                  <span className="truncate">{isEn ? 'Settings' : '设置'}</span>
                )}
                {updateInfo?.hasUpdate && (
                  <span
                    className={`h-2 w-2 rounded-full bg-rose-500 ${
                      tabletNavCollapsed ? 'absolute right-3 top-2' : 'ml-auto'
                    }`}
                  />
                )}
              </button>

              <button
                type="button"
                onClick={() => (cloudUser ? onOpenSettings('sync') : onOpenAuth())}
                title={cloudUser ? (cloudUser.nickname || cloudUser.email) : isEn ? 'Sign in' : '登录 / 云同步'}
                className={`jelly-press flex w-full items-center rounded-xl py-2 text-[13px] font-medium text-slate-300 transition active:bg-white/5 hover:bg-white/6 hover:text-white ${
                  tabletNavCollapsed ? 'justify-center px-0' : 'gap-2.5 px-2.5'
                }`}
              >
                <div className="relative flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-white/15 bg-white/5">
                  {cloudUser?.avatarUrl ? (
                    <img
                      src={resolveAvatarUrl(cloudUser.avatarUrl)}
                      alt=""
                      className="h-7 w-7 rounded-full object-cover"
                    />
                  ) : cloudUser ? (
                    <span className="text-[11px] font-bold text-sky-300">
                      {(cloudUser.nickname || cloudUser.email)[0]?.toUpperCase()}
                    </span>
                  ) : (
                    <User className="h-4 w-4 text-slate-400" />
                  )}
                  {cloudUser?.vipActive && (
                    <span className="absolute -bottom-0.5 -right-0.5 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-amber-500 text-[#0b0f17] shadow">
                      <Crown className="h-2 w-2" />
                    </span>
                  )}
                </div>
                {!tabletNavCollapsed && (
                  <span className="truncate text-xs">
                    {cloudUser ? cloudUser.nickname || cloudUser.email : isEn ? 'Sign in' : '登录账号'}
                  </span>
                )}
              </button>
            </div>
          </aside>
        )}

        {/* RIGHT / MAIN CONTENT COLUMN */}
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {/* Top Session Tab Strip: ONLY shown when at least 1 host session is open (full width for tabs) */}
          {!mobileFullscreen && tabs.length > 0 && (
          <header className="flex h-11 shrink-0 items-center gap-1.5 border-b border-white/10 bg-[#101622] px-2.5">
            <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto">
              {tabs.map((tab) => {
                const isCur = tab.tabId === activeSessionTabId;
                return (
                  <div
                    key={tab.tabId}
                    onTouchStart={() => {
                      tabLongPressedRef.current = false;
                      clearTabLongPress();
                      tabLongPressRef.current = window.setTimeout(() => {
                        tabLongPressedRef.current = true;
                        setTabMenuTarget(tab);
                      }, 420);
                    }}
                    onTouchMove={clearTabLongPress}
                    onTouchEnd={clearTabLongPress}
                    onTouchCancel={clearTabLongPress}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setTabMenuTarget(tab);
                    }}
                    onClick={() => {
                      if (tabLongPressedRef.current) {
                        tabLongPressedRef.current = false;
                        return;
                      }
                      onSelectSessionTab(tab.tabId);
                      if (activeTab === 'hosts') onChangeTab('terminal');
                    }}
                    className={`flex h-8 shrink-0 cursor-pointer select-none items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition active:scale-95 ${
                      isCur
                        ? 'border-sky-500/45 bg-sky-500/15 text-sky-200'
                        : 'border-white/10 bg-white/[0.04] text-slate-400'
                    }`}
                  >
                    <span
                      className={`h-2 w-2 shrink-0 rounded-full ${
                        tab.status === 'connected'
                          ? 'bg-emerald-400'
                          : tab.status === 'connecting'
                            ? 'bg-amber-400 animate-pulse'
                            : 'bg-rose-400'
                      }`}
                    />
                    <span className="max-w-[160px] truncate sm:max-w-[200px]">{tab.displayName ?? tab.host.name}</span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onCloseSessionTab(tab.tabId);
                      }}
                      className="-mr-1 flex h-5 w-5 items-center justify-center rounded-full text-slate-400 active:bg-white/15 active:text-white"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                );
              })}
              <button
                type="button"
                onClick={onNewHost}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-dashed border-white/20 text-sky-300 active:bg-sky-500/15"
                aria-label="新建主机"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>
          </header>
          )}

          {/* FULL-SCREEN ACTIVE VIEW */}
          <div className="relative min-h-0 flex-1 overflow-hidden">
            {activeTab === 'hosts' && (
              <MobileHostsView
                hosts={hosts}
                isTablet={isTablet}
                onConnect={onConnectHost}
                onNewHost={onNewHost}
                onImportHosts={onImportHosts}
                onEditHost={onEditHost}
                onDuplicateHost={onDuplicateHost}
                onDeleteHost={onDeleteHost}
              />
            )}

            {/* Keep Terminals mounted so SSH sessions never drop on tab switch */}
            <div
              className={`flex h-full w-full flex-col ${
                activeTab === 'terminal' ? 'flex' : 'hidden'
              }`}
            >
              {/* Compact terminal-integrated action strip (connection status, search, fullscreen) */}
              {currentSessionTab && !mobileFullscreen && (
                <div
                  data-terminal-surface="true"
                  style={{ backgroundColor: terminalTheme.background ?? '#090d14' }}
                  className="flex h-8 shrink-0 items-center justify-between border-b border-white/10 px-2.5 text-[11px] text-slate-400"
                >
                  <span className="min-w-0 truncate font-mono text-slate-300">
                    {currentSessionTab.host.username}@{currentSessionTab.host.host}
                  </span>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        if (currentSessionTab.status === 'connected') {
                          onDisconnectTab(currentSessionTab);
                        } else if (currentSessionTab.status !== 'connecting') {
                          onReconnectTab(currentSessionTab);
                        }
                      }}
                      title={
                        currentSessionTab.status === 'connected'
                          ? '已连接（点击断开）'
                          : currentSessionTab.status === 'connecting'
                            ? '正在连接...'
                            : '已断开（点击重连）'
                      }
                      className={`flex h-6 w-6 items-center justify-center rounded-md active:bg-white/15 ${
                        currentSessionTab.status === 'connected'
                          ? 'text-emerald-400'
                          : currentSessionTab.status === 'connecting'
                            ? 'animate-pulse text-amber-300'
                            : 'text-rose-400'
                      }`}
                    >
                      <Zap className="h-3.5 w-3.5 fill-current" />
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        localTermHandlesRef.current
                          .get(currentSessionTab.tabId)
                          ?.openSearch()
                      }
                      title="查找终端内容"
                      className="flex h-6 w-6 items-center justify-center rounded-md text-slate-300 active:bg-white/15"
                    >
                      <Search className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setToolsOpen(true)}
                      title={isEn ? 'Terminal Tools (Record / Save / Encoding)' : '终端工具箱（录屏 / 保存文本 / 编码）'}
                      className={`relative flex h-6 w-6 items-center justify-center rounded-md active:bg-white/15 ${
                        recordingByTab[currentSessionTab.tabId]
                          ? 'text-rose-400'
                          : 'text-slate-300'
                      }`}
                    >
                      <Wrench className="h-3.5 w-3.5" />
                      {recordingByTab[currentSessionTab.tabId] && (
                        <span className="absolute right-0.5 top-0.5 h-1.5 w-1.5 animate-ping rounded-full bg-rose-400" />
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => setMobileFullscreen(true)}
                      title="全屏专注模式"
                      className="flex h-6 w-6 items-center justify-center rounded-md text-slate-300 active:bg-white/15"
                    >
                      <Maximize2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              )}

              <div className="relative min-h-0 flex-1 bg-[#0b0f17]">
                {mobileFullscreen && currentSessionTab && (
                  <div
                    data-terminal-surface="true"
                    className="absolute right-2 top-2 z-30 flex items-center gap-1 rounded-full border border-white/15 bg-[#111827]/80 px-1.5 py-1 shadow-lg backdrop-blur-md"
                  >
                    <button
                      type="button"
                      onClick={() =>
                        localTermHandlesRef.current
                          .get(currentSessionTab.tabId)
                          ?.openSearch()
                      }
                      title="查找"
                      className="flex h-7 w-7 items-center justify-center rounded-full text-slate-200 active:bg-white/15"
                    >
                      <Search className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setMobileFullscreen(false)}
                      title="退出全屏"
                      className="flex h-7 w-7 items-center justify-center rounded-full text-sky-400 active:bg-white/15"
                    >
                      <Minimize2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}
                {tabs.length > 0 ? (
                  tabs.map((tab) =>
                    tab.host.protocol === 'rdp' ? (
                      <div
                        key={tab.tabId}
                        className={
                          tab.tabId === activeSessionTabId && activeTab === 'terminal'
                            ? 'h-full w-full'
                            : 'hidden'
                        }
                      >
                        <RdpPane
                          host={tab.host}
                          active={tab.tabId === activeSessionTabId && activeTab === 'terminal'}
                          isMobile={true}
                          onCloseTab={() => onCloseSessionTab(tab.tabId)}
                        />
                      </div>
                    ) : tab.host.protocol === 'stream' ? (
                      <div
                        key={tab.tabId}
                        className={
                          tab.tabId === activeSessionTabId && activeTab === 'terminal'
                            ? 'h-full w-full'
                            : 'hidden'
                        }
                      >
                        <StreamPane
                          host={tab.host}
                          active={tab.tabId === activeSessionTabId && activeTab === 'terminal'}
                          isMobile={true}
                          onCloseTab={() => onCloseSessionTab(tab.tabId)}
                        />
                      </div>
                    ) : (
                      <TerminalPane
                        key={tab.tabId}
                        sessionId={tab.sessionId}
                        status={tab.status}
                        error={tab.error}
                        hostLabel={`${tab.host.username}@${tab.host.host}:${tab.host.port}`}
                        active={tab.tabId === activeSessionTabId && activeTab === 'terminal'}
                        disableAutoFocus={true}
                        theme={terminalTheme}
                        transport={transport}
                        onReady={onReadyPty}
                        onRegisterContext={(handle) => {
                          localTermHandlesRef.current.set(tab.tabId, handle);
                          onRegisterTermContext(tab.tabId, handle);
                        }}
                        onReconnect={() => onReconnectTab(tab)}
                        transformInput={transformTerminalInput}
                      />
                    )
                  )
                ) : (
                  <div className="flex h-full flex-col items-center justify-center gap-4 p-6 text-center text-slate-400">
                    <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-white/5 text-sky-400">
                      <TerminalIcon className="h-8 w-8" />
                    </div>
                    <p className="text-sm">尚未连接任何 SSH 会话</p>
                    <button
                      type="button"
                      onClick={() => onChangeTab('hosts')}
                      className="h-11 rounded-xl bg-sky-500 px-6 text-sm font-medium text-white active:scale-95"
                    >
                      选择主机连接
                    </button>
                  </div>
                )}
              </div>
              {features.commandInput &&
                currentSessionTab?.host.protocol !== 'rdp' &&
                currentSessionTab?.host.protocol !== 'stream' && (
                <TerminalCommandInput
                  disabled={currentSessionTab?.status !== 'connected'}
                  isMobile={true}
                  terminalBg={terminalTheme.background ?? '#090d14'}
                  onExecute={(payload) => {
                    if (currentSessionTab?.sessionId) {
                      void transport.writePty(currentSessionTab.sessionId, payload);
                    }
                  }}
                />
              )}
              {currentSessionTab?.host.protocol !== 'rdp' &&
                currentSessionTab?.host.protocol !== 'stream' && (
              <TerminalKeybar
                disabled={currentSessionTab?.status !== 'connected'}
                ctrlMode={ctrlMode}
                altMode={altMode}
                ctrlHeld={ctrlHeld}
                altHeld={altHeld}
                modifierUsedRef={modifierUsedRef}
                onChangeCtrlMode={setCtrlMode}
                onChangeAltMode={setAltMode}
                onChangeCtrlHeld={setCtrlHeld}
                onChangeAltHeld={setAltHeld}
                onSendSequence={(seq) => {
                  if (currentSessionTab?.sessionId) {
                    void transport.writePty(currentSessionTab.sessionId, seq);
                  }
                }}
                onOpenCommands={() => setCommandsOpen(true)}
              />
              )}
            </div>

            {activeTab === 'files' && (
              <MobileFileManager
                sessionId={currentSessionTab?.sessionId ?? null}
                terminalCwd={currentSessionTab?.cwd ?? '~'}
                transport={transport}
              />
            )}

            {activeTab === 'metrics' && (
              <MobileMonitorView
                metrics={metrics}
                connected={currentSessionTab?.status === 'connected'}
                sessionId={currentSessionTab?.sessionId ?? null}
                isTablet={isTablet}
                transport={transport}
              />
            )}

            {/* 100% Full-Screen AI Workbench */}
            {activeTab === 'keychain' && (
              <div className="h-full overflow-y-auto bg-[var(--issh-workspace)] p-4">
                <SshKeyManager />
              </div>
            )}

            {activeTab === 'jumpRoutes' && (
              <JumpRoutesPane
                hosts={hosts}
                onSetJumpHost={onSetJumpHost}
                onConnectHost={onConnectHost}
                onNewHost={onNewHost}
              />
            )}

            {activeTab === 'portForward' && (
              <PortForwardPane
                hosts={hosts}
                connectedSessionByHostId={connectedSessionByHostId}
                onConnectHost={onConnectHost}
              />
            )}

            {activeTab === 'sessionLogs' && <SessionLogsPane />}

            {activeTab === 'knownHosts' && <KnownHostsPane />}

            {activeTab === 'notes' && (
              <NotesPane
                hosts={hosts}
                connected={currentSessionTab?.status === 'connected'}
                onSendCommand={(cmd, exec) => {
                  onSendCommand(cmd, exec);
                  if (currentSessionTab?.status === 'connected') {
                    onChangeTab('terminal');
                  }
                }}
              />
            )}

            {activeTab === 'snippets' && (
              <div className="flex h-full flex-col bg-[var(--issh-workspace)] p-3">
                <SavedCommandsPane
                  connected={currentSessionTab?.status === 'connected'}
                  onSendCommand={(cmd, exec) => {
                    onSendCommand(cmd, exec);
                    if (currentSessionTab?.status === 'connected') {
                      onChangeTab('terminal');
                    }
                  }}
                />
              </div>
            )}

            {activeTab === 'ai' && (
              <div className="h-full w-full">
                <AiSidebar
                  standalone
                  activeSessionId={currentSessionTab?.sessionId ?? null}
                  connectedContexts={connectedContexts}
                  savedHosts={hosts}
                  onConnectHost={onConnectHost}
                  settings={aiSettings}
                  transport={transport}
                  onChangeSettings={onChangeAiSettings}
                  onOpenSettings={onOpenSettings}
                  onInsertCommand={(cmd) => {
                    if (currentSessionTab?.sessionId) {
                      void transport.writePty(currentSessionTab.sessionId, cmd);
                      onChangeTab('terminal');
                    }
                  }}
                />
              </div>
            )}
          </div>

          {/* PHONE BOTTOM NAVIGATION BAR (auto-hidden when keyboard opens or in fullscreen) */}
          {!isTablet && !keyboardOpen && !mobileFullscreen && (
            <nav className="grid shrink-0 auto-cols-fr grid-flow-col border-t border-white/10 bg-[#101622] pb-[env(safe-area-inset-bottom)]">
              {primaryNavItems.map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                const label = isEn ? item.enLabel : item.zhLabel;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onChangeTab(item.id)}
                    className={`jelly-press flex h-15 flex-col items-center justify-center gap-1 py-2 text-[10.5px] transition ${
                      active ? 'font-semibold text-emerald-400' : 'text-slate-400'
                    }`}
                  >
                    <Icon className={`h-5 w-5 ${active ? 'jelly-icon-active' : ''}`} />
                    <span className="max-w-[56px] truncate">{label}</span>
                  </button>
                );
              })}
              <button
                type="button"
                onClick={() => setToolboxOpen(true)}
                className={`jelly-press relative flex h-15 flex-col items-center justify-center gap-1 py-2 text-[10.5px] transition ${
                  isToolboxTabActive || toolboxOpen
                    ? 'font-semibold text-emerald-400'
                    : 'text-slate-400'
                }`}
              >
                <div className="relative">
                  <LayoutGrid
                    className={`h-5 w-5 ${
                      isToolboxTabActive || toolboxOpen ? 'jelly-icon-active' : ''
                    }`}
                  />
                  {updateInfo?.hasUpdate && (
                    <span className="absolute -right-1 -top-0.5 h-2 w-2 rounded-full bg-rose-500" />
                  )}
                </div>
                <span className="max-w-[56px] truncate">{isEn ? 'Tools' : '工具箱'}</span>
              </button>
            </nav>
          )}
        </div>
      </div>

      {/* Long-Press Session Tab Action Sheet */}
      {tabMenuTarget && (() => {
        const isDisconnected =
          tabMenuTarget.status === 'disconnected' || tabMenuTarget.status === 'error';
        return (
          <div
            onClick={() => setTabMenuTarget(null)}
            className="fixed inset-0 z-50 flex flex-col justify-end bg-black/60 backdrop-blur-sm"
          >
            <div
              onClick={(e) => e.stopPropagation()}
              className="rounded-t-3xl border-t border-white/15 bg-[#101622] p-4 pb-[calc(1rem+env(safe-area-inset-bottom))] shadow-2xl"
            >
              <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-white/20" />
              <div className="mb-3 flex items-center justify-between px-2">
                <div className="min-w-0">
                  <div className="truncate text-sm font-semibold text-white">
                    {tabMenuTarget.host.name}
                  </div>
                  <div className="truncate font-mono text-[11px] text-slate-400">
                    {tabMenuTarget.host.username}@{tabMenuTarget.host.host}:{tabMenuTarget.host.port}
                  </div>
                </div>
                <span
                  className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                    isDisconnected
                      ? 'bg-rose-500/15 text-rose-300'
                      : 'bg-emerald-500/15 text-emerald-300'
                  }`}
                >
                  {isDisconnected ? t('common.disconnected') : t('common.connected')}
                </span>
              </div>

              <div className="space-y-1">
                {isDisconnected ? (
                  <button
                    type="button"
                    onClick={() => {
                      const target = tabMenuTarget;
                      setTabMenuTarget(null);
                      onSelectSessionTab(target.tabId);
                      onReconnectTab(target);
                    }}
                    className="jelly-press flex h-11 w-full items-center gap-3 rounded-xl px-3.5 text-sm font-medium text-emerald-400 active:bg-emerald-500/15"
                  >
                    <Play className="h-4 w-4" /> {t('common.connect')}
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        const target = tabMenuTarget;
                        setTabMenuTarget(null);
                        onDisconnectTab(target);
                      }}
                      className="jelly-press flex h-11 w-full items-center gap-3 rounded-xl px-3.5 text-sm font-medium text-rose-400 active:bg-rose-500/15"
                    >
                      <Unplug className="h-4 w-4" /> {t('common.disconnect')}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const target = tabMenuTarget;
                        setTabMenuTarget(null);
                        onSelectSessionTab(target.tabId);
                        onReconnectTab(target);
                      }}
                      className="jelly-press flex h-11 w-full items-center gap-3 rounded-xl px-3.5 text-sm font-medium text-emerald-400 active:bg-emerald-500/15"
                    >
                      <RefreshCw className="h-4 w-4" /> {t('common.reconnect')}
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => {
                    const target = tabMenuTarget;
                    setTabMenuTarget(null);
                    onCloseSessionTab(target.tabId);
                  }}
                  className="jelly-press flex h-11 w-full items-center gap-3 rounded-xl px-3.5 text-sm text-rose-400 active:bg-rose-500/15"
                >
                  <X className="h-4 w-4" /> {t('common.close')}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Quick Commands Bottom Sheet */}
      {commandsOpen && (
        <div
          onClick={() => setCommandsOpen(false)}
          className="fixed inset-0 z-50 flex flex-col justify-end bg-black/60 backdrop-blur-sm"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex h-[58vh] flex-col rounded-t-3xl border-t border-white/15 bg-[#0e1420] pb-[env(safe-area-inset-bottom)]"
          >
            <div className="mx-auto mt-2.5 h-1 w-10 rounded-full bg-white/20" />
            <div className="flex items-center justify-between border-b border-white/10 px-4 py-3 text-sm">
              <span className="font-semibold text-white">常用快捷命令</span>
              <button
                type="button"
                onClick={() => setCommandsOpen(false)}
                className="flex h-9 w-9 items-center justify-center rounded-xl text-slate-400 active:bg-white/10"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="min-h-0 flex-1">
              <SavedCommandsPane
                connected={currentSessionTab?.status === 'connected'}
                onSendCommand={(cmd, autoExec) => {
                  onSendCommand(cmd, autoExec);
                  setCommandsOpen(false);
                }}
              />
            </div>
          </div>
        </div>
      )}

      {/* Mobile Terminal Toolbox Bottom Sheet (MP4 Record / Save Text / 12 Encodings) */}
      {toolsOpen && currentSessionTab && (
        <div
          onClick={() => setToolsOpen(false)}
          className="fixed inset-0 z-50 flex flex-col justify-end bg-black/65 backdrop-blur-sm"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="jelly-modal-enter rounded-t-3xl border-t border-[var(--issh-line)] bg-[var(--issh-workspace)] p-4 pb-[calc(1rem+env(safe-area-inset-bottom))] text-xs text-[var(--issh-text)] shadow-2xl"
          >
            <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-white/20" />
            <div className="mb-3 flex items-center justify-between px-1">
              <span className="text-sm font-semibold">
                {isEn ? 'Terminal Toolbox' : '终端工具箱'}
              </span>
              <button
                type="button"
                onClick={() => setToolsOpen(false)}
                className="flex h-8 w-8 items-center justify-center rounded-xl text-[var(--issh-muted)] active:bg-white/10"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-2">
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => {
                    const tid = currentSessionTab.tabId;
                    const handle = localTermHandlesRef.current.get(tid);
                    if (!handle) return;
                    if (recordingByTab[tid]) {
                      setRecordingByTab((p) => ({ ...p, [tid]: false }));
                      void handle.stopRecording().then((ok) => {
                        if (ok) setHasRecordingByTab((p) => ({ ...p, [tid]: true }));
                      });
                    } else {
                      handle.startRecording();
                      setRecordingByTab((p) => ({ ...p, [tid]: true }));
                      setToolsOpen(false);
                    }
                  }}
                  className={`jelly-press flex h-11 items-center justify-center gap-2 rounded-xl border font-medium ${
                    recordingByTab[currentSessionTab.tabId]
                      ? 'border-rose-500/40 bg-rose-500/15 text-rose-300'
                      : 'border-[var(--issh-line)] bg-[var(--issh-surface)] text-[var(--issh-text)]'
                  }`}
                >
                  {recordingByTab[currentSessionTab.tabId] ? (
                    <>
                      <Square className="h-3.5 w-3.5 fill-current" />
                      {isEn ? 'Stop Recording' : '停止录屏'}
                    </>
                  ) : (
                    <>
                      <CircleDot className="h-4 w-4 text-rose-400" />
                      {isEn ? 'Record MP4' : '录制画面 (MP4)'}
                    </>
                  )}
                </button>

                <button
                  type="button"
                  disabled={
                    !hasRecordingByTab[currentSessionTab.tabId] &&
                    !recordingByTab[currentSessionTab.tabId]
                  }
                  onClick={() => {
                    const tid = currentSessionTab.tabId;
                    const handle = localTermHandlesRef.current.get(tid);
                    if (!handle) return;
                    if (recordingByTab[tid]) {
                      setRecordingByTab((p) => ({ ...p, [tid]: false }));
                      void handle.stopRecording().then((ok) => {
                        if (ok) setHasRecordingByTab((p) => ({ ...p, [tid]: true }));
                        handle.exportRecording();
                      });
                    } else {
                      handle.exportRecording();
                    }
                    setToolsOpen(false);
                  }}
                  className="jelly-press flex h-11 items-center justify-center gap-2 rounded-xl border border-emerald-500/35 bg-emerald-500/15 font-medium text-emerald-300 disabled:opacity-35"
                >
                  <Download className="h-4 w-4" />
                  {isEn ? 'Export .mp4' : '导出录屏 (.mp4)'}
                </button>
              </div>

              <button
                type="button"
                onClick={() => {
                  localTermHandlesRef.current
                    .get(currentSessionTab.tabId)
                    ?.saveOutputAsText();
                  setToolsOpen(false);
                }}
                className="jelly-press flex h-11 w-full items-center justify-center gap-2 rounded-xl border border-[var(--issh-line)] bg-[var(--issh-surface)] font-medium text-[var(--issh-text)]"
              >
                <FileText className="h-4 w-4 text-sky-400" />
                {isEn ? 'Save Terminal Output (.txt)' : '将终端输出保存为文本 (.txt)'}
              </button>

              <div className="pt-2">
                <div className="mb-2 px-1 text-[11px] font-medium text-[var(--issh-muted)]">
                  {isEn ? 'Terminal Character Encoding' : '终端字符编码'}
                </div>
                <div className="grid grid-cols-3 gap-1.5">
                  {(
                    [
                      'utf-8',
                      'gb18030',
                      'gbk',
                      'gb2312',
                      'big5',
                      'shift_jis',
                      'euc-jp',
                      'euc-kr',
                      'iso-8859-1',
                      'iso-8859-15',
                      'windows-1252',
                      'koi8-r',
                    ] as TerminalEncoding[]
                  ).map((enc) => {
                    const active =
                      (encodingByTab[currentSessionTab.tabId] ?? 'utf-8') === enc;
                    return (
                      <button
                        key={enc}
                        type="button"
                        onClick={() => {
                          localTermHandlesRef.current
                            .get(currentSessionTab.tabId)
                            ?.setEncoding(enc);
                          setEncodingByTab((p) => ({
                            ...p,
                            [currentSessionTab.tabId]: enc,
                          }));
                          setToolsOpen(false);
                        }}
                        className={`jelly-press rounded-lg border py-2 font-mono text-[11px] uppercase ${
                          active
                            ? 'border-emerald-500/60 bg-emerald-500/18 font-semibold text-emerald-300'
                            : 'border-[var(--issh-line)] bg-[var(--issh-surface)] text-[var(--issh-muted)]'
                        }`}
                      >
                        {enc}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Mobile & Tablet Toolbox Bottom Sheet (Monitor, Keychain, Jump Routes, Port Forward, Known Hosts, Snippets + Quick Controls) */}
      {toolboxOpen && (
        <div
          onClick={() => setToolboxOpen(false)}
          className="fixed inset-0 z-50 flex flex-col justify-end bg-black/60 backdrop-blur-sm sm:items-center sm:justify-center sm:p-6"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="jelly-modal-enter w-full rounded-t-3xl border-t border-white/15 bg-[#101622] p-4 pb-[calc(1.25rem+env(safe-area-inset-bottom))] shadow-2xl sm:max-w-lg sm:rounded-3xl sm:border sm:pb-5"
          >
            <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-white/20 sm:hidden" />
            <div className="mb-3 flex items-center justify-between px-1">
              <span className="text-sm font-semibold text-white">
                {isEn ? 'Toolbox' : '工具箱'}
              </span>
              <button
                type="button"
                onClick={() => setToolboxOpen(false)}
                className="rounded-lg p-1.5 text-slate-400 active:bg-white/10"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Phone Quick Controls Row: Account Avatar, Theme Toggle (Sun/Moon), Download (Web), Settings */}
            {!isTablet && (
              <div className="mb-3.5 flex items-center justify-between gap-2 rounded-2xl border border-white/10 bg-white/[0.04] px-3 py-2.5">
                <button
                  type="button"
                  onClick={() => {
                    setToolboxOpen(false);
                    if (cloudUser) onOpenSettings('sync');
                    else onOpenAuth();
                  }}
                  className="jelly-press flex min-w-0 flex-1 items-center gap-2.5 text-left"
                >
                  <div className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-white/15 bg-white/5">
                    {cloudUser?.avatarUrl ? (
                      <img
                        src={resolveAvatarUrl(cloudUser.avatarUrl)}
                        alt=""
                        className="h-9 w-9 rounded-full object-cover"
                      />
                    ) : cloudUser ? (
                      <span className="text-xs font-bold text-sky-300">
                        {(cloudUser.nickname || cloudUser.email)[0]?.toUpperCase()}
                      </span>
                    ) : (
                      <User className="h-4 w-4 text-slate-300" />
                    )}
                    {cloudUser?.vipActive && (
                      <span className="absolute -bottom-0.5 -right-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-amber-500 text-[#0b0f17] shadow">
                        <Crown className="h-2.5 w-2.5" />
                      </span>
                    )}
                  </div>
                  <div className="min-w-0">
                    <div className="truncate text-xs font-semibold text-white">
                      {cloudUser
                        ? cloudUser.nickname || cloudUser.email
                        : isEn
                          ? 'Sign in / Cloud Sync'
                          : '登录 / 云端同步'}
                    </div>
                    <div className="truncate text-[10.5px] text-slate-400">
                      {cloudUser
                        ? cloudUser.vipActive
                          ? isEn
                            ? 'VIP Cloud Sync Active'
                            : 'VIP 云同步已开启'
                          : isEn
                            ? 'Account & Sync'
                            : '账号与同步设置'
                        : isEn
                          ? 'Sync hosts & keys across devices'
                          : '多端加密同步主机与密钥'}
                    </div>
                  </div>
                </button>

                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={onToggleUiMode}
                    className="jelly-press flex h-9 w-9 items-center justify-center rounded-xl border border-white/10 bg-white/5 text-slate-300"
                    aria-label={t('app.themeToggle')}
                    title={t('app.themeToggle')}
                  >
                    {uiMode === 'light' ? (
                      <Sun className="h-4 w-4 text-amber-400" />
                    ) : (
                      <Moon className="h-4 w-4 text-indigo-400" />
                    )}
                  </button>
                  {onOpenDownload && (
                    <button
                      type="button"
                      onClick={() => {
                        setToolboxOpen(false);
                        onOpenDownload();
                      }}
                      className="jelly-press flex h-9 w-9 items-center justify-center rounded-xl border border-white/10 bg-white/5 text-slate-300"
                      aria-label={isEn ? 'Download App' : '下载客户端'}
                      title={isEn ? 'Download App' : '下载客户端'}
                    >
                      <Download className="h-4 w-4" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setToolboxOpen(false);
                      onOpenSettings(updateInfo?.hasUpdate ? 'about' : 'general');
                    }}
                    className="jelly-press relative flex h-9 w-9 items-center justify-center rounded-xl border border-white/10 bg-white/5 text-slate-300"
                    aria-label={t('app.settings')}
                    title={t('app.settings')}
                  >
                    <Settings className="h-4 w-4" />
                    {updateInfo?.hasUpdate && (
                      <span className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-rose-500" />
                    )}
                  </button>
                </div>
              </div>
            )}

            <div className="grid grid-cols-2 gap-2.5">
              {toolboxItems.map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      onChangeTab(item.id);
                      setToolboxOpen(false);
                    }}
                    className={`jelly-press flex items-start gap-2.5 rounded-2xl border p-3 text-left transition ${
                      active
                        ? 'border-emerald-500/45 bg-emerald-500/18 text-emerald-200'
                        : 'border-white/10 bg-white/[0.04] text-slate-200 active:bg-white/10'
                    }`}
                  >
                    <div
                      className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl ${
                        active
                          ? 'bg-emerald-500/25 text-emerald-300'
                          : 'bg-white/8 text-slate-300'
                      }`}
                    >
                      <Icon className="h-4 w-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="truncate text-xs font-semibold">
                        {isEn ? item.enLabel : item.zhLabel}
                      </div>
                      {(item.zhDesc || item.enDesc) && (
                        <div className="mt-0.5 line-clamp-2 text-[10.5px] text-slate-400">
                          {isEn ? item.enDesc : item.zhDesc}
                        </div>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
