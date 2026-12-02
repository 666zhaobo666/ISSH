import { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  Check,
  Clock,
  Copy,
  Download,
  ScrollText,
  Search,
  Trash2,
} from 'lucide-react';
import {
  clearSessionLogs,
  deleteSessionLog,
  exportSessionLogFile,
  flushSessionLogsNow,
  listSessionLogs,
  SESSION_LOGS_UPDATED_EVENT,
  type SessionLogEntry,
} from '../utils/sessionLogs';
import { useI18n } from '../i18n';

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(
    d.getHours()
  )}:${pad(d.getMinutes())}`;
}

export function SessionLogsPane() {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [logs, setLogs] = useState<SessionLogEntry[]>(() => {
    flushSessionLogsNow();
    return listSessionLogs();
  });
  const [query, setQuery] = useState('');
  const [contentFilter, setContentFilter] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(() => logs[0]?.id ?? null);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const reload = () => setLogs(listSessionLogs());
    window.addEventListener(SESSION_LOGS_UPDATED_EVENT, reload);
    return () => window.removeEventListener(SESSION_LOGS_UPDATED_EVENT, reload);
  }, []);

  const filteredLogs = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return logs;
    return logs.filter(
      (l) =>
        l.hostName.toLowerCase().includes(q) ||
        l.address.toLowerCase().includes(q) ||
        l.content.toLowerCase().includes(q)
    );
  }, [logs, query]);

  const activeLog = useMemo(
    () => filteredLogs.find((l) => l.id === selectedId) ?? filteredLogs[0] ?? null,
    [filteredLogs, selectedId]
  );

  const displayedContent = useMemo(() => {
    if (!activeLog) return '';
    const kw = contentFilter.trim().toLowerCase();
    if (!kw) return activeLog.content;
    return activeLog.content
      .split('\n')
      .filter((line) => line.toLowerCase().includes(kw))
      .join('\n');
  }, [activeLog, contentFilter]);

  const handleCopy = () => {
    if (!activeLog) return;
    void navigator.clipboard.writeText(displayedContent || activeLog.content);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--issh-workspace)] p-4 sm:p-6 text-xs text-[var(--issh-text)]">
      {/* Header */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-400">
            <ScrollText className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <h1 className="text-base font-semibold text-[var(--issh-text)]">
              {isEn ? 'Session Logs' : '会话日志'}
            </h1>
            <p className="text-[11.5px] text-[var(--issh-muted)]">
              {isEn
                ? 'Automatically records terminal output per session for search and export.'
                : '自动记录每次终端会话输出，支持按主机或关键词检索、预览与导出 .log。'}
            </p>
          </div>
        </div>

        {logs.length > 0 && (
          <button
            type="button"
            onClick={() => {
              clearSessionLogs();
              setSelectedId(null);
              setMobileDetailOpen(false);
            }}
            className="jelly-press flex items-center gap-1.5 rounded-lg border border-rose-500/35 bg-rose-500/12 px-3 py-1.5 font-medium text-rose-400 hover:bg-rose-500/20"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>{isEn ? 'Clear All' : '清空日志'}</span>
          </button>
        )}
      </div>

      {logs.length === 0 ? (
        <div className="flex min-h-[240px] flex-1 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-[var(--issh-line)] bg-[var(--issh-surface)] p-6 text-center text-[var(--issh-muted)]">
          <ScrollText className="h-8 w-8 opacity-40" />
          <div className="text-sm font-medium text-[var(--issh-text)]">
            {isEn ? 'No Session Logs Yet' : '暂无会话日志'}
          </div>
          <p className="text-xs text-[var(--issh-muted)]">
            {isEn
              ? 'Connect to any host and terminal output will be recorded automatically here.'
              : '连接任意主机后，终端输出将自动按会话归档到此处。'}
          </p>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 gap-3 overflow-hidden">
          {/* Left Session List */}
          <div
            className={`flex min-h-0 w-full flex-col rounded-xl border border-[var(--issh-line)] bg-[var(--issh-surface)] md:w-72 md:shrink-0 ${
              mobileDetailOpen ? 'hidden md:flex' : 'flex'
            }`}
          >
            <div className="border-b border-[var(--issh-line)] p-2.5">
              <div className="relative">
                <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--issh-faint)]" />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={isEn ? 'Search host or log text...' : '搜索主机名、地址或日志内容...'}
                  className="w-full rounded-lg border border-[var(--issh-line)] bg-[var(--issh-surface-soft)] py-1.5 pl-8 pr-2.5 text-xs text-[var(--issh-text)] outline-none placeholder:text-[var(--issh-faint)] focus:border-emerald-500/60"
                />
              </div>
            </div>

            <div className="min-h-0 flex-1 divide-y divide-[var(--issh-line-subtle)] overflow-y-auto">
              {filteredLogs.map((entry) => {
                const isActive = activeLog?.id === entry.id;
                return (
                  <button
                    key={entry.id}
                    type="button"
                    onClick={() => {
                      setSelectedId(entry.id);
                      setMobileDetailOpen(true);
                    }}
                    className={`flex w-full flex-col gap-1 px-3 py-2.5 text-left transition ${
                      isActive
                        ? 'bg-emerald-500/12 text-[var(--issh-text)]'
                        : 'hover:bg-[var(--issh-surface-soft)]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-semibold text-[var(--issh-text)]">
                        {entry.hostName}
                      </span>
                      <span className="shrink-0 font-mono text-[10px] text-[var(--issh-faint)]">
                        {formatBytes(entry.content.length)}
                      </span>
                    </div>
                    <div className="truncate font-mono text-[10.5px] text-[var(--issh-muted)]">
                      {entry.address}
                    </div>
                    <div className="flex items-center gap-1 text-[10px] text-[var(--issh-faint)]">
                      <Clock className="h-3 w-3" />
                      <span>{formatTime(entry.updatedAt)}</span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Right Log Detail */}
          <div
            className={`min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-[var(--issh-line)] bg-[var(--issh-surface)] ${
              mobileDetailOpen ? 'flex' : 'hidden md:flex'
            }`}
          >
            {activeLog ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--issh-line)] px-3 py-2.5">
                  <div className="flex min-w-0 items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setMobileDetailOpen(false)}
                      className="rounded-lg p-1 text-[var(--issh-muted)] hover:bg-[var(--issh-surface-soft)] md:hidden"
                    >
                      <ArrowLeft className="h-4 w-4" />
                    </button>
                    <div className="min-w-0">
                      <div className="truncate font-semibold text-[var(--issh-text)]">
                        {activeLog.hostName}
                      </div>
                      <div className="truncate font-mono text-[10.5px] text-[var(--issh-muted)]">
                        {activeLog.address} · {formatTime(activeLog.startedAt)}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <div className="relative w-36 sm:w-44">
                      <Search className="absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-[var(--issh-faint)]" />
                      <input
                        value={contentFilter}
                        onChange={(e) => setContentFilter(e.target.value)}
                        placeholder={isEn ? 'Filter lines...' : '筛选行...'}
                        className="w-full rounded-md border border-[var(--issh-line)] bg-[var(--issh-surface-soft)] py-1 pl-6 pr-2 text-[11px] text-[var(--issh-text)] outline-none placeholder:text-[var(--issh-faint)] focus:border-emerald-500/60"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={handleCopy}
                      className="jelly-press flex items-center gap-1 rounded-md border border-[var(--issh-line)] bg-[var(--issh-surface-soft)] px-2.5 py-1 text-[11px] text-[var(--issh-text)] hover:bg-white/10"
                    >
                      {copied ? (
                        <Check className="h-3 w-3 text-emerald-400" />
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                      <span className="hidden sm:inline">{copied ? (isEn ? 'Copied' : '已复制') : (isEn ? 'Copy' : '复制')}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => exportSessionLogFile(activeLog)}
                      className="jelly-press flex items-center gap-1 rounded-md bg-emerald-500/18 px-2.5 py-1 text-[11px] font-medium text-emerald-400 hover:bg-emerald-500 hover:text-white"
                    >
                      <Download className="h-3 w-3" />
                      <span className="hidden sm:inline">{isEn ? 'Export' : '导出'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        deleteSessionLog(activeLog.id);
                        setMobileDetailOpen(false);
                      }}
                      className="jelly-press rounded-md border border-[var(--issh-line)] p-1.5 text-rose-400 hover:bg-rose-500/15"
                      title={isEn ? 'Delete log' : '删除此日志'}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-all bg-[var(--issh-workspace)] p-3.5 font-mono text-[11.5px] leading-relaxed text-[var(--issh-text)]">
                  {displayedContent || (isEn ? '(No matching lines)' : '（无匹配内容）')}
                </pre>
              </>
            ) : (
              <div className="flex flex-1 items-center justify-center text-[var(--issh-muted)]">
                {isEn ? 'Select a session log to inspect' : '选择一条会话日志查看详情'}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
