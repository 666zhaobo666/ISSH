import { type ReactNode, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  Check,
  Columns2,
  Copy,
  Edit3,
  Eye,
  NotebookPen,
  Pin,
  Play,
  Plus,
  Search,
  Server,
  Trash2,
} from 'lucide-react';
import type { HostConfig } from '@issh/core';
import { CustomSelect } from './CustomSelect';
import {
  createOpsNote,
  deleteOpsNote,
  listOpsNotes,
  OPS_NOTES_UPDATED_EVENT,
  upsertOpsNote,
  type OpsNote,
} from '../utils/opsNotes';
import { useI18n } from '../i18n';

interface NotesPaneProps {
  hosts: HostConfig[];
  connected?: boolean;
  onSendCommand?: (cmd: string, execute: boolean) => void;
}

function formatDate(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function renderInlineMarkdown(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  const regex = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let k = 0;
  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith('`')) {
      parts.push(
        <code
          key={k++}
          className="rounded bg-emerald-500/12 px-1 py-0.5 font-mono text-[11px] text-emerald-400"
        >
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith('**')) {
      parts.push(
        <strong key={k++} className="font-semibold text-[var(--issh-text)]">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith('*')) {
      parts.push(
        <em key={k++} className="italic">
          {token.slice(1, -1)}
        </em>
      );
    }
    lastIndex = regex.lastIndex;
  }
  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }
  return parts;
}

function MarkdownPreview({
  content,
  connected,
  onSendCommand,
  isEn,
}: {
  content: string;
  connected?: boolean;
  onSendCommand?: (cmd: string, execute: boolean) => void;
  isEn: boolean;
}) {
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);

  if (!content.trim()) {
    return (
      <div className="py-10 text-center text-xs text-[var(--issh-faint)]">
        {isEn ? 'Nothing to preview yet.' : '暂无内容可预览。'}
      </div>
    );
  }

  const lines = content.split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  let blockKey = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    if (line.trim().startsWith('```')) {
      const lang = line.trim().slice(3).trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      i++; // skip closing fence
      const code = codeLines.join('\n');
      const idx = blockKey++;
      blocks.push(
        <div
          key={idx}
          className="my-2.5 overflow-hidden rounded-lg border border-[var(--issh-line)] bg-[var(--issh-workspace)]"
        >
          <div className="flex items-center justify-between border-b border-[var(--issh-line-subtle)] bg-[var(--issh-surface-soft)] px-2.5 py-1 text-[10px] text-[var(--issh-muted)]">
            <span className="font-mono uppercase">{lang || 'code'}</span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard.writeText(code);
                  setCopiedIdx(idx);
                  window.setTimeout(() => setCopiedIdx(null), 1500);
                }}
                className="flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-white/10 hover:text-[var(--issh-text)]"
              >
                {copiedIdx === idx ? (
                  <Check className="h-3 w-3 text-emerald-400" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
                <span>{copiedIdx === idx ? (isEn ? 'Copied' : '已复制') : (isEn ? 'Copy' : '复制')}</span>
              </button>
              {connected && onSendCommand && code.trim() && (
                <button
                  type="button"
                  onClick={() => onSendCommand(code.trim(), true)}
                  className="flex items-center gap-1 rounded bg-emerald-500/18 px-1.5 py-0.5 text-emerald-400 hover:bg-emerald-500 hover:text-white"
                >
                  <Play className="h-2.5 w-2.5" />
                  <span>{isEn ? 'Run' : '执行'}</span>
                </button>
              )}
            </div>
          </div>
          <pre className="overflow-x-auto p-3 font-mono text-[11.5px] leading-relaxed text-[var(--issh-text)]">
            {code}
          </pre>
        </div>
      );
      continue;
    }

    if (line.startsWith('### ')) {
      blocks.push(
        <h3 key={blockKey++} className="mt-3 mb-1.5 text-xs font-bold text-[var(--issh-text)]">
          {renderInlineMarkdown(line.slice(4))}
        </h3>
      );
    } else if (line.startsWith('## ')) {
      blocks.push(
        <h2 key={blockKey++} className="mt-4 mb-1.5 border-b border-[var(--issh-line-subtle)] pb-1 text-sm font-bold text-[var(--issh-text)]">
          {renderInlineMarkdown(line.slice(3))}
        </h2>
      );
    } else if (line.startsWith('# ')) {
      blocks.push(
        <h1 key={blockKey++} className="mt-4 mb-2 text-base font-bold text-[var(--issh-text)]">
          {renderInlineMarkdown(line.slice(2))}
        </h1>
      );
    } else if (line.startsWith('> ')) {
      blocks.push(
        <blockquote
          key={blockKey++}
          className="my-1.5 border-l-2 border-emerald-500/60 bg-emerald-500/5 py-1 pl-3 text-[var(--issh-muted)]"
        >
          {renderInlineMarkdown(line.slice(2))}
        </blockquote>
      );
    } else if (/^\s*[-*]\s+/.test(line)) {
      blocks.push(
        <div key={blockKey++} className="my-0.5 flex gap-2 pl-2 leading-relaxed">
          <span className="text-emerald-400">•</span>
          <span>{renderInlineMarkdown(line.replace(/^\s*[-*]\s+/, ''))}</span>
        </div>
      );
    } else if (/^---+$/.test(line.trim())) {
      blocks.push(<hr key={blockKey++} className="my-3 border-[var(--issh-line)]" />);
    } else if (!line.trim()) {
      blocks.push(<div key={blockKey++} className="h-2" />);
    } else {
      blocks.push(
        <p key={blockKey++} className="my-1 leading-relaxed text-[var(--issh-text)]">
          {renderInlineMarkdown(line)}
        </p>
      );
    }
    i++;
  }

  return <div className="text-xs">{blocks}</div>;
}

export function NotesPane({ hosts, connected, onSendCommand }: NotesPaneProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [notes, setNotes] = useState<OpsNote[]>(listOpsNotes);
  const [query, setQuery] = useState('');
  const [filterHostId, setFilterHostId] = useState<string>('__ALL__');
  const [selectedId, setSelectedId] = useState<string | null>(() => notes[0]?.id ?? null);
  const [viewMode, setViewMode] = useState<'edit' | 'split' | 'preview'>('edit');
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);

  useEffect(() => {
    const reload = () => setNotes(listOpsNotes());
    window.addEventListener(OPS_NOTES_UPDATED_EVENT, reload);
    return () => window.removeEventListener(OPS_NOTES_UPDATED_EVENT, reload);
  }, []);

  const hostMap = useMemo(() => {
    const m = new Map<string, HostConfig>();
    for (const h of hosts) m.set(h.id, h);
    return m;
  }, [hosts]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return notes.filter((n) => {
      if (filterHostId !== '__ALL__' && (n.hostId ?? '__NONE__') !== filterHostId) {
        return false;
      }
      if (!q) return true;
      const hostName = n.hostId ? hostMap.get(n.hostId)?.name ?? '' : '';
      return (
        n.title.toLowerCase().includes(q) ||
        n.content.toLowerCase().includes(q) ||
        hostName.toLowerCase().includes(q)
      );
    });
  }, [notes, query, filterHostId, hostMap]);

  const activeNote = useMemo(
    () => filtered.find((n) => n.id === selectedId) ?? filtered[0] ?? null,
    [filtered, selectedId]
  );

  const handleCreate = () => {
    const linked = filterHostId !== '__ALL__' && filterHostId !== '__NONE__' ? filterHostId : undefined;
    const created = createOpsNote(linked, isEn ? 'Untitled Note' : '未命名运维笔记');
    setNotes(listOpsNotes());
    setSelectedId(created.id);
    setViewMode('edit');
    setMobileDetailOpen(true);
  };

  const handlePatch = (patch: Partial<OpsNote>) => {
    if (!activeNote) return;
    const updated = { ...activeNote, ...patch };
    setNotes(upsertOpsNote(updated));
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--issh-workspace)] p-4 sm:p-6 text-xs text-[var(--issh-text)]">
      {/* Header */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-400">
            <NotebookPen className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <h1 className="text-base font-semibold text-[var(--issh-text)]">
              {isEn ? 'Ops Notes' : '运维笔记'}
            </h1>
            <p className="text-[11.5px] text-[var(--issh-muted)]">
              {isEn
                ? 'Document server configs, runbooks, and troubleshooting steps with Markdown.'
                : '记录服务器配置、部署手册与排障笔记，支持关联主机、Markdown 预览与代码块一键执行。'}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={handleCreate}
          className="jelly-press flex shrink-0 items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-1.5 font-medium text-white shadow-sm transition hover:bg-emerald-400"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>{isEn ? 'New Note' : '新建笔记'}</span>
        </button>
      </div>

      {notes.length === 0 ? (
        <div className="flex min-h-[240px] flex-1 flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-[var(--issh-line)] bg-[var(--issh-surface)] p-6 text-center">
          <NotebookPen className="h-8 w-8 text-[var(--issh-muted)] opacity-45" />
          <div>
            <div className="text-sm font-medium text-[var(--issh-text)]">
              {isEn ? 'No Notes Yet' : '还没有运维笔记'}
            </div>
            <p className="mt-1 text-xs text-[var(--issh-muted)]">
              {isEn
                ? 'Create a Markdown note to keep server runbooks and commands handy.'
                : '点击「新建笔记」，随时记录服务器维护步骤与常用排障命令。'}
            </p>
          </div>
          <button
            type="button"
            onClick={handleCreate}
            className="jelly-press mt-1 flex items-center gap-1.5 rounded-lg border border-[var(--issh-line)] bg-[var(--issh-surface-soft)] px-3.5 py-1.5 font-medium text-[var(--issh-text)] hover:border-emerald-500/50"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{isEn ? 'New Note' : '新建笔记'}</span>
          </button>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 gap-3 overflow-hidden">
          {/* Left Notes List */}
          <div
            className={`flex min-h-0 w-full flex-col rounded-xl border border-[var(--issh-line)] bg-[var(--issh-surface)] md:w-72 md:shrink-0 ${
              mobileDetailOpen ? 'hidden md:flex' : 'flex'
            }`}
          >
            <div className="space-y-2 border-b border-[var(--issh-line)] p-2.5">
              <div className="relative">
                <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--issh-faint)]" />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={isEn ? 'Search notes...' : '搜索笔记标题或内容...'}
                  className="w-full rounded-lg border border-[var(--issh-line)] bg-[var(--issh-surface-soft)] py-1.5 pl-8 pr-2.5 text-xs text-[var(--issh-text)] outline-none placeholder:text-[var(--issh-faint)] focus:border-emerald-500/60"
                />
              </div>
              <CustomSelect
                value={filterHostId}
                onChange={setFilterHostId}
                options={[
                  { value: '__ALL__', label: isEn ? 'All Hosts' : '全部主机' },
                  { value: '__NONE__', label: isEn ? 'Unlinked Notes' : '全局笔记（未关联）' },
                  ...hosts.map((h) => ({
                    value: h.id,
                    label: `${h.name} (${h.host})`,
                  })),
                ]}
              />
            </div>

            <div className="min-h-0 flex-1 divide-y divide-[var(--issh-line-subtle)] overflow-y-auto">
              {filtered.map((n) => {
                const isActive = activeNote?.id === n.id;
                const linkedHost = n.hostId ? hostMap.get(n.hostId) : null;
                return (
                  <button
                    key={n.id}
                    type="button"
                    onClick={() => {
                      setSelectedId(n.id);
                      setMobileDetailOpen(true);
                    }}
                    className={`flex w-full flex-col gap-1 px-3 py-2.5 text-left transition ${
                      isActive
                        ? 'bg-emerald-500/12 text-[var(--issh-text)]'
                        : 'hover:bg-[var(--issh-surface-soft)]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex min-w-0 items-center gap-1.5 font-semibold text-[var(--issh-text)]">
                        {n.pinned && <Pin className="h-3 w-3 shrink-0 text-amber-400" />}
                        <span className="truncate">
                          {n.title || (isEn ? 'Untitled' : '未命名')}
                        </span>
                      </span>
                      <span className="shrink-0 text-[10px] text-[var(--issh-faint)]">
                        {formatDate(n.updatedAt)}
                      </span>
                    </div>
                    <div className="line-clamp-1 text-[11px] text-[var(--issh-muted)]">
                      {n.content.replace(/[#*`>]/g, '').trim() || (isEn ? 'Empty note' : '空白笔记')}
                    </div>
                    {linkedHost && (
                      <div className="flex items-center gap-1 text-[10px] text-emerald-400/90">
                        <Server className="h-2.5 w-2.5" />
                        <span className="truncate">{linkedHost.name}</span>
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Right Editor / Preview */}
          <div
            className={`min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-[var(--issh-line)] bg-[var(--issh-surface)] ${
              mobileDetailOpen ? 'flex' : 'hidden md:flex'
            }`}
          >
            {activeNote ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--issh-line)] px-3 py-2">
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setMobileDetailOpen(false)}
                      className="rounded-lg p-1 text-[var(--issh-muted)] hover:bg-[var(--issh-surface-soft)] md:hidden"
                    >
                      <ArrowLeft className="h-4 w-4" />
                    </button>
                    <input
                      value={activeNote.title}
                      onChange={(e) => handlePatch({ title: e.target.value })}
                      placeholder={isEn ? 'Note title...' : '输入笔记标题...'}
                      className="min-w-0 flex-1 bg-transparent text-sm font-semibold text-[var(--issh-text)] outline-none placeholder:text-[var(--issh-faint)]"
                    />
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <div className="w-36 sm:w-44">
                      <CustomSelect
                        value={activeNote.hostId ?? ''}
                        onChange={(v) => handlePatch({ hostId: v || undefined })}
                        options={[
                          { value: '', label: isEn ? 'No linked host' : '不关联主机' },
                          ...hosts.map((h) => ({
                            value: h.id,
                            label: `${h.name}`,
                          })),
                        ]}
                      />
                    </div>

                    <div className="flex items-center rounded-lg border border-[var(--issh-line)] bg-[var(--issh-surface-soft)] p-0.5">
                      <button
                        type="button"
                        onClick={() => setViewMode('edit')}
                        className={`rounded-md px-2 py-1 text-[11px] transition ${
                          viewMode === 'edit'
                            ? 'bg-emerald-500/20 font-medium text-emerald-400'
                            : 'text-[var(--issh-muted)] hover:text-[var(--issh-text)]'
                        }`}
                        title={isEn ? 'Edit' : '编辑'}
                      >
                        <Edit3 className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setViewMode('split')}
                        className={`hidden rounded-md px-2 py-1 text-[11px] transition lg:block ${
                          viewMode === 'split'
                            ? 'bg-emerald-500/20 font-medium text-emerald-400'
                            : 'text-[var(--issh-muted)] hover:text-[var(--issh-text)]'
                        }`}
                        title={isEn ? 'Split Edit & Preview' : '分屏预览'}
                      >
                        <Columns2 className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setViewMode('preview')}
                        className={`rounded-md px-2 py-1 text-[11px] transition ${
                          viewMode === 'preview'
                            ? 'bg-emerald-500/20 font-medium text-emerald-400'
                            : 'text-[var(--issh-muted)] hover:text-[var(--issh-text)]'
                        }`}
                        title={isEn ? 'Markdown Preview' : '预览'}
                      >
                        <Eye className="h-3.5 w-3.5" />
                      </button>
                    </div>

                    <button
                      type="button"
                      onClick={() => handlePatch({ pinned: !activeNote.pinned })}
                      className={`jelly-press rounded-md border p-1.5 transition ${
                        activeNote.pinned
                          ? 'border-amber-500/40 bg-amber-500/15 text-amber-400'
                          : 'border-[var(--issh-line)] bg-[var(--issh-surface-soft)] text-[var(--issh-muted)] hover:text-[var(--issh-text)]'
                      }`}
                      title={activeNote.pinned ? (isEn ? 'Unpin' : '取消置顶') : (isEn ? 'Pin' : '置顶')}
                    >
                      <Pin className="h-3.5 w-3.5" />
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        const next = deleteOpsNote(activeNote.id);
                        setNotes(next);
                        setSelectedId(next[0]?.id ?? null);
                        setMobileDetailOpen(false);
                      }}
                      className="jelly-press rounded-md border border-[var(--issh-line)] p-1.5 text-rose-400 hover:bg-rose-500/15"
                      title={isEn ? 'Delete note' : '删除笔记'}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                {/* Body */}
                <div className="flex min-h-0 flex-1 divide-x divide-[var(--issh-line)] overflow-hidden">
                  {(viewMode === 'edit' || viewMode === 'split') && (
                    <textarea
                      value={activeNote.content}
                      onChange={(e) => handlePatch({ content: e.target.value })}
                      placeholder={
                        isEn
                          ? 'Write Markdown notes here... (# Heading, **bold**, ```bash commands```)'
                          : '在此输入 Markdown 运维笔记...\n支持 # 标题、**加粗**、`行内代码` 以及 ```bash 代码块（预览模式支持一键执行）'
                      }
                      className="h-full min-h-0 flex-1 resize-none bg-[var(--issh-workspace)] p-4 font-mono text-xs leading-relaxed text-[var(--issh-text)] outline-none placeholder:text-[var(--issh-faint)]"
                    />
                  )}
                  {(viewMode === 'preview' || viewMode === 'split') && (
                    <div className="h-full min-h-0 flex-1 overflow-y-auto bg-[var(--issh-surface)] p-4">
                      <MarkdownPreview
                        content={activeNote.content}
                        connected={connected}
                        onSendCommand={onSendCommand}
                        isEn={isEn}
                      />
                    </div>
                  )}
                </div>
              </>
            ) : (
              <div className="flex flex-1 items-center justify-center text-[var(--issh-muted)]">
                {isEn ? 'Select or create a note' : '选择或新建一条运维笔记'}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
