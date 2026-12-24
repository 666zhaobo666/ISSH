import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUp,
  ChevronDown,
  ChevronRight,
  ClipboardCopy,
  Copy,
  Download,
  Edit3,
  ExternalLink,
  FilePlus,
  FolderInput,
  FolderOpen,
  FolderPlus,
  Link2,
  RefreshCw,
  Shield,
  TextCursorInput,
  Trash2,
  Upload,
  X,
  Zap,
} from 'lucide-react';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { listen } from '@tauri-apps/api/event';
import type { SftpEntry, SftpReadResult } from '@issh/core';
import type { AppSshTransport } from '../transport';
import { isTauriRuntime } from '../transport/runtime';
import { FileEditorModal } from './FileEditorModal';
import { FileTypeIcon, FolderIcon } from './FileIcons';
import { RemoteFolderPicker } from './RemoteFolderPicker';
import { useDialog } from './DialogProvider';
import { useI18n } from '../i18n';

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

function formatDateTime(ms: number): string {
  if (!ms) return '-';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatSftpError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/no such file/i.test(msg)) return '该目录或文件不存在';
  if (/permission denied/i.test(msg)) return '权限不足，无法访问该目录或文件';
  if (/not empty|directory not empty/i.test(msg)) return '目录非空，无法直接删除';
  if (/closed|eof|disconnect/i.test(msg)) return 'SFTP 连接已断开';
  return msg;
}

function getEntryTypeLabel(entry: SftpEntry, isEn = false): string {
  if (entry.type === 'directory') return isEn ? 'Folder' : '文件夹';
  if (entry.type === 'symlink') return isEn ? 'Symlink' : '软链接';
  const dot = entry.name.lastIndexOf('.');
  if (dot > 0 && dot < entry.name.length - 1) {
    return isEn
      ? `${entry.name.slice(dot + 1).toUpperCase()} File`
      : `${entry.name.slice(dot + 1).toUpperCase()} 文件`;
  }
  return isEn ? 'File' : '文件';
}

function shQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

function getAncestorPaths(path: string): string[] {
  const parts = path.split('/').filter(Boolean);
  const out = ['/'];
  let cur = '';
  for (const p of parts) {
    cur += `/${p}`;
    out.push(cur);
  }
  return out;
}

const INTERNAL_DRAG_MIME = 'application/x-issh-entries';

interface TreeNodeProps {
  path: string;
  name: string;
  depth: number;
  currentPath: string;
  expanded: Set<string>;
  childrenMap: Map<string, SftpEntry[]>;
  dropTargetPath: string | null;
  onToggle: (path: string) => void;
  onSelect: (path: string) => void;
  onDragOverDir: (path: string, e: React.DragEvent) => void;
  onDragLeaveDir: (path: string) => void;
  onDropToDir: (path: string, e: React.DragEvent) => void;
}

function DirTreeNode({
  path,
  name,
  depth,
  currentPath,
  expanded,
  childrenMap,
  dropTargetPath,
  onToggle,
  onSelect,
  onDragOverDir,
  onDragLeaveDir,
  onDropToDir,
}: TreeNodeProps) {
  const isLoaded = childrenMap.has(path);
  const isExpanded = expanded.has(path);
  const isSelected = currentPath === path;
  const isDropTarget = dropTargetPath === path;
  const subDirs = (childrenMap.get(path) ?? []).filter(
    (e) => e.type === 'directory' || e.type === 'symlink'
  );
  const hasChildren = isLoaded && subDirs.length > 0;

  return (
    <div>
      <div
        style={{ paddingLeft: `${depth * 12 + 4}px` }}
        onClick={() => onSelect(path)}
        onDragOver={(e) => onDragOverDir(path, e)}
        onDragLeave={() => onDragLeaveDir(path)}
        onDrop={(e) => onDropToDir(path, e)}
        className={`flex cursor-pointer items-center gap-1 rounded py-[2.5px] pr-2 text-[12px] leading-[18px] transition ${
          isDropTarget
            ? 'bg-sky-500/25 font-medium text-sky-200 ring-1 ring-inset ring-sky-400'
            : isSelected
              ? 'bg-sky-500/20 font-medium text-sky-200'
              : 'text-slate-200 hover:bg-white/[0.06]'
        }`}
      >
        {hasChildren ? (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onToggle(path);
            }}
            className="rounded p-0.5 text-slate-400 hover:bg-white/10 hover:text-white"
          >
            {isExpanded ? (
              <ChevronDown className="h-3 w-3" />
            ) : (
              <ChevronRight className="h-3 w-3" />
            )}
          </button>
        ) : (
          <span className="inline-block w-3.5 shrink-0" />
        )}
        <FolderIcon
          open={isExpanded || isSelected || isDropTarget}
          dimmed={!isLoaded}
          className="h-3.5 w-3.5 shrink-0"
        />
        <span className={`truncate ${!isLoaded ? 'text-slate-300' : ''}`}>{name}</span>
      </div>

      {isExpanded &&
        subDirs.map((child) => (
          <DirTreeNode
            key={child.path}
            path={child.path}
            name={child.name}
            depth={depth + 1}
            currentPath={currentPath}
            expanded={expanded}
            childrenMap={childrenMap}
            dropTargetPath={dropTargetPath}
            onToggle={onToggle}
            onSelect={onSelect}
            onDragOverDir={onDragOverDir}
            onDragLeaveDir={onDragLeaveDir}
            onDropToDir={onDropToDir}
          />
        ))}
    </div>
  );
}

type FileColKey = 'name' | 'size' | 'type' | 'mtime' | 'perm' | 'owner' | 'actions';

const FILE_COLUMNS: Array<{ key: FileColKey; label: string; enLabel: string; defaultWidth: number }> = [
  { key: 'name', label: '文件名', enLabel: 'Name', defaultWidth: 180 },
  { key: 'size', label: '大小', enLabel: 'Size', defaultWidth: 68 },
  { key: 'type', label: '类型', enLabel: 'Type', defaultWidth: 76 },
  { key: 'mtime', label: '修改时间', enLabel: 'Modified', defaultWidth: 124 },
  { key: 'perm', label: '权限', enLabel: 'Permissions', defaultWidth: 92 },
  { key: 'owner', label: '用户/组', enLabel: 'Owner/Group', defaultWidth: 88 },
  { key: 'actions', label: '操作', enLabel: 'Actions', defaultWidth: 132 },
];

interface FileManagerPaneProps {
  sessionId: string | null;
  terminalCwd: string;
  transport: AppSshTransport;
  active?: boolean;
}

export function FileManagerPane({
  sessionId,
  terminalCwd,
  transport,
  active = true,
}: FileManagerPaneProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const { confirm, prompt } = useDialog();
  const [currentPath, setCurrentPath] = useState<string>('~');
  const [pathInput, setPathInput] = useState<string>('~');
  const [editingPath, setEditingPath] = useState(false);
  const currentPathRef = useRef(currentPath);
  currentPathRef.current = currentPath;
  const [syncToast, setSyncToast] = useState<{
    kind: 'info' | 'ok' | 'err';
    text: string;
  } | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const showSyncToast = useCallback(
    (kind: 'info' | 'ok' | 'err', text: string) => {
      setSyncToast({ kind, text });
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = window.setTimeout(() => setSyncToast(null), 3200);
    },
    []
  );
  const [entries, setEntries] = useState<SftpEntry[]>([]);
  const [treeChildren, setTreeChildren] = useState<Map<string, SftpEntry[]>>(
    () => new Map()
  );
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set(['/']));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [followTerminal, setFollowTerminal] = useState(true);
  const [editingFile, setEditingFile] = useState<SftpReadResult | null>(null);
  const [transferModal, setTransferModal] = useState<{
    mode: 'move' | 'copy';
    entry: SftpEntry;
    targetDir: string;
    targetName: string;
    showBrowser: boolean;
  } | null>(null);
  const [draggingOver, setDraggingOver] = useState(false);
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set());
  const lastSelectedIdxRef = useRef<number | null>(null);
  const [dropTargetPath, setDropTargetPath] = useState<string | null>(null);
  const draggingInternalPathsRef = useRef<string[] | null>(null);
  const listContainerRef = useRef<HTMLDivElement>(null);
  const [marquee, setMarquee] = useState<{
    startX: number;
    startY: number;
    curX: number;
    curY: number;
  } | null>(null);
  const marqueeActiveRef = useRef(false);
  const marqueeBaseSelectionRef = useRef<Set<string>>(new Set());
  const [ctxMenu, setCtxMenu] = useState<{
    x: number;
    y: number;
    entry: SftpEntry | null;
  } | null>(null);
  const [colWidths, setColWidths] = useState<Record<FileColKey, number>>(() =>
    Object.fromEntries(FILE_COLUMNS.map((c) => [c.key, c.defaultWidth])) as Record<
      FileColKey,
      number
    >
  );
  const colResizeRef = useRef<{
    key: FileColKey;
    startX: number;
    startWidth: number;
  } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onMouseMove = (e: MouseEvent) => {
      const r = colResizeRef.current;
      if (!r) return;
      const nextWidth = Math.max(48, r.startWidth + (e.clientX - r.startX));
      setColWidths((prev) => ({ ...prev, [r.key]: nextWidth }));
    };
    const onMouseUp = () => {
      colResizeRef.current = null;
      document.body.style.cursor = '';
    };
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    return () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };
  }, []);

  const startColResize = (key: FileColKey, e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    colResizeRef.current = {
      key,
      startX: e.clientX,
      startWidth: colWidths[key],
    };
    document.body.style.cursor = 'col-resize';
  };

  const treeCacheRef = useRef<Map<string, SftpEntry[]>>(new Map());
  const homeDirRef = useRef<string | null>(null);
  const loadSeqRef = useRef(0);
  const prevSessionIdRef = useRef<string | null>(null);
  const hasLoadedSessionRef = useRef(false);
  const lastFollowedCwdRef = useRef<string | null>(null);

  const loadTreeNode = useCallback(
    async (dirPath: string) => {
      if (!sessionId || treeCacheRef.current.has(dirPath)) return;
      const targetSessionId = sessionId;
      try {
        const list = await transport.sftpList(targetSessionId, dirPath);
        if (prevSessionIdRef.current !== targetSessionId) return;
        treeCacheRef.current.set(dirPath, list);
        setTreeChildren(new Map(treeCacheRef.current));
      } catch {
        // ignore permission errors on individual tree nodes
      }
    },
    [sessionId, transport]
  );

  const loadDir = useCallback(
    async (targetPath: string, forceRefresh = false) => {
      if (!sessionId) return;
      const seq = ++loadSeqRef.current;
      setError(null);

      // Resolve '~' from cache if already known
      const normalizedTarget =
        targetPath === '~' && homeDirRef.current ? homeDirRef.current : targetPath;

      // Instant open if already cached and not forcing refresh
      if (
        !forceRefresh &&
        normalizedTarget.startsWith('/') &&
        treeCacheRef.current.has(normalizedTarget)
      ) {
        const cached = treeCacheRef.current.get(normalizedTarget)!;
        setCurrentPath(normalizedTarget);
        setPathInput(normalizedTarget);
        setEntries(cached);
        setLoading(false);
        return;
      }

      setLoading(true);
      try {
        let effectiveTarget = normalizedTarget;
        if (effectiveTarget === '~' || effectiveTarget.startsWith('~/')) {
          let home = homeDirRef.current;
          if (!home) {
            home = await transport.sftpRealpath(sessionId, '~');
            homeDirRef.current = home;
          }
          effectiveTarget =
            effectiveTarget === '~'
              ? home
              : `${home.replace(/\/+$/, '')}/${effectiveTarget.slice(2)}`;
        }

        const resolved = effectiveTarget.startsWith('/')
          ? effectiveTarget
          : await transport.sftpRealpath(sessionId, effectiveTarget);

        if (seq !== loadSeqRef.current) return;

        if (targetPath === '~') {
          homeDirRef.current = resolved;
        }

        if (!forceRefresh && treeCacheRef.current.has(resolved)) {
          const cached = treeCacheRef.current.get(resolved)!;
          setCurrentPath(resolved);
          setPathInput(resolved);
          setEntries(cached);
          setLoading(false);
          return;
        }

        const list = await transport.sftpList(sessionId, resolved);
        if (seq !== loadSeqRef.current) return;

        setCurrentPath(resolved);
        setPathInput(resolved);
        setEntries(list);

        treeCacheRef.current.set(resolved, list);
        setTreeChildren(new Map(treeCacheRef.current));

        const ancestors = getAncestorPaths(resolved);
        setExpandedDirs((prev) => {
          const next = new Set(prev);
          for (const a of ancestors) next.add(a);
          return next;
        });
        for (const a of ancestors) {
          if (a !== resolved && !treeCacheRef.current.has(a)) {
            void loadTreeNode(a);
          }
        }
      } catch (err) {
        if (seq === loadSeqRef.current) {
          setError(formatSftpError(err));
        }
      } finally {
        if (seq === loadSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [sessionId, transport, loadTreeNode]
  );

  useEffect(() => {
    const sessionChanged = prevSessionIdRef.current !== sessionId;
    if (sessionChanged) {
      prevSessionIdRef.current = sessionId;
      hasLoadedSessionRef.current = false;
      lastFollowedCwdRef.current = null;
      loadSeqRef.current += 1;
      homeDirRef.current = null;
      treeCacheRef.current.clear();
      setTreeChildren(new Map());
      setExpandedDirs(new Set(['/']));
      setSelectedPaths(new Set());
      lastSelectedIdxRef.current = null;
      setEditingFile(null);
      setTransferModal(null);
      setCtxMenu(null);
      setMarquee(null);
      setDropTargetPath(null);
      setError(null);
      setEntries([]);
      setCurrentPath('~');
      setPathInput('~');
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
      void loadDir(terminalCwd || '~', true);
    } else if (
      followTerminal &&
      terminalCwd &&
      terminalCwd !== lastFollowedCwdRef.current
    ) {
      lastFollowedCwdRef.current = terminalCwd;
      void loadDir(terminalCwd);
    }
  }, [sessionId, terminalCwd, followTerminal, active, loadDir]);

  const handleToggleTree = (path: string) => {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(path)) {
        next.delete(path);
      } else {
        next.add(path);
        if (!treeChildren.has(path)) {
          void loadTreeNode(path);
        }
      }
      return next;
    });
  };

  const handleOpenEntry = async (entry: SftpEntry) => {
    if (!sessionId) return;
    if (entry.type === 'directory') {
      await loadDir(entry.path);
      return;
    }
    try {
      const result = await transport.sftpRead(sessionId, entry.path);
      setEditingFile(result);
    } catch (err) {
      setError(formatSftpError(err));
    }
  };

  const handleGoUp = () => {
    if (currentPath === '/' || !currentPath) return;
    const parent = currentPath.replace(/\/[^/]+\/?$/, '') || '/';
    void loadDir(parent);
  };

  const handleMkdir = async () => {
    if (!sessionId) return;
    const name = await prompt({
      title: '新建文件夹',
      placeholder: '输入文件夹名称',
      confirmText: '创建',
    });
    if (!name?.trim()) return;
    const target =
      currentPath === '/' ? `/${name.trim()}` : `${currentPath}/${name.trim()}`;
    await transport.sftpMkdir(sessionId, target);
    void loadDir(currentPath, true);
  };

  const handleTransferSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sessionId || !transferModal) return;
    const { mode, entry, targetDir, targetName } = transferModal;
    const cleanDir = targetDir.trim().replace(/\/+$/, '') || '/';
    const cleanName = targetName.trim() || entry.name;
    const destPath = cleanDir === '/' ? `/${cleanName}` : `${cleanDir}/${cleanName}`;

    if (destPath === entry.path) {
      setTransferModal(null);
      return;
    }

    setLoading(true);
    setError(null);
    try {
      if (mode === 'move') {
        try {
          await transport.sftpRename(sessionId, entry.path, destPath);
        } catch {
          const res = await transport.exec(
            sessionId,
            `mv -f ${shQuote(entry.path)} ${shQuote(destPath)}`
          );
          if (res.exitCode !== 0) {
            throw new Error(res.stderr || '移动失败');
          }
        }
      } else {
        const res = await transport.exec(
          sessionId,
          `cp -r ${shQuote(entry.path)} ${shQuote(destPath)}`
        );
        if (res.exitCode !== 0) {
          throw new Error(res.stderr || '复制失败');
        }
      }
      setTransferModal(null);
      treeCacheRef.current.delete(cleanDir);
      await loadDir(currentPath, true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleRename = async (entry: SftpEntry) => {
    if (!sessionId) return;
    const nextName = await prompt({
      title: '重命名',
      defaultValue: entry.name,
      confirmText: '确定',
    });
    if (!nextName?.trim() || nextName.trim() === entry.name) return;
    const dir = entry.path.slice(0, entry.path.length - entry.name.length);
    await transport.sftpRename(sessionId, entry.path, `${dir}${nextName.trim()}`);
    void loadDir(currentPath, true);
  };

  const handleDelete = async (entry: SftpEntry) => {
    if (!sessionId) return;
    const ok = await confirm({
      title: '删除确认',
      message: `确定删除「${entry.name}」吗？此操作不可撤销。`,
      confirmText: '删除',
      danger: true,
    });
    if (!ok) return;
    try {
      await transport.sftpRemove(sessionId, entry.path, entry.type === 'directory');
      void loadDir(currentPath, true);
    } catch (err) {
      setError(formatSftpError(err));
    }
  };

  const handleDownload = async (entry: SftpEntry) => {
    if (!sessionId || entry.type === 'directory') return;
    try {
      const result = await transport.sftpDownload(sessionId, entry.path, entry.name);
      const isPath = result.includes('/') || result.includes('\\');
      showSyncToast('ok', isPath ? `已保存到: ${result}` : `已开始下载: ${entry.name}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const uploadFiles = useCallback(
    async (files: FileList | null) => {
      if (!sessionId || !files || files.length === 0) return;
      setLoading(true);
      setError(null);
      try {
        for (const f of Array.from(files)) {
          const buf = new Uint8Array(await f.arrayBuffer());
          const remote =
            currentPath === '/' ? `/${f.name}` : `${currentPath}/${f.name}`;
          await transport.sftpWrite(sessionId, remote, buf);
        }
        await loadDir(currentPath, true);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [sessionId, currentPath, transport, loadDir]
  );

  // Tauri 2.0 native OS file drag-and-drop listener
  useEffect(() => {
    if (!active || !sessionId || !isTauriRuntime()) {
      setDraggingOver(false);
      return;
    }
    let unlisten: (() => void) | undefined;
    let cancelled = false;

    void getCurrentWebview()
      .onDragDropEvent(async (event) => {
        if (cancelled) return;
        if (event.payload.type === 'enter' || event.payload.type === 'over') {
          setDraggingOver(true);
        } else if (event.payload.type === 'leave') {
          setDraggingOver(false);
        } else if (event.payload.type === 'drop') {
          setDraggingOver(false);
          const paths = event.payload.paths;
          if (!paths || paths.length === 0) return;
          setLoading(true);
          setError(null);
          try {
            for (const localPath of paths) {
              await transport.sftpUploadLocalFile(
                sessionId,
                localPath,
                currentPath
              );
            }
            await loadDir(currentPath, true);
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
          } finally {
            setLoading(false);
          }
        }
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => {
        // Ignore in non-Tauri browser preview
      });

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [active, sessionId, currentPath, transport, loadDir]);

  // Listen for external-editor auto-sync events from Rust watcher
  useEffect(() => {
    if (!sessionId || !isTauriRuntime()) return;
    let unlisten: (() => void) | null = null;
    void listen<{
      sessionId: string;
      remotePath: string;
      fileName: string;
      status: 'synced' | 'error';
      message?: string;
    }>('sftp-external-sync', (ev) => {
      if (ev.payload.sessionId !== sessionId) return;
      if (ev.payload.status === 'synced') {
        showSyncToast('ok', `已自动回传: ${ev.payload.fileName}`);
        void loadDir(currentPathRef.current);
      } else {
        showSyncToast(
          'err',
          `回传失败 (${ev.payload.fileName}): ${ev.payload.message ?? '未知错误'}`
        );
      }
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, [sessionId, loadDir, showSyncToast]);

  const handleOpenExternal = async (entry: SftpEntry) => {
    if (!sessionId) return;
    try {
      await transport.sftpOpenExternalEditor(sessionId, entry.path);
      showSyncToast(
        'info',
        `已用外部程序打开 ${entry.name}，保存后将自动回传服务器`
      );
    } catch (err) {
      setError(formatSftpError(err));
    }
  };

  // Clear selection whenever current directory changes
  useEffect(() => {
    setSelectedPaths(new Set());
    lastSelectedIdxRef.current = null;
  }, [currentPath, sessionId]);

  const handleRowClick = (
    entry: SftpEntry,
    index: number,
    e: React.MouseEvent
  ) => {
    // Ignore clicks originating from action buttons
    if ((e.target as HTMLElement).closest('button')) return;
    const isMeta = e.ctrlKey || e.metaKey;
    if (e.shiftKey && lastSelectedIdxRef.current !== null) {
      const start = Math.min(lastSelectedIdxRef.current, index);
      const end = Math.max(lastSelectedIdxRef.current, index);
      setSelectedPaths((prev) => {
        const next = isMeta ? new Set(prev) : new Set<string>();
        for (let i = start; i <= end; i++) {
          if (entries[i]) next.add(entries[i].path);
        }
        return next;
      });
    } else if (isMeta) {
      setSelectedPaths((prev) => {
        const next = new Set(prev);
        if (next.has(entry.path)) next.delete(entry.path);
        else next.add(entry.path);
        return next;
      });
      lastSelectedIdxRef.current = index;
    } else {
      setSelectedPaths(new Set([entry.path]));
      lastSelectedIdxRef.current = index;
    }
  };

  // Close context menu on outside click, scroll, or Escape
  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => setCtxMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCtxMenu(null);
    };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [ctxMenu]);

  const handleNewFile = async () => {
    if (!sessionId) return;
    const name = await prompt({
      title: '新建文件',
      placeholder: '请输入文件名（如 .env 或 notes.txt）',
      confirmText: '创建',
    });
    if (!name?.trim()) return;
    const target =
      currentPath === '/' ? `/${name.trim()}` : `${currentPath}/${name.trim()}`;
    try {
      await transport.sftpWrite(sessionId, target, new Uint8Array());
      treeCacheRef.current.delete(currentPath);
      await loadDir(currentPath, true);
      showSyncToast('ok', `已创建文件 ${name.trim()}`);
    } catch (err) {
      setError(formatSftpError(err));
    }
  };

  const handleChmod = async (targets: SftpEntry[]) => {
    if (!sessionId || targets.length === 0) return;
    const defaultMode =
      targets.length === 1
        ? (targets[0].permissions & 0o777).toString(8).padStart(3, '0')
        : '755';
    const mode = await prompt({
      title:
        targets.length === 1
          ? `修改权限 - ${targets[0].name}`
          : `批量修改权限 (${targets.length} 项)`,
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
      const cmd = `chmod ${cleanMode} ${targets.map((t) => shQuote(t.path)).join(' ')}`;
      const res = await transport.exec(sessionId, cmd, { timeoutMs: 15000 });
      if (res.exitCode !== 0) {
        throw new Error(res.stderr?.trim() || `chmod 失败 (exit ${res.exitCode})`);
      }
      treeCacheRef.current.delete(currentPath);
      await loadDir(currentPath, true);
      showSyncToast('ok', `已将权限修改为 ${cleanMode}`);
    } catch (err) {
      setError(formatSftpError(err));
    }
  };

  const handleFastRemove = async (targets: SftpEntry[]) => {
    if (!sessionId || targets.length === 0) return;
    const label =
      targets.length === 1 ? `「${targets[0].name}」` : `选中的 ${targets.length} 个项目`;
    const ok = await confirm({
      title: '快速删除 (rm -rf)',
      message: `确定使用 rm -rf 强制删除 ${label} 吗？此操作不可撤销！`,
      confirmText: '强制删除',
      danger: true,
    });
    if (!ok) return;
    try {
      const cmd = `rm -rf -- ${targets.map((t) => shQuote(t.path)).join(' ')}`;
      const res = await transport.exec(sessionId, cmd, { timeoutMs: 30000 });
      if (res.exitCode !== 0) {
        throw new Error(res.stderr?.trim() || `rm 失败 (exit ${res.exitCode})`);
      }
      setSelectedPaths(new Set());
      treeCacheRef.current.delete(currentPath);
      await loadDir(currentPath, true);
      showSyncToast('ok', `已快速删除 ${targets.length} 项`);
    } catch (err) {
      setError(formatSftpError(err));
    }
  };

  const handleBatchMovePrompt = async (targets: SftpEntry[]) => {
    if (!sessionId || targets.length === 0) return;
    const dest = await prompt({
      title: `移动 ${targets.length} 项到目录`,
      defaultValue: currentPath,
      placeholder: '请输入目标目录路径，如 /root/backup',
      confirmText: '移动',
    });
    if (!dest?.trim()) return;
    await handleMoveEntriesToDir(
      targets.map((t) => t.path),
      dest.trim()
    );
  };

  const openContextMenu = (e: React.MouseEvent, entry: SftpEntry | null) => {
    e.preventDefault();
    e.stopPropagation();
    if (entry && !selectedPaths.has(entry.path)) {
      setSelectedPaths(new Set([entry.path]));
    }
    const menuW = 200;
    const menuH = entry ? 370 : 185;
    const x = Math.min(e.clientX, window.innerWidth - menuW - 8);
    const y = Math.min(e.clientY, window.innerHeight - menuH - 8);
    setCtxMenu({ x: Math.max(8, x), y: Math.max(8, y), entry });
  };

  const handleBatchDelete = async () => {
    if (!sessionId || selectedPaths.size === 0) return;
    const targets = entries.filter((e) => selectedPaths.has(e.path));
    if (targets.length === 0) return;
    const ok = await confirm({
      title: '批量删除',
      message: `确定永久删除选中的 ${targets.length} 个项目吗？此操作不可撤销。`,
      confirmText: '删除',
      danger: true,
    });
    if (!ok) return;
    try {
      for (const t of targets) {
        await transport.sftpRemove(sessionId, t.path, t.type === 'directory');
      }
      setSelectedPaths(new Set());
      treeCacheRef.current.delete(currentPath);
      await loadDir(currentPath, true);
      showSyncToast('ok', `已删除 ${targets.length} 个项目`);
    } catch (err) {
      setError(formatSftpError(err));
    }
  };

  const handleMoveEntriesToDir = useCallback(
    async (srcPaths: string[], targetDir: string) => {
      if (!sessionId || srcPaths.length === 0) return;
      const cleanTarget = targetDir.replace(/\/+$/, '') || '/';
      let moved = 0;
      try {
        for (const src of srcPaths) {
          const cleanSrc = src.replace(/\/+$/, '');
          const baseName = cleanSrc.split('/').pop();
          if (!baseName) continue;
          const dst = cleanTarget === '/' ? `/${baseName}` : `${cleanTarget}/${baseName}`;
          // Skip moving into itself or its own subtree or same location
          if (dst === cleanSrc || cleanTarget === cleanSrc || cleanTarget.startsWith(`${cleanSrc}/`)) {
            continue;
          }
          await transport.sftpRename(sessionId, cleanSrc, dst);
          moved += 1;
        }
        if (moved > 0) {
          setSelectedPaths(new Set());
          treeCacheRef.current.delete(currentPath);
          treeCacheRef.current.delete(cleanTarget);
          await loadDir(currentPath, true);
          showSyncToast('ok', `已移动 ${moved} 项到 ${cleanTarget}`);
        }
      } catch (err) {
        setError(formatSftpError(err));
      }
    },
    [sessionId, currentPath, transport, loadDir, showSyncToast]
  );

  const isInternalDrag = (e: React.DragEvent) =>
    draggingInternalPathsRef.current !== null ||
    e.dataTransfer.types.includes(INTERNAL_DRAG_MIME);

  const handleDragOverDir = useCallback((dirPath: string, e: React.DragEvent) => {
    if (!isInternalDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';
    setDropTargetPath((prev) => (prev === dirPath ? prev : dirPath));
  }, []);

  const handleDragLeaveDir = useCallback((dirPath: string) => {
    setDropTargetPath((prev) => (prev === dirPath ? null : prev));
  }, []);

  const handleDropToDir = useCallback(
    (dirPath: string, e: React.DragEvent) => {
      if (!isInternalDrag(e)) return;
      e.preventDefault();
      e.stopPropagation();
      setDropTargetPath(null);
      let paths: string[] = draggingInternalPathsRef.current ?? [];
      if (paths.length === 0) {
        try {
          const raw = e.dataTransfer.getData(INTERNAL_DRAG_MIME);
          if (raw) paths = JSON.parse(raw) as string[];
        } catch {
          // ignore
        }
      }
      draggingInternalPathsRef.current = null;
      if (paths.length > 0) {
        void handleMoveEntriesToDir(paths, dirPath);
      }
    },
    [handleMoveEntriesToDir]
  );

  // Marquee drag-selection inside the file list container
  useEffect(() => {
    if (!marquee) return;
    const onMouseMove = (e: MouseEvent) => {
      const container = listContainerRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      const curX = e.clientX - rect.left + container.scrollLeft;
      const curY = e.clientY - rect.top + container.scrollTop;
      setMarquee((prev) => (prev ? { ...prev, curX, curY } : null));

      const left = Math.min(marquee.startX, curX);
      const right = Math.max(marquee.startX, curX);
      const top = Math.min(marquee.startY, curY);
      const bottom = Math.max(marquee.startY, curY);
      if (right - left > 4 || bottom - top > 4) {
        marqueeActiveRef.current = true;
      }
      if (!marqueeActiveRef.current) return;

      const next = new Set(marqueeBaseSelectionRef.current);
      const rows = container.querySelectorAll<HTMLTableRowElement>('tr[data-entry-path]');
      for (const row of rows) {
        const r = row.getBoundingClientRect();
        const rLeft = r.left - rect.left + container.scrollLeft;
        const rRight = r.right - rect.left + container.scrollLeft;
        const rTop = r.top - rect.top + container.scrollTop;
        const rBottom = r.bottom - rect.top + container.scrollTop;
        const intersects =
          rLeft <= right && rRight >= left && rTop <= bottom && rBottom >= top;
        const p = row.dataset.entryPath;
        if (p && intersects) next.add(p);
      }
      setSelectedPaths(next);
    };
    const onMouseUp = () => {
      setMarquee(null);
      window.setTimeout(() => {
        marqueeActiveRef.current = false;
      }, 0);
    };
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    return () => {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };
  }, [marquee]);

  if (!sessionId) {
    return <div className="h-full" />;
  }

  return (
    <div
      onDragOver={(e) => {
        if (isInternalDrag(e)) return;
        e.preventDefault();
        setDraggingOver(true);
      }}
      onDragLeave={() => setDraggingOver(false)}
      onDrop={(e) => {
        if (isInternalDrag(e)) return;
        e.preventDefault();
        setDraggingOver(false);
        void uploadFiles(e.dataTransfer.files);
      }}
      className={`relative flex h-full flex-col bg-[#0d121c] text-xs ${
        draggingOver ? 'ring-2 ring-inset ring-sky-400' : ''
      }`}
    >
      {/* Toolbar */}
      <div className="flex items-center gap-1.5 border-b border-white/10 px-2 py-1">
        <button
          type="button"
          onClick={handleGoUp}
          className="rounded p-1 text-slate-400 hover:bg-white/10 hover:text-white"
          title="上级目录"
        >
          <ArrowUp className="h-3.5 w-3.5" />
        </button>

        {editingPath ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setEditingPath(false);
              void loadDir(pathInput);
            }}
            className="flex-1"
          >
            <input
              autoFocus={false}
              value={pathInput}
              onChange={(e) => setPathInput(e.target.value)}
              onBlur={() => setEditingPath(false)}
              className="w-full rounded border border-sky-500 bg-[#090d14] px-2.5 py-1 font-mono text-[11px] text-slate-200 outline-none"
            />
          </form>
        ) : (
          <div
            onClick={() => setEditingPath(true)}
            className="flex min-w-0 flex-1 cursor-text items-center gap-0.5 overflow-x-auto rounded border border-white/10 bg-[#090d14] px-2 py-1 font-mono text-[11px]"
            title="点击任意层级快速跳转，点击空白处可手动输入路径"
          >
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                void loadDir('/');
              }}
              className="shrink-0 rounded px-1 text-slate-300 hover:bg-white/10 hover:text-sky-300"
            >
              /
            </button>
            {currentPath
              .split('/')
              .filter(Boolean)
              .map((seg, idx, arr) => {
                const target = '/' + arr.slice(0, idx + 1).join('/');
                return (
                  <span key={target} className="flex shrink-0 items-center">
                    {idx > 0 && <span className="text-slate-500">/</span>}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void loadDir(target);
                      }}
                      className="rounded px-1 text-slate-200 hover:bg-white/10 hover:text-sky-300"
                    >
                      {seg}
                    </button>
                  </span>
                );
              })}
          </div>
        )}

        {selectedPaths.size > 0 && (
          <div className="flex items-center gap-1 rounded border border-sky-500/35 bg-sky-500/15 px-2 py-0.5 text-[11px] text-sky-300">
            <span>{isEn ? `${selectedPaths.size} selected` : `已选 ${selectedPaths.size} 项`}</span>
            <button
              type="button"
              onClick={() => void handleBatchDelete()}
              className="rounded p-0.5 text-rose-400 hover:bg-rose-500/20"
              title={isEn ? 'Delete selected' : '批量删除选中项'}
            >
              <Trash2 className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={() => setSelectedPaths(new Set())}
              className="rounded p-0.5 text-slate-400 hover:bg-white/10 hover:text-white"
              title={isEn ? 'Clear selection' : '取消选择'}
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}

        <button
          type="button"
          onClick={() => setFollowTerminal((v) => !v)}
          className={`flex items-center gap-1 rounded border px-2 py-1 text-[11px] transition ${
            followTerminal
              ? 'border-sky-500/40 bg-sky-500/15 text-sky-300'
              : 'border-white/10 bg-white/5 text-slate-400'
          }`}
          title={isEn ? 'Follow terminal working directory' : '跟随终端 cd 切换目录'}
        >
          <Link2 className="h-3 w-3" />
          <span>{isEn ? 'Follow CWD' : '跟随终端'}</span>
        </button>

        <button
          type="button"
          onClick={() => void handleMkdir()}
          className="rounded p-1 text-slate-400 hover:bg-white/10 hover:text-white"
          title={isEn ? 'New Folder' : '新建文件夹'}
        >
          <FolderPlus className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          className="rounded p-1 text-slate-400 hover:bg-white/10 hover:text-white"
          title={isEn ? 'Upload files (drag & drop supported)' : '上传文件 (也支持直接拖拽)'}
        >
          <Upload className="h-3.5 w-3.5" />
        </button>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => void uploadFiles(e.target.files)}
        />

        <button
          type="button"
          onClick={() => void loadDir(currentPath, true)}
          className="rounded p-1 text-slate-400 hover:bg-white/10 hover:text-white"
          title={isEn ? 'Refresh' : '刷新'}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {error && (
        <div className="border-b border-rose-500/20 bg-rose-500/10 px-3 py-1 text-[11px] text-rose-300">
          {error}
        </div>
      )}

      {/* Split View: Directory Tree (Left) + File List (Right) */}
      <div className="flex min-h-0 flex-1">
        {/* Directory Tree (hidden on mobile phones for clean full-width file list) */}
        <div className="hidden w-40 shrink-0 overflow-y-auto border-r border-white/10 bg-[#0a0e17] p-1.5 md:block">
          <DirTreeNode
            path="/"
            name="/"
            depth={0}
            currentPath={currentPath}
            expanded={expandedDirs}
            childrenMap={treeChildren}
            dropTargetPath={dropTargetPath}
            onToggle={handleToggleTree}
            onSelect={(p) => void loadDir(p)}
            onDragOverDir={handleDragOverDir}
            onDragLeaveDir={handleDragLeaveDir}
            onDropToDir={handleDropToDir}
          />
        </div>

        {/* File List (supports click/Ctrl/Shift multi-select, marquee drag-select, and drag-to-folder move) */}
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {loading && (
            <div className="absolute inset-x-0 bottom-0 top-7 z-20 flex items-center justify-center bg-[#0d121c]/65 backdrop-blur-[1.5px]">
              <div className="flex items-center gap-2.5 rounded-xl border border-white/15 bg-[#101622]/95 px-5 py-2.5 text-xs font-medium text-slate-100 shadow-2xl">
                <RefreshCw className="h-4 w-4 animate-spin text-sky-400" />
                <span>{isEn ? 'Loading...' : '正在加载...'}</span>
              </div>
            </div>
          )}
          {!loading && entries.length === 0 && (
            <div className="pointer-events-none absolute inset-0 top-8 flex flex-col items-center justify-center gap-2 text-slate-500">
              <FolderOpen className="h-9 w-9 opacity-35" />
              <span className="text-xs font-medium tracking-wide opacity-70">
                {isEn ? 'No files' : '无文件'}
              </span>
            </div>
          )}
          <div
            ref={listContainerRef}
            onMouseDown={(e) => {
              if (e.button !== 0) return;
              const target = e.target as HTMLElement;
              // Don't start marquee on header, buttons, scrollbar, or when dragging an already-selected row
              if (target.closest('thead') || target.closest('button')) return;
              const row = target.closest<HTMLTableRowElement>('tr[data-entry-path]');
              if (row && row.dataset.entryPath && selectedPaths.has(row.dataset.entryPath)) {
                return;
              }
              const container = listContainerRef.current;
              if (!container) return;
              const rect = container.getBoundingClientRect();
              const startX = e.clientX - rect.left + container.scrollLeft;
              const startY = e.clientY - rect.top + container.scrollTop;
              marqueeActiveRef.current = false;
              marqueeBaseSelectionRef.current =
                e.ctrlKey || e.metaKey ? new Set(selectedPaths) : new Set();
              setMarquee({ startX, startY, curX: startX, curY: startY });
            }}
            onClick={(e) => {
              if (marqueeActiveRef.current) return;
              if (!(e.target as HTMLElement).closest('tr[data-entry-path]')) {
                setSelectedPaths(new Set());
              }
            }}
            onContextMenu={(e) => {
              if (!(e.target as HTMLElement).closest('tr[data-entry-path]')) {
                openContextMenu(e, null);
              }
            }}
            className="relative min-w-0 flex-1 select-none overflow-auto"
          >
            {marquee &&
              (Math.abs(marquee.curX - marquee.startX) > 4 ||
                Math.abs(marquee.curY - marquee.startY) > 4) && (
                <div
                  style={{
                    left: Math.min(marquee.startX, marquee.curX),
                    top: Math.min(marquee.startY, marquee.curY),
                    width: Math.abs(marquee.curX - marquee.startX),
                    height: Math.abs(marquee.curY - marquee.startY),
                  }}
                  className="pointer-events-none absolute z-30 rounded-[2px] border border-sky-400 bg-sky-500/20"
                />
              )}
          <table
            style={{
              width: Object.values(colWidths).reduce((a, b) => a + b, 0),
            }}
            className="min-w-full table-fixed border-collapse text-left text-[12px] leading-[18px]"
          >
            <colgroup>
              {FILE_COLUMNS.map((col) => (
                <col key={col.key} style={{ width: colWidths[col.key] }} />
              ))}
            </colgroup>
            <thead className="sticky top-0 z-10 select-none whitespace-nowrap bg-[#101622] text-[11.5px] font-semibold text-slate-300">
              <tr className="border-b border-white/15">
                {FILE_COLUMNS.map((col, idx) => (
                  <th
                    key={col.key}
                    className={`relative px-2 py-1 ${
                      idx < FILE_COLUMNS.length - 1 ? 'border-r border-white/15' : ''
                    }`}
                  >
                    <span className="truncate">{isEn ? col.enLabel : col.label}</span>
                    <span
                      onMouseDown={(e) => startColResize(col.key, e)}
                      className="absolute -right-1 top-0 z-10 h-full w-2 cursor-col-resize hover:bg-sky-400/50"
                      title={isEn ? 'Drag to resize column' : '拖动调整列宽'}
                    />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {entries.map((entry, rowIdx) => {
                const isDir = entry.type === 'directory';
                const isSymlink = entry.type === 'symlink';
                const isSelected = selectedPaths.has(entry.path);
                const isDropHere = (isDir || isSymlink) && dropTargetPath === entry.path;
                const ownerGroup =
                  entry.owner || entry.group
                    ? `${entry.owner ?? '-'}/${entry.group ?? '-'}`
                    : '-';
                return (
                  <tr
                    key={entry.path}
                    data-entry-path={entry.path}
                    draggable={isSelected}
                    onClick={(e) => handleRowClick(entry, rowIdx, e)}
                    onContextMenu={(e) => openContextMenu(e, entry)}
                    onDoubleClick={() => void handleOpenEntry(entry)}
                    onDragStart={(e) => {
                      const paths = selectedPaths.has(entry.path)
                        ? Array.from(selectedPaths)
                        : [entry.path];
                      if (!selectedPaths.has(entry.path)) {
                        setSelectedPaths(new Set(paths));
                      }
                      draggingInternalPathsRef.current = paths;
                      e.dataTransfer.setData(INTERNAL_DRAG_MIME, JSON.stringify(paths));
                      e.dataTransfer.effectAllowed = 'move';
                    }}
                    onDragEnd={() => {
                      draggingInternalPathsRef.current = null;
                      setDropTargetPath(null);
                    }}
                    onDragOver={
                      isDir || isSymlink
                        ? (e) => handleDragOverDir(entry.path, e)
                        : undefined
                    }
                    onDragLeave={
                      isDir || isSymlink
                        ? () => handleDragLeaveDir(entry.path)
                        : undefined
                    }
                    onDrop={
                      isDir || isSymlink
                        ? (e) => handleDropToDir(entry.path, e)
                        : undefined
                    }
                    className={`group cursor-pointer border-b border-white/5 transition-colors ${
                      isDropHere
                        ? 'bg-sky-500/25 ring-1 ring-inset ring-sky-400'
                        : isSelected
                          ? 'issh-file-selected bg-sky-500/20'
                          : 'even:bg-white/[0.025] hover:bg-sky-500/10'
                    }`}
                  >
                    <td className="flex items-center gap-1.5 truncate px-2 py-[3px] text-slate-100">
                      {isDir ? (
                        <FolderIcon className="h-3.5 w-3.5 shrink-0" />
                      ) : isSymlink ? (
                        <FolderIcon symlink className="h-3.5 w-3.5 shrink-0" />
                      ) : (
                        <FileTypeIcon filename={entry.name} className="h-3.5 w-3.5 shrink-0" />
                      )}
                      <span className="truncate font-normal" title={entry.name}>
                        {entry.name}
                      </span>
                    </td>
                    <td className="truncate px-2 py-[3px] font-mono text-[11.5px] tabular-nums text-slate-300">
                      {isDir ? '-' : formatSize(entry.size)}
                    </td>
                    <td className="truncate px-2 py-[3px] text-[11.5px] text-slate-300">
                      {getEntryTypeLabel(entry, isEn)}
                    </td>
                    <td className="truncate px-2 py-[3px] font-mono text-[11.5px] tabular-nums text-slate-300">
                      {formatDateTime(entry.modifiedAt)}
                    </td>
                    <td className="truncate px-2 py-[3px] font-mono text-[11.5px] text-slate-300">
                      {formatPerm(entry.permissions)}
                    </td>
                    <td
                      className="truncate px-2 py-[3px] text-[11.5px] text-slate-300"
                      title={ownerGroup}
                    >
                      {ownerGroup}
                    </td>
                    <td className="px-2 py-[2px]">
                      <div className="inline-flex items-center gap-0.5 opacity-80 group-hover:opacity-100">
                        {!isDir && (
                          <>
                            <button
                              type="button"
                              onClick={() => void handleOpenEntry(entry)}
                              className="rounded p-1 text-sky-300 hover:bg-white/10"
                              title="编辑"
                            >
                              <Edit3 className="h-3 w-3" />
                            </button>
                            {isTauriRuntime() && (
                              <button
                                type="button"
                                onClick={() => void handleOpenExternal(entry)}
                                className="rounded p-1 text-violet-300 hover:bg-white/10"
                                title="用本地外部程序编辑（保存自动回传）"
                              >
                                <ExternalLink className="h-3 w-3" />
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => void handleDownload(entry)}
                              className="rounded p-1 text-emerald-300 hover:bg-white/10"
                              title="下载"
                            >
                              <Download className="h-3 w-3" />
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          onClick={() =>
                            setTransferModal({
                              mode: 'move',
                              entry,
                              targetDir: currentPath,
                              targetName: entry.name,
                              showBrowser: true,
                            })
                          }
                          className="rounded p-1 text-amber-300 hover:bg-white/10"
                          title="移动到指定目录"
                        >
                          <FolderInput className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setTransferModal({
                              mode: 'copy',
                              entry,
                              targetDir: currentPath,
                              targetName: entry.name,
                              showBrowser: true,
                            })
                          }
                          className="rounded p-1 text-indigo-300 hover:bg-white/10"
                          title="复制到指定目录"
                        >
                          <Copy className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleRename(entry)}
                          className="rounded p-1 text-slate-300 hover:bg-white/10"
                          title="重命名"
                        >
                          <TextCursorInput className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDelete(entry)}
                          className="rounded p-1 text-rose-400 hover:bg-white/10"
                          title="删除"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          </div>
        </div>
      </div>

      {ctxMenu && (() => {
        const selectedList = entries.filter((e) => selectedPaths.has(e.path));
        const targets =
          selectedList.length > 0
            ? selectedList
            : ctxMenu.entry
              ? [ctxMenu.entry]
              : [];
        const single = targets.length === 1 ? targets[0] : null;
        const singleIsFile = Boolean(single && single.type !== 'directory');
        const downloadableFiles = targets.filter((t) => t.type !== 'directory');

        return (
          <div
            style={{ left: ctxMenu.x, top: ctxMenu.y }}
            onClick={(e) => e.stopPropagation()}
            className="fixed z-50 w-48 rounded-lg border border-white/15 bg-[#111827] py-1 text-xs text-slate-200 shadow-2xl"
          >
            <button
              type="button"
              onClick={() => {
                setCtxMenu(null);
                void loadDir(currentPath, true);
              }}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-white/10"
            >
              <RefreshCw className="h-3.5 w-3.5 text-slate-400" />
              <span>刷新</span>
            </button>

            {single && (
              <>
                <div className="my-1 border-t border-white/10" />
                <button
                  type="button"
                  onClick={() => {
                    setCtxMenu(null);
                    void handleOpenEntry(single);
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-white/10"
                >
                  {single.type === 'directory' ? (
                    <FolderOpen className="h-3.5 w-3.5 text-amber-400" />
                  ) : (
                    <Edit3 className="h-3.5 w-3.5 text-sky-400" />
                  )}
                  <span>{single.type === 'directory' ? '打开文件夹' : '编辑'}</span>
                </button>
                {singleIsFile && isTauriRuntime() && (
                  <button
                    type="button"
                    onClick={() => {
                      setCtxMenu(null);
                      void handleOpenExternal(single);
                    }}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-white/10"
                  >
                    <ExternalLink className="h-3.5 w-3.5 text-violet-400" />
                    <span>外部程序编辑</span>
                  </button>
                )}
              </>
            )}

            <button
              type="button"
              onClick={() => {
                setCtxMenu(null);
                const text =
                  targets.length > 0
                    ? targets.map((t) => t.path).join('\n')
                    : currentPath;
                void navigator.clipboard.writeText(text);
                showSyncToast('ok', '已复制路径');
              }}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-white/10"
            >
              <ClipboardCopy className="h-3.5 w-3.5 text-slate-400" />
              <span>{targets.length > 1 ? `复制路径 (${targets.length} 项)` : '复制路径'}</span>
            </button>

            <div className="my-1 border-t border-white/10" />

            {downloadableFiles.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setCtxMenu(null);
                  for (const f of downloadableFiles) {
                    void handleDownload(f);
                  }
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-white/10"
              >
                <Download className="h-3.5 w-3.5 text-emerald-400" />
                <span>
                  {downloadableFiles.length > 1
                    ? `下载 (${downloadableFiles.length} 个文件)`
                    : '下载'}
                </span>
              </button>
            )}

            <button
              type="button"
              onClick={() => {
                setCtxMenu(null);
                fileInputRef.current?.click();
              }}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-white/10"
            >
              <Upload className="h-3.5 w-3.5 text-sky-400" />
              <span>上传...</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setCtxMenu(null);
                void handleMkdir();
              }}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-white/10"
            >
              <FolderPlus className="h-3.5 w-3.5 text-amber-400" />
              <span>新建文件夹</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setCtxMenu(null);
                void handleNewFile();
              }}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-white/10"
            >
              <FilePlus className="h-3.5 w-3.5 text-slate-300" />
              <span>新建文件</span>
            </button>

            {targets.length > 0 && (
              <>
                <div className="my-1 border-t border-white/10" />
                <button
                  type="button"
                  onClick={() => {
                    setCtxMenu(null);
                    if (single) {
                      setTransferModal({
                        mode: 'move',
                        entry: single,
                        targetDir: currentPath,
                        targetName: single.name,
                        showBrowser: true,
                      });
                    } else {
                      void handleBatchMovePrompt(targets);
                    }
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-white/10"
                >
                  <FolderInput className="h-3.5 w-3.5 text-amber-400" />
                  <span>{targets.length > 1 ? `移动 (${targets.length} 项)...` : '移动到...'}</span>
                </button>
                {single && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setCtxMenu(null);
                        setTransferModal({
                          mode: 'copy',
                          entry: single,
                          targetDir: currentPath,
                          targetName: single.name,
                          showBrowser: true,
                        });
                      }}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-white/10"
                    >
                      <Copy className="h-3.5 w-3.5 text-indigo-400" />
                      <span>复制到...</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setCtxMenu(null);
                        void handleRename(single);
                      }}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-white/10"
                    >
                      <TextCursorInput className="h-3.5 w-3.5 text-slate-300" />
                      <span>重命名</span>
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setCtxMenu(null);
                    void handleChmod(targets);
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-white/10"
                >
                  <Shield className="h-3.5 w-3.5 text-cyan-400" />
                  <span>文件权限 (chmod)...</span>
                </button>
                <div className="my-1 border-t border-white/10" />
                <button
                  type="button"
                  onClick={() => {
                    setCtxMenu(null);
                    if (single) void handleDelete(single);
                    else void handleBatchDelete();
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-rose-400 hover:bg-rose-500/15"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>{targets.length > 1 ? `删除 (${targets.length} 项)` : '删除'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setCtxMenu(null);
                    void handleFastRemove(targets);
                  }}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-rose-400 hover:bg-rose-500/15"
                >
                  <Zap className="h-3.5 w-3.5" />
                  <span>快速删除 (rm 命令)</span>
                </button>
              </>
            )}
          </div>
        );
      })()}

      {editingFile && sessionId && (
        <FileEditorModal
          sessionId={sessionId}
          file={editingFile}
          transport={transport}
          onClose={() => setEditingFile(null)}
          onSaved={() => void loadDir(currentPath)}
        />
      )}

      {transferModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
          <form
            onSubmit={(e) => void handleTransferSubmit(e)}
            className="w-full max-w-md rounded-xl border border-white/15 bg-[#111827] p-4 text-xs shadow-2xl"
          >
            <div className="mb-3 flex items-center justify-between">
              <span className="flex items-center gap-2 font-semibold text-white">
                {transferModal.mode === 'move' ? (
                  <FolderInput className="h-4 w-4 text-amber-400" />
                ) : (
                  <Copy className="h-4 w-4 text-indigo-400" />
                )}
                {transferModal.mode === 'move' ? '移动到指定目录' : '复制到指定目录'}
              </span>
              <button
                type="button"
                onClick={() => setTransferModal(null)}
                className="rounded p-1 text-slate-400 hover:bg-white/10 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mb-3 truncate rounded bg-white/5 px-2.5 py-1.5 font-mono text-[11px] text-slate-300">
              源路径：{transferModal.entry.path}
            </div>

            <div className="space-y-2.5">
              <div>
                <div className="mb-1 flex items-center justify-between">
                  <label className="text-slate-400">目标目录（点击下方文件夹逐级选择）</label>
                  <button
                    type="button"
                    onClick={() =>
                      setTransferModal((m) =>
                        m ? { ...m, showBrowser: !m.showBrowser } : null
                      )
                    }
                    className="text-[11px] text-sky-400 hover:text-sky-300"
                  >
                    {transferModal.showBrowser ? '收起目录浏览' : '展开目录浏览'}
                  </button>
                </div>
                <input
                  required
                  value={transferModal.targetDir}
                  onChange={(e) =>
                    setTransferModal((m) =>
                      m ? { ...m, targetDir: e.target.value } : null
                    )
                  }
                  placeholder="/opt"
                  className="w-full rounded-lg border border-white/10 bg-[#090d14] px-3 py-1.5 font-mono text-slate-200 outline-none focus:border-sky-500"
                />
                {transferModal.showBrowser && sessionId && (
                  <RemoteFolderPicker
                    sessionId={sessionId}
                    initialPath={currentPath}
                    transport={transport}
                    cache={treeCacheRef.current}
                    onSelectPath={(path) =>
                      setTransferModal((m) => (m ? { ...m, targetDir: path } : null))
                    }
                  />
                )}
              </div>

              <div>
                <label className="mb-1 block text-slate-400">目标名称</label>
                <input
                  required
                  value={transferModal.targetName}
                  onChange={(e) =>
                    setTransferModal((m) =>
                      m ? { ...m, targetName: e.target.value } : null
                    )
                  }
                  className="w-full rounded-lg border border-white/10 bg-[#090d14] px-3 py-1.5 font-mono text-slate-200 outline-none focus:border-sky-500"
                />
              </div>
            </div>

            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setTransferModal(null)}
                className="rounded-lg border border-white/10 px-3 py-1.5 text-slate-300 hover:bg-white/5"
              >
                取消
              </button>
              <button
                type="submit"
                className="rounded-lg bg-sky-500 px-3.5 py-1.5 font-medium text-white hover:bg-sky-400"
              >
                {transferModal.mode === 'move' ? '确认移动' : '确认复制'}
              </button>
            </div>
          </form>
        </div>
      )}

      {syncToast && (
        <div
          className={`pointer-events-none absolute bottom-3 right-3 z-30 rounded-lg border px-3 py-1.5 text-[11px] shadow-xl backdrop-blur ${
            syncToast.kind === 'ok'
              ? 'border-emerald-500/40 bg-emerald-950/90 text-emerald-200'
              : syncToast.kind === 'err'
                ? 'border-rose-500/40 bg-rose-950/90 text-rose-200'
                : 'border-sky-500/40 bg-slate-900/95 text-sky-200'
          }`}
        >
          {syncToast.text}
        </div>
      )}
    </div>
  );
}
