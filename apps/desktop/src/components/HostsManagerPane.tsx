import { useMemo, useState } from 'react';
import {
  ArrowUpDown,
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
  Search,
  Server,
  Tag,
  Trash2,
  Upload,
} from 'lucide-react';
import type { HostConfig } from '@issh/core';
import { useDialog } from './DialogProvider';
import { HostBadgeIcon } from './HostBadges';
import { useI18n } from '../i18n';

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
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const ungroupedLabel = isEn ? 'Ungrouped' : '未分组';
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
      const g = h.group?.trim() || '__UNGROUPED__';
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
      const g = h.group?.trim() || '__UNGROUPED__';
      if (selectedGroup !== '__ALL__' && g !== selectedGroup) return false;
      if (selectedTag && !(h.tags ?? []).includes(selectedTag)) return false;
      if (!q) return true;
      const gLabel = g === '__UNGROUPED__' ? ungroupedLabel : g;
      return (
        h.name.toLowerCase().includes(q) ||
        h.host.toLowerCase().includes(q) ||
        h.username.toLowerCase().includes(q) ||
        gLabel.toLowerCase().includes(q) ||
        (h.tags ?? []).some((t) => t.toLowerCase().includes(q))
      );
    });
    if (sortBy === 'name') {
      return [...list].sort((a, b) => a.name.localeCompare(b.name));
    }
    if (sortBy === 'group') {
      return [...list].sort((a, b) =>
        (a.group?.trim() || ungroupedLabel).localeCompare(b.group?.trim() || ungroupedLabel)
      );
    }
    return list;
  }, [hosts, query, selectedGroup, selectedTag, sortBy, ungroupedLabel]);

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
              placeholder={isEn ? 'Search hosts or ssh user@host' : '搜索主机或 ssh user@host'}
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
              <span>{isEn ? 'Connect' : '连接'}</span>
            </button>
          )}
        </div>

        <div className="flex items-center gap-2">
          {onImportHosts && (
            <button
              type="button"
              onClick={onImportHosts}
              className="jelly-press flex items-center gap-1.5 rounded-xl border border-[var(--issh-line)] bg-[var(--issh-surface)] px-3 py-1.5 font-medium text-slate-200 transition hover:bg-[var(--issh-surface-soft)]"
              title={isEn ? 'Import Hosts' : '导入主机'}
            >
              <Upload className="h-3.5 w-3.5 text-[#7B87F5]" />
              <span>{isEn ? 'Import' : '导入'}</span>
            </button>
          )}
          {hosts.length > 0 && (
            <button
              type="button"
              onClick={handleExportHosts}
              className="jelly-press flex items-center gap-1.5 rounded-xl border border-[var(--issh-line)] bg-[var(--issh-surface)] px-3 py-1.5 font-medium text-slate-200 transition hover:bg-[var(--issh-surface-soft)]"
              title={isEn ? 'Export Hosts JSON' : '导出主机 JSON'}
            >
              <Download className="h-3.5 w-3.5 text-[#7B87F5]" />
              <span>{isEn ? 'Export' : '导出'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={onNewHost}
            className="jelly-press flex items-center gap-1.5 rounded-xl bg-[#5B6AF0] px-4 py-1.5 font-semibold text-white shadow-md shadow-[#5B6AF0]/25 transition hover:bg-[#4756D9]"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{isEn ? 'New Host' : '新建主机'}</span>
          </button>
        </div>
      </div>

      {/* Horizontal Groups & Tags Filter Bar + View Controls */}
      <div className="mb-4 flex flex-col gap-2 border-b border-[var(--issh-line)] pb-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto pb-0.5">
            <span className="mr-1 flex shrink-0 items-center gap-1 text-[11px] font-medium text-slate-400">
              <FolderOpen className="h-3.5 w-3.5 text-[#7B87F5]" />
              <span>{isEn ? 'Groups' : '分组'}</span>
            </span>
            <button
              type="button"
              onClick={() => setSelectedGroup('__ALL__')}
              className={`jelly-press flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1 text-[11px] transition ${
                selectedGroup === '__ALL__'
                  ? 'border-[#7B87F5]/45 bg-[#5B6AF0]/18 font-semibold text-[#7B87F5]'
                  : 'border-[var(--issh-line)] bg-[var(--issh-surface)] text-slate-300 hover:bg-[var(--issh-surface-soft)]'
              }`}
            >
              <span>{isEn ? 'All' : '全部'}</span>
              <span className="rounded-full bg-black/20 px-1.5 text-[10px] opacity-80">
                {hosts.length}
              </span>
            </button>
            {groups.map(([g, count]) => (
              <button
                key={g}
                type="button"
                onClick={() => setSelectedGroup(g)}
                className={`jelly-press flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1 text-[11px] transition ${
                  selectedGroup === g
                    ? 'border-[#7B87F5]/45 bg-[#5B6AF0]/18 font-semibold text-[#7B87F5]'
                    : 'border-[var(--issh-line)] bg-[var(--issh-surface)] text-slate-300 hover:bg-[var(--issh-surface-soft)]'
                }`}
              >
                <span className="max-w-[140px] truncate">
                  {g === '__UNGROUPED__' ? ungroupedLabel : g}
                </span>
                <span className="rounded-full bg-black/20 px-1.5 text-[10px] opacity-80">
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
              title={isEn ? 'List View' : '列表视图'}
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
              title={isEn ? 'Card View' : '卡片视图'}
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
              title={maskIp ? (isEn ? 'Show IP' : '显示 IP') : isEn ? 'Hide IP' : '隐藏 IP'}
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
                  ? isEn
                    ? 'Sort: Default'
                    : '排序：默认'
                  : sortBy === 'name'
                    ? isEn
                      ? 'Sort: Name'
                      : '排序：名称'
                    : isEn
                      ? 'Sort: Group'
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
              <span>{isEn ? 'Tags' : '标签'}</span>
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

      {/* Host List / Cards */}
      {filtered.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-white/10 text-slate-500">
          <Server className="h-8 w-8 opacity-40" />
          <p>
            {hosts.length === 0
              ? isEn
                ? 'No hosts yet'
                : '暂无主机'
              : isEn
                ? 'No matching hosts'
                : '无匹配主机'}
          </p>
        </div>
      ) : viewMode === 'list' ? (
        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto pr-0.5">
          {filtered.map((h) => (
            <div
              key={h.id}
              onDoubleClick={() => onConnect(h)}
              className="issh-card-surface group flex items-center justify-between gap-3 rounded-2xl px-4 py-3 transition hover:border-[#7B87F5]/45"
            >
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <HostBadgeIcon host={h} size="sm" />
                <div className="min-w-0 flex-1 sm:w-44 sm:flex-none">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate font-semibold text-white">{h.name}</span>
                  </div>
                  <div className="truncate text-[11px] text-slate-400">{h.username}</div>
                </div>
                <div className="hidden min-w-0 flex-1 truncate font-mono text-[11.5px] text-slate-300 md:block">
                  {maskHostAddr(h.host, maskIp)}
                  {h.port !== 22 ? `:${h.port}` : ''}
                </div>
                <span
                  className={`hidden shrink-0 rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold sm:inline-block ${
                    h.protocol === 'rdp'
                      ? 'bg-[#5B6AF0]/20 text-[#7B87F5]'
                      : h.protocol === 'telnet'
                        ? 'bg-amber-500/15 text-amber-300'
                        : h.protocol === 'serial'
                          ? 'bg-cyan-500/15 text-cyan-300'
                          : 'bg-[#5B6AF0]/15 text-[#7B87F5]'
                  }`}
                >
                  {(h.protocol ?? 'ssh').toUpperCase()}
                </span>
                <span className="hidden shrink-0 rounded-full bg-white/5 px-2 py-0.5 text-[10px] text-slate-400 lg:inline-block">
                  {h.group?.trim() || ungroupedLabel}
                </span>
              </div>

              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  onClick={() => onEditHost(h)}
                  className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white"
                  title={isEn ? 'Edit' : '编辑'}
                >
                  <Edit2 className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => onDuplicateHost(h)}
                  className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white"
                  title={isEn ? 'Duplicate' : '复制'}
                >
                  <Copy className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    void confirm({
                      title: isEn ? 'Delete Host' : '删除主机',
                      message: isEn
                        ? `Are you sure you want to delete "${h.name}"?`
                        : `确定删除主机「${h.name}」吗？`,
                      confirmText: isEn ? 'Delete' : '删除',
                      danger: true,
                    }).then((ok) => {
                      if (ok) onDeleteHost(h.id);
                    });
                  }}
                  className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-rose-400"
                  title={isEn ? 'Delete' : '删除'}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => onConnect(h)}
                  className="jelly-press ml-1 flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl border border-[#7B87F5]/40 bg-[#5B6AF0]/18 px-3 py-1.5 text-[11px] font-semibold text-[#7B87F5] transition hover:bg-[#5B6AF0] hover:text-white"
                >
                  <Play className="h-3 w-3 shrink-0" />
                  {isEn ? 'Connect' : '连接'}
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(275px,1fr))] content-start gap-3.5 overflow-y-auto pr-0.5 pb-4">
          {filtered.map((h) => (
            <div
              key={h.id}
              onDoubleClick={() => onConnect(h)}
              className="issh-card-surface group flex flex-col justify-between rounded-[20px] p-4 transition duration-200 hover:-translate-y-0.5 hover:border-[#7B87F5]/45"
            >
              <div>
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-3">
                    <HostBadgeIcon host={h} size="md" />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[14px] font-bold tracking-tight text-white">
                          {h.name}
                        </span>
                        {h.protocol === 'rdp' && (
                          <span className="shrink-0 rounded-full bg-[#5B6AF0]/20 px-2 py-0.5 font-mono text-[9.5px] font-semibold text-[#7B87F5]">
                            RDP
                          </span>
                        )}
                        {h.protocol === 'telnet' && (
                          <span className="shrink-0 rounded-full bg-amber-500/15 px-2 py-0.5 font-mono text-[9.5px] font-semibold text-amber-300">
                            TELNET
                          </span>
                        )}
                        {h.protocol === 'serial' && (
                          <span className="shrink-0 rounded-full bg-cyan-500/15 px-2 py-0.5 font-mono text-[9.5px] font-semibold text-cyan-300">
                            SERIAL
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[11px] text-slate-400">
                        {h.username}@{maskHostAddr(h.host, maskIp)}:{h.port}
                      </div>
                    </div>
                  </div>

                  <span className="shrink-0 rounded-full bg-white/5 px-2 py-0.5 text-[10px] text-slate-400">
                    {h.group?.trim() || ungroupedLabel}
                  </span>
                </div>

                {/* Tags */}
                {(h.tags?.length ?? 0) > 0 && (
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {h.tags!.map((tag) => (
                      <span
                        key={tag}
                        className="rounded-full bg-[#5B6AF0]/15 px-2 py-0.5 text-[10px] font-medium text-[#7B87F5]"
                      >
                        #{tag}
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {/* Actions */}
              <div className="mt-3.5 flex items-center justify-between gap-2 border-t border-[var(--issh-line-subtle)] pt-3">
                <span className="flex min-w-0 items-center gap-1 truncate text-[10.5px] text-slate-400">
                  {h.auth.type === 'password' ? (
                    <>
                      <Lock className="h-3 w-3 shrink-0" /> {isEn ? 'Password' : '密码'}
                    </>
                  ) : h.auth.type === 'managedKey' ? (
                    <>
                      <KeyRound className="h-3 w-3 shrink-0" /> {isEn ? 'Managed Key' : '受管密钥'}
                    </>
                  ) : (
                    <>
                      <KeyRound className="h-3 w-3 shrink-0" /> {isEn ? 'Private Key' : '私钥'}
                    </>
                  )}
                </span>

                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={() => onEditHost(h)}
                    className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white"
                    title={isEn ? 'Edit' : '编辑'}
                  >
                    <Edit2 className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onDuplicateHost(h)}
                    className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white"
                    title={isEn ? 'Duplicate' : '复制配置'}
                  >
                    <Copy className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      void confirm({
                        title: isEn ? 'Delete Host' : '删除主机',
                        message: isEn
                          ? `Are you sure you want to delete "${h.name}"?`
                          : `确定删除主机「${h.name}」吗？`,
                        confirmText: isEn ? 'Delete' : '删除',
                        danger: true,
                      }).then((ok) => {
                        if (ok) onDeleteHost(h.id);
                      });
                    }}
                    className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-rose-400"
                    title={isEn ? 'Delete' : '删除'}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onConnect(h)}
                    className="jelly-press ml-1 flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl border border-[#7B87F5]/40 bg-[#5B6AF0]/18 px-3 py-1.5 text-[11px] font-semibold text-[#7B87F5] transition hover:bg-[#5B6AF0] hover:text-white"
                  >
                    <Play className="h-3 w-3 shrink-0" />
                    {isEn ? 'Connect' : '连接'}
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}