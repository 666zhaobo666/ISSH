import { useEffect, useRef, useState } from 'react';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import {
  AlertCircle,
  CheckCircle2,
  Download,
  File as FileIcon,
  FolderOpen,
  FolderUp,
  Loader2,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { isTauriRuntime } from '../transport/runtime';
import { expandLocalPaths } from '../transport/localFsClient';

export interface TransferProgressItem {
  name: string;
  pct: number;
  status: 'pending' | 'active' | 'done' | 'error';
  detail?: string;
}

export type UploadSourceItem =
  | { kind: 'browser'; file: File; relativePath: string; size: number }
  | { kind: 'local'; fullPath: string; relativePath: string; size: number };

interface RemoteTransferModalProps {
  open: boolean;
  mode: 'upload' | 'download';
  title?: string;
  defaultPath: string;
  pathLabel: string;
  pathPlaceholder: string;
  pathHint?: string;
  busy: boolean;
  error: string | null;
  doneMessage: string | null;
  progressItems: TransferProgressItem[];
  onClose: () => void;
  onChangePath: (nextPath: string) => void;
  onStartUpload?: (items: UploadSourceItem[], targetPath: string) => void;
  onStartDownload?: (targetPath: string) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function RemoteTransferModal({
  open,
  mode,
  title,
  defaultPath,
  pathLabel,
  pathPlaceholder,
  pathHint,
  busy,
  error,
  doneMessage,
  progressItems,
  onClose,
  onChangePath,
  onStartUpload,
  onStartDownload,
}: RemoteTransferModalProps) {
  const [selectedItems, setSelectedItems] = useState<UploadSourceItem[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  // Listen to Tauri native OS drag-and-drop (handles both multi-file AND entire folders cleanly!)
  useEffect(() => {
    if (!open || mode !== 'upload' || !isTauriRuntime()) return;
    let unlisten: (() => void) | null = null;
    void getCurrentWebview()
      .onDragDropEvent((ev) => {
        if (busy) return;
        const payload = ev.payload;
        if (payload.type === 'enter' || payload.type === 'over') {
          setDragOver(true);
        } else if (payload.type === 'leave') {
          setDragOver(false);
        } else if (payload.type === 'drop') {
          setDragOver(false);
          const droppedPaths = payload.paths ?? [];
          if (droppedPaths.length > 0) {
            void expandLocalPaths(droppedPaths)
              .then((expanded) => {
                if (expanded.length === 0) return;
                setSelectedItems((prev) => {
                  const next = [...prev];
                  for (const item of expanded) {
                    if (
                      !next.some(
                        (x) => x.relativePath === item.relativePath && x.size === item.size,
                      )
                    ) {
                      next.push({
                        kind: 'local',
                        fullPath: item.fullPath,
                        relativePath: item.relativePath,
                        size: item.size,
                      });
                    }
                  }
                  return next;
                });
              })
              .catch(() => {});
          }
        }
      })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {});

    return () => {
      unlisten?.();
    };
  }, [open, mode, busy]);

  if (!open) return null;

  const appendBrowserFiles = (incoming: FileList | File[] | null) => {
    if (!incoming) return;
    const arr = Array.from(incoming);
    if (arr.length === 0) return;
    setSelectedItems((prev) => {
      const next = [...prev];
      for (const f of arr) {
        const rel =
          ((f as File & { webkitRelativePath?: string }).webkitRelativePath || '').trim() || f.name;
        if (!next.some((x) => x.relativePath === rel && x.size === f.size)) {
          next.push({ kind: 'browser', file: f, relativePath: rel, size: f.size });
        }
      }
      return next;
    });
  };

  return (
    <div
      className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div className="w-full max-w-lg rounded-2xl border border-white/15 bg-[#121824] p-5 text-xs text-slate-200 shadow-2xl">
        {/* Header */}
        <div className="mb-4 flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-semibold text-white">
            {mode === 'upload' ? (
              <Upload className="h-4 w-4 text-emerald-400" />
            ) : (
              <Download className="h-4 w-4 text-sky-400" />
            )}
            <span>
              {title || (mode === 'upload' ? '上传文件/文件夹到远程电脑' : '从远程电脑下载文件/文件夹')}
            </span>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 transition hover:bg-white/10 hover:text-white disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Target Path Input */}
        <div className="mb-4">
          <label className="mb-1.5 flex items-center gap-1.5 text-[11.5px] font-medium text-slate-300">
            <FolderOpen className="h-3.5 w-3.5 text-amber-400" />
            <span>{pathLabel}</span>
          </label>
          <input
            value={defaultPath}
            disabled={busy}
            onChange={(e) => onChangePath(e.target.value)}
            placeholder={pathPlaceholder}
            className="w-full rounded-lg border border-white/10 bg-[#0b1019] px-3 py-2 font-mono text-xs text-slate-100 outline-none focus:border-emerald-500/60 disabled:opacity-60"
          />
          {pathHint && <p className="mt-1 text-[11px] text-slate-500">{pathHint}</p>}
        </div>

        {/* Upload Dropzone & Multi-file + Folder Picker */}
        {mode === 'upload' && (
          <div className="mb-4">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                appendBrowserFiles(e.target.files);
                e.target.value = '';
              }}
            />
            <input
              ref={folderInputRef}
              type="file"
              multiple
              // @ts-expect-error webkitdirectory is supported in Chromium/WebView2
              webkitdirectory=""
              directory=""
              className="hidden"
              onChange={(e) => {
                appendBrowserFiles(e.target.files);
                e.target.value = '';
              }}
            />
            <div
              onDragOver={(e) => {
                e.preventDefault();
                if (!busy) setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(false);
                if (!busy) appendBrowserFiles(e.dataTransfer.files);
              }}
              className={`flex flex-col items-center justify-center rounded-xl border-2 border-dashed px-4 py-5 text-center transition ${
                dragOver
                  ? 'border-emerald-400 bg-emerald-500/10'
                  : 'border-white/15 bg-white/[0.02]'
              } ${busy ? 'pointer-events-none opacity-60' : ''}`}
            >
              <Upload className="mb-2 h-6 w-6 text-emerald-400" />
              <div className="font-medium text-slate-200">
                将本机多个文件或整个文件夹拖入此处
              </div>
              <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 text-xs font-medium text-emerald-300 transition hover:bg-emerald-500/25"
                >
                  <Upload className="h-3.5 w-3.5" />
                  选择文件（多选）
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => folderInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-medium text-sky-300 transition hover:bg-sky-500/25"
                >
                  <FolderUp className="h-3.5 w-3.5" />
                  选择文件夹
                </button>
              </div>
            </div>

            {selectedItems.length > 0 && (
              <div className="mt-3">
                <div className="mb-1 flex items-center justify-between text-[11px] text-slate-400">
                  <span>已选择 {selectedItems.length} 个文件</span>
                  {!busy && (
                    <button
                      type="button"
                      onClick={() => setSelectedItems([])}
                      className="text-rose-400 hover:underline"
                    >
                      清空列表
                    </button>
                  )}
                </div>
                <div className="max-h-36 space-y-1.5 overflow-y-auto pr-1">
                  {selectedItems.map((it, idx) => (
                    <div
                      key={`${it.relativePath}-${it.size}-${idx}`}
                      className="flex items-center justify-between rounded-lg border border-white/10 bg-[#0b1019] px-2.5 py-1.5"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <FileIcon className="h-3.5 w-3.5 shrink-0 text-sky-400" />
                        <span className="truncate text-slate-200" title={it.relativePath}>
                          {it.relativePath}
                        </span>
                        <span className="shrink-0 font-mono text-[10.5px] text-slate-500">
                          {formatBytes(it.size)}
                        </span>
                      </div>
                      {!busy && (
                        <button
                          type="button"
                          onClick={() =>
                            setSelectedItems((prev) => prev.filter((_, i) => i !== idx))
                          }
                          className="ml-2 rounded p-1 text-slate-500 hover:bg-white/10 hover:text-rose-400"
                          title="移除"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Download Instructions */}
        {mode === 'download' && (
          <div className="mb-4 rounded-xl border border-sky-500/20 bg-sky-500/5 px-3.5 py-3 text-[11.5px] leading-relaxed text-slate-300">
            请先在远程电脑中选中一个或多个<strong>文件或文件夹</strong>并按{' '}
            <kbd className="rounded bg-black/40 px-1.5 py-0.5 font-mono text-sky-300">Ctrl+C</kbd>{' '}
            复制，再点击下方「开始下载」即可保留目录结构批量保存到本机。
          </div>
        )}

        {/* Live Progress List */}
        {progressItems.length > 0 && (
          <div className="mb-4 max-h-40 space-y-2 overflow-y-auto rounded-xl border border-white/10 bg-[#0b1019] p-3">
            {progressItems.map((item, idx) => (
              <div key={`${item.name}-${idx}`} className="space-y-1">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="truncate font-medium text-slate-200">{item.name}</span>
                  <span
                    className={
                      item.status === 'error'
                        ? 'text-rose-400'
                        : item.status === 'done'
                          ? 'text-emerald-400'
                          : 'font-mono text-sky-300'
                    }
                  >
                    {item.status === 'error'
                      ? item.detail || '失败'
                      : item.status === 'done'
                        ? '完成 100%'
                        : `${item.pct}%`}
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10">
                  <div
                    className={`h-full rounded-full transition-all ${
                      item.status === 'error'
                        ? 'bg-rose-500'
                        : item.status === 'done'
                          ? 'bg-emerald-400'
                          : 'bg-sky-400'
                    }`}
                    style={{ width: `${Math.max(4, item.pct)}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Error / Success Messages */}
        {error && (
          <div className="mb-4 flex items-start gap-2 rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2.5 text-rose-300">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}
        {doneMessage && (
          <div className="mb-4 flex items-start gap-2 rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-3 py-2.5 text-emerald-300">
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{doneMessage}</span>
          </div>
        )}

        {/* Footer Buttons */}
        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="rounded-lg border border-white/10 bg-white/5 px-3.5 py-1.5 font-medium text-slate-300 transition hover:bg-white/10 disabled:opacity-40"
          >
            关闭
          </button>
          {mode === 'upload' ? (
            <button
              type="button"
              disabled={busy || selectedItems.length === 0}
              onClick={() => onStartUpload?.(selectedItems, defaultPath)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-4 py-1.5 font-medium text-white transition hover:bg-emerald-400 disabled:opacity-40"
            >
              {busy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Upload className="h-3.5 w-3.5" />
              )}
              {busy ? '上传中…' : `开始上传 (${selectedItems.length})`}
            </button>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => onStartDownload?.(defaultPath)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-4 py-1.5 font-medium text-white transition hover:bg-sky-400 disabled:opacity-40"
            >
              {busy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Download className="h-3.5 w-3.5" />
              )}
              {busy ? '下载中…' : '开始下载'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
