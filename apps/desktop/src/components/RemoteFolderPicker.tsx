import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowUp, FolderPlus, RefreshCw } from 'lucide-react';
import type { SftpEntry } from '@issh/core';
import type { AppSshTransport } from '../transport';
import { FolderIcon } from './FileIcons';

interface RemoteFolderPickerProps {
  sessionId: string;
  initialPath: string;
  transport: AppSshTransport;
  cache: Map<string, SftpEntry[]>;
  onSelectPath: (path: string) => void;
  onCreateFolder?: (parentPath: string) => Promise<string | null | void>;
  listHeightClass?: string;
}

export function RemoteFolderPicker({
  sessionId,
  initialPath,
  transport,
  cache,
  onSelectPath,
  onCreateFolder,
  listHeightClass = 'h-44',
}: RemoteFolderPickerProps) {
  const [browsePath, setBrowsePath] = useState(
    initialPath.startsWith('/') ? initialPath : '/'
  );
  const [dirs, setDirs] = useState<SftpEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const onSelectPathRef = useRef(onSelectPath);
  onSelectPathRef.current = onSelectPath;

  const load = useCallback(
    async (path: string, force = false) => {
      const target = path.startsWith('/') ? path : '/';
      if (!force && cache.has(target)) {
        const list = cache.get(target)!;
        setBrowsePath(target);
        setDirs(list.filter((e) => e.type === 'directory' || e.type === 'symlink'));
        onSelectPathRef.current(target);
        return;
      }
      setLoading(true);
      try {
        const list = await transport.sftpList(sessionId, target);
        cache.set(target, list);
        setBrowsePath(target);
        setDirs(list.filter((e) => e.type === 'directory' || e.type === 'symlink'));
        onSelectPathRef.current(target);
      } finally {
        setLoading(false);
      }
    },
    [sessionId, transport, cache]
  );

  useEffect(() => {
    void load(initialPath.startsWith('/') ? initialPath : '/');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialPath]);

  const goUp = () => {
    if (browsePath === '/') return;
    const parent = browsePath.replace(/\/[^/]+\/?$/, '') || '/';
    void load(parent);
  };

  const segments = browsePath.split('/').filter(Boolean);

  return (
    <div className="mt-2 flex flex-col overflow-hidden rounded-xl border border-white/15 bg-[#090d14]">
      <div className="flex items-center gap-1.5 border-b border-white/10 bg-[#101622] px-2 py-2 text-[11px]">
        <button
          type="button"
          onClick={goUp}
          disabled={browsePath === '/'}
          className="jelly-press flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-white/10 bg-white/5 text-slate-300 hover:bg-white/10 hover:text-white disabled:opacity-30"
          title="上级目录"
        >
          <ArrowUp className="h-3.5 w-3.5" />
        </button>

        {/* Scrollable Jelly Breadcrumb Pills */}
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-0.5 font-mono text-[11px]">
          <button
            type="button"
            onClick={() => void load('/')}
            className={`jelly-press shrink-0 rounded-lg px-2 py-1 transition ${
              browsePath === '/'
                ? 'bg-sky-500/20 text-sky-300 ring-1 ring-sky-500/40'
                : 'bg-white/5 text-sky-300 hover:bg-white/10'
            }`}
          >
            /
          </button>
          {segments.map((seg, idx) => {
            const full = '/' + segments.slice(0, idx + 1).join('/');
            const isLast = idx === segments.length - 1;
            return (
              <button
                key={full}
                type="button"
                onClick={() => void load(full)}
                className={`jelly-press shrink-0 rounded-lg px-2 py-1 transition ${
                  isLast
                    ? 'bg-sky-500/20 text-sky-200 ring-1 ring-sky-500/40'
                    : 'bg-white/5 text-slate-300 hover:bg-white/10 hover:text-white'
                }`}
              >
                {seg}
              </button>
            );
          })}
        </div>

        {onCreateFolder && (
          <button
            type="button"
            onClick={async () => {
              const created = await onCreateFolder(browsePath);
              if (created) {
                cache.delete(browsePath);
                await load(created, true);
              }
            }}
            className="jelly-press flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-white/10 bg-white/5 text-slate-300 hover:bg-white/10 hover:text-white"
            title="新建文件夹"
          >
            <FolderPlus className="h-3.5 w-3.5" />
          </button>
        )}

        <button
          type="button"
          onClick={() => void load(browsePath, true)}
          className="jelly-press flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-white/10 bg-white/5 text-slate-300 hover:bg-white/10 hover:text-white"
          title="刷新"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin text-sky-400' : ''}`} />
        </button>
      </div>

      <div className={`${listHeightClass} overflow-y-auto p-1.5`}>
        {loading && dirs.length === 0 ? (
          <div className="flex h-full items-center justify-center text-[11px] text-slate-500">
            加载中...
          </div>
        ) : dirs.length === 0 ? (
          <div className="flex h-full items-center justify-center text-[11px] text-slate-500">
            无子目录（当前路径已选中）
          </div>
        ) : (
          dirs.map((d) => (
            <button
              key={d.path}
              type="button"
              onClick={() => void load(d.path)}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left font-mono text-xs text-slate-200 transition hover:bg-sky-500/15 hover:text-white"
            >
              <FolderIcon
                symlink={d.type === 'symlink'}
                dimmed={!cache.has(d.path)}
                className="h-4 w-4 shrink-0"
              />
              <span className="truncate">{d.name}</span>
            </button>
          ))
        )}
      </div>
    </div>
  );
}
