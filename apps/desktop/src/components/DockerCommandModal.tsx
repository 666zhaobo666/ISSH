import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Loader2,
  Terminal,
  X,
} from 'lucide-react';
import type { AppSshTransport } from '../transport';
import { isTauriRuntime } from '../transport/runtime';
import { useI18n } from '../i18n';
import { sanitizeDockerCommandForDisplay } from '../docker/dockerClient';

interface DockerCommandModalProps {
  open: boolean;
  title: string;
  sessionId: string;
  hostLabel: string;
  command: string;
  transport: AppSshTransport;
  onClose: () => void;
  onSuccess?: () => void;
}

interface OutputLine {
  text: string;
  isErr: boolean;
}

/**
 * Windowed real-time command terminal modal for Docker install / pull / rebuild / compose operations.
 * Streams live stdout/stderr on Desktop & Android via `ssh_exec_stream`, and falls back cleanly
 * to `transport.exec` on Web. On error, keeps full raw terminal output visible and shows a concise
 * error banner instructing the user to inspect the terminal output above.
 */
export function DockerCommandModal({
  open,
  title,
  sessionId,
  hostLabel,
  command,
  transport,
  onClose,
  onSuccess,
}: DockerCommandModalProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [chunks, setChunks] = useState<OutputLine[]>([]);
  const [status, setStatus] = useState<'running' | 'success' | 'error'>('running');
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [copied, setCopied] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const onSuccessRef = useRef(onSuccess);
  onSuccessRef.current = onSuccess;

  useEffect(() => {
    if (!open || !command || !sessionId) return;
    let cancelled = false;
    setChunks([{ text: `$ ${sanitizeDockerCommandForDisplay(command)}\n\n`, isErr: false }]);
    setStatus('running');
    setExitCode(null);

    const wrappedCmd = `export PATH="/usr/local/bin:/usr/sbin:/sbin:$PATH"\n${command}`;

    if (isTauriRuntime()) {
      const streamId = `docker-stream-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      let unlistenData: (() => void) | null = null;
      let unlistenDone: (() => void) | null = null;

      void (async () => {
        try {
          unlistenData = await listen<{
            streamId: string;
            chunk: string;
            isStderr: boolean;
          }>('ssh-exec-stream-data', (ev) => {
            if (cancelled || ev.payload.streamId !== streamId) return;
            setChunks((prev) => [
              ...prev,
              { text: ev.payload.chunk, isErr: ev.payload.isStderr },
            ]);
          });

          unlistenDone = await listen<{
            streamId: string;
            exitCode: number | null;
            error: string | null;
          }>('ssh-exec-stream-done', (ev) => {
            if (cancelled || ev.payload.streamId !== streamId) return;
            const code = ev.payload.exitCode;
            setExitCode(code);
            if (ev.payload.error) {
              setChunks((prev) => [
                ...prev,
                { text: `\n[Error] ${ev.payload.error}\n`, isErr: true },
              ]);
              setStatus('error');
            } else if (code === 0 || code === null) {
              setStatus('success');
              onSuccessRef.current?.();
            } else {
              setStatus('error');
            }
          });

          if (cancelled) return;
          await invoke('ssh_exec_stream', {
            sessionId,
            streamId,
            command: wrappedCmd,
          });
        } catch (err) {
          if (cancelled) return;
          setChunks((prev) => [
            ...prev,
            {
              text: `\n[Error] ${err instanceof Error ? err.message : String(err)}\n`,
              isErr: true,
            },
          ]);
          setStatus('error');
        }
      })();

      return () => {
        cancelled = true;
        unlistenData?.();
        unlistenDone?.();
      };
    }

    // Web mode fallback via transport.exec
    void transport
      .exec(sessionId, wrappedCmd, { timeoutMs: 300_000 })
      .then((res) => {
        if (cancelled) return;
        const next: OutputLine[] = [];
        if (res.stdout) next.push({ text: res.stdout, isErr: false });
        if (res.stderr) next.push({ text: res.stderr, isErr: true });
        if (next.length > 0) setChunks((prev) => [...prev, ...next]);
        setExitCode(res.exitCode);
        if (res.exitCode === 0 && !res.timedOut) {
          setStatus('success');
          onSuccessRef.current?.();
        } else {
          if (res.timedOut) {
            setChunks((prev) => [
              ...prev,
              { text: '\n[Error] Command timed out.\n', isErr: true },
            ]);
          }
          setStatus('error');
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setChunks((prev) => [
          ...prev,
          {
            text: `\n[Error] ${err instanceof Error ? err.message : String(err)}\n`,
            isErr: true,
          },
        ]);
        setStatus('error');
      });

    return () => {
      cancelled = true;
    };
  }, [open, command, sessionId, transport]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [chunks]);

  if (!open) return null;

  const fullText = chunks.map((c) => c.text).join('');

  return (
    <div
      onClick={() => {
        if (status !== 'running') onClose();
      }}
      className="fixed inset-0 z-[130] flex items-end justify-center bg-black/65 p-0 backdrop-blur-sm sm:items-center sm:p-4"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="jelly-modal-enter flex h-[82dvh] w-full flex-col overflow-hidden rounded-t-2xl border-t border-white/15 bg-[#0c111b] pb-[env(safe-area-inset-bottom)] text-xs text-slate-200 shadow-2xl sm:h-[72vh] sm:max-w-3xl sm:rounded-2xl sm:border sm:pb-0"
      >
        {/* Windowed Terminal Titlebar */}
        <div className="flex shrink-0 items-center justify-between border-b border-white/10 bg-[#121826] px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <Terminal className="h-4 w-4 shrink-0 text-emerald-400" />
            <span className="truncate text-sm font-semibold text-white">{title}</span>
            <span className="hidden truncate rounded bg-white/8 px-2 py-0.5 font-mono text-[10.5px] text-slate-400 sm:inline">
              {hostLabel}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {status === 'running' && (
              <span className="inline-flex items-center gap-1 rounded-full bg-sky-500/15 px-2.5 py-0.5 text-[11px] font-medium text-sky-300">
                <Loader2 className="h-3 w-3 animate-spin" />
                {isEn ? 'Running...' : '执行中...'}
              </span>
            )}
            {status === 'success' && (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-medium text-emerald-300">
                <CheckCircle2 className="h-3 w-3" />
                {isEn ? 'Completed' : '执行完成'}
              </span>
            )}
            {status === 'error' && (
              <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/15 px-2.5 py-0.5 text-[11px] font-medium text-rose-300">
                <AlertTriangle className="h-3 w-3" />
                {isEn
                  ? `Error${exitCode !== null ? ` (exit ${exitCode})` : ''}`
                  : `执行出错${exitCode !== null ? ` (exit ${exitCode})` : ''}`}
              </span>
            )}
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard?.writeText(fullText);
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1500);
              }}
              className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white"
              title={isEn ? 'Copy output' : '复制终端输出'}
            >
              {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white"
              title={isEn ? 'Close' : '关闭'}
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Terminal Output Body */}
        <div
          ref={scrollRef}
          data-terminal-surface="true"
          className="min-h-0 flex-1 overflow-auto bg-[#070a10] p-4 font-mono text-[12px] leading-relaxed select-text"
        >
          <pre className="m-0 whitespace-pre-wrap break-all">
            {chunks.map((c, idx) => (
              <span key={idx} className={c.isErr ? 'text-rose-300' : 'text-slate-200'}>
                {c.text}
              </span>
            ))}
          </pre>
        </div>

        {/* Concise Status Footer */}
        <div className="flex shrink-0 items-center justify-between gap-2.5 border-t border-white/10 bg-[#101622] px-4 py-2.5">
          <div className="min-w-0 text-[11.5px]">
            {status === 'error' ? (
              <span className="flex items-center gap-1.5 font-medium text-rose-300">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span>
                  {isEn
                    ? 'Execution encountered an error. Please inspect the terminal output above for details.'
                    : '执行发生错误，请查看上方终端输出了解详细原因。'}
                </span>
              </span>
            ) : status === 'success' ? (
              <span className="text-emerald-300">
                {isEn ? 'Command finished successfully.' : '命令已成功执行完成。'}
              </span>
            ) : (
              <span className="text-slate-400">
                {isEn ? 'Streaming live output from target host...' : '正在实时接收目标主机输出...'}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="jelly-press shrink-0 whitespace-nowrap rounded-lg border border-white/15 bg-white/8 px-4 py-1.5 text-xs font-medium text-slate-100 hover:bg-white/15"
          >
            {status === 'running' ? (isEn ? 'Run in Background' : '后台运行并关闭') : isEn ? 'Close' : '关闭'}
          </button>
        </div>
      </div>
    </div>
  );
}
