import { useEffect, useMemo, useState } from 'react';
import {
  ArrowUpDown,
  Check,
  Copy,
  Download,
  Edit2,
  Eye,
  EyeOff,
  FolderOpen,
  KeyRound,
  LayoutGrid,
  List,
  Lock,
  Play,
  Plus,
  Power,
  Radio,
  Search,
  Server,
  Tag,
  Trash2,
  Upload,
} from 'lucide-react';
import type { HostConfig } from '@issh/core';
import { useDialog } from './DialogProvider';
import { HostBadgeIcon } from './HostBadges';
import {
  getStreamHostInfo,
  listenStreamHostStatus,
  readStreamHostPrefs,
  startStreamHost,
  stopStreamHost,
  streamPresenceHub,
  triggerStreamWOL,
  writeStreamHostPrefs,
  type StreamHostInfo,
} from '../transport/streamClient';

const VIEW_MODE_KEY = 'issh.hosts_view_mode.v1';
const MASK_IP_KEY = 'issh.hosts_mask_ip.v1';

export function parseQuickSshTarget(input: string): HostConfig | null {
  const raw = input.trim();
  if (!raw) return null;
  let rest = raw.replace(/^ssh\s+/i, '').trim();
  let port = 22;
  const portFlag = rest.match(/(?:^|\s)-p\s+(\d+)(?:\s|$)/);
  if (portFlag) {
    port = Math.max(1, Math.min(65535, Number(portFlag[1]) || 22));
    rest = rest.replace(portFlag[0], ' ').trim();
  }
  const m = rest.match(/^([^\s@]+)@([^\s:]+)(?::(\d+))?$/);
  if (!m) return null;
  const username = m[1];
  const host = m[2];
  if (m[3]) {
    port = Math.max(1, Math.min(65535, Number(m[3]) || 22));
  }
  const now = Date.now();
  return {
    id: `quick-${now}`,
    name: `${username}@${host}`,
    protocol: 'ssh',
    host,
    port,
    username,
    auth: { type: 'auto' },
    createdAt: now,
    updatedAt: now,
  };
}

function maskHostAddr(host: string, masked: boolean): string {
  if (!masked) return host;
  return '•••.•••.•••.•••';
}

interface HostsManagerPaneProps {
  hosts: HostConfig[];
  onConnect: (host: HostConfig) => void;
  onNewHost: () => void;
  onImportHosts?: () => void;
  onEditHost: (host: HostConfig) => void;
  onDuplicateHost: (host: HostConfig) => void;
  onDeleteHost: (id: string) => void;
}

export function HostsManagerPane({
  hosts,
  onConnect,
  onNewHost,
  onImportHosts,
  onEditHost,
  onDuplicateHost,
  onDeleteHost,
}: HostsManagerPaneProps) {
  const { confirm } = useDialog();
  const [query, setQuery] = useState('');
  const [selectedGroup, setSelectedGroup] = useState<string>('__ALL__');
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'grid' | 'list'>(() => {
    try {
      return localStorage.getItem(VIEW_MODE_KEY) === 'list' ? 'list' : 'grid';
    } catch {
      return 'grid';
    }
  });
  const [maskIp, setMaskIp] = useState<boolean>(() => {
    try {
      return localStorage.getItem(MASK_IP_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [streamPresence, setStreamPresence] = useState<Record<string, boolean>>({});
  const [hostInfo, setHostInfo] = useState<StreamHostInfo | null>(null);
  const [hostBusy, setHostBusy] = useState(false);
  const [hostError, setHostError] = useState<string | null>(null);
  const [copiedDeviceId, setCopiedDeviceId] = useState(false);
  const [wolMessage, setWolMessage] = useState<string | null>(null);

  const handleWakeHost = async (h: HostConfig) => {
    const devId = h.stream?.deviceId || h.host;
    if (!devId) return;
    setWolMessage(`正在向「${h.name}」发送 WOL 唤醒魔术包...`);
    try {
      const res = await triggerStreamWOL(devId);
      const via = [
        res.localSent ? '本机局域网' : '',
        res.relayedTo > 0 ? `${res.relayedTo} 台在线辅助主机` : '',
      ]
        .filter(Boolean)
        .join(' + ');
      setWolMessage(
        `已向 ${h.name} (${res.macAddress}) 发送唤醒包${via ? `（经由 ${via}）` : ''}，请等待设备开机上线`,
      );
      setTimeout(() => setWolMessage(null), 5000);
    } catch (err) {
      setWolMessage(`唤醒失败：${err instanceof Error ? err.message : String(err)}`);
      setTimeout(() => setWolMessage(null), 5000);
    }
  };

  // Subscribe to real-time online/offline status for saved stream hosts
  useEffect(() => {
    const streamIds = hosts
      .filter((h) => h.protocol === 'stream')
      .map((h) => h.stream?.deviceId || h.host)
      .filter(Boolean);
    if (streamIds.length > 0) {
      streamPresenceHub.watchDevices(streamIds);
    }
    return streamPresenceHub.subscribe((_devs, map) => {
      setStreamPresence(map);
    });
  }, [hosts]);

  // Query Windows controlled stream host status (safe no-op on Android/Web/macOS)
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    void getStreamHostInfo()
      .then((info) => {
        if (info.supported) setHostInfo(info);
      })
      .catch(() => {});
    void listenStreamHostStatus((info) => {
      if (info.supported) setHostInfo(info);
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, []);

  const handleToggleStreamHost = async () => {
    if (!hostInfo?.supported || hostBusy) return;
    setHostBusy(true);
    setHostError(null);
    try {
      const prefs = readStreamHostPrefs();
      if (hostInfo.running) {
        const next = await stopStreamHost();
        setHostInfo(next);
        writeStreamHostPrefs({ ...prefs, enabled: false });
      } else {
        const next = await startStreamHost({ name: prefs.name, accessCode: prefs.accessCode });
        setHostInfo(next);
        writeStreamHostPrefs({ ...prefs, enabled: true });
      }
    } catch (err) {
      setHostError(err instanceof Error ? err.message : String(err));
    } finally {
      setHostBusy(false);
    }
  };
  const [sortBy, setSortBy] = useState<'default' | 'name' | 'group'>('default');

  const quickTarget = useMemo(() => parseQuickSshTarget(query), [query]);

  const toggleViewMode = (mode: 'grid' | 'list') => {
    setViewMode(mode);
    try {
      localStorage.setItem(VIEW_MODE_KEY, mode);
    } catch {
      // ignore
    }
  };

  const toggleMaskIp = () => {
    setMaskIp((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(MASK_IP_KEY, next ? '1' : '0');
      } catch {
        // ignore
      }
      return next;
    });
  };

  const cycleSort = () => {
    setSortBy((prev) =>
      prev === 'default' ? 'name' : prev === 'name' ? 'group' : 'default'
    );
  };

  const handleExportHosts = () => {
    const safeHosts = hosts.map((h) => ({
      ...h,
      auth:
        h.auth.type === 'password'
          ? { type: 'password', password: '' }
          : h.auth.type === 'privateKey'
            ? { type: 'privateKey', privateKey: '', passphrase: '' }
            : h.auth,
    }));
    const blob = new Blob([JSON.stringify(safeHosts, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `issh-hosts-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const groups = useMemo(() => {
    const map = new Map<string, number>();
    for (const h of hosts) {
      const g = h.group?.trim() || '未分组';
      map.set(g, (map.get(g) ?? 0) + 1);
    }
    return Array.from(map.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [hosts]);

  const allTags = useMemo(() => {
    const map = new Map<string, number>();
    for (const h of hosts) {
      for (const t of h.tags ?? []) {
        const clean = t.trim();
        if (clean) map.set(clean, (map.get(clean) ?? 0) + 1);
      }
    }
    return Array.from(map.entries()).sort((a, b) => b[1] - a[1]);
  }, [hosts]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = hosts.filter((h) => {
      const g = h.group?.trim() || '未分组';
      if (selectedGroup !== '__ALL__' && g !== selectedGroup) return false;
      if (selectedTag && !(h.tags ?? []).includes(selectedTag)) return false;
      if (!q) return true;
      return (
        h.name.toLowerCase().includes(q) ||
        h.host.toLowerCase().includes(q) ||
        h.username.toLowerCase().includes(q) ||
        g.toLowerCase().includes(q) ||
        (h.tags ?? []).some((t) => t.toLowerCase().includes(q))
      );
    });
    if (sortBy === 'name') {
      return [...list].sort((a, b) => a.name.localeCompare(b.name));
    }
    if (sortBy === 'group') {
      return [...list].sort((a, b) =>
        (a.group?.trim() || '未分组').localeCompare(b.group?.trim() || '未分组')
      );
    }
    return list;
  }, [hosts, query, selectedGroup, selectedTag, sortBy]);

  return (
    <div className="flex h-full flex-col bg-[#090d14] p-4 text-xs text-slate-200">
      {/* Top Toolbar: Search / Quick Connect + Import / Export + New Host */}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex min-w-[220px] max-w-lg flex-1 items-center gap-2">
          <div className="relative flex-1">
            <Search className="absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && quickTarget) {
                  e.preventDefault();
                  onConnect(quickTarget);
                }
              }}
              placeholder="搜索主机或 ssh user@host"
              className="w-full rounded-lg border border-white/10 bg-white/5 py-1.5 pl-9 pr-3 text-xs text-slate-200 outline-none focus:border-emerald-500/60"
            />
          </div>
          {quickTarget && (
            <button
              type="button"
              onClick={() => onConnect(quickTarget)}
              className="jelly-press flex shrink-0 items-center gap-1 rounded-lg bg-emerald-500/20 px-3 py-1.5 font-medium text-emerald-300 ring-1 ring-emerald-500/40 transition hover:bg-emerald-500 hover:text-white"
            >
              <Play className="h-3 w-3" />
              <span>连接</span>
            </button>
          )}
        </div>

        <div className="flex items-center gap-2">
          {onImportHosts && (
            <button
              type="button"
              onClick={onImportHosts}
              className="jelly-press flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1.5 font-medium text-slate-200 transition hover:bg-white/10"
              title="导入主机"
            >
              <Upload className="h-3.5 w-3.5 text-emerald-400" />
              <span>导入</span>
            </button>
          )}
          {hosts.length > 0 && (
            <button
              type="button"
              onClick={handleExportHosts}
              className="jelly-press flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1.5 font-medium text-slate-200 transition hover:bg-white/10"
              title="导出主机 JSON"
            >
              <Download className="h-3.5 w-3.5 text-sky-400" />
              <span>导出</span>
            </button>
          )}
          <button
            type="button"
            onClick={onNewHost}
            className="jelly-press flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-1.5 font-medium text-white transition hover:bg-emerald-400"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>新建主机</span>
          </button>
        </div>
      </div>

      {/* Horizontal Groups & Tags Filter Bar + View Controls */}
      <div className="mb-4 flex flex-col gap-2 border-b border-white/10 pb-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto pb-0.5">
            <span className="mr-1 flex shrink-0 items-center gap-1 text-[11px] font-medium text-slate-400">
              <FolderOpen className="h-3.5 w-3.5 text-amber-400" />
              <span>分组</span>
            </span>
            <button
              type="button"
              onClick={() => setSelectedGroup('__ALL__')}
              className={`jelly-press flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] transition ${
                selectedGroup === '__ALL__'
                  ? 'border-emerald-500/45 bg-emerald-500/18 font-medium text-emerald-300'
                  : 'border-white/10 bg-white/5 text-slate-300 hover:bg-white/10'
              }`}
            >
              <span>全部</span>
              <span className="rounded-full bg-black/25 px-1.5 text-[10px] opacity-80">
                {hosts.length}
              </span>
            </button>
            {groups.map(([g, count]) => (
              <button
                key={g}
                type="button"
                onClick={() => setSelectedGroup(g)}
                className={`jelly-press flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] transition ${
                  selectedGroup === g
                    ? 'border-emerald-500/45 bg-emerald-500/18 font-medium text-emerald-300'
                    : 'border-white/10 bg-white/5 text-slate-300 hover:bg-white/10'
                }`}
              >
                <span className="max-w-[140px] truncate">{g}</span>
                <span className="rounded-full bg-black/25 px-1.5 text-[10px] opacity-80">
                  {count}
                </span>
              </button>
            ))}
          </div>

          {/* Right: View Mode / IP Mask / Sort */}
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => toggleViewMode('list')}
              className={`rounded-md p-1.5 transition ${
                viewMode === 'list'
                  ? 'bg-white/12 text-white'
                  : 'text-slate-400 hover:bg-white/6 hover:text-slate-200'
              }`}
              title="列表视图"
            >
              <List className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => toggleViewMode('grid')}
              className={`rounded-md p-1.5 transition ${
                viewMode === 'grid'
                  ? 'bg-white/12 text-white'
                  : 'text-slate-400 hover:bg-white/6 hover:text-slate-200'
              }`}
              title="卡片视图"
            >
              <LayoutGrid className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={toggleMaskIp}
              className={`rounded-md p-1.5 transition ${
                maskIp
                  ? 'bg-amber-500/20 text-amber-300'
                  : 'text-slate-400 hover:bg-white/6 hover:text-slate-200'
              }`}
              title={maskIp ? '显示 IP' : '隐藏 IP'}
            >
              {maskIp ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
            </button>
            <button
              type="button"
              onClick={cycleSort}
              className={`rounded-md p-1.5 transition ${
                sortBy !== 'default'
                  ? 'bg-emerald-500/20 text-emerald-300'
                  : 'text-slate-400 hover:bg-white/6 hover:text-slate-200'
              }`}
              title={
                sortBy === 'default'
                  ? '排序：默认'
                  : sortBy === 'name'
                    ? '排序：名称'
                    : '排序：分组'
              }
            >
              <ArrowUpDown className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {allTags.length > 0 && (
          <div className="flex items-center gap-1.5 overflow-x-auto">
            <span className="mr-1 flex shrink-0 items-center gap-1 text-[11px] font-medium text-slate-400">
              <Tag className="h-3.5 w-3.5 text-violet-400" />
              <span>标签</span>
            </span>
            {allTags.map(([tag, count]) => {
              const active = selectedTag === tag;
              return (
                <button
                  key={tag}
                  type="button"
                  onClick={() => setSelectedTag(active ? null : tag)}
                  className={`jelly-press shrink-0 rounded-full border px-2.5 py-0.5 text-[11px] transition ${
                    active
                      ? 'border-violet-400/50 bg-violet-500/25 font-medium text-violet-200'
                      : 'border-white/10 bg-white/5 text-slate-300 hover:border-white/20'
                  }`}
                >
                  #{tag} <span className="opacity-60">{count}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Windows Controlled Stream Host Quick Bar */}
      {hostInfo?.supported && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/10 bg-[#0e1420] px-3.5 py-2 text-xs">
          <div className="flex min-w-0 items-center gap-2.5">
            <Radio
              className={`h-4 w-4 shrink-0 ${
                hostInfo.connected
                  ? 'text-emerald-400'
                  : hostInfo.running
                    ? 'animate-pulse text-amber-400'
                    : 'text-slate-500'
              }`}
            />
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="font-medium text-slate-200">本机串流被控端</span>
                <span
                  className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                    hostInfo.connected
                      ? 'bg-emerald-500/15 text-emerald-300'
                      : hostInfo.running
                        ? 'bg-amber-500/15 text-amber-300'
                        : 'bg-white/5 text-slate-400'
                  }`}
                >
                  {hostInfo.connected
                    ? hostInfo.activeSessions > 0
                      ? `在线 · ${hostInfo.activeSessions} 路控制中`
                      : '在线待连'
                    : hostInfo.running
                      ? '连接信令中...'
                      : '未开启'}
                </span>
              </div>
              <div className="mt-0.5 flex items-center gap-2 text-[11px] text-slate-400">
                <span className="font-mono text-slate-300">{hostInfo.deviceId}</span>
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard?.writeText(hostInfo.deviceId);
                    setCopiedDeviceId(true);
                    setTimeout(() => setCopiedDeviceId(false), 1500);
                  }}
                  className="inline-flex items-center gap-0.5 text-sky-400 hover:underline"
                  title="复制设备 ID"
                >
                  {copiedDeviceId ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                  {copiedDeviceId ? '已复制' : '复制 ID'}
                </button>
                {hostInfo.gpuName && (
                  <span className="hidden truncate sm:inline">· {hostInfo.gpuName}</span>
                )}
              </div>
              {(hostError || hostInfo.lastError) && (
                <div className="mt-0.5 text-[11px] text-rose-400">
                  {hostError || hostInfo.lastError}
                </div>
              )}
            </div>
          </div>

          <button
            type="button"
            disabled={hostBusy}
            onClick={() => void handleToggleStreamHost()}
            className={`jelly-press shrink-0 rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
              hostInfo.running
                ? 'border-rose-500/40 bg-rose-500/15 text-rose-300 hover:bg-rose-500/25'
                : 'border-emerald-500/40 bg-emerald-500/20 text-emerald-300 hover:bg-emerald-500 hover:text-slate-950'
            }`}
          >
            {hostBusy ? '处理中...' : hostInfo.running ? '关闭被控' : '允许被串流控制'}
          </button>
        </div>
      )}

      {/* WOL feedback banner */}
      {wolMessage && (
        <div className="mb-2 flex items-center justify-between rounded-lg border border-sky-500/30 bg-sky-500/10 px-3 py-1.5 text-xs text-sky-200">
          <span>{wolMessage}</span>
          <button
            type="button"
            onClick={() => setWolMessage(null)}
            className="ml-2 text-sky-300 hover:text-white"
          >
            ✕
          </button>
        </div>
      )}

      {/* Host List / Cards */}
      {filtered.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-white/10 text-slate-500">
          <Server className="h-8 w-8 opacity-40" />
          <p>{hosts.length === 0 ? '暂无主机' : '无匹配主机'}</p>
        </div>
      ) : viewMode === 'list' ? (
        <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto">
          {filtered.map((h) => (
            <div
              key={h.id}
              onDoubleClick={() => onConnect(h)}
              className="group flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-[#0e1420] px-3.5 py-2.5 transition hover:border-emerald-500/40 hover:bg-[#111827]"
            >
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <HostBadgeIcon host={h} size="sm" />
                <div className="min-w-0 flex-1 sm:w-44 sm:flex-none">
                  <div className="truncate font-semibold text-white">{h.name}</div>
                  <div className="truncate text-[11px] text-slate-400">{h.username}</div>
                </div>
                <div className="hidden min-w-0 flex-1 truncate font-mono text-[11.5px] text-slate-300 md:block">
                  {h.protocol === 'stream' ? (
                    <span className="inline-flex items-center gap-1.5">
                      <span
                        className={`h-2 w-2 rounded-full ${
                          streamPresence[h.stream?.deviceId || h.host]
                            ? 'bg-emerald-400'
                            : 'bg-slate-500'
                        }`}
                      />
                      <span
                        className={
                          streamPresence[h.stream?.deviceId || h.host]
                            ? 'text-emerald-300'
                            : 'text-slate-500'
                        }
                      >
                        {streamPresence[h.stream?.deviceId || h.host] ? '在线' : '离线'}
                      </span>
                      <span className="text-slate-400">· {h.stream?.deviceId || h.host}</span>
                    </span>
                  ) : (
                    <>
                      {maskHostAddr(h.host, maskIp)}
                      {h.port !== 22 ? `:${h.port}` : ''}
                    </>
                  )}
                </div>
                <span
                  className={`hidden shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold sm:inline-block ${
                    h.protocol === 'rdp'
                      ? 'bg-indigo-500/20 text-indigo-300'
                      : h.protocol === 'stream'
                        ? 'bg-emerald-500/20 text-emerald-300'
                        : h.protocol === 'telnet'
                          ? 'bg-amber-500/15 text-amber-300'
                          : h.protocol === 'serial'
                            ? 'bg-cyan-500/15 text-cyan-300'
                            : 'bg-sky-500/15 text-sky-300'
                  }`}
                >
                  {h.protocol === 'stream' ? '串流' : (h.protocol ?? 'ssh').toUpperCase()}
                </span>
                <span className="hidden shrink-0 rounded bg-white/5 px-1.5 py-0.5 text-[10px] text-slate-400 lg:inline-block">
                  {h.group?.trim() || '未分组'}
                </span>
              </div>

              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  onClick={() => onEditHost(h)}
                  className="rounded p-1 text-slate-400 hover:bg-white/10 hover:text-white"
                  title="编辑"
                >
                  <Edit2 className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => onDuplicateHost(h)}
                  className="rounded p-1 text-slate-400 hover:bg-white/10 hover:text-white"
                  title="复制"
                >
                  <Copy className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    void confirm({
                      title: '删除主机',
                      message: `确定删除主机「${h.name}」吗？`,
                      confirmText: '删除',
                      danger: true,
                    }).then((ok) => {
                      if (ok) onDeleteHost(h.id);
                    });
                  }}
                  className="rounded p-1 text-slate-400 hover:bg-white/10 hover:text-rose-400"
                  title="删除"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
                {h.protocol === 'stream' && !streamPresence[h.stream?.deviceId || h.host] ? (
                  <button
                    type="button"
                    onClick={() => void handleWakeHost(h)}
                    className="jelly-press ml-1 flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-amber-500/40 bg-amber-500/15 px-2.5 py-1 text-[11px] font-medium text-amber-300 transition hover:bg-amber-500 hover:text-slate-950"
                    title="通过 Wake-on-LAN 远程唤醒开机"
                  >
                    <Power className="h-3 w-3 shrink-0" />
                    唤醒
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => onConnect(h)}
                    className="jelly-press ml-1 flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-emerald-500/40 bg-emerald-500/20 px-2.5 py-1 text-[11px] font-medium text-emerald-300 transition hover:bg-emerald-500 hover:text-white"
                  >
                    <Play className="h-3 w-3 shrink-0" />
                    连接
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(270px,1fr))] content-start gap-3 overflow-y-auto">
          {filtered.map((h) => (
            <div
              key={h.id}
              onDoubleClick={() => onConnect(h)}
              className="group flex flex-col justify-between rounded-xl border border-white/10 bg-[#0e1420] p-3.5 transition hover:border-sky-500/40 hover:bg-[#111827]"
            >
              <div>
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <HostBadgeIcon host={h} size="md" />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-semibold text-white">
                          {h.name}
                        </span>
                        {h.protocol === 'rdp' && (
                          <span className="shrink-0 rounded bg-indigo-500/20 px-1.5 py-0.5 font-mono text-[9.5px] font-semibold text-indigo-300">
                            RDP
                          </span>
                        )}
                        {h.protocol === 'stream' && (
                          <>
                            <span className="shrink-0 rounded bg-emerald-500/20 px-1.5 py-0.5 text-[9.5px] font-semibold text-emerald-300">
                              串流
                            </span>
                            <span
                              className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[9.5px] font-medium ${
                                streamPresence[h.stream?.deviceId || h.host]
                                  ? 'bg-emerald-500/15 text-emerald-300'
                                  : 'bg-white/5 text-slate-400'
                              }`}
                            >
                              <span
                                className={`h-1.5 w-1.5 rounded-full ${
                                  streamPresence[h.stream?.deviceId || h.host]
                                    ? 'bg-emerald-400'
                                    : 'bg-slate-500'
                                }`}
                              />
                              {streamPresence[h.stream?.deviceId || h.host] ? '在线' : '离线'}
                            </span>
                          </>
                        )}
                        {h.protocol === 'telnet' && (
                          <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[9.5px] font-semibold text-amber-300">
                            TELNET
                          </span>
                        )}
                        {h.protocol === 'serial' && (
                          <span className="shrink-0 rounded bg-cyan-500/15 px-1.5 py-0.5 font-mono text-[9.5px] font-semibold text-cyan-300">
                            SERIAL
                          </span>
                        )}
                      </div>
                      <div className="truncate font-mono text-[11px] text-slate-400">
                        {h.protocol === 'stream'
                          ? `${h.stream?.deviceId || h.host} · ${h.stream?.targetFps ?? 60}Hz`
                          : `${h.username}@${maskHostAddr(h.host, maskIp)}:${h.port}`}
                      </div>
                    </div>
                  </div>

                  <span className="shrink-0 rounded bg-white/5 px-1.5 py-0.5 text-[10px] text-slate-400">
                    {h.group?.trim() || '未分组'}
                  </span>
                </div>

                {/* Tags */}
                {(h.tags?.length ?? 0) > 0 && (
                  <div className="mt-2.5 flex flex-wrap gap-1">
                    {h.tags!.map((tag) => (
                      <span
                        key={tag}
                        className="rounded bg-violet-500/15 px-1.5 py-0.5 text-[10px] text-violet-300"
                      >
                        #{tag}
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {/* Actions */}
              <div className="mt-3 flex items-center justify-between gap-2 border-t border-white/5 pt-2.5">
                <span className="flex shrink-0 items-center gap-1 whitespace-nowrap text-[10px] text-slate-500">
                  {h.auth.type === 'password' ? (
                    <>
                      <Lock className="h-3 w-3 shrink-0" /> 密码
                    </>
                  ) : h.auth.type === 'managedKey' ? (
                    <>
                      <KeyRound className="h-3 w-3 shrink-0" /> 受管密钥
                    </>
                  ) : (
                    <>
                      <KeyRound className="h-3 w-3 shrink-0" /> 私钥
                    </>
                  )}
                </span>

                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={() => onEditHost(h)}
                    className="rounded p-1 text-slate-400 hover:bg-white/10 hover:text-white"
                    title="编辑"
                  >
                    <Edit2 className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onDuplicateHost(h)}
                    className="rounded p-1 text-slate-400 hover:bg-white/10 hover:text-white"
                    title="复制配置"
                  >
                    <Copy className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      void confirm({
                        title: '删除主机',
                        message: `确定删除主机「${h.name}」吗？`,
                        confirmText: '删除',
                        danger: true,
                      }).then((ok) => {
                        if (ok) onDeleteHost(h.id);
                      });
                    }}
                    className="rounded p-1 text-slate-400 hover:bg-white/10 hover:text-rose-400"
                    title="删除"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                  {h.protocol === 'stream' && !streamPresence[h.stream?.deviceId || h.host] ? (
                    <button
                      type="button"
                      onClick={() => void handleWakeHost(h)}
                      className="jelly-press ml-1 flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-amber-500/40 bg-amber-500/15 px-2.5 py-1 text-[11px] font-medium text-amber-300 transition hover:bg-amber-500 hover:text-slate-950"
                      title="通过 Wake-on-LAN 远程唤醒开机"
                    >
                      <Power className="h-3 w-3 shrink-0" />
                      唤醒
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onConnect(h)}
                      className="jelly-press ml-1 flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-emerald-500/40 bg-emerald-500/20 px-2.5 py-1 text-[11px] font-medium text-emerald-300 transition hover:bg-emerald-500 hover:text-white"
                    >
                      <Play className="h-3 w-3 shrink-0" />
                      连接
                    </button>
                  )}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
