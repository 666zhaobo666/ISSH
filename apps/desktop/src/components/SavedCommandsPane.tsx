import { useEffect, useMemo, useState } from 'react';
import {
  Edit2,
  FolderOpen,
  Play,
  Plus,
  Search,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import {
  PROFILE_LOCAL_CHANGED_EVENT,
  SAVED_COMMANDS_UPDATED_EVENT,
} from '../cloud/syncEngine';
import { useI18n } from '../i18n';

export interface SavedCommand {
  id: string;
  title: string;
  command: string;
  category: string;
}

const COMMANDS_STORAGE_KEY = 'issh.saved_commands.v1';

const DEFAULT_COMMANDS: SavedCommand[] = [
  {
    id: 'preset-docker-ps',
    title: 'Docker 运行中容器',
    command: 'docker ps --format "table {{.Names}}\t{{.Status}}\t{{.Ports}}"',
    category: 'Docker',
  },
  {
    id: 'preset-ports',
    title: '查看监听端口',
    command: 'ss -tulnp',
    category: '网络',
  },
  {
    id: 'preset-disk',
    title: '查看磁盘占用 (人类可读)',
    command: 'df -hT',
    category: '系统',
  },
  {
    id: 'preset-journal',
    title: '最近系统错误日志',
    command: 'journalctl -p err -n 30 --no-pager',
    category: '日志',
  },
];

function loadCommands(): SavedCommand[] {
  try {
    const raw = localStorage.getItem(COMMANDS_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as SavedCommand[]) : DEFAULT_COMMANDS;
  } catch {
    return DEFAULT_COMMANDS;
  }
}

interface SavedCommandsPaneProps {
  connected: boolean;
  onSendCommand: (command: string, execute: boolean) => void;
}

export function SavedCommandsPane({
  connected,
  onSendCommand,
}: SavedCommandsPaneProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const defaultGroup = isEn ? 'General' : '常用';

  const [commands, setCommands] = useState<SavedCommand[]>(loadCommands);
  const [query, setQuery] = useState('');
  const [selectedGroup, setSelectedGroup] = useState<string>('__ALL__');

  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [commandText, setCommandText] = useState('');
  const [category, setCategory] = useState('');

  useEffect(() => {
    const reload = () => setCommands(loadCommands());
    const onStorage = (e: StorageEvent) => {
      if (e.key === COMMANDS_STORAGE_KEY) reload();
    };
    window.addEventListener(SAVED_COMMANDS_UPDATED_EVENT, reload);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(SAVED_COMMANDS_UPDATED_EVENT, reload);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const persist = (next: SavedCommand[]) => {
    setCommands(next);
    localStorage.setItem(COMMANDS_STORAGE_KEY, JSON.stringify(next));
    // Notify unified cloud sync engine for immediate push (300ms debounce)
    window.dispatchEvent(new CustomEvent(PROFILE_LOCAL_CHANGED_EVENT));
  };

  const groups = useMemo(() => {
    const map = new Map<string, number>();
    for (const c of commands) {
      const g = c.category?.trim() || defaultGroup;
      map.set(g, (map.get(g) ?? 0) + 1);
    }
    return Array.from(map.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [commands, defaultGroup]);

  useEffect(() => {
    if (
      selectedGroup !== '__ALL__' &&
      !groups.some(([g]) => g === selectedGroup)
    ) {
      setSelectedGroup('__ALL__');
    }
  }, [groups, selectedGroup]);

  const openAddForm = () => {
    setEditingId(null);
    setTitle('');
    setCommandText('');
    setCategory(selectedGroup !== '__ALL__' ? selectedGroup : '');
    setFormOpen(true);
  };

  const openEditForm = (item: SavedCommand) => {
    setEditingId(item.id);
    setTitle(item.title);
    setCommandText(item.command);
    setCategory(item.category || '');
    setFormOpen(true);
  };

  const closeForm = () => {
    setFormOpen(false);
    setEditingId(null);
    setTitle('');
    setCommandText('');
    setCategory('');
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !commandText.trim()) return;
    const normalizedGroup = category.trim() || defaultGroup;
    if (editingId) {
      persist(
        commands.map((c) =>
          c.id === editingId
            ? {
                ...c,
                title: title.trim(),
                command: commandText.trim(),
                category: normalizedGroup,
              }
            : c
        )
      );
    } else {
      const item: SavedCommand = {
        id: crypto.randomUUID(),
        title: title.trim(),
        command: commandText.trim(),
        category: normalizedGroup,
      };
      persist([item, ...commands]);
    }
    closeForm();
  };

  const handleDelete = (id: string) => {
    persist(commands.filter((c) => c.id !== id));
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return commands.filter((c) => {
      const g = c.category?.trim() || defaultGroup;
      if (selectedGroup !== '__ALL__' && g !== selectedGroup) return false;
      if (!q) return true;
      return (
        c.title.toLowerCase().includes(q) ||
        c.command.toLowerCase().includes(q) ||
        g.toLowerCase().includes(q)
      );
    });
  }, [commands, query, selectedGroup, defaultGroup]);

  return (
    <div className="flex h-full flex-col bg-[var(--issh-workspace)] p-3.5 text-xs">
      {/* Search + Add Toolbar */}
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="relative max-w-sm flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={
              isEn
                ? 'Search command name, content, or group...'
                : '搜索命令名称、内容或分组...'
            }
            className="w-full rounded-xl border border-[var(--issh-line)] bg-[var(--issh-surface)] py-2 pl-9 pr-8 text-xs text-[var(--issh-text)] placeholder:text-[var(--issh-faint)] outline-none transition focus:border-[#7B87F5]"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full p-0.5 text-slate-400 hover:bg-white/10"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
        <button
          type="button"
          onClick={() => (formOpen ? closeForm() : openAddForm())}
          className="jelly-press flex shrink-0 items-center gap-1.5 rounded-xl bg-[#5B6AF0] px-3.5 py-2 text-xs font-semibold text-white shadow-md shadow-[#5B6AF0]/25 transition hover:bg-[#4756D9]"
        >
          {formOpen ? <X className="h-3.5 w-3.5" /> : <Plus className="h-3.5 w-3.5" />}
          <span>{formOpen ? (isEn ? 'Cancel' : '取消') : isEn ? 'New Command' : '新增命令'}</span>
        </button>
      </div>

      {/* Horizontal Group Filter Pills (matching HostsManagerPane) */}
      <div className="mb-3.5 flex items-center gap-1.5 overflow-x-auto border-b border-[var(--issh-line)] pb-3">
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
            {commands.length}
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
            <span className="max-w-[140px] truncate">{g}</span>
            <span className="rounded-full bg-black/20 px-1.5 text-[10px] opacity-80">
              {count}
            </span>
          </button>
        ))}
      </div>

      {/* Add / Edit Command Card Form */}
      {formOpen && (
        <form
          onSubmit={handleSubmit}
          className="issh-card-surface mb-3.5 space-y-2.5 rounded-2xl p-3.5"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold text-[var(--issh-text)]">
              {editingId
                ? isEn
                  ? 'Edit Command'
                  : '编辑命令'
                : isEn
                  ? 'New Command'
                  : '新增命令'}
            </span>
            <button
              type="button"
              onClick={closeForm}
              className="rounded-lg p-1 text-slate-400 hover:bg-white/10"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
            <input
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={isEn ? 'Name (e.g. Restart Nginx)' : '名称 (如: 重启 Nginx)'}
              className="rounded-xl border border-[var(--issh-line)] bg-[var(--issh-surface-soft)] px-3 py-2 text-xs text-[var(--issh-text)] outline-none focus:border-[#7B87F5] sm:col-span-4"
            />
            <input
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              list="issh-cmd-groups"
              placeholder={isEn ? 'Group (e.g. Docker)' : '分组 (如: Docker / 运维)'}
              className="rounded-xl border border-[var(--issh-line)] bg-[var(--issh-surface-soft)] px-3 py-2 text-xs text-[var(--issh-text)] outline-none focus:border-[#7B87F5] sm:col-span-3"
            />
            <datalist id="issh-cmd-groups">
              {groups.map(([g]) => (
                <option key={g} value={g} />
              ))}
            </datalist>
            <input
              required
              value={commandText}
              onChange={(e) => setCommandText(e.target.value)}
              placeholder={
                isEn
                  ? 'Command (e.g. systemctl restart nginx)'
                  : '命令内容 (如: systemctl restart nginx)'
              }
              className="rounded-xl border border-[var(--issh-line)] bg-[var(--issh-surface-soft)] px-3 py-2 font-mono text-xs text-[var(--issh-text)] outline-none focus:border-[#7B87F5] sm:col-span-5"
            />
          </div>

          {/* Quick-pick existing groups */}
          {groups.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[10.5px] text-slate-400">
                {isEn ? 'Quick group:' : '快速选择分组：'}
              </span>
              {groups.map(([g]) => (
                <button
                  key={g}
                  type="button"
                  onClick={() => setCategory(g)}
                  className={`rounded-full px-2.5 py-0.5 text-[10.5px] transition ${
                    category.trim() === g
                      ? 'bg-[#5B6AF0]/20 font-semibold text-[#7B87F5]'
                      : 'bg-white/5 text-slate-400 hover:bg-white/10 hover:text-slate-200'
                  }`}
                >
                  {g}
                </button>
              ))}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-0.5">
            <button
              type="button"
              onClick={closeForm}
              className="rounded-xl border border-[var(--issh-line)] px-3.5 py-1.5 text-xs text-slate-300 hover:bg-white/5"
            >
              {isEn ? 'Cancel' : '取消'}
            </button>
            <button
              type="submit"
              className="jelly-press rounded-xl bg-[#5B6AF0] px-4 py-1.5 text-xs font-semibold text-white shadow-md shadow-[#5B6AF0]/25 hover:bg-[#4756D9]"
            >
              {editingId ? (isEn ? 'Update' : '更新保存') : isEn ? 'Save' : '保存'}
            </button>
          </div>
        </form>
      )}

      {/* Command Cards Grid */}
      {filtered.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-[var(--issh-line)] text-slate-400">
          <Terminal className="h-7 w-7 opacity-40" />
          <span>{isEn ? 'No commands in this group' : '当前分组暂无命令'}</span>
        </div>
      ) : (
        <div className="grid flex-1 auto-rows-max content-start grid-cols-1 gap-3 overflow-y-auto pb-4 pr-0.5 md:grid-cols-2 lg:grid-cols-3">
          {filtered.map((item) => (
            <div
              key={item.id}
              className="issh-card-surface group flex flex-col justify-between rounded-[18px] p-3.5 transition duration-200 hover:-translate-y-0.5 hover:border-[#7B87F5]/45"
            >
              <div>
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="shrink-0 rounded-full bg-[#5B6AF0]/15 px-2 py-0.5 text-[10px] font-semibold text-[#7B87F5]">
                        {item.category?.trim() || defaultGroup}
                      </span>
                      <span className="truncate text-[13px] font-bold text-[var(--issh-text)]">
                        {item.title}
                      </span>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5 opacity-80 transition sm:opacity-0 sm:group-hover:opacity-100">
                    <button
                      type="button"
                      onClick={() => openEditForm(item)}
                      className="rounded-lg p-1 text-slate-400 hover:bg-white/10 hover:text-white"
                      title={isEn ? 'Edit' : '编辑'}
                    >
                      <Edit2 className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDelete(item.id)}
                      className="rounded-lg p-1 text-slate-400 hover:bg-white/10 hover:text-rose-400"
                      title={isEn ? 'Delete' : '删除'}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                <div
                  className="mt-2 truncate rounded-xl bg-[var(--issh-surface-soft)] px-2.5 py-1.5 font-mono text-[11px] text-slate-300"
                  title={item.command}
                >
                  {item.command}
                </div>
              </div>

              <div className="mt-3 flex justify-end gap-1.5">
                <button
                  type="button"
                  disabled={!connected}
                  onClick={() => onSendCommand(item.command, false)}
                  className="jelly-press flex items-center gap-1 rounded-xl border border-[var(--issh-line)] px-2.5 py-1 text-[11px] font-medium text-slate-300 transition hover:bg-white/10 disabled:opacity-40"
                  title={isEn ? 'Insert into terminal without Enter' : '填入终端但不回车'}
                >
                  <Terminal className="h-3 w-3" />
                  {isEn ? 'Insert' : '填入'}
                </button>
                <button
                  type="button"
                  disabled={!connected}
                  onClick={() => onSendCommand(item.command, true)}
                  className="jelly-press flex items-center gap-1 rounded-xl border border-[#7B87F5]/40 bg-[#5B6AF0]/18 px-3 py-1 text-[11px] font-semibold text-[#7B87F5] transition hover:bg-[#5B6AF0] hover:text-white disabled:opacity-40"
                  title={isEn ? 'Send and execute immediately' : '立即发送到终端执行'}
                >
                  <Play className="h-3 w-3" />
                  {isEn ? 'Run' : '执行'}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
