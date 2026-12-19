import { useEffect, useState } from 'react';
import { Check, LayoutGrid, Search, Server, Terminal, X } from 'lucide-react';
import type { HostConfig } from '@issh/core';
import { useI18n } from '../i18n';
import type { LocalShellInfo } from '../transport/localShell';

export type WorkspaceLayoutId =
  | 'single'
  | 'cols-2'
  | 'cols-3'
  | 'rows-2'
  | 'main-right'
  | 'main-bottom';

export type WorkspaceTarget =
  | { kind: 'local'; shell: LocalShellInfo }
  | { kind: 'ssh'; host: HostConfig };

interface WorkspaceModalProps {
  open: boolean;
  hosts: HostConfig[];
  localShells: LocalShellInfo[];
  onClose: () => void;
  onLaunch: (layout: WorkspaceLayoutId, targets: WorkspaceTarget[]) => void;
}

const LAYOUT_PRESETS: Array<{
  id: WorkspaceLayoutId;
  zh: string;
  en: string;
  preview: React.ReactNode;
}> = [
  {
    id: 'rows-2',
    zh: '上下 2 行',
    en: '2 Rows',
    preview: (
      <div className="grid h-6 w-full grid-rows-2 gap-0.5">
        <div className="rounded-[2px] bg-current opacity-65" />
        <div className="rounded-[2px] bg-current opacity-65" />
      </div>
    ),
  },
  {
    id: 'cols-2',
    zh: '2 列',
    en: '2 Columns',
    preview: (
      <div className="grid h-6 w-full grid-cols-2 gap-0.5">
        <div className="rounded-[2px] bg-current opacity-65" />
        <div className="rounded-[2px] bg-current opacity-65" />
      </div>
    ),
  },
  {
    id: 'cols-3',
    zh: '3 列',
    en: '3 Columns',
    preview: (
      <div className="grid h-6 w-full grid-cols-3 gap-0.5">
        <div className="rounded-[2px] bg-current opacity-65" />
        <div className="rounded-[2px] bg-current opacity-65" />
        <div className="rounded-[2px] bg-current opacity-65" />
      </div>
    ),
  },
  {
    id: 'main-right',
    zh: '主栏 + 右侧',
    en: 'Main + Right',
    preview: (
      <div className="grid h-6 w-full grid-cols-3 gap-0.5">
        <div className="col-span-2 rounded-[2px] bg-current opacity-80" />
        <div className="grid grid-rows-2 gap-0.5">
          <div className="rounded-[2px] bg-current opacity-55" />
          <div className="rounded-[2px] bg-current opacity-55" />
        </div>
      </div>
    ),
  },
  {
    id: 'main-bottom',
    zh: '主栏 + 底部',
    en: 'Main + Bottom',
    preview: (
      <div className="grid h-6 w-full grid-rows-3 gap-0.5">
        <div className="row-span-2 rounded-[2px] bg-current opacity-80" />
        <div className="grid grid-cols-2 gap-0.5">
          <div className="rounded-[2px] bg-current opacity-55" />
          <div className="rounded-[2px] bg-current opacity-55" />
        </div>
      </div>
    ),
  },
  {
    id: 'single',
    zh: '标签切换',
    en: 'Tabs',
    preview: (
      <div className="flex h-6 w-full flex-col gap-0.5">
        <div className="grid h-1.5 grid-cols-3 gap-0.5">
          <div className="rounded-[1px] bg-current opacity-85" />
          <div className="rounded-[1px] bg-current opacity-40" />
          <div className="rounded-[1px] bg-current opacity-40" />
        </div>
        <div className="flex-1 rounded-[2px] bg-current opacity-65" />
      </div>
    ),
  },
];

export function WorkspaceModal({
  open,
  hosts,
  localShells,
  onClose,
  onLaunch,
}: WorkspaceModalProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [query, setQuery] = useState('');
  const [layout, setLayout] = useState<WorkspaceLayoutId>('cols-2');
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);

  useEffect(() => {
    if (open) {
      setQuery('');
      setSelectedKeys([]);
    }
  }, [open]);

  if (!open) return null;

  const q = query.trim().toLowerCase();
  const filteredLocal = localShells.filter(
    (s) =>
      !q ||
      s.name.toLowerCase().includes(q) ||
      s.subtitle.toLowerCase().includes(q)
  );
  const filteredHosts = hosts.filter(
    (h) =>
      (h.protocol ?? 'ssh') !== 'rdp' &&
      (!q ||
        h.name.toLowerCase().includes(q) ||
        h.host.toLowerCase().includes(q) ||
        h.username.toLowerCase().includes(q))
  );

  const toggleKey = (key: string) => {
    setSelectedKeys((prev) => {
      if (prev.includes(key)) return prev.filter((k) => k !== key);
      if (prev.length >= 6) return prev;
      return [...prev, key];
    });
  };

  const selectedTargets: WorkspaceTarget[] = selectedKeys
    .map((key): WorkspaceTarget | null => {
      if (key.startsWith('local:')) {
        const id = key.slice('local:'.length);
        const shell = localShells.find((s) => s.id === id);
        return shell ? { kind: 'local', shell } : null;
      }
      if (key.startsWith('ssh:')) {
        const id = key.slice('ssh:'.length);
        const host = hosts.find((h) => h.id === id);
        return host ? { kind: 'ssh', host } : null;
      }
      return null;
    })
    .filter((x): x is WorkspaceTarget => x !== null);

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-sm"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="jelly-modal-enter flex max-h-[84vh] w-full max-w-3xl flex-col overflow-hidden rounded-[var(--issh-radius-modal)] border border-[var(--issh-line)] bg-[var(--issh-workspace)] text-xs text-[var(--issh-text)] shadow-2xl"
      >
        <header className="flex shrink-0 items-center justify-between border-b border-[var(--issh-line)] px-5 py-3.5">
          <div>
            <div className="flex items-center gap-2 text-sm font-semibold">
              <LayoutGrid className="h-4 w-4 text-emerald-400" />
              {isEn ? 'Open Split Workspace' : '打开多终端工作区'}
            </div>
            <div className="mt-0.5 text-[11px] text-[var(--issh-muted)]">
              {isEn
                ? 'Select local terminals or SSH hosts (up to 6) and choose a split layout.'
                : '选择本机终端或 SSH 主机（最多 6 个），一键按布局同屏打开。'}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="jelly-press flex h-7 w-7 items-center justify-center rounded-lg text-[var(--issh-muted)] hover:bg-white/10 hover:text-[var(--issh-text)]"
          >
            <X className="h-4 w-4" />
          </button>
        </header>

        <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-y-auto p-5 md:grid-cols-2">
          {/* Left: Select Local Terminals & SSH Hosts */}
          <div className="flex min-h-0 flex-col gap-3">
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--issh-faint)]" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={isEn ? 'Search local shells or SSH hosts...' : '搜索本机终端或 SSH 主机...'}
                className="w-full rounded-[var(--issh-radius-ctrl)] border border-[var(--issh-line)] bg-[var(--issh-surface)] py-1.5 pr-3 pl-8 text-xs text-[var(--issh-text)] outline-none focus:border-emerald-500/60"
              />
            </div>

            <div className="max-h-[340px] space-y-3 overflow-y-auto pr-1">
              {filteredLocal.length > 0 && (
                <div>
                  <div className="mb-1.5 text-[11px] font-semibold text-[var(--issh-muted)]">
                    {isEn ? 'Local Terminals' : '本地终端'} ({filteredLocal.length})
                  </div>
                  <div className="space-y-1.5">
                    {filteredLocal.map((shell) => {
                      const key = `local:${shell.id}`;
                      const checked = selectedKeys.includes(key);
                      return (
                        <button
                          key={key}
                          type="button"
                          onClick={() => toggleKey(key)}
                          className={`jelly-press flex w-full items-center justify-between gap-2.5 rounded-[var(--issh-radius-ctrl)] border px-3 py-2 text-left transition ${
                            checked
                              ? 'border-emerald-500/60 bg-emerald-500/12'
                              : 'border-[var(--issh-line)] bg-[var(--issh-surface)] hover:bg-[var(--issh-surface-soft)]'
                          }`}
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            <Terminal className="h-4 w-4 shrink-0 text-emerald-400" />
                            <div className="min-w-0">
                              <div className="truncate font-medium text-[var(--issh-text)]">
                                {shell.name}
                              </div>
                              <div className="truncate font-mono text-[10.5px] text-[var(--issh-muted)]">
                                {shell.subtitle}
                              </div>
                            </div>
                          </div>
                          <span
                            className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                              checked
                                ? 'border-emerald-400 bg-emerald-500 text-white'
                                : 'border-[var(--issh-line)]'
                            }`}
                          >
                            {checked && <Check className="h-3 w-3" />}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div>
                <div className="mb-1.5 text-[11px] font-semibold text-[var(--issh-muted)]">
                  {isEn ? 'SSH Hosts' : 'SSH 主机'} ({filteredHosts.length})
                </div>
                {filteredHosts.length === 0 ? (
                  <div className="rounded-[var(--issh-radius-ctrl)] border border-dashed border-[var(--issh-line)] py-6 text-center text-[11px] text-[var(--issh-faint)]">
                    {isEn ? 'No matching hosts' : '暂无匹配的主机'}
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {filteredHosts.map((host) => {
                      const key = `ssh:${host.id}`;
                      const checked = selectedKeys.includes(key);
                      return (
                        <button
                          key={key}
                          type="button"
                          onClick={() => toggleKey(key)}
                          className={`jelly-press flex w-full items-center justify-between gap-2.5 rounded-[var(--issh-radius-ctrl)] border px-3 py-2 text-left transition ${
                            checked
                              ? 'border-emerald-500/60 bg-emerald-500/12'
                              : 'border-[var(--issh-line)] bg-[var(--issh-surface)] hover:bg-[var(--issh-surface-soft)]'
                          }`}
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            <Server className="h-4 w-4 shrink-0 text-sky-400" />
                            <div className="min-w-0">
                              <div className="truncate font-medium text-[var(--issh-text)]">
                                {host.name}
                              </div>
                              <div className="truncate font-mono text-[10.5px] text-[var(--issh-muted)]">
                                {host.username}@{host.host}:{host.port}
                              </div>
                            </div>
                          </div>
                          <span
                            className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                              checked
                                ? 'border-emerald-400 bg-emerald-500 text-white'
                                : 'border-[var(--issh-line)]'
                            }`}
                          >
                            {checked && <Check className="h-3 w-3" />}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Right: Layout Selector + Selected Preview */}
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold text-[var(--issh-muted)]">
                {isEn ? 'Terminal Layout' : '终端布局'}
              </span>
              <span className="font-mono text-[11px] text-[var(--issh-muted)]">
                {isEn ? `Selected ${selectedTargets.length} / 6` : `已选 ${selectedTargets.length} / 6 个`}
              </span>
            </div>

            <div className="grid grid-cols-3 gap-2">
              {LAYOUT_PRESETS.map((preset) => {
                const active = layout === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => setLayout(preset.id)}
                    className={`jelly-press flex flex-col gap-1.5 rounded-[var(--issh-radius-ctrl)] border p-2.5 text-left transition ${
                      active
                        ? 'border-emerald-500/70 bg-emerald-500/12 text-emerald-300'
                        : 'border-[var(--issh-line)] bg-[var(--issh-surface)] text-[var(--issh-muted)] hover:bg-[var(--issh-surface-soft)] hover:text-[var(--issh-text)]'
                    }`}
                  >
                    {preset.preview}
                    <span className="text-[11px] font-medium">
                      {isEn ? preset.en : preset.zh}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="mt-1 flex-1 rounded-[var(--issh-radius-card)] border border-[var(--issh-line)] bg-[var(--issh-shell)] p-3">
              <div className="mb-2 text-[11px] font-medium text-[var(--issh-muted)]">
                {isEn ? 'Selected Sessions' : '待启动会话'}
              </div>
              {selectedTargets.length === 0 ? (
                <div className="py-6 text-center text-[11px] text-[var(--issh-faint)]">
                  {isEn ? 'Pick at least one terminal on the left' : '请在左侧勾选至少一个终端或主机'}
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-2">
                  {selectedTargets.map((item, idx) => (
                    <div
                      key={idx}
                      className="flex items-center justify-between gap-2 rounded-[var(--issh-radius-ctrl)] border border-[var(--issh-line)] bg-[var(--issh-surface)] px-2.5 py-2"
                    >
                      <div className="min-w-0">
                        <div className="truncate font-medium text-[var(--issh-text)]">
                          {item.kind === 'local' ? item.shell.name : item.host.name}
                        </div>
                        <div className="truncate font-mono text-[10px] text-[var(--issh-muted)]">
                          {item.kind === 'local'
                            ? item.shell.subtitle
                            : `${item.host.username}@${item.host.host}`}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          toggleKey(
                            item.kind === 'local'
                              ? `local:${item.shell.id}`
                              : `ssh:${item.host.id}`
                          )
                        }
                        className="text-[var(--issh-faint)] hover:text-rose-400"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>

        <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--issh-line)] px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            className="jelly-press rounded-[var(--issh-radius-ctrl)] border border-[var(--issh-line)] px-4 py-1.5 text-xs text-[var(--issh-muted)] hover:bg-white/5 hover:text-[var(--issh-text)]"
          >
            {isEn ? 'Cancel' : '取消'}
          </button>
          <button
            type="button"
            disabled={selectedTargets.length === 0}
            onClick={() => {
              onLaunch(layout, selectedTargets);
              onClose();
            }}
            className="jelly-press rounded-[var(--issh-radius-ctrl)] bg-emerald-500 px-4 py-1.5 text-xs font-medium text-white transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {isEn ? 'Open Workspace' : '打开工作区'}
          </button>
        </footer>
      </div>
    </div>
  );
}
