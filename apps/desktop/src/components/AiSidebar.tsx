import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { marked } from 'marked';
import {
  AlertCircle,
  AlertTriangle,
  ArrowUp,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Circle,
  Code2,
  Copy,
  Edit2,
  ExternalLink,
  FileQuestion,
  History,
  List,
  Loader2,
  MessageSquarePlus,
  PanelRight,
  Plus,
  RotateCcw,
  Search,
  Server,
  Settings,
  ShieldCheck,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import type {
  AiMode,
  ApprovalPolicy,
  CommandRiskLevel,
  HostConfig,
} from '@issh/core';
import type { AppSshTransport } from '../transport';
import {
  acquireKeepAliveLease,
  notifyBackgroundTaskEvent,
} from '../utils/keepAlive';
import {
  AGENT_TOOLS,
  PLAN_TOOLS,
  buildSystemPrompt,
  compactMessagesAutomatically,
  computeFileDiff,
  executeAgentToolWithDiff,
  generateThreadTitle,
  revertFileDiff,
  reviewToolCallWithModel,
  streamChatCompletion,
  type FileDiffPayload,
  type OpenAiMessage,
  type TerminalSnapshotContext,
} from '../ai/aiClient';
import {
  RISK_LEVEL_META,
  evaluateApproval,
} from '../ai/safetyGuard';
import {
  resolveActiveProvider,
  resolveAssistedReviewerProvider,
  type AiSettingsState,
} from '../ai/settingsStore';
import type { SettingsTab } from './SettingsModal';
import {
  AI_THREADS_UPDATED_EVENT,
  AI_THREADS_LOCAL_CHANGED_EVENT,
  recordDeletedThreadTombstone,
} from '../cloud/syncEngine';

const AI_THREADS_KEY = 'issh.ai_threads.v1';
const AI_WIDTH_KEY = 'issh.ai_sidebar_width.v1';
const AI_HOST_SEL_KEY = 'issh.ai_host_selection.v1';

interface ToolStepLog {
  id: string;
  name: string;
  args: Record<string, unknown>;
  status: 'running' | 'done' | 'error' | 'rejected';
  output?: string;
  diff?: FileDiffPayload;
}

interface UiChatItem {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  steps?: ToolStepLog[];
}

interface AiTaskStep {
  title: string;
  status: 'pending' | 'in_progress' | 'done' | 'failed';
}

interface AiThread {
  id: string;
  title: string;
  messages: UiChatItem[];
  tasks?: AiTaskStep[];
  updatedAt: number;
}

function createEmptyThread(title = '新对话'): AiThread {
  return {
    id: crypto.randomUUID(),
    title,
    messages: [],
    updatedAt: Date.now(),
  };
}

function loadThreads(): AiThread[] {
  try {
    const raw = localStorage.getItem(AI_THREADS_KEY);
    const parsed = raw ? (JSON.parse(raw) as AiThread[]) : [];
    return parsed.length > 0 ? parsed : [createEmptyThread()];
  } catch {
    return [createEmptyThread()];
  }
}

function formatShortTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

interface PendingApproval {
  toolName: string;
  targetLabel: string;
  riskLevel: CommandRiskLevel;
  args: Record<string, unknown>;
  isHighRisk: boolean;
  riskReason?: string;
  editableCommand?: string;
  previewDiff?: FileDiffPayload;
  resolve: (decision: { approved: boolean; editedArgs?: Record<string, unknown> }) => void;
}

function MessageContent({
  content,
  canInsert,
  onInsertCommand,
}: {
  content: string;
  canInsert: boolean;
  onInsertCommand: (cmd: string) => void;
}) {
  const parts = content.split(/(```[\s\S]*?```)/g);
  return (
    <div className="space-y-2 break-words leading-relaxed">
      {parts.map((part, idx) => {
        if (part.startsWith('```') && part.endsWith('```')) {
          const inner = part.slice(3, -3);
          const firstNl = inner.indexOf('\n');
          const lang = firstNl >= 0 ? inner.slice(0, firstNl).trim() : '';
          const code = (firstNl >= 0 ? inner.slice(firstNl + 1) : inner).trim();
          return (
            <div
              key={idx}
              className="overflow-hidden rounded-lg border border-white/10 bg-[#090d14]"
            >
              <div className="flex items-center justify-between border-b border-white/10 bg-white/5 px-2.5 py-1 text-[10px] text-slate-400">
                <span>{lang || 'code'}</span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void navigator.clipboard.writeText(code)}
                    className="flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-white/10 hover:text-white"
                  >
                    <Copy className="h-3 w-3" /> 复制
                  </button>
                  {canInsert && (
                    <button
                      type="button"
                      onClick={() => onInsertCommand(code)}
                      className="flex items-center gap-1 rounded bg-sky-500/20 px-1.5 py-0.5 text-sky-300 hover:bg-sky-500/30"
                    >
                      <Terminal className="h-3 w-3" /> 填入终端
                    </button>
                  )}
                </div>
              </div>
              <pre className="overflow-x-auto p-2.5 font-mono text-[11px] text-slate-200">
                {code}
              </pre>
            </div>
          );
        }
        const trimmed = part.trim();
        if (!trimmed) return null;
        const html = marked.parse(trimmed, {
          async: false,
          gfm: true,
          breaks: true,
        }) as string;
        return (
          <div
            key={idx}
            className="ai-markdown min-w-0 max-w-full overflow-x-hidden break-words text-xs leading-relaxed [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 [&_a]:break-all [&_a]:text-sky-400 [&_a]:underline [&_blockquote]:my-2 [&_blockquote]:border-l-2 [&_blockquote]:border-sky-500/50 [&_blockquote]:pl-3 [&_blockquote]:text-slate-400 [&_code]:break-all [&_code]:rounded [&_code]:bg-white/10 [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[11px] [&_code]:text-sky-300 [&_h1]:mb-2 [&_h1]:mt-3 [&_h1]:text-base [&_h1]:font-bold [&_h1]:text-white [&_h2]:mb-1.5 [&_h2]:mt-3 [&_h2]:border-b [&_h2]:border-white/10 [&_h2]:pb-1 [&_h2]:text-sm [&_h2]:font-semibold [&_h2]:text-white [&_h3]:mb-1.5 [&_h3]:mt-2.5 [&_h3]:text-[13px] [&_h3]:font-semibold [&_h3]:text-white [&_h4]:mb-1 [&_h4]:mt-2 [&_h4]:font-semibold [&_h4]:text-slate-100 [&_hr]:my-3 [&_hr]:border-white/10 [&_li]:my-0.5 [&_ol]:my-1.5 [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:my-1.5 [&_pre]:max-w-full [&_pre]:overflow-x-auto [&_strong]:font-semibold [&_strong]:text-white [&_table]:my-2 [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto [&_table]:border-collapse [&_table]:rounded-lg [&_table]:border [&_table]:border-white/10 [&_table]:text-[11px] [&_td]:border [&_td]:border-white/10 [&_td]:px-2.5 [&_td]:py-1.5 [&_th]:border [&_th]:border-white/10 [&_th]:bg-white/5 [&_th]:px-2.5 [&_th]:py-1.5 [&_th]:text-left [&_th]:font-semibold [&_th]:text-slate-200 [&_tr:nth-child(even)]:bg-white/[0.02] [&_ul]:my-1.5 [&_ul]:list-disc [&_ul]:pl-5"
            dangerouslySetInnerHTML={{ __html: html }}
          />
        );
      })}
    </div>
  );
}

function FileDiffView({
  diff,
  showHeader = true,
}: {
  diff: FileDiffPayload;
  showHeader?: boolean;
}) {
  return (
    <div className="overflow-hidden rounded-lg border border-white/10 bg-[#090d14] font-mono text-[10px]">
      {showHeader && (
        <div className="flex items-center justify-between gap-2 border-b border-white/10 bg-white/[0.03] px-2.5 py-1 text-[10px]">
          <span className="truncate text-slate-300" title={diff.path}>
            {diff.path}
            {diff.isNewFile ? ' (新建)' : ''}
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            {diff.added > 0 && <span className="text-emerald-400">+{diff.added}</span>}
            {diff.removed > 0 && <span className="text-rose-400">-{diff.removed}</span>}
          </span>
        </div>
      )}
      {diff.hunkHeader && (
        <div className="border-b border-white/5 bg-sky-500/[0.08] px-2.5 py-0.5 text-[10px] text-slate-400">
          {diff.hunkHeader}
        </div>
      )}
      <div className="max-h-72 overflow-auto py-0.5">
        {diff.lines.map((line, i) => {
          const lineNo = line.kind === 'del' ? line.oldLine : (line.newLine ?? line.oldLine);
          return (
            <div
              key={i}
              className={`flex whitespace-pre px-1.5 leading-4 ${
                line.kind === 'add'
                  ? 'bg-emerald-500/18 text-emerald-100'
                  : line.kind === 'del'
                    ? 'bg-rose-500/18 text-rose-100'
                    : 'text-slate-400'
              }`}
            >
              <span className="mr-1.5 w-7 shrink-0 select-none text-right text-[9px] text-slate-500">
                {lineNo ?? ''}
              </span>
              <span className="mr-1.5 w-2.5 shrink-0 select-none opacity-80">
                {line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '}
              </span>
              <span>{line.text || ' '}</span>
            </div>
          );
        })}
        {diff.truncated && (
          <div className="px-2.5 py-1 text-[10px] text-slate-500">
            ... diff 已截断（仅展示前部分改动）
          </div>
        )}
      </div>
    </div>
  );
}

function ReviewChangesModal({
  diffs,
  onRevertDiff,
  onClose,
}: {
  diffs: FileDiffPayload[];
  onRevertDiff?: (diff: FileDiffPayload) => Promise<{ ok: boolean; message: string }>;
  onClose: () => void;
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {};
    diffs.forEach((d, idx) => {
      init[`${d.path}-${idx}`] = idx < 3;
    });
    return init;
  });
  const [revertingKey, setRevertingKey] = useState<string | null>(null);
  const [revertedKeys, setRevertedKeys] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {};
    diffs.forEach((d, idx) => {
      if (d.reverted) init[`${d.path}-${idx}`] = true;
    });
    return init;
  });
  const [revertNotice, setRevertNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const totalAdded = diffs.reduce((acc, d) => acc + d.added, 0);
  const totalRemoved = diffs.reduce((acc, d) => acc + d.removed, 0);
  const canRevertAny =
    Boolean(onRevertDiff) &&
    diffs.some((d, idx) => d.revertBeforeText !== undefined && !revertedKeys[`${d.path}-${idx}`]);

  const handleRevertOne = async (d: FileDiffPayload, key: string) => {
    if (!onRevertDiff || revertingKey) return;
    setRevertingKey(key);
    setRevertNotice(null);
    try {
      const res = await onRevertDiff(d);
      if (res.ok) {
        setRevertedKeys((prev) => ({ ...prev, [key]: true }));
        setRevertNotice({ kind: 'ok', text: res.message });
      } else {
        setRevertNotice({ kind: 'err', text: res.message });
      }
    } catch (err) {
      setRevertNotice({
        kind: 'err',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setRevertingKey(null);
    }
  };

  const handleRevertAll = async () => {
    if (!onRevertDiff || revertingKey) return;
    setRevertingKey('__all__');
    setRevertNotice(null);
    let okCount = 0;
    let errText = '';
    for (let idx = diffs.length - 1; idx >= 0; idx -= 1) {
      const d = diffs[idx];
      const key = `${d.path}-${idx}`;
      if (d.revertBeforeText === undefined || revertedKeys[key]) continue;
      try {
        const res = await onRevertDiff(d);
        if (res.ok) {
          okCount += 1;
          setRevertedKeys((prev) => ({ ...prev, [key]: true }));
        } else {
          errText = res.message;
        }
      } catch (err) {
        errText = err instanceof Error ? err.message : String(err);
      }
    }
    setRevertingKey(null);
    if (errText) {
      setRevertNotice({ kind: 'err', text: `部分回滚失败：${errText}` });
    } else if (okCount > 0) {
      setRevertNotice({ kind: 'ok', text: `已回滚 ${okCount} 个文件改动` });
    }
  };

  if (typeof document === 'undefined') return null;
  return createPortal(
    <div
      onClick={onClose}
      className="fixed inset-0 z-[170] flex items-center justify-center bg-black/75 p-0 backdrop-blur-sm sm:p-4"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex h-full w-full flex-col overflow-hidden bg-[#0b1019] text-slate-100 sm:h-[85vh] sm:max-w-3xl sm:rounded-2xl sm:border sm:border-white/15 sm:shadow-2xl"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-white/10 bg-[#0f1522] px-3 py-3 sm:px-4">
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={onClose}
              className="flex h-8 w-8 items-center justify-center rounded-full border border-white/10 bg-white/[0.04] text-slate-300 transition hover:bg-white/10 hover:text-white"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <h3 className="text-sm font-semibold text-white">Review Changes</h3>
          </div>
          <div className="flex items-center gap-2">
            {canRevertAny && (
              <button
                type="button"
                disabled={Boolean(revertingKey)}
                onClick={() => void handleRevertAll()}
                className="flex items-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-[11px] font-medium text-rose-300 transition hover:bg-rose-500/20 disabled:opacity-50"
              >
                {revertingKey === '__all__' ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <RotateCcw className="h-3 w-3" />
                )}
                <span>全部回滚</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="hidden rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white sm:inline-flex"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Summary Bar */}
        <div className="shrink-0 space-y-2 p-3 sm:p-4">
          <div className="flex items-center justify-between rounded-xl border border-white/10 bg-[#111827] px-3.5 py-2.5 text-xs">
            <span className="font-semibold text-white">
              {diffs.length} {diffs.length === 1 ? 'file' : 'files'} changed
            </span>
            <span className="flex items-center gap-2 font-mono font-medium">
              <span className="text-emerald-400">+{totalAdded}</span>
              <span className="text-rose-400">-{totalRemoved}</span>
            </span>
          </div>
          {revertNotice && (
            <div
              className={`rounded-lg border px-3 py-1.5 text-[11px] ${
                revertNotice.kind === 'ok'
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                  : 'border-rose-500/30 bg-rose-500/10 text-rose-300'
              }`}
            >
              {revertNotice.text}
            </div>
          )}
        </div>

        {/* Per-file Collapsible Diff Cards */}
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 pb-4 sm:px-4">
          {diffs.map((d, idx) => {
            const key = `${d.path}-${idx}`;
            const isOpen = Boolean(expanded[key]);
            const isReverted = Boolean(revertedKeys[key]);
            const fileName = d.path.includes('/') ? d.path.slice(d.path.lastIndexOf('/') + 1) : d.path;
            return (
              <div
                key={key}
                className="overflow-hidden rounded-xl border border-white/10 bg-[#111827]"
              >
                <div className="flex items-center justify-between gap-2 px-3 py-2.5 hover:bg-white/[0.03]">
                  <button
                    type="button"
                    onClick={() => setExpanded((prev) => ({ ...prev, [key]: !isOpen }))}
                    className="min-w-0 flex-1 text-left"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-xs font-semibold text-white">{fileName}</span>
                      <span
                        className={`shrink-0 rounded px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide ${
                          isReverted
                            ? 'bg-amber-500/20 text-amber-300'
                            : d.isNewFile
                              ? 'bg-emerald-500/20 text-emerald-300'
                              : 'bg-white/10 text-slate-300'
                        }`}
                      >
                        {isReverted ? 'REVERTED' : d.isNewFile ? 'NEW' : 'MODIFIED'}
                      </span>
                    </div>
                    <div className="mt-0.5 truncate font-mono text-[10px] text-slate-500">
                      {d.path}
                    </div>
                  </button>
                  <div className="flex shrink-0 items-center gap-2">
                    {onRevertDiff && d.revertBeforeText !== undefined && !isReverted && (
                      <button
                        type="button"
                        disabled={Boolean(revertingKey)}
                        onClick={() => void handleRevertOne(d, key)}
                        className="flex items-center gap-1 rounded-md border border-white/10 bg-white/[0.04] px-2 py-1 text-[10px] text-slate-300 transition hover:border-rose-500/35 hover:bg-rose-500/15 hover:text-rose-200 disabled:opacity-50"
                        title="回滚此文件"
                      >
                        {revertingKey === key ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <RotateCcw className="h-3 w-3" />
                        )}
                        <span className="hidden sm:inline">回滚</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setExpanded((prev) => ({ ...prev, [key]: !isOpen }))}
                      className="flex items-center gap-1.5 font-mono text-[11px] font-medium"
                    >
                      {d.added > 0 && <span className="text-emerald-400">+{d.added}</span>}
                      {d.removed > 0 && <span className="text-rose-400">-{d.removed}</span>}
                      {isOpen ? (
                        <ChevronUp className="h-4 w-4 text-slate-400" />
                      ) : (
                        <ChevronDown className="h-4 w-4 text-slate-400" />
                      )}
                    </button>
                  </div>
                </div>
                {isOpen && (
                  <div className="border-t border-white/10">
                    <FileDiffView diff={d} showHeader={false} />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>,
    document.body
  );
}

function TaskCheckBar({ tasks }: { tasks: AiTaskStep[] }) {
  const [open, setOpen] = useState(false);
  const doneCount = tasks.filter((t) => t.status === 'done').length;
  const totalCount = tasks.length;
  const hasActive = tasks.some((t) => t.status === 'in_progress');

  return (
    <div className="mb-2 overflow-hidden rounded-xl border border-white/10 bg-[#111827]/95 text-xs">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left hover:bg-white/[0.03]"
      >
        <div className="flex min-w-0 items-center gap-2">
          {hasActive ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-sky-400" />
          ) : doneCount === totalCount ? (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
          ) : (
            <Circle className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          )}
          <span className="truncate font-medium text-slate-200">
            {doneCount}/{totalCount} steps
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5 text-[11px] text-slate-400">
          <span>
            {doneCount}/{totalCount}
          </span>
          {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronUp className="h-3.5 w-3.5" />}
        </div>
      </button>
      {open && (
        <div className="max-h-44 space-y-1.5 overflow-y-auto border-t border-white/10 px-3 py-2">
          {tasks.map((task, idx) => (
            <div key={idx} className="flex items-start gap-2 text-[11px]">
              {task.status === 'done' ? (
                <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
              ) : task.status === 'in_progress' ? (
                <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-sky-400" />
              ) : task.status === 'failed' ? (
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
              ) : (
                <Circle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-500" />
              )}
              <span
                className={`min-w-0 truncate ${
                  task.status === 'done'
                    ? 'text-slate-400'
                    : task.status === 'failed'
                      ? 'text-rose-300'
                      : task.status === 'in_progress'
                        ? 'text-white'
                        : 'text-slate-300'
                }`}
                title={task.title}
              >
                {task.title}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function ToolStepCard({ step }: { step: ToolStepLog }) {
  const [open, setOpen] = useState(
    Boolean(step.diff) || (step.status === 'running' && step.name === 'ssh_exec' && Boolean(step.output))
  );
  const targetPrefix = step.args.target ? `[${String(step.args.target)}] ` : '';
  const summary =
    step.name === 'ssh_exec'
      ? `${targetPrefix}${String(step.args.command ?? '')}`
      : `${targetPrefix}${String(step.args.path ?? step.args.pattern ?? '')}`;

  useEffect(() => {
    if (step.diff || (step.status === 'running' && step.name === 'ssh_exec' && step.output)) {
      setOpen(true);
    }
  }, [step.diff, step.status, step.name, step.output]);

  return (
    <div className="rounded-lg border border-white/10 bg-[#090d14] text-[11px]">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          {open ? (
            <ChevronDown className="h-3 w-3 shrink-0 text-slate-400" />
          ) : (
            <ChevronRight className="h-3 w-3 shrink-0 text-slate-400" />
          )}
          <Wrench className="h-3 w-3 shrink-0 text-violet-400" />
          <span className="shrink-0 font-mono text-violet-300">{step.name}</span>
          <span className="truncate font-mono text-slate-400">{summary}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {step.diff && (
            <span className="flex items-center gap-1 font-mono text-[10px]">
              {step.diff.added > 0 && <span className="text-emerald-400">+{step.diff.added}</span>}
              {step.diff.removed > 0 && <span className="text-rose-400">-{step.diff.removed}</span>}
            </span>
          )}
          <span
            className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${
              step.status === 'running'
                ? 'bg-sky-500/20 text-sky-300'
                : step.status === 'done'
                  ? 'bg-emerald-500/20 text-emerald-300'
                  : step.status === 'rejected'
                    ? 'bg-amber-500/20 text-amber-300'
                    : 'bg-rose-500/20 text-rose-300'
            }`}
          >
            {step.status === 'running'
              ? '执行中'
              : step.status === 'done'
                ? '完成'
                : step.status === 'rejected'
                  ? '已拒绝'
                  : '失败'}
          </span>
        </div>
      </button>
      {open && step.diff ? (
        <div className="border-t border-white/10 p-1.5">
          <FileDiffView diff={step.diff} />
        </div>
      ) : (
        open &&
        step.output && (
          <pre className="max-h-48 overflow-auto border-t border-white/10 p-2 font-mono text-[10px] text-slate-300">
            {step.output}
          </pre>
        )
      )}
    </div>
  );
}

interface AiSidebarProps {
  standalone?: boolean;
  visible?: boolean;
  activeSessionId: string | null;
  connectedContexts: TerminalSnapshotContext[];
  savedHosts?: HostConfig[];
  onConnectHost?: (host: HostConfig) => void;
  settings: AiSettingsState;
  transport: AppSshTransport;
  onChangeSettings: (next: AiSettingsState) => void;
  onOpenSettings: (tab?: SettingsTab) => void;
  onInsertCommand: (cmd: string) => void;
  onDetachWindow?: () => void;
  onRedock?: () => void;
  onClose?: () => void;
}

export function AiSidebar({
  standalone = false,
  visible = true,
  activeSessionId,
  connectedContexts,
  savedHosts = [],
  onConnectHost,
  settings,
  transport,
  onChangeSettings,
  onOpenSettings,
  onInsertCommand,
  onDetachWindow,
  onRedock,
  onClose,
}: AiSidebarProps) {
  const [aiMode, setAiMode] = useState<AiMode>('interactive');
  const [reviewDiffs, setReviewDiffs] = useState<FileDiffPayload[] | null>(null);
  const [threads, setThreads] = useState<AiThread[]>(loadThreads);
  const [activeThreadId, setActiveThreadId] = useState<string>(
    () => loadThreads()[0]?.id ?? ''
  );

  // History popover state
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyQuery, setHistoryQuery] = useState('');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState('');

  // Composer popovers
  const [attachOpen, setAttachOpen] = useState(false);
  const [connectingHostIds, setConnectingHostIds] = useState<string[]>([]);
  const [modeMenuOpen, setModeMenuOpen] = useState(false);
  const [permMenuOpen, setPermMenuOpen] = useState(false);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);

  // Context attachments (persisted across dock/standalone switches)
  const [followActive, setFollowActive] = useState<boolean>(() => {
    try {
      const raw = localStorage.getItem(AI_HOST_SEL_KEY);
      if (raw) return Boolean((JSON.parse(raw) as { followActive?: boolean }).followActive ?? true);
    } catch {
      // ignore
    }
    return true;
  });
  const [selectedSessionIds, setSelectedSessionIds] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem(AI_HOST_SEL_KEY);
      if (raw) return (JSON.parse(raw) as { selectedSessionIds?: string[] }).selectedSessionIds ?? [];
    } catch {
      // ignore
    }
    return [];
  });
  const [extraSkillIds, setExtraSkillIds] = useState<string[]>([]);

  // Docked width resize + Detach floating window
  const [dockWidth, setDockWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem(AI_WIDTH_KEY));
    return saved >= 320 && saved <= 860 ? saved : 380;
  });
  const [detached, setDetached] = useState(false);
  const [floatRect, setFloatRect] = useState({
    x: Math.max(80, window.innerWidth - 540),
    y: 72,
    w: 480,
    h: Math.min(680, window.innerHeight - 120),
  });

  const [input, setInput] = useState('');
  const [running, setRunning] = useState(false);
  const [pendingApproval, setPendingApproval] = useState<PendingApproval | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const skipNextThreadSyncEmitRef = useRef(false);
  const prevRunningRef = useRef(false);

  const activeThread = useMemo(
    () => threads.find((t) => t.id === activeThreadId) ?? threads[0],
    [threads, activeThreadId]
  );

  const { provider: activeProvider, model: activeModelName } = useMemo(
    () => resolveActiveProvider(settings),
    [settings]
  );

  // RDP never appears in AI; SSH, Telnet, and Serial are available across Ask / Agent / Plan
  const eligibleConnectedContexts = useMemo(() => {
    return connectedContexts.filter((c) => (c.protocol ?? 'ssh') !== 'rdp');
  }, [connectedContexts]);

  const targetContexts = useMemo(() => {
    if (followActive) {
      const cur =
        eligibleConnectedContexts.find((c) => c.sessionId === activeSessionId) ??
        eligibleConnectedContexts[0];
      return cur ? [cur] : [];
    }
    return eligibleConnectedContexts.filter((c) => selectedSessionIds.includes(c.sessionId));
  }, [followActive, eligibleConnectedContexts, activeSessionId, selectedSessionIds]);

  const disconnectedSavedHosts = useMemo(() => {
    return savedHosts.filter((h) => {
      if ((h.protocol ?? 'ssh') === 'rdp') return false;
      return !eligibleConnectedContexts.some(
        (c) =>
          c.host === h.host &&
          c.port === h.port &&
          c.username === h.username &&
          c.targetName === h.name
      );
    });
  }, [savedHosts, eligibleConnectedContexts]);

  const mountedSkills = useMemo(() => {
    return settings.skills.filter((s) => extraSkillIds.includes(s.id));
  }, [settings.skills, extraSkillIds]);

  useEffect(() => {
    localStorage.setItem(AI_THREADS_KEY, JSON.stringify(threads.slice(0, 40)));
    if (skipNextThreadSyncEmitRef.current) {
      skipNextThreadSyncEmitRef.current = false;
      return;
    }
    // Skip emitting per-token during streaming; emit once when streaming finishes or on discrete user edits
    if (!running) {
      window.dispatchEvent(new CustomEvent(AI_THREADS_LOCAL_CHANGED_EVENT));
    }
  }, [threads, running]);

  // Ensure one clean sync emit right when an AI streaming response finishes
  useEffect(() => {
    if (prevRunningRef.current && !running) {
      window.dispatchEvent(new CustomEvent(AI_THREADS_LOCAL_CHANGED_EVENT));
    }
    prevRunningRef.current = running;
  }, [running]);

  useEffect(() => {
    localStorage.setItem(
      AI_HOST_SEL_KEY,
      JSON.stringify({ followActive, selectedSessionIds })
    );
  }, [followActive, selectedSessionIds]);

  // Sync threads & host selection across main, standalone AI windows, and cloud sync
  useEffect(() => {
    const reloadThreadsFromStorage = () => {
      const next = loadThreads();
      skipNextThreadSyncEmitRef.current = true;
      setThreads(next);
      setActiveThreadId((cur) =>
        next.some((t) => t.id === cur) ? cur : (next[0]?.id ?? '')
      );
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === AI_THREADS_KEY) {
        reloadThreadsFromStorage();
      } else if (e.key === AI_HOST_SEL_KEY && e.newValue) {
        try {
          const parsed = JSON.parse(e.newValue) as {
            followActive?: boolean;
            selectedSessionIds?: string[];
          };
          if (typeof parsed.followActive === 'boolean') {
            setFollowActive(parsed.followActive);
          }
          if (Array.isArray(parsed.selectedSessionIds)) {
            setSelectedSessionIds(parsed.selectedSessionIds);
          }
        } catch {
          // ignore
        }
      }
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener(AI_THREADS_UPDATED_EVENT, reloadThreadsFromStorage);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener(AI_THREADS_UPDATED_EVENT, reloadThreadsFromStorage);
    };
  }, []);

  const scrollToBottomInstant = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, []);

  // 打开 AI 面板或切换对话线程时直接定位到底部（无从顶到底的滚动动画）
  useLayoutEffect(() => {
    if (!visible) return;
    stickToBottomRef.current = true;
    scrollToBottomInstant();
    const rafId = window.requestAnimationFrame(scrollToBottomInstant);
    return () => window.cancelAnimationFrame(rafId);
  }, [visible, activeThread?.id, scrollToBottomInstant]);

  // 新消息/流式输出/审批卡片到来时，仅当用户处于底部时瞬时贴底（避免打断用户上翻看历史）
  useLayoutEffect(() => {
    if (!visible || !stickToBottomRef.current) return;
    scrollToBottomInstant();
  }, [visible, activeThread?.messages, pendingApproval, scrollToBottomInstant]);

  // Close popovers on Escape or clicking anywhere outside
  useEffect(() => {
    const closeAll = () => {
      setAttachOpen(false);
      setModeMenuOpen(false);
      setPermMenuOpen(false);
      setModelMenuOpen(false);
      setHistoryOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeAll();
    };
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target?.closest('[data-ai-popover]')) {
        closeAll();
      }
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onMouseDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onMouseDown);
    };
  }, []);

  // Docked left-edge resize
  const startDockResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = dockWidth;
    document.body.style.cursor = 'col-resize';

    const onMove = (ev: MouseEvent) => {
      const next = Math.max(320, Math.min(860, startW + (startX - ev.clientX)));
      setDockWidth(next);
      localStorage.setItem(AI_WIDTH_KEY, String(next));
    };
    const onUp = () => {
      document.body.style.cursor = '';
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  // Floating window drag
  const startFloatDrag = (e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest('button, input')) return;
    e.preventDefault();
    const startX = e.clientX;
    const startY = e.clientY;
    const origX = floatRect.x;
    const origY = floatRect.y;

    const onMove = (ev: MouseEvent) => {
      setFloatRect((r) => ({
        ...r,
        x: Math.max(0, Math.min(window.innerWidth - 200, origX + (ev.clientX - startX))),
        y: Math.max(0, Math.min(window.innerHeight - 100, origY + (ev.clientY - startY))),
      }));
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  // Floating window corner resize
  const startFloatResize = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startY = e.clientY;
    const origW = floatRect.w;
    const origH = floatRect.h;

    const onMove = (ev: MouseEvent) => {
      setFloatRect((r) => ({
        ...r,
        w: Math.max(360, Math.min(window.innerWidth - 40, origW + (ev.clientX - startX))),
        h: Math.max(420, Math.min(window.innerHeight - 40, origH + (ev.clientY - startY))),
      }));
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const updateActiveMessages = (
    updater: (prev: UiChatItem[]) => UiChatItem[],
    titleHint?: string
  ) => {
    setThreads((prev) =>
      prev.map((t) => {
        if (t.id !== activeThread.id) return t;
        const nextMsgs = updater(t.messages);
        const nextTitle =
          t.title === '新对话' && titleHint ? titleHint.slice(0, 22) : t.title;
        return { ...t, title: nextTitle, messages: nextMsgs, updatedAt: Date.now() };
      })
    );
  };

  const handleNewThread = () => {
    if (running) return;
    if (activeThread && activeThread.messages.length === 0) {
      setHistoryOpen(false);
      return;
    }
    const existingEmpty = threads.find((t) => t.messages.length === 0);
    if (existingEmpty) {
      setActiveThreadId(existingEmpty.id);
      setHistoryOpen(false);
      return;
    }
    const t = createEmptyThread();
    setThreads((prev) => [t, ...prev]);
    setActiveThreadId(t.id);
    setHistoryOpen(false);
  };

  const handleDeleteThread = (id: string) => {
    if (running && id === activeThread.id) return;
    recordDeletedThreadTombstone(id);
    setThreads((prev) => {
      const remaining = prev.filter((t) => t.id !== id);
      const next = remaining.length > 0 ? remaining : [createEmptyThread()];
      if (activeThreadId === id) setActiveThreadId(next[0].id);
      return next;
    });
  };

  const toggleHostSelection = (sid: string) => {
    const curActive = activeSessionId ?? eligibleConnectedContexts[0]?.sessionId ?? null;
    const wasFollowing = followActive;
    setFollowActive(false);
    setSelectedSessionIds((prev) => {
      const base = wasFollowing ? (curActive ? [curActive] : []) : prev;
      return base.includes(sid)
        ? base.filter((id) => id !== sid)
        : [...base, sid];
    });
  };

  const toggleExtraSkill = (id: string) => {
    setExtraSkillIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const resolveTargetContext = (targetArg?: unknown): TerminalSnapshotContext | null => {
    if (targetContexts.length === 0) return null;
    if (typeof targetArg === 'string' && targetArg.trim()) {
      const q = targetArg.trim().toLowerCase();
      const matched = targetContexts.find(
        (c) =>
          c.targetName.toLowerCase() === q ||
          c.host.toLowerCase() === q ||
          c.hostLabel.toLowerCase().includes(q)
      );
      if (matched) return matched;
    }
    return targetContexts[0];
  };

  const requestApproval = async (
    toolName: string,
    targetLabel: string,
    args: Record<string, unknown>,
    options?: {
      sessionId?: string;
      userGoal?: string;
      signal?: AbortSignal;
    }
  ): Promise<{ approved: boolean; editedArgs?: Record<string, unknown>; reason?: string }> => {
    const decision = evaluateApproval(
      settings.approvalPolicy,
      settings.customRules,
      toolName,
      args
    );
    if (decision.autoApprove) {
      return { approved: true };
    }

    // Copilot CLI behavior: in Autopilot + Manual, auto-deny unapproved calls instead of blocking
    if (aiMode === 'autopilot' && settings.approvalPolicy === 'manual') {
      return {
        approved: false,
        reason: 'Auto-denied in Autopilot mode with Manual permissions.',
      };
    }

    let riskReason = decision.risk.reason;

    if (decision.needsModelReview) {
      const { provider: reviewerProvider } = resolveAssistedReviewerProvider(settings);
      const review = await reviewToolCallWithModel(
        reviewerProvider,
        {
          toolName,
          targetName: targetLabel,
          args,
          userGoal: options?.userGoal,
          customInstructions: settings.assistedInstructions,
        },
        options?.signal
      );
      if (review.decision === 'allow') {
        return { approved: true, reason: review.reason };
      }
      riskReason = review.reason || riskReason;
    }

    // Build live diff preview for file edits/writes before executing
    let previewDiff: FileDiffPayload | undefined;
    if (toolName === 'sftp_edit') {
      const path = String(args.path ?? '');
      const oldText = String(args.old_text ?? '');
      const newText = String(args.new_text ?? '');
      previewDiff = computeFileDiff(path, oldText, newText);
    } else if (toolName === 'sftp_write') {
      const path = String(args.path ?? '');
      const content = String(args.content ?? '');
      let beforeText: string | null = null;
      if (options?.sessionId) {
        try {
          const existing = await transport.sftpRead(options.sessionId, path);
          if (existing.text !== null) beforeText = existing.text;
        } catch {
          beforeText = null;
        }
      }
      previewDiff = computeFileDiff(path, beforeText, content);
    }

    return new Promise((resolve) => {
      notifyBackgroundTaskEvent(
        'ISSH AI 等待确认',
        `操作 ${toolName}（${targetLabel}）需要你的确认才能继续执行`
      );
      setPendingApproval({
        toolName,
        targetLabel,
        riskLevel: decision.risk.level,
        args,
        isHighRisk: decision.risk.isHighRisk,
        riskReason,
        editableCommand:
          toolName === 'ssh_exec' ? String(args.command ?? '') : undefined,
        previewDiff,
        resolve,
      });
    });
  };

  const handleSend = async () => {
    const text = input.trim();
    if (!text || running) return;
    stickToBottomRef.current = true;
    if (
      !activeProvider.apiKey.trim() &&
      !activeProvider.baseUrl.includes('localhost') &&
      !activeProvider.baseUrl.includes('127.0.0.1')
    ) {
      onOpenSettings('providers');
      return;
    }
    if (aiMode === 'autopilot' && targetContexts.length === 0) {
      updateActiveMessages(
        (prev) => [
          ...prev,
          { id: crypto.randomUUID(), role: 'user', content: text },
          {
            id: crypto.randomUUID(),
            role: 'assistant',
            content: 'Autopilot 模式需要至少连接并勾选一台 SSH 主机（点击输入框左下角 `+` 选择主机）。',
          },
        ],
        text
      );
      setInput('');
      return;
    }

    setInput('');
    setRunning(true);
    const releaseKeepAlive = acquireKeepAliveLease('ai-agent', 'AI 任务运行中');
    const abort = new AbortController();
    abortRef.current = abort;

    const priorMsgs = activeThread.messages;
    const userItem: UiChatItem = {
      id: crypto.randomUUID(),
      role: 'user',
      content: text,
    };
    const assistantId = crypto.randomUUID();
    const assistantItem: UiChatItem = {
      id: assistantId,
      role: 'assistant',
      content: '',
      steps: [],
    };
    const targetThreadId = activeThread.id;
    const shouldSummarizeTitle = priorMsgs.length === 0 && activeThread.title === '新对话';
    const fallbackTitle = text.slice(0, 22);
    let finalAssistantText = '';

    updateActiveMessages((prev) => [...prev, userItem, assistantItem], text);
    setThreads((prev) =>
      prev.map((t) => (t.id === targetThreadId && t.tasks?.length ? { ...t, tasks: [] } : t))
    );

    const apiMessages: OpenAiMessage[] = [
      {
        role: 'system',
        content: buildSystemPrompt(aiMode, targetContexts, mountedSkills),
      },
      ...priorMsgs.map((m) => ({
        role: m.role,
        content: m.content,
      })),
      { role: 'user', content: text },
    ];

    try {
      const maxLoops = aiMode === 'autopilot' ? 40 : 25;
      for (let stepIdx = 0; stepIdx < maxLoops; stepIdx++) {
        let streamedText = '';
        const compactedMessages = compactMessagesAutomatically(apiMessages);
        const { content, toolCalls } = await streamChatCompletion(
          activeProvider,
          compactedMessages,
          {
            tools:
              targetContexts.length === 0
                ? undefined
                : aiMode === 'plan'
                  ? PLAN_TOOLS
                  : AGENT_TOOLS,
            signal: abort.signal,
            onDeltaText: (delta) => {
              streamedText += delta;
              finalAssistantText = streamedText;
              updateActiveMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantId ? { ...m, content: streamedText } : m
                )
              );
            },
          }
        );

        if (toolCalls.length === 0) {
          break;
        }

        apiMessages.push({
          role: 'assistant',
          content: content || null,
          tool_calls: toolCalls,
        });

        for (const tc of toolCalls) {
          let parsedArgs: Record<string, unknown> = {};
          try {
            parsedArgs = JSON.parse(tc.function.arguments || '{}');
          } catch {
            parsedArgs = {};
          }

          const targetCtx = resolveTargetContext(parsedArgs.target);
          if (!targetCtx) {
            apiMessages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content: 'Error: No connected target host available.',
            });
            continue;
          }

          if (aiMode === 'plan') {
            const tn = tc.function.name;
            const writePath = String(parsedArgs.path ?? '').trim().toLowerCase();
            if (tn === 'ssh_exec' || tn === 'sftp_edit') {
              apiMessages.push({
                role: 'tool',
                tool_call_id: tc.id,
                content: 'Error: PLAN mode only allows read-only inspection and writing .md plan files.',
              });
              continue;
            }
            if (tn === 'sftp_write' && !writePath.endsWith('.md')) {
              apiMessages.push({
                role: 'tool',
                tool_call_id: tc.id,
                content: 'Error: PLAN mode only allows writing Markdown (.md) files via sftp_write.',
              });
              continue;
            }
          }

          if (tc.function.name === 'update_tasks') {
            const rawTasks = Array.isArray(parsedArgs.tasks) ? parsedArgs.tasks : [];
            const nextTasks: AiTaskStep[] = rawTasks
              .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
              .map((item) => {
                const rawStatus = String(item.status ?? 'pending');
                const status: AiTaskStep['status'] =
                  rawStatus === 'done' || rawStatus === 'in_progress' || rawStatus === 'failed'
                    ? rawStatus
                    : 'pending';
                return {
                  title: String(item.title ?? '').trim() || 'Step',
                  status,
                };
              });
            const effectiveTasks = nextTasks.length >= 3 ? nextTasks : [];
            setThreads((prev) =>
              prev.map((t) =>
                t.id === activeThreadId
                  ? { ...t, tasks: effectiveTasks, updatedAt: Date.now() }
                  : t
              )
            );
            apiMessages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content:
                effectiveTasks.length >= 3
                  ? `Updated task checklist (${effectiveTasks.filter((t) => t.status === 'done').length}/${effectiveTasks.length} done).`
                  : 'Task checklist skipped: only use update_tasks for complex multi-phase tasks with 3 or more substantive steps.',
            });
            continue;
          }

          const stepLogId = tc.id;
          updateActiveMessages((prev) =>
            prev.map((m) =>
              m.id === assistantId
                ? {
                    ...m,
                    steps: [
                      ...(m.steps ?? []),
                      {
                        id: stepLogId,
                        name: tc.function.name,
                        args: parsedArgs,
                        status: 'running',
                      },
                    ],
                  }
                : m
            )
          );

          const decision = await requestApproval(
            tc.function.name,
            targetCtx.targetName,
            parsedArgs,
            {
              sessionId: targetCtx.sessionId,
              userGoal: text,
              signal: abort.signal,
            }
          );
          if (!decision.approved) {
            const rejectMsg = decision.reason || 'User rejected this tool execution.';
            updateActiveMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId
                  ? {
                      ...m,
                      steps: m.steps?.map((s) =>
                        s.id === stepLogId
                          ? { ...s, status: 'rejected', output: rejectMsg }
                          : s
                      ),
                    }
                  : m
              )
            );
            apiMessages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content: rejectMsg,
            });
            continue;
          }

          const finalArgs = decision.editedArgs ?? parsedArgs;
          try {
            let liveOutput = '';
            const { output: toolOutput, diff } = await executeAgentToolWithDiff(
              transport,
              targetCtx.sessionId,
              targetCtx.cwd,
              tc.function.name,
              finalArgs,
              {
                signal: abort.signal,
                onStreamChunk:
                  tc.function.name === 'ssh_exec'
                    ? (chunk) => {
                        liveOutput = (liveOutput + chunk).slice(-8000);
                        updateActiveMessages((prev) =>
                          prev.map((m) =>
                            m.id === assistantId
                              ? {
                                  ...m,
                                  steps: m.steps?.map((s) =>
                                    s.id === stepLogId
                                      ? { ...s, output: liveOutput }
                                      : s
                                  ),
                                }
                              : m
                          )
                        );
                      }
                    : undefined,
              }
            );
            updateActiveMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId
                  ? {
                      ...m,
                      steps: m.steps?.map((s) =>
                        s.id === stepLogId
                          ? { ...s, args: finalArgs, status: 'done', output: toolOutput, diff }
                          : s
                      ),
                    }
                  : m
              )
            );
            apiMessages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content: toolOutput,
            });
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            updateActiveMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId
                  ? {
                      ...m,
                      steps: m.steps?.map((s) =>
                        s.id === stepLogId
                          ? { ...s, status: 'error', output: errMsg }
                          : s
                      ),
                    }
                  : m
              )
            );
            apiMessages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content: `Error: ${errMsg}`,
            });
          }
        }
      }
      notifyBackgroundTaskEvent(
        'ISSH AI 任务已完成',
        (finalAssistantText || 'AI 已完成本轮回复').replace(/\s+/g, ' ').slice(0, 80)
      );
      if (shouldSummarizeTitle) {
        const { provider: titleProvider } = resolveAssistedReviewerProvider(settings);
        void generateThreadTitle(titleProvider, text, finalAssistantText).then((summary) => {
          if (!summary) return;
          setThreads((prev) =>
            prev.map((t) =>
              t.id === targetThreadId && (t.title === '新对话' || t.title === fallbackTitle)
                ? { ...t, title: summary, updatedAt: Date.now() }
                : t
            )
          );
        });
      }
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        const errMsg = err instanceof Error ? err.message : String(err);
        notifyBackgroundTaskEvent('ISSH AI 任务中断', errMsg.slice(0, 80));
        updateActiveMessages((prev) =>
          prev.map((m) =>
            m.id === assistantId
              ? {
                  ...m,
                  content: m.content
                    ? `${m.content}\n\n[请求中断: ${errMsg}]`
                    : `请求失败: ${errMsg}`,
                }
              : m
          )
        );
      }
    } finally {
      releaseKeepAlive();
      setRunning(false);
      setPendingApproval(null);
      abortRef.current = null;
    }
  };

  const filteredThreads = useMemo(() => {
    const q = historyQuery.trim().toLowerCase();
    if (!q) return threads;
    return threads.filter((t) => t.title.toLowerCase().includes(q));
  }, [threads, historyQuery]);

  const policyLabel: Record<ApprovalPolicy, string> = {
    manual: 'Manual',
    assisted: 'Assisted',
    allow_all: 'Allow all',
  };

  const containerStyle = standalone
    ? undefined
    : detached
      ? {
          left: floatRect.x,
          top: floatRect.y,
          width: floatRect.w,
          height: floatRect.h,
        }
      : { width: dockWidth };

  return (
    <aside
      style={containerStyle}
      className={
        standalone
          ? 'relative flex h-full w-full flex-col bg-[#0e1420] text-xs'
          : detached
            ? 'fixed z-40 flex flex-col overflow-hidden rounded-2xl border border-white/15 bg-[#0e1420] text-xs shadow-2xl'
            : 'relative flex shrink-0 flex-col border-l border-white/10 bg-[#0e1420] text-xs'
      }
    >
      {/* Left Resize Handle (Docked Mode) */}
      {!standalone && !detached && (
        <div
          onMouseDown={startDockResize}
          className="absolute -left-1 top-0 z-20 h-full w-2 cursor-col-resize hover:bg-sky-400/40"
          title="拖动调整 AI 面板宽度"
        />
      )}

      {/* Top Header & Modern Thread Switcher */}
      <header
        data-ai-popover
        onMouseDown={!standalone && detached ? startFloatDrag : undefined}
        className={`relative flex items-center justify-between gap-2 border-b border-white/10 bg-[#101622] px-3 py-2 ${
          !standalone && detached ? 'cursor-move select-none' : ''
        }`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <Bot className="h-4 w-4 shrink-0 text-violet-400" />
          <button
            type="button"
            onClick={() => setHistoryOpen((v) => !v)}
            className="flex min-w-0 items-center gap-1 rounded-md px-1.5 py-0.5 font-medium text-slate-200 transition hover:bg-white/10"
            title="切换历史对话"
          >
            <span className="truncate">{activeThread.title}</span>
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={handleNewThread}
            className="rounded-md p-1 text-slate-400 transition hover:bg-white/10 hover:text-sky-300"
            title="新建对话"
          >
            <MessageSquarePlus className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setHistoryOpen((v) => !v)}
            className={`rounded-md p-1 transition ${
              historyOpen
                ? 'bg-white/10 text-white'
                : 'text-slate-400 hover:bg-white/10 hover:text-white'
            }`}
            title="历史对话列表"
          >
            <History className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => {
              if (standalone) {
                onRedock?.();
              } else if (onDetachWindow) {
                onDetachWindow();
              } else {
                setDetached((d) => !d);
              }
            }}
            className="rounded-md p-1 text-slate-400 transition hover:bg-white/10 hover:text-white"
            title={
              standalone || detached
                ? '停靠回主窗口右侧栏'
                : '弹出为独立系统窗口（可拖到其他屏幕）'
            }
          >
            {standalone || detached ? (
              <PanelRight className="h-3.5 w-3.5" />
            ) : (
              <ExternalLink className="h-3.5 w-3.5" />
            )}
          </button>
          <button
            type="button"
            onClick={() => onOpenSettings('providers')}
            className="rounded-md p-1 text-slate-400 transition hover:bg-white/10 hover:text-white"
            title="AI 与模型设置"
          >
            <Settings className="h-3.5 w-3.5" />
          </button>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="rounded-md p-1 text-slate-400 transition hover:bg-white/10 hover:text-white"
              title="收起 AI 面板"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {/* Modern History Popover */}
        {historyOpen && (
          <div className="absolute left-2 right-2 top-11 z-40 overflow-hidden rounded-xl border border-white/15 bg-[#111827] shadow-2xl">
            <div className="flex items-center gap-2 border-b border-white/10 p-2">
              <Search className="h-3.5 w-3.5 text-slate-500" />
              <input
                value={historyQuery}
                onChange={(e) => setHistoryQuery(e.target.value)}
                placeholder="搜索历史对话..."
                className="min-w-0 flex-1 bg-transparent text-xs text-slate-200 outline-none"
              />
              <button
                type="button"
                onClick={handleNewThread}
                className="rounded bg-sky-500/20 px-2 py-0.5 text-[11px] text-sky-300 hover:bg-sky-500/30"
              >
                + 新建
              </button>
            </div>
            <div className="max-h-64 overflow-y-auto p-1.5">
              {filteredThreads.map((t) => {
                const isCur = t.id === activeThread.id;
                return (
                  <div
                    key={t.id}
                    className={`group flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 transition ${
                      isCur
                        ? 'bg-sky-500/15 text-sky-200'
                        : 'text-slate-300 hover:bg-white/5'
                    }`}
                  >
                    {renamingId === t.id ? (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          const next = renameText.trim();
                          if (next) {
                            setThreads((prev) =>
                              prev.map((item) =>
                                item.id === t.id ? { ...item, title: next } : item
                              )
                            );
                          }
                          setRenamingId(null);
                        }}
                        className="flex flex-1 items-center gap-1"
                      >
                        <input
                          autoFocus={false}
                          value={renameText}
                          onChange={(e) => setRenameText(e.target.value)}
                          onBlur={() => setRenamingId(null)}
                          className="w-full rounded border border-sky-500 bg-[#090d14] px-1.5 py-0.5 text-xs text-white outline-none"
                        />
                      </form>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setActiveThreadId(t.id);
                          setHistoryOpen(false);
                        }}
                        className="min-w-0 flex-1 text-left"
                      >
                        <div className="truncate font-medium">{t.title}</div>
                        <div className="mt-0.5 flex items-center gap-2 text-[10px] text-slate-500">
                          <span>{formatShortTime(t.updatedAt)}</span>
                          <span>{t.messages.length} 条消息</span>
                        </div>
                      </button>
                    )}

                    <div className="flex shrink-0 items-center gap-0.5 opacity-60 group-hover:opacity-100">
                      <button
                        type="button"
                        onClick={() => {
                          setRenamingId(t.id);
                          setRenameText(t.title);
                        }}
                        className="rounded p-1 text-slate-400 hover:bg-white/10 hover:text-white"
                        title="重命名"
                      >
                        <Edit2 className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeleteThread(t.id)}
                        className="rounded p-1 text-slate-400 hover:bg-white/10 hover:text-rose-400"
                        title="删除"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </header>

      {/* Chat Stream */}
      <div
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          if (el.clientHeight <= 0) return;
          stickToBottomRef.current =
            el.scrollHeight - el.scrollTop - el.clientHeight <= 48;
        }}
        className="min-h-0 flex-1 space-y-3 overflow-y-auto overflow-x-hidden p-3.5"
      >
        {activeThread.messages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2.5 px-4 text-center">
            <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-violet-500/15 text-violet-400">
              <Bot className="h-5 w-5" />
            </div>
            <div className="text-sm font-semibold text-white">ISSH AI 工作台</div>
            <p className="max-w-xs text-[11px] leading-relaxed text-slate-400">
              点下方 <span className="font-mono text-sky-300">+</span> 可多选目标主机与自定义 Skills，支持单机运维、多机联调。
            </p>
            {!activeProvider.apiKey &&
              !activeProvider.baseUrl.includes('localhost') && (
                <button
                  type="button"
                  onClick={() => onOpenSettings('providers')}
                  className="mt-1 rounded-lg bg-sky-500/20 px-3 py-1.5 text-sky-300 hover:bg-sky-500/30"
                >
                  去设置配置 API Key
                </button>
              )}
          </div>
        ) : (
          activeThread.messages.map((m) => (
            <div
              key={m.id}
              className={`flex flex-col gap-1.5 ${
                m.role === 'user' ? 'items-end' : 'items-start'
              }`}
            >
              {m.role === 'user' ? (
                <div className="max-w-[90%] rounded-2xl rounded-tr-sm bg-sky-500/20 px-3.5 py-2 text-slate-100">
                  {m.content}
                </div>
              ) : (
                <div className="w-full space-y-2 rounded-2xl rounded-tl-sm border border-white/10 bg-white/[0.03] p-3 text-slate-200">
                  {m.steps && m.steps.length > 0 && (
                    <div className="space-y-1.5">
                      {m.steps.map((s) => (
                        <ToolStepCard key={s.id} step={s} />
                      ))}
                    </div>
                  )}
                  {m.content ? (
                    <MessageContent
                      content={m.content}
                      canInsert={Boolean(activeSessionId)}
                      onInsertCommand={onInsertCommand}
                    />
                  ) : running &&
                    m.id ===
                      activeThread.messages[activeThread.messages.length - 1]?.id ? (
                    <span className="animate-pulse text-slate-400">思考中...</span>
                  ) : null}
                  {(() => {
                    const msgDiffs = (m.steps ?? [])
                      .map((s) => s.diff)
                      .filter((d): d is FileDiffPayload => Boolean(d));
                    if (msgDiffs.length === 0) return null;
                    const added = msgDiffs.reduce((acc, d) => acc + d.added, 0);
                    const removed = msgDiffs.reduce((acc, d) => acc + d.removed, 0);
                    return (
                      <button
                        type="button"
                        onClick={() => setReviewDiffs(msgDiffs)}
                        className="mt-1 flex w-full items-center justify-between gap-2.5 rounded-xl border border-white/10 bg-[#111827] px-3 py-2 text-left transition hover:border-white/20 hover:bg-[#161f33]"
                      >
                        <div className="flex min-w-0 items-center gap-2.5">
                          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-white/10 bg-white/[0.04] text-slate-300">
                            <Code2 className="h-4 w-4" />
                          </span>
                          <div className="min-w-0">
                            <div className="truncate text-xs font-semibold text-white">
                              {msgDiffs.length} {msgDiffs.length === 1 ? 'file' : 'files'} changed
                            </div>
                            <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[11px]">
                              <span className="text-emerald-400">+{added}</span>
                              <span className="text-rose-400">-{removed}</span>
                            </div>
                          </div>
                        </div>
                        <ChevronRight className="h-4 w-4 shrink-0 text-slate-400" />
                      </button>
                    );
                  })()}
                </div>
              )}
            </div>
          ))
        )}
      </div>

      {/* Pending Approval Card (with 5-level Risk Badge) */}
      {pendingApproval && (
        <div
          className={`mx-3 mb-2 rounded-xl border p-3 shadow-lg ${
            pendingApproval.isHighRisk
              ? 'border-rose-500/50 bg-rose-500/10'
              : 'border-amber-500/40 bg-[#111827]'
          }`}
        >
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5 font-semibold">
              {pendingApproval.isHighRisk ? (
                <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
              ) : (
                <ShieldCheck className="h-4 w-4 shrink-0 text-amber-400" />
              )}
              <span
                className={`truncate ${
                  pendingApproval.isHighRisk ? 'text-rose-300' : 'text-amber-300'
                }`}
              >
                [{pendingApproval.targetLabel}] {pendingApproval.toolName}
              </span>
            </div>
            <span
              className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${
                RISK_LEVEL_META[pendingApproval.riskLevel].badgeClass
              }`}
            >
              {RISK_LEVEL_META[pendingApproval.riskLevel].label}
            </span>
          </div>

          {pendingApproval.riskReason && (
            <div className="mb-2 text-[11px] text-rose-300">
              {pendingApproval.riskReason}
            </div>
          )}

          {pendingApproval.editableCommand !== undefined ? (
            <textarea
              rows={2}
              value={pendingApproval.editableCommand}
              onChange={(e) =>
                setPendingApproval((p) =>
                  p ? { ...p, editableCommand: e.target.value } : null
                )
              }
              className="mb-2 w-full rounded border border-white/15 bg-[#090d14] p-2 font-mono text-[11px] text-slate-200 outline-none focus:border-sky-500"
            />
          ) : pendingApproval.previewDiff ? (
            <div className="mb-2">
              <FileDiffView diff={pendingApproval.previewDiff} />
            </div>
          ) : (
            <pre className="mb-2 max-h-24 overflow-auto rounded bg-[#090d14] p-2 font-mono text-[10px] text-slate-300">
              {JSON.stringify(pendingApproval.args, null, 2)}
            </pre>
          )}

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => {
                const p = pendingApproval;
                setPendingApproval(null);
                p.resolve({ approved: false });
              }}
              className="flex items-center gap-1 rounded-md border border-white/10 px-2.5 py-1 text-[11px] text-slate-300 hover:bg-white/10"
            >
              <X className="h-3 w-3" /> 拒绝
            </button>
            <button
              type="button"
              onClick={() => {
                const p = pendingApproval;
                setPendingApproval(null);
                const editedArgs =
                  p.editableCommand !== undefined
                    ? { ...p.args, command: p.editableCommand }
                    : p.args;
                p.resolve({ approved: true, editedArgs });
              }}
              className={`flex items-center gap-1 rounded-md px-2.5 py-1 text-[11px] font-medium text-white ${
                pendingApproval.isHighRisk
                  ? 'bg-rose-500 hover:bg-rose-400'
                  : 'bg-emerald-500 hover:bg-emerald-400'
              }`}
            >
              <Check className="h-3 w-3" /> 允许执行
            </button>
          </div>
        </div>
      )}

      {/* Copilot-Style Bottom Composer */}
      <div className="relative border-t border-white/10 p-3">
        {/* Attached Context Chips */}
        <div className="mb-2 flex flex-wrap items-center gap-1">
          {targetContexts.length === 0 ? (
            <span className="rounded-md border border-dashed border-white/15 px-2 py-0.5 text-[10px] text-slate-500">
              未关联主机
            </span>
          ) : (
            targetContexts.map((c) => (
              <span
                key={c.sessionId}
                className="inline-flex items-center gap-1 rounded-md border border-emerald-500/30 bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-300"
              >
                <Server className="h-2.5 w-2.5" />
                <span>{c.targetName}</span>
                {!followActive && (
                  <button
                    type="button"
                    onClick={() => toggleHostSelection(c.sessionId)}
                    className="hover:text-white"
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                )}
              </span>
            ))
          )}

          {mountedSkills.map((s) => (
            <span
              key={s.id}
              className="inline-flex items-center gap-1 rounded-md border border-violet-500/30 bg-violet-500/15 px-1.5 py-0.5 text-[10px] text-violet-300"
            >
              <Sparkles className="h-2.5 w-2.5" />
              <span>{s.name}</span>
              <button
                type="button"
                onClick={() => toggleExtraSkill(s.id)}
                className="hover:text-white"
              >
                <X className="h-2.5 w-2.5" />
              </button>
            </span>
          ))}
        </div>

        {/* Task Check Bar (X/Y steps — only shown for complex multi-phase tasks) */}
        {activeThread.tasks && activeThread.tasks.length >= 3 && (
          <TaskCheckBar tasks={activeThread.tasks} />
        )}

        {/* Composer Box */}
        <div className="rounded-xl border border-white/15 bg-[#090d14] p-2 focus-within:border-sky-500/60">
          <textarea
            rows={2}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void handleSend();
              }
            }}
            placeholder={
              aiMode === 'plan'
                ? '描述目标，生成分步实施与排查规划 (Enter 发送)...'
                : aiMode === 'autopilot'
                  ? '下达明确目标，自动连续执行至完成...'
                  : '提问、修改代码或操作服务器 (Enter 发送)...'
            }
            className="w-full resize-none bg-transparent px-1 py-0.5 text-xs text-slate-200 outline-none placeholder:text-slate-500"
          />

          {/* Bottom Control Row (Copilot Style) */}
          <div className="mt-1.5 flex items-center justify-between gap-1 pt-1">
            {/* Left controls: +, Mode, Permissions */}
            <div className="flex flex-wrap items-center gap-1">
              {/* + Attach Popover Trigger */}
              <div className="relative" data-ai-popover>
                <button
                  type="button"
                  onClick={() => {
                    setAttachOpen((v) => !v);
                    setModeMenuOpen(false);
                    setPermMenuOpen(false);
                    setModelMenuOpen(false);
                  }}
                  className={`flex h-6 w-6 items-center justify-center rounded-md border transition ${
                    attachOpen
                      ? 'border-sky-500/50 bg-sky-500/20 text-sky-300'
                      : 'border-white/10 bg-white/5 text-slate-300 hover:bg-white/10'
                  }`}
                  title="挂载目标主机与自定义 Skills"
                >
                  <Plus className="h-3.5 w-3.5" />
                </button>

                {attachOpen && (
                  <div className="absolute bottom-8 left-0 z-40 w-64 rounded-xl border border-white/15 bg-[#111827] p-2.5 shadow-2xl">
                    <div className="mb-2 flex items-center justify-between text-[11px] font-semibold text-slate-300">
                      <span className="flex items-center gap-1">
                        <Server className="h-3.5 w-3.5 text-sky-400" /> 目标主机 (可多选)
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setFollowActive(true);
                          setSelectedSessionIds([]);
                        }}
                        className={`rounded px-1.5 py-0.5 text-[10px] ${
                          followActive
                            ? 'bg-sky-500/20 text-sky-300'
                            : 'text-slate-400 hover:text-white'
                        }`}
                      >
                        跟随当前
                      </button>
                    </div>
                    <div className="mb-3 max-h-36 space-y-1 overflow-y-auto">
                      {eligibleConnectedContexts.length === 0 &&
                      disconnectedSavedHosts.length === 0 ? null : (
                        <>
                          {eligibleConnectedContexts.map((c) => {
                            const checked = followActive
                              ? c.sessionId ===
                                (activeSessionId ?? eligibleConnectedContexts[0]?.sessionId)
                              : selectedSessionIds.includes(c.sessionId);
                            return (
                              <label
                                key={c.sessionId}
                                className="flex cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1 hover:bg-white/5"
                              >
                                <span className="flex min-w-0 items-center gap-1.5 truncate text-slate-200">
                                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400" />
                                  <span className="truncate">{c.targetName}</span>
                                </span>
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() => toggleHostSelection(c.sessionId)}
                                  className="accent-sky-500"
                                />
                              </label>
                            );
                          })}
                          {disconnectedSavedHosts.map((h) => {
                            const isConnecting = connectingHostIds.includes(h.id);
                            return (
                            <div
                              key={h.id}
                              className="flex items-center justify-between gap-2 rounded-md px-2 py-1 hover:bg-white/5"
                            >
                              <span
                                className="flex min-w-0 items-center gap-1.5 truncate text-slate-400"
                                title={`${h.username}@${h.host}:${h.port}`}
                              >
                                <span
                                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                    isConnecting ? 'animate-pulse bg-amber-400' : 'bg-slate-500'
                                  }`}
                                />
                                <span className="truncate">{h.name}</span>
                              </span>
                              {onConnectHost ? (
                                <button
                                  type="button"
                                  disabled={isConnecting}
                                  onClick={() => {
                                    setConnectingHostIds((prev) =>
                                      prev.includes(h.id) ? prev : [...prev, h.id]
                                    );
                                    onConnectHost(h);
                                    window.setTimeout(() => {
                                      setConnectingHostIds((prev) =>
                                        prev.filter((id) => id !== h.id)
                                      );
                                    }, 15000);
                                  }}
                                  className="shrink-0 rounded bg-sky-500/20 px-1.5 py-0.5 text-[10px] text-sky-300 hover:bg-sky-500/30 disabled:opacity-60"
                                >
                                  {isConnecting ? '连接中...' : '连接'}
                                </button>
                              ) : (
                                <span className="shrink-0 text-[10px] text-slate-500">
                                  未连接
                                </span>
                              )}
                            </div>
                            );
                          })}
                        </>
                      )}
                    </div>

                    <div className="mb-1.5 flex items-center justify-between border-t border-white/10 pt-2 text-[11px] font-semibold text-slate-300">
                      <span className="flex items-center gap-1">
                        <Sparkles className="h-3.5 w-3.5 text-violet-400" /> 自定义 Skills
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setAttachOpen(false);
                          onOpenSettings('skills');
                        }}
                        className="text-[10px] text-sky-400 hover:underline"
                      >
                        管理
                      </button>
                    </div>
                    <div className="max-h-28 space-y-1 overflow-y-auto">
                      {settings.skills.length === 0 ? (
                        <div className="text-[11px] text-slate-500">暂无 Skill</div>
                      ) : (
                        settings.skills.map((s) => {
                          const active = extraSkillIds.includes(s.id);
                          return (
                            <label
                              key={s.id}
                              className="flex cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1 hover:bg-white/5"
                            >
                              <span className="truncate text-slate-200">{s.name}</span>
                              <input
                                type="checkbox"
                                checked={active}
                                onChange={() => toggleExtraSkill(s.id)}
                                className="accent-violet-500"
                              />
                            </label>
                          );
                        })
                      )}
                    </div>
                  </div>
                )}
              </div>

              {/* Mode Selector Pill (Interactive / Plan / Autopilot) */}
              <div className="relative" data-ai-popover>
                <button
                  type="button"
                  onClick={() => {
                    setModeMenuOpen((v) => !v);
                    setAttachOpen(false);
                    setPermMenuOpen(false);
                    setModelMenuOpen(false);
                  }}
                  className="flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-slate-300 transition hover:bg-white/10"
                >
                  {aiMode === 'autopilot' ? (
                    <Bot className="h-3.5 w-3.5 text-violet-400" />
                  ) : aiMode === 'plan' ? (
                    <List className="h-3.5 w-3.5 text-emerald-400" />
                  ) : (
                    <FileQuestion className="h-3.5 w-3.5 text-sky-400" />
                  )}
                  <span>
                    {aiMode === 'autopilot'
                      ? 'Autopilot'
                      : aiMode === 'plan'
                        ? 'Plan'
                        : 'Interactive'}
                  </span>
                  <ChevronDown className="h-3 w-3 text-slate-500" />
                </button>
                {modeMenuOpen && (
                  <div className="absolute bottom-8 left-0 z-40 w-36 rounded-xl border border-white/15 bg-[#111827] p-1 shadow-2xl">
                    <button
                      type="button"
                      onClick={() => {
                        setAiMode('interactive');
                        setModeMenuOpen(false);
                      }}
                      className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-white/10 ${
                        aiMode === 'interactive' ? 'bg-white/10' : ''
                      }`}
                    >
                      <span className="flex items-center gap-2 font-medium text-sky-300">
                        <FileQuestion className="h-3.5 w-3.5" />
                        <span>Interactive</span>
                      </span>
                      {aiMode === 'interactive' && <Check className="h-3 w-3 text-sky-400" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setAiMode('plan');
                        setModeMenuOpen(false);
                      }}
                      className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-white/10 ${
                        aiMode === 'plan' ? 'bg-white/10' : ''
                      }`}
                    >
                      <span className="flex items-center gap-2 font-medium text-emerald-300">
                        <List className="h-3.5 w-3.5" />
                        <span>Plan</span>
                      </span>
                      {aiMode === 'plan' && <Check className="h-3 w-3 text-emerald-400" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setAiMode('autopilot');
                        setModeMenuOpen(false);
                      }}
                      className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-white/10 ${
                        aiMode === 'autopilot' ? 'bg-white/10' : ''
                      }`}
                    >
                      <span className="flex items-center gap-2 font-medium text-violet-300">
                        <Bot className="h-3.5 w-3.5" />
                        <span>Autopilot</span>
                      </span>
                      {aiMode === 'autopilot' && <Check className="h-3 w-3 text-violet-400" />}
                    </button>
                  </div>
                )}
              </div>

              {/* Permission Selector Pill (Manual / Assisted / Allow all) */}
              <div className="relative" data-ai-popover>
                <button
                  type="button"
                  onClick={() => {
                    setPermMenuOpen((v) => !v);
                    setAttachOpen(false);
                    setModeMenuOpen(false);
                    setModelMenuOpen(false);
                  }}
                  className="flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-slate-400 transition hover:bg-white/10 hover:text-slate-200"
                  title="权限级别"
                >
                  <ShieldCheck className="h-3 w-3 text-emerald-400" />
                  <span>{policyLabel[settings.approvalPolicy]}</span>
                  <ChevronDown className="h-3 w-3 text-slate-500" />
                </button>

                {permMenuOpen && (
                  <div className="absolute bottom-8 left-0 z-40 w-36 rounded-xl border border-white/15 bg-[#111827] p-1 shadow-2xl">
                    {(['manual', 'assisted', 'allow_all'] as ApprovalPolicy[]).map((p) => (
                      <button
                        key={p}
                        type="button"
                        onClick={() => {
                          onChangeSettings({ ...settings, approvalPolicy: p });
                          setPermMenuOpen(false);
                        }}
                        className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left hover:bg-white/10 ${
                          settings.approvalPolicy === p
                            ? 'bg-white/10 text-white'
                            : 'text-slate-300'
                        }`}
                      >
                        <span>{policyLabel[p]}</span>
                        {settings.approvalPolicy === p && (
                          <Check className="h-3 w-3 text-sky-400" />
                        )}
                      </button>
                    ))}
                    <div className="my-1 border-t border-white/10" />
                    <button
                      type="button"
                      onClick={() => {
                        setPermMenuOpen(false);
                        onOpenSettings('permissions');
                      }}
                      className="w-full rounded-lg px-2.5 py-1 text-left text-[10px] text-sky-400 hover:bg-white/10"
                    >
                      权限与审核模型设置...
                    </button>
                  </div>
                )}
              </div>
            </div>

            {/* Right controls: Model Picker + Send/Stop */}
            <div className="flex items-center gap-1">
              <div className="relative" data-ai-popover>
                <button
                  type="button"
                  onClick={() => {
                    setModelMenuOpen((v) => !v);
                    setAttachOpen(false);
                    setModeMenuOpen(false);
                    setPermMenuOpen(false);
                  }}
                  className="flex max-w-[130px] items-center gap-1 rounded-md px-2 py-1 text-[11px] text-slate-400 transition hover:bg-white/10 hover:text-slate-200"
                  title={`${activeProvider.name} / ${activeModelName}`}
                >
                  <span className="truncate font-mono">{activeModelName}</span>
                  <ChevronDown className="h-3 w-3 shrink-0" />
                </button>

                {modelMenuOpen && (
                  <div className="absolute bottom-8 right-0 z-40 max-h-64 w-60 overflow-y-auto rounded-xl border border-white/15 bg-[#111827] p-1.5 shadow-2xl">
                    {settings.providers.map((prov) => {
                      const models =
                        prov.models && prov.models.length > 0
                          ? prov.models
                          : [prov.model];
                      return (
                        <div key={prov.id} className="mb-1.5 last:mb-0">
                          <div className="px-2 py-0.5 text-[10px] font-semibold text-slate-500">
                            {prov.name}
                          </div>
                          {models.map((m) => {
                            const selected =
                              settings.activeModel.providerId === prov.id &&
                              settings.activeModel.model === m;
                            return (
                              <button
                                key={`${prov.id}:${m}`}
                                type="button"
                                onClick={() => {
                                  onChangeSettings({
                                    ...settings,
                                    activeModel: { providerId: prov.id, model: m },
                                  });
                                  setModelMenuOpen(false);
                                }}
                                className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1 text-left font-mono text-[11px] hover:bg-white/10 ${
                                  selected ? 'bg-sky-500/20 text-sky-300' : 'text-slate-300'
                                }`}
                              >
                                <span className="truncate">{m}</span>
                                {selected && <Check className="h-3 w-3 shrink-0" />}
                              </button>
                            );
                          })}
                        </div>
                      );
                    })}
                    <div className="mt-1 border-t border-white/10 pt-1">
                      <button
                        type="button"
                        onClick={() => {
                          setModelMenuOpen(false);
                          onOpenSettings('providers');
                        }}
                        className="w-full rounded-lg px-2 py-1 text-left text-[11px] text-sky-400 hover:bg-white/10"
                      >
                        + 管理服务商与拉取模型...
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {running ? (
                <button
                  type="button"
                  onClick={() => abortRef.current?.abort()}
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-rose-500 text-white hover:bg-rose-400"
                  title="停止生成"
                >
                  <Square className="h-3 w-3" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleSend()}
                  disabled={!input.trim()}
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-sky-500 text-white transition hover:bg-sky-400 disabled:opacity-40"
                  title="发送 (Enter)"
                >
                  <ArrowUp className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Floating Window Corner Resize Grip */}
      {detached && (
        <div
          onMouseDown={startFloatResize}
          className="absolute bottom-0 right-0 z-30 h-4 w-4 cursor-nwse-resize"
          title="拖动缩放窗口大小"
        >
          <svg viewBox="0 0 12 12" className="h-3 w-3 text-slate-500">
            <path
              d="M11 1L1 11M11 6L6 11"
              stroke="currentColor"
              strokeWidth="1.3"
              strokeLinecap="round"
            />
          </svg>
        </div>
      )}
      {reviewDiffs && (
        <ReviewChangesModal
          diffs={reviewDiffs}
          onRevertDiff={async (diff) => {
            const res = await revertFileDiff(transport, activeSessionId, diff);
            if (res.ok) {
              updateActiveMessages((prev) =>
                prev.map((m) => ({
                  ...m,
                  steps: m.steps?.map((s) =>
                    s.diff &&
                    s.diff.path === diff.path &&
                    s.diff.hunkHeader === diff.hunkHeader
                      ? { ...s, diff: { ...s.diff, reverted: true } }
                      : s
                  ),
                }))
              );
              setReviewDiffs((prev) =>
                prev
                  ? prev.map((d) =>
                      d.path === diff.path && d.hunkHeader === diff.hunkHeader
                        ? { ...d, reverted: true }
                        : d
                    )
                  : null
              );
            }
            return res;
          }}
          onClose={() => setReviewDiffs(null)}
        />
      )}
    </aside>
  );
}
