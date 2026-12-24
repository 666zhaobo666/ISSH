import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUp,
  Check,
  CheckSquare,
  ClipboardCopy,
  Download,
  Edit3,
  FilePlus,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Link2,
  MoreVertical,
  RefreshCw,
  Shield,
  TextCursorInput,
  Trash2,
  Upload,
  X,
  Zap,
} from 'lucide-react';
import type { SftpEntry, SftpReadResult } from '@issh/core';
import type { AppSshTransport } from '../transport';
import { FileEditorModal } from '../components/FileEditorModal';
import { FileTypeIcon, FolderIcon } from '../components/FileIcons';
import { useDialog } from '../components/DialogProvider';
import { useI18n } from '../i18n';
import { fastListDir } from '../utils/fastSftpList';

interface MobileFileManagerProps {
  sessionId: string | null;
  terminalCwd: string;
  transport: AppSshTransport;
  active?: boolean;
}

function formatSize(bytes: number): string {
  if (bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / Math.pow(1024, i)).toFixed(i >= 1 ? 1 : 0)} ${units[i]}`;
}

function formatPerm(mode: number): string {
  const chars = ['---', '--x', '-w-', '-wx', 'r--', 'r-x', 'rw-', 'rwx'];
  return chars[(mode >> 6) & 7] + chars[(mode >> 3) & 7] + chars[mode & 7];
}

function shQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

export function MobileFileManager({
  sessionId,
  terminalCwd,
  transport,
  active = true,
}: MobileFileManagerProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const dialog = useDialog();
  const [currentPath, setCurrentPath] = useState('/');
  const [entries, setEntries] = useState<SftpEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [followTerminal, setFollowTerminal] = useState(true);
  const [sheetEntry, setSheetEntry] = useState<SftpEntry | null>(null);
  const [editorFile, setEditorFile] = useState<SftpReadResult | null>(null);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set());
  const homeDirRef = useRef<string | null>(null);
  const dirCacheRef = useRef<Map<string, SftpEntry[]>>(new Map());
  const prevSessionIdRef = useRef<string | null>(null);
  const hasLoadedSessionRef = useRef(false);
  const lastFollowedCwdRef = useRef<string | null>(null);
  const loadSeqRef = useRef(0);
  const uploadRef = useRef<HTMLInputElement>(null);
  const rowLongPressTimerRef = useRef<number | null>(null);
  const rowLongPressedRef = useRef(false);

  const clearRowLongPress = () => {
    if (rowLongPressTimerRef.current) {
      window.clearTimeout(rowLongPressTimerRef.current);
      rowLongPressTimerRef.current = null;
    }
  };

  const handleNewFile = async () => {
    if (!sessionId) return;
    const name = await dialog.prompt({
      title: '新建文件',
      placeholder: '请输入文件名（如 .env 或 notes.txt）',
      confirmText: '创建',
    });
    if (!name?.trim()) return;
    const target =
      currentPath === '/' ? `/${name.trim()}` : `${currentPath}/${name.trim()}`;
    try {
      await transport.sftpWrite(sessionId, target, new Uint8Array());
      await loadDir(currentPath);
      setNotice(`已创建文件 ${name.trim()}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleMoveSingle = async (entry: SftpEntry) => {
    if (!sessionId) return;
    const targetDir = await dialog.prompt({
      title: `移动「${entry.name}」到目录`,
      defaultValue: currentPath,
      placeholder: '请输入目标目录路径，如 /root/backup',
      confirmText: '移动',
    });
    const cleanTarget = targetDir?.trim().replace(/\/+$/, '') || '';
    if (!cleanTarget) return;
    const dst = cleanTarget === '/' ? `/${entry.name}` : `${cleanTarget}/${entry.name}`;
    if (dst === entry.path || cleanTarget === entry.path || cleanTarget.startsWith(`${entry.path}/`)) {
      return;
    }
    setLoading(true);
    try {
      await transport.sftpRename(sessionId, entry.path, dst);
      await loadDir(currentPath);
      setNotice(`已移动到 ${cleanTarget}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleChmodSingle = async (entry: SftpEntry) => {
    if (!sessionId) return;
    const defaultMode = (entry.permissions & 0o777).toString(8).padStart(3, '0');
    const mode = await dialog.prompt({
      title: `修改权限 - ${entry.name}`,
      defaultValue: defaultMode,
      placeholder: '例如 755 或 644',
      confirmText: '应用',
    });
    const cleanMode = mode?.trim() ?? '';
    if (!/^[0-7]{3,4}$/.test(cleanMode)) {
      if (cleanMode) setError('权限格式无效，请输入 3~4 位八进制数字（如 755、644）');
      return;
    }
    try {
      const res = await transport.exec(
        sessionId,
        `chmod ${cleanMode} ${shQuote(entry.path)}`,
        { timeoutMs: 15000 }
      );
      if (res.exitCode !== 0) {
        throw new Error(res.stderr?.trim() || `chmod 失败 (exit ${res.exitCode})`);
      }
      await loadDir(currentPath);
      setNotice(`已将权限修改为 ${cleanMode}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleFastRemoveSingle = async (entry: SftpEntry) => {
    if (!sessionId) return;
    const ok = await dialog.confirm({
      title: '快速删除 (rm -rf)',
      message: `确定使用 rm -rf 强制删除「${entry.name}」吗？此操作不可撤销！`,
      danger: true,
      confirmText: '强制删除',
    });
    if (!ok) return;
    setLoading(true);
    try {
      const res = await transport.exec(
        sessionId,
        `rm -rf -- ${shQuote(entry.path)}`,
        { timeoutMs: 30000 }
      );
      if (res.exitCode !== 0) {
        throw new Error(res.stderr?.trim() || `rm 失败 (exit ${res.exitCode})`);
      }
      await loadDir(currentPath);
      setNotice(`已快速删除 ${entry.name}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setSelectedPaths(new Set());
  }, [currentPath, sessionId]);

  const toggleSelectPath = (path: string) => {
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const handleBatchMove = async () => {
    if (!sessionId || selectedPaths.size === 0) return;
    const targetDir = await dialog.prompt({
      title: `移动 ${selectedPaths.size} 项到目录`,
      defaultValue: currentPath,
      placeholder: '请输入目标目录路径，如 /root/backup',
      confirmText: '移动',
    });
    const cleanTarget = targetDir?.trim().replace(/\/+$/, '') || '';
    if (!cleanTarget) return;
    setLoading(true);
    setError(null);
    try {
      let moved = 0;
      for (const src of Array.from(selectedPaths)) {
        const baseName = src.replace(/\/+$/, '').split('/').pop();
        if (!baseName) continue;
        const dst = cleanTarget === '/' ? `/${baseName}` : `${cleanTarget}/${baseName}`;
        if (dst === src || cleanTarget === src || cleanTarget.startsWith(`${src}/`)) continue;
        await transport.sftpRename(sessionId, src, dst);
        moved += 1;
      }
      setSelectedPaths(new Set());
      setSelectMode(false);
      await loadDir(currentPath);
      if (moved > 0) setNotice(`已移动 ${moved} 项到 ${cleanTarget}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleBatchDelete = async () => {
    if (!sessionId || selectedPaths.size === 0) return;
    const targets = entries.filter((e) => selectedPaths.has(e.path));
    if (targets.length === 0) return;
    const ok = await dialog.confirm({
      title: '批量删除',
      message: `确定永久删除选中的 ${targets.length} 个项目吗？`,
      danger: true,
      confirmText: '删除',
    });
    if (!ok) return;
    setLoading(true);
    setError(null);
    try {
      for (const t of targets) {
        await transport.sftpRemove(sessionId, t.path, t.type === 'directory');
      }
      setSelectedPaths(new Set());
      setSelectMode(false);
      await loadDir(currentPath);
      setNotice(`已删除 ${targets.length} 个项目`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const loadDir = useCallback(
    async (targetPath: string, forceRefresh = false) => {
      if (!sessionId) return;
      const seq = ++loadSeqRef.current;
      setError(null);

      let normalizedTarget = targetPath.trim() || '~';
      if (normalizedTarget === '~' && homeDirRef.current) {
        normalizedTarget = homeDirRef.current;
      } else if (normalizedTarget.startsWith('~/') && homeDirRef.current) {
        normalizedTarget = `${homeDirRef.current.replace(/\/+$/, '')}/${normalizedTarget.slice(2)}`;
      }

      const cached =
        !forceRefresh && normalizedTarget.startsWith('/')
          ? dirCacheRef.current.get(normalizedTarget)
          : undefined;

      if (cached) {
        // Refresh LRU position & open instantaneously from cache
        dirCacheRef.current.delete(normalizedTarget);
        dirCacheRef.current.set(normalizedTarget, cached);
        setCurrentPath(normalizedTarget);
        setEntries(cached);
        setLoading(false);
      } else {
        setLoading(true);
      }

      try {
        const { resolvedPath, entries: list } = await fastListDir(
          transport,
          sessionId,
          normalizedTarget,
          homeDirRef.current
        );
        if (seq !== loadSeqRef.current) return;
        if (targetPath.trim() === '~' || targetPath.trim() === '') {
          homeDirRef.current = resolvedPath;
        }
        dirCacheRef.current.delete(resolvedPath);
        dirCacheRef.current.set(resolvedPath, list);
        while (dirCacheRef.current.size > 60) {
          const oldest = dirCacheRef.current.keys().next().value;
          if (oldest === undefined) break;
          dirCacheRef.current.delete(oldest);
        }
        setCurrentPath(resolvedPath);
        setEntries(list);
      } catch (err) {
        if (seq === loadSeqRef.current && !cached) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (seq === loadSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [sessionId, transport]
  );

  useEffect(() => {
    const sessionChanged = prevSessionIdRef.current !== sessionId;
    if (sessionChanged) {
      prevSessionIdRef.current = sessionId;
      hasLoadedSessionRef.current = false;
      lastFollowedCwdRef.current = null;
      loadSeqRef.current += 1;
      homeDirRef.current = null;
      dirCacheRef.current.clear();
      setEntries([]);
      setCurrentPath('/');
      setSheetEntry(null);
      setEditorFile(null);
      setSelectMode(false);
      setSelectedPaths(new Set());
      setError(null);
      setNotice(null);
    }

    if (!sessionId) {
      setLoading(false);
      return;
    }

    if (!active) {
      return;
    }

    if (!hasLoadedSessionRef.current) {
      hasLoadedSessionRef.current = true;
      lastFollowedCwdRef.current = terminalCwd || '~';
      void loadDir(terminalCwd || '~');
    } else if (
      followTerminal &&
      terminalCwd &&
      terminalCwd !== lastFollowedCwdRef.current
    ) {
      lastFollowedCwdRef.current = terminalCwd;
      void loadDir(terminalCwd);
    }
  }, [sessionId, terminalCwd, followTerminal, active, loadDir]);

  const handleOpen = async (entry: SftpEntry) => {
    if (!sessionId) return;
    if (entry.type === 'directory' || entry.type === 'symlink') {
      void loadDir(entry.path);
      return;
    }
    setLoading(true);
    try {
      const file = await transport.sftpRead(sessionId, entry.path);
      setEditorFile(file);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleDownload = async (entry: SftpEntry) => {
    if (!sessionId || entry.type === 'directory') return;
    setLoading(true);
    setNotice(null);
    try {
      const result = await transport.sftpDownload(sessionId, entry.path, entry.name);
      const isPath = result.includes('/') || result.includes('\\');
      setNotice(isPath ? `已保存到: ${result}` : `已开始下载: ${entry.name}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleUpload = async (files: FileList | null) => {
    if (!sessionId || !files || files.length === 0) return;
    setLoading(true);
    try {
      for (const f of Array.from(files)) {
        const buf = new Uint8Array(await f.arrayBuffer());
        const remote =
          currentPath === '/' ? `/${f.name}` : `${currentPath}/${f.name}`;
        await transport.sftpWrite(sessionId, remote, buf);
      }
      await loadDir(currentPath);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleMkdir = async () => {
    if (!sessionId) return;
    const name = await dialog.prompt({
      title: '新建文件夹',
      placeholder: '请输入文件夹名称',
      confirmText: '创建',
    });
    if (!name?.trim()) return;
    const target =
      currentPath === '/' ? `/${name.trim()}` : `${currentPath}/${name.trim()}`;
    try {
      await transport.sftpMkdir(sessionId, target);
      await loadDir(currentPath);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRename = async (entry: SftpEntry) => {
    if (!sessionId) return;
    const next = await dialog.prompt({
      title: '重命名',
      defaultValue: entry.name,
      confirmText: '确认',
    });
    if (!next?.trim() || next.trim() === entry.name) return;
    const parent = currentPath === '/' ? '' : currentPath;
    try {
      await transport.sftpRename(sessionId, entry.path, `${parent}/${next.trim()}`);
      await loadDir(currentPath);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDelete = async (entry: SftpEntry) => {
    if (!sessionId) return;
    const ok = await dialog.confirm({
      title: '确认删除',
      message: `确定永久删除「${entry.name}」吗？`,
      danger: true,
      confirmText: '删除',
    });
    if (!ok) return;
    try {
      await transport.sftpRemove(sessionId, entry.path, entry.type === 'directory');
      await loadDir(currentPath);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  if (!sessionId) {
    return (
      <div className="flex h-full items-center justify-center bg-[#0b0f17] p-6 text-center text-sm text-slate-400">
        {isEn ? 'Not connected to any host' : '未连接主机'}
      </div>
    );
  }

  const segments = currentPath.split('/').filter(Boolean);

  return (
    <div className="flex h-full flex-col bg-[#0b0f17] text-slate-100">
      {/* Touch Toolbar */}
      <div className="shrink-0 space-y-2 border-b border-white/10 bg-[#0e1420] px-3 py-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                const parent =
                  currentPath === '/'
                    ? '/'
                    : currentPath.split('/').slice(0, -1).join('/') || '/';
                void loadDir(parent);
              }}
              className="flex h-10 w-10 items-center justify-center rounded-xl border border-white/10 bg-white/5 text-slate-200 active:bg-white/15"
              title={isEn ? 'Parent Directory' : '上级目录'}
            >
              <ArrowUp className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => setFollowTerminal((v) => !v)}
              className={`flex h-10 items-center gap-1.5 rounded-xl border px-3 text-xs font-medium ${
                followTerminal
                  ? 'border-sky-500/50 bg-sky-500/20 text-sky-300'
                  : 'border-white/10 bg-white/5 text-slate-400'
              }`}
            >
              <Link2 className="h-3.5 w-3.5" />
              {isEn ? 'Follow CWD' : '跟随终端'}
            </button>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                setSelectMode((v) => {
                  if (v) setSelectedPaths(new Set());
                  return !v;
                });
              }}
              className={`flex h-10 w-10 items-center justify-center rounded-xl border transition ${
                selectMode
                  ? 'border-sky-500/50 bg-sky-500/20 text-sky-300'
                  : 'border-white/10 bg-white/5 text-slate-200 active:bg-white/15'
              }`}
              title={selectMode ? (isEn ? 'Exit multi-select' : '退出多选') : isEn ? 'Multi-select' : '多选'}
            >
              <CheckSquare className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => void handleMkdir()}
              className="flex h-10 w-10 items-center justify-center rounded-xl border border-white/10 bg-white/5 text-slate-200 active:bg-white/15"
              title={isEn ? 'New Folder' : '新建文件夹'}
            >
              <FolderPlus className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => void handleNewFile()}
              className="flex h-10 w-10 items-center justify-center rounded-xl border border-white/10 bg-white/5 text-slate-200 active:bg-white/15"
              title={isEn ? 'New File' : '新建文件'}
            >
              <FilePlus className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => uploadRef.current?.click()}
              className="flex h-10 w-10 items-center justify-center rounded-xl border border-white/10 bg-white/5 text-slate-200 active:bg-white/15"
              title={isEn ? 'Upload Files' : '上传文件'}
            >
              <Upload className="h-4 w-4" />
            </button>
            <input
              ref={uploadRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                void handleUpload(e.target.files);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              onClick={() => void loadDir(currentPath, true)}
              className="flex h-10 w-10 items-center justify-center rounded-xl border border-white/10 bg-white/5 text-slate-200 active:bg-white/15"
              title={isEn ? 'Refresh' : '刷新'}
            >
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin text-sky-400' : ''}`} />
            </button>
          </div>
        </div>

        {/* Scrollable Breadcrumb Pills */}
        <div className="flex items-center gap-1 overflow-x-auto pb-0.5 font-mono text-xs">
          <button
            type="button"
            onClick={() => void loadDir('/')}
            className="shrink-0 rounded-lg bg-white/5 px-2.5 py-1 text-sky-300 active:bg-white/15"
          >
            /
          </button>
          {segments.map((seg, idx) => {
            const full = '/' + segments.slice(0, idx + 1).join('/');
            return (
              <button
                key={full}
                type="button"
                onClick={() => void loadDir(full)}
                className="shrink-0 rounded-lg bg-white/5 px-2.5 py-1 text-slate-200 active:bg-white/15"
              >
                {seg}
              </button>
            );
          })}
        </div>
      </div>

      {error && (
        <div className="border-b border-rose-500/25 bg-rose-500/10 px-4 py-2 text-xs text-rose-300">
          {error}
        </div>
      )}

      {notice && !error && (
        <div className="border-b border-emerald-500/25 bg-emerald-500/10 px-4 py-2 text-xs text-emerald-300">
          {notice}
        </div>
      )}

      {/* Touch File Rows (58px tall) */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {loading && (
          <div className="issh-loading-mask absolute inset-0 z-20 flex items-center justify-center backdrop-blur-[1.5px]">
            <div className="flex items-center gap-2.5 rounded-xl border border-white/15 bg-[#101622] px-5 py-2.5 text-xs font-medium text-slate-100 shadow-2xl">
              <RefreshCw className="h-4 w-4 animate-spin text-sky-400" />
              <span>{isEn ? 'Loading...' : '正在加载...'}</span>
            </div>
          </div>
        )}
        {!loading && entries.length === 0 && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 text-slate-500">
            <FolderOpen className="h-9 w-9 opacity-35" />
            <span className="text-xs font-medium tracking-wide opacity-70">
              {isEn ? 'No files' : '无文件'}
            </span>
          </div>
        )}
        <div className="min-h-0 flex-1 divide-y divide-white/5 overflow-y-auto">
        {entries.map((entry) => {
          const isDir = entry.type === 'directory';
          const isLink = entry.type === 'symlink';
          const isChecked = selectedPaths.has(entry.path);
          return (
            <div
              key={entry.path}
              onTouchStart={() => {
                if (selectMode) return;
                rowLongPressedRef.current = false;
                clearRowLongPress();
                rowLongPressTimerRef.current = window.setTimeout(() => {
                  rowLongPressedRef.current = true;
                  setSelectMode(true);
                  setSelectedPaths(new Set([entry.path]));
                }, 420);
              }}
              onTouchMove={clearRowLongPress}
              onTouchEnd={clearRowLongPress}
              onTouchCancel={clearRowLongPress}
              onClick={() => {
                if (rowLongPressedRef.current) {
                  rowLongPressedRef.current = false;
                  return;
                }
                if (selectMode) {
                  toggleSelectPath(entry.path);
                } else {
                  void handleOpen(entry);
                }
              }}
              className={`flex min-h-[58px] cursor-pointer items-center justify-between gap-3 px-4 py-2.5 transition-colors ${
                isChecked ? 'issh-file-selected bg-sky-500/15' : 'active:bg-white/5'
              }`}
            >
              <div className="flex min-w-0 items-center gap-3">
                {selectMode && (
                  <span
                    className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-md border transition ${
                      isChecked
                        ? 'border-sky-400 bg-sky-500 text-white'
                        : 'border-white/25 bg-white/5'
                    }`}
                  >
                    {isChecked && <Check className="h-3.5 w-3.5 stroke-[3]" />}
                  </span>
                )}
                <div className="shrink-0">
                  {isDir ? (
                    <FolderIcon />
                  ) : isLink ? (
                    <FolderIcon symlink />
                  ) : (
                    <FileTypeIcon filename={entry.name} />
                  )}
                </div>
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium text-slate-100">
                    {entry.name}
                  </div>
                  <div className="mt-0.5 font-mono text-[11px] text-slate-500">
                    {isDir ? '文件夹' : formatSize(entry.size)} · {formatPerm(entry.permissions)}
                  </div>
                </div>
              </div>

              {!selectMode && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setSheetEntry(entry);
                  }}
                  className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-slate-400 active:bg-white/10"
                >
                  <MoreVertical className="h-5 w-5" />
                </button>
              )}
            </div>
          );
        })}
        </div>
      </div>

      {/* Multi-select bottom action bar */}
      {selectMode && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-white/10 bg-[#0e1420] px-3 py-2">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                if (selectedPaths.size === entries.length) {
                  setSelectedPaths(new Set());
                } else {
                  setSelectedPaths(new Set(entries.map((e) => e.path)));
                }
              }}
              className="rounded-lg border border-white/15 bg-white/5 px-2.5 py-1.5 text-xs text-slate-200 active:bg-white/15"
            >
              {selectedPaths.size === entries.length && entries.length > 0 ? '取消全选' : '全选'}
            </button>
            <span className="text-xs text-slate-400">已选 {selectedPaths.size} 项</span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={selectedPaths.size === 0}
              onClick={() => void handleBatchMove()}
              className="flex items-center gap-1 rounded-lg border border-amber-500/35 bg-amber-500/15 px-2.5 py-1.5 text-xs text-amber-300 disabled:opacity-40"
            >
              <FolderInput className="h-3.5 w-3.5" /> 移动
            </button>
            <button
              type="button"
              disabled={selectedPaths.size === 0}
              onClick={() => void handleBatchDelete()}
              className="flex items-center gap-1 rounded-lg border border-rose-500/35 bg-rose-500/15 px-2.5 py-1.5 text-xs text-rose-300 disabled:opacity-40"
            >
              <Trash2 className="h-3.5 w-3.5" /> 删除
            </button>
            <button
              type="button"
              onClick={() => {
                setSelectMode(false);
                setSelectedPaths(new Set());
              }}
              className="rounded-lg p-1.5 text-slate-400 active:bg-white/10"
              title="关闭多选"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}

      {/* Bottom Action Sheet */}
      {sheetEntry && (
        <div
          onClick={() => setSheetEntry(null)}
          className="fixed inset-0 z-50 flex flex-col justify-end bg-black/60 backdrop-blur-sm"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="rounded-t-3xl border-t border-white/15 bg-[#101622] p-4 pb-[calc(1rem+env(safe-area-inset-bottom))]"
          >
            <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-white/20" />
            <div className="mb-3 truncate px-2 text-sm font-semibold text-white">
              {sheetEntry.name}
            </div>
            <div className="space-y-1.5">
              {sheetEntry.type !== 'directory' && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      const t = sheetEntry;
                      setSheetEntry(null);
                      void handleOpen(t);
                    }}
                    className="flex h-12 w-full items-center gap-3 rounded-xl px-3.5 text-sm text-sky-300 active:bg-white/10"
                  >
                    <Edit3 className="h-4 w-4" /> 编辑
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const t = sheetEntry;
                      setSheetEntry(null);
                      void handleDownload(t);
                    }}
                    className="flex h-12 w-full items-center gap-3 rounded-xl px-3.5 text-sm text-emerald-300 active:bg-white/10"
                  >
                    <Download className="h-4 w-4" /> 下载文件
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => {
                  const t = sheetEntry;
                  setSheetEntry(null);
                  void navigator.clipboard.writeText(t.path);
                  setNotice(`已复制路径: ${t.path}`);
                }}
                className="flex h-11 w-full items-center gap-3 rounded-xl px-3.5 text-sm text-slate-200 active:bg-white/10"
              >
                <ClipboardCopy className="h-4 w-4 text-slate-400" /> 复制路径
              </button>
              <button
                type="button"
                onClick={() => {
                  const t = sheetEntry;
                  setSheetEntry(null);
                  void handleMoveSingle(t);
                }}
                className="flex h-11 w-full items-center gap-3 rounded-xl px-3.5 text-sm text-amber-300 active:bg-white/10"
              >
                <FolderInput className="h-4 w-4" /> 移动到...
              </button>
              <button
                type="button"
                onClick={() => {
                  const t = sheetEntry;
                  setSheetEntry(null);
                  void handleRename(t);
                }}
                className="flex h-11 w-full items-center gap-3 rounded-xl px-3.5 text-sm text-slate-200 active:bg-white/10"
              >
                <TextCursorInput className="h-4 w-4" /> 重命名
              </button>
              <button
                type="button"
                onClick={() => {
                  const t = sheetEntry;
                  setSheetEntry(null);
                  void handleChmodSingle(t);
                }}
                className="flex h-11 w-full items-center gap-3 rounded-xl px-3.5 text-sm text-cyan-300 active:bg-white/10"
              >
                <Shield className="h-4 w-4" /> 文件权限 (chmod)...
              </button>
              <button
                type="button"
                onClick={() => {
                  const t = sheetEntry;
                  setSheetEntry(null);
                  void handleDelete(t);
                }}
                className="flex h-11 w-full items-center gap-3 rounded-xl px-3.5 text-sm text-rose-400 active:bg-rose-500/15"
              >
                <Trash2 className="h-4 w-4" /> 删除
              </button>
              <button
                type="button"
                onClick={() => {
                  const t = sheetEntry;
                  setSheetEntry(null);
                  void handleFastRemoveSingle(t);
                }}
                className="flex h-11 w-full items-center gap-3 rounded-xl px-3.5 text-sm text-rose-400 active:bg-rose-500/15"
              >
                <Zap className="h-4 w-4" /> 快速删除 (rm 命令)
              </button>
            </div>
          </div>
        </div>
      )}

      {editorFile && sessionId && (
        <FileEditorModal
          sessionId={sessionId}
          file={editorFile}
          transport={transport}
          onClose={() => setEditorFile(null)}
          onSaved={() => void loadDir(currentPath)}
        />
      )}
    </div>
  );
}
