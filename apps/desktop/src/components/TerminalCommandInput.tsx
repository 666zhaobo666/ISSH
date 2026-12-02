import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { isTouchDevice } from '../utils/touchEnv';
import {
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  Copy,
  CornerDownLeft,
  Maximize2,
  Minimize2,
  PanelBottomClose,
  PanelBottomOpen,
  Search,
  Settings,
  Terminal,
  X,
  Zap,
} from 'lucide-react';
import type { ConnectionStatus } from '@issh/core';

const COLLAPSE_STORAGE_KEY = 'issh.cmd_input_collapsed.v1';

interface TerminalCommandInputProps {
  disabled?: boolean;
  /** True on Android/iOS phones, tablets, and mobile Web browsers (Enter=newline, Button=send).
   *  False on PC Desktop and desktop Web browsers (Enter=send, Shift+Enter=newline). */
  isMobile: boolean;
  /** When changed on Desktop, focuses the command input automatically. */
  focusKey?: string | null;
  /** Terminal theme background color so the bar blends seamlessly into the terminal. */
  terminalBg?: string;
  connectionStatus?: ConnectionStatus;
  bottomVisible?: boolean;
  isFullscreen?: boolean;
  onToggleConnection?: () => void;
  onCopy?: () => void;
  onPaste?: () => void;
  onSearch?: () => void;
  onEditHost?: () => void;
  onToggleBottom?: () => void;
  onToggleFullscreen?: () => void;
  onExecute: (payload: string) => void;
}

/**
 * Normalizes and parses single-line, backslash-continued (`\`), and multi-line shell commands
 * into a clean PTY payload that executes reliably without FinalShell-style syntax errors:
 * - Converts CRLF/CR to LF
 * - Strips accidental trailing spaces after `\` line-continuations (`\   \n` -> `\\\n`)
 * - Collapses `\` line-continuations outside single quotes into clean spaces so bash/zsh/sh/fish all execute cleanly
 * - Preserves multi-line non-`\` commands so each line executes sequentially
 */
export function prepareCommandForPty(raw: string): string {
  const normalized = raw
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\\[ \t]+\n/g, '\\\n');

  const trimmed = normalized.replace(/^\n+|\n+$/g, '');
  if (!trimmed) return '';

  // Collapse backslash-newline continuations outside single quotes
  let out = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      out += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      out += ch;
      continue;
    }
    if (ch === '\\' && !inSingle && trimmed[i + 1] === '\n') {
      // Skip `\` + `\n` and any leading indentation on the continued line
      i += 1;
      while (i + 1 < trimmed.length && (trimmed[i + 1] === ' ' || trimmed[i + 1] === '\t')) {
        i += 1;
      }
      if (!inDouble && out.length > 0 && !/\s$/.test(out)) {
        out += ' ';
      }
      continue;
    }
    out += ch;
  }

  return `${out}\r`;
}

/**
 * Lightweight, XSS-safe React shell syntax highlighter.
 * Renders identical character metrics to the overlaid transparent textarea.
 */
function highlightShellLines(code: string): ReactNode[] {
  const lines = code.split('\n');
  const nodes: ReactNode[] = [];
  let keyIdx = 0;

  for (let li = 0; li < lines.length; li += 1) {
    const line = lines[li];
    const isContinuationPrev =
      li > 0 && /\\[ \t]*$/.test(lines[li - 1]);
    let expectCmd = !isContinuationPrev;
    let i = 0;

    while (i < line.length) {
      // Whitespace
      if (line[i] === ' ' || line[i] === '\t') {
        let j = i;
        while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j += 1;
        nodes.push(line.slice(i, j));
        i = j;
        continue;
      }

      // Comment (# to end of line, when at start or preceded by whitespace)
      if (line[i] === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
        nodes.push(
          <span key={keyIdx++} className="italic text-slate-500">
            {line.slice(i)}
          </span>
        );
        i = line.length;
        continue;
      }

      // Line continuation backslash at end of line (with optional trailing spaces)
      if (line[i] === '\\' && /^[ \t]*$/.test(line.slice(i + 1))) {
        nodes.push(
          <span key={keyIdx++} className="font-bold text-violet-400">
            {line.slice(i)}
          </span>
        );
        i = line.length;
        continue;
      }

      // Quoted strings ("...", '...', `...`)
      if (line[i] === '"' || line[i] === "'" || line[i] === '`') {
        const q = line[i];
        let j = i + 1;
        while (j < line.length) {
          if (q !== "'" && line[j] === '\\' && j + 1 < line.length) {
            j += 2;
            continue;
          }
          if (line[j] === q) {
            j += 1;
            break;
          }
          j += 1;
        }
        nodes.push(
          <span key={keyIdx++} className="text-emerald-400">
            {line.slice(i, j)}
          </span>
        );
        expectCmd = false;
        i = j;
        continue;
      }

      // Shell operators (&&, ||, |, >>, >, <, ;)
      const two = line.slice(i, i + 2);
      if (two === '&&' || two === '||' || two === '>>' || two === '<<' || two === '2>') {
        nodes.push(
          <span key={keyIdx++} className="font-semibold text-violet-400">
            {two}
          </span>
        );
        if (two === '&&' || two === '||') expectCmd = true;
        i += 2;
        continue;
      }
      if (line[i] === '|' || line[i] === ';' || line[i] === '>' || line[i] === '<') {
        nodes.push(
          <span key={keyIdx++} className="font-semibold text-violet-400">
            {line[i]}
          </span>
        );
        if (line[i] === '|' || line[i] === ';') expectCmd = true;
        i += 1;
        continue;
      }

      // Word token
      let j = i;
      while (
        j < line.length &&
        !/[\s|;><"'`]/.test(line[j]) &&
        !(line[j] === '&' && line[j + 1] === '&') &&
        !(line[j] === '\\' && /^[ \t]*$/.test(line.slice(j + 1)))
      ) {
        j += 1;
      }
      if (j === i) {
        nodes.push(line[i]);
        i += 1;
        continue;
      }

      const token = line.slice(i, j);
      if (token.startsWith('$')) {
        nodes.push(
          <span key={keyIdx++} className="text-cyan-300">
            {token}
          </span>
        );
        expectCmd = false;
      } else if (expectCmd) {
        nodes.push(
          <span key={keyIdx++} className="font-semibold text-sky-400">
            {token}
          </span>
        );
        // Keep expecting command after sudo / env prefixes or VAR=val assignments
        expectCmd =
          token === 'sudo' ||
          token === 'env' ||
          token === 'nohup' ||
          /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
      } else if (token.startsWith('-')) {
        nodes.push(
          <span key={keyIdx++} className="text-amber-300">
            {token}
          </span>
        );
      } else {
        nodes.push(
          <span key={keyIdx++} className="text-slate-200">
            {token}
          </span>
        );
      }
      i = j;
    }

    if (li < lines.length - 1) {
      nodes.push('\n');
    }
  }

  // Keep trailing empty line height matched with textarea
  if (code.endsWith('\n')) {
    nodes.push(' ');
  }

  return nodes;
}

export function TerminalCommandInput({
  disabled = false,
  isMobile,
  focusKey,
  terminalBg,
  connectionStatus,
  bottomVisible = true,
  isFullscreen = false,
  onToggleConnection,
  onCopy,
  onPaste,
  onSearch,
  onEditHost,
  onToggleBottom,
  onToggleFullscreen,
  onExecute,
}: TerminalCommandInputProps) {
  const [value, setValue] = useState('');
  const [focused, setFocused] = useState(false);
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem(COLLAPSE_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [history, setHistory] = useState<string[]>([]);
  const [histIdx, setHistIdx] = useState<number>(-1);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const highlightRef = useRef<HTMLPreElement>(null);

  const lineCount = useMemo(
    () => (value ? value.split('\n').length : 1),
    [value]
  );
  const hasContinuation = useMemo(
    () => /\\[ \t]*\n/.test(value.replace(/\r\n/g, '\n')),
    [value]
  );
  const highlighted = useMemo(() => highlightShellLines(value), [value]);

  // Auto-resize textarea & highlight backdrop height smoothly (1 line 36px, max 156px ~6.5 lines)
  useEffect(() => {
    const ta = textareaRef.current;
    const hl = highlightRef.current;
    if (!ta || !hl) return;
    if (!value) {
      hl.style.height = '36px';
      ta.style.height = '36px';
      hl.scrollTop = 0;
      hl.scrollLeft = 0;
      return;
    }
    hl.style.height = 'auto';
    const nextH = Math.min(Math.max(hl.scrollHeight, 36), 156);
    hl.style.height = `${nextH}px`;
    ta.style.height = `${nextH}px`;
    hl.scrollTop = ta.scrollTop;
    hl.scrollLeft = ta.scrollLeft;
  }, [value, collapsed]);

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(COLLAPSE_STORAGE_KEY, next ? '1' : '0');
      } catch {
        // ignore
      }
      return next;
    });
  };

  // Prioritize focusing the command input on Desktop when a session activates
  useEffect(() => {
    if (!isMobile && !isTouchDevice() && !disabled && !collapsed && focusKey) {
      textareaRef.current?.focus();
    }
  }, [isMobile, disabled, collapsed, focusKey]);

  const keepInputFocusedOnMobile = () => {
    if (!isMobile) return;
    textareaRef.current?.focus({ preventScroll: true });
    window.requestAnimationFrame(() => {
      textareaRef.current?.focus({ preventScroll: true });
    });
  };

  const handleSend = () => {
    if (disabled) return;
    // Empty input sends a plain Enter (\r), matching native terminal Enter behavior
    if (!value.trim()) {
      onExecute('\r');
      setValue('');
      keepInputFocusedOnMobile();
      return;
    }
    const payload = prepareCommandForPty(value);
    if (!payload) {
      onExecute('\r');
      setValue('');
      keepInputFocusedOnMobile();
      return;
    }
    onExecute(payload);
    const trimmed = value.trim();
    if (trimmed) {
      setHistory((prev) =>
        prev[0] === trimmed ? prev : [trimmed, ...prev].slice(0, 50)
      );
    }
    setHistIdx(-1);
    setValue('');
    keepInputFocusedOnMobile();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Desktop (PC & Desktop Web): Enter sends, Shift+Enter inserts newline.
    // Mobile (Android / iOS / Mobile Web): Enter always inserts newline; Send button executes.
    if (!isMobile && e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      handleSend();
      return;
    }

    // Desktop single-line Up/Down cycles local command history
    if (!isMobile && !value.includes('\n')) {
      if (e.key === 'ArrowUp' && history.length > 0) {
        e.preventDefault();
        const nextIdx = Math.min(histIdx + 1, history.length - 1);
        setHistIdx(nextIdx);
        setValue(history[nextIdx]);
      } else if (e.key === 'ArrowDown' && histIdx >= 0) {
        e.preventDefault();
        const nextIdx = histIdx - 1;
        setHistIdx(nextIdx);
        setValue(nextIdx < 0 ? '' : history[nextIdx]);
      }
    }
  };

  const isConnected = connectionStatus === 'connected';
  const isConnecting = connectionStatus === 'connecting';
  const showDesktopToolbar = !isMobile && Boolean(terminalBg);

  const renderToolbarIcons = () => {
    if (!showDesktopToolbar) return null;
    return (
      <div className="flex shrink-0 items-center gap-0.5 border-l border-white/10 pl-1.5">
        {onToggleConnection && (
          <button
            type="button"
            onClick={onToggleConnection}
            title={
              isConnected
                ? '已连接（点击断开）'
                : isConnecting
                  ? '正在连接...'
                  : '已断开（点击重连）'
            }
            className={`flex h-7 w-7 items-center justify-center rounded-md transition hover:bg-white/10 ${
              isConnected
                ? 'text-emerald-400'
                : isConnecting
                  ? 'animate-pulse text-amber-300'
                  : 'text-rose-400'
            }`}
          >
            <Zap className="h-3.5 w-3.5 fill-current" />
          </button>
        )}
        {onCopy && (
          <button
            type="button"
            onClick={onCopy}
            title="复制"
            className="flex h-7 w-7 items-center justify-center rounded-md text-slate-300 transition hover:bg-white/10 hover:text-white"
          >
            <Copy className="h-3.5 w-3.5" />
          </button>
        )}
        {onPaste && (
          <button
            type="button"
            onClick={onPaste}
            title="粘贴"
            className="flex h-7 w-7 items-center justify-center rounded-md text-slate-300 transition hover:bg-white/10 hover:text-white"
          >
            <ClipboardPaste className="h-3.5 w-3.5" />
          </button>
        )}
        {onSearch && (
          <button
            type="button"
            onClick={onSearch}
            title="查找"
            className="flex h-7 w-7 items-center justify-center rounded-md text-slate-300 transition hover:bg-white/10 hover:text-white"
          >
            <Search className="h-3.5 w-3.5" />
          </button>
        )}
        {onEditHost && (
          <button
            type="button"
            onClick={onEditHost}
            title="设置（编辑主机）"
            className="flex h-7 w-7 items-center justify-center rounded-md text-slate-300 transition hover:bg-white/10 hover:text-white"
          >
            <Settings className="h-3.5 w-3.5" />
          </button>
        )}
        {onToggleBottom && !isFullscreen && (
          <button
            type="button"
            onClick={onToggleBottom}
            title={bottomVisible ? '隐藏底栏' : '显示底栏'}
            className={`flex h-7 w-7 items-center justify-center rounded-md transition hover:bg-white/10 ${
              bottomVisible ? 'text-slate-300 hover:text-white' : 'text-sky-400'
            }`}
          >
            {bottomVisible ? (
              <PanelBottomClose className="h-3.5 w-3.5" />
            ) : (
              <PanelBottomOpen className="h-3.5 w-3.5" />
            )}
          </button>
        )}
        {onToggleFullscreen && (
          <button
            type="button"
            onClick={onToggleFullscreen}
            title={isFullscreen ? '退出全屏 (Esc)' : '全屏'}
            className={`flex h-7 w-7 items-center justify-center rounded-md transition hover:bg-white/10 ${
              isFullscreen ? 'text-sky-400' : 'text-slate-300 hover:text-white'
            }`}
          >
            {isFullscreen ? (
              <Minimize2 className="h-3.5 w-3.5" />
            ) : (
              <Maximize2 className="h-3.5 w-3.5" />
            )}
          </button>
        )}
      </div>
    );
  };

  if (collapsed) {
    return (
      <div
        data-terminal-surface={terminalBg ? 'true' : undefined}
        style={terminalBg ? { backgroundColor: terminalBg } : undefined}
        className={`flex h-8 shrink-0 items-center justify-between border-t border-white/10 px-3 text-[11px] text-slate-400 ${
          terminalBg ? '' : 'bg-[#0d121c]'
        }`}
      >
        <button
          type="button"
          onClick={toggleCollapsed}
          className="flex items-center gap-1.5 transition hover:text-sky-300"
        >
          <Terminal className="h-3 w-3 text-sky-400" />
          <span>命令输入框</span>
          <ChevronUp className="h-3 w-3" />
        </button>
        {renderToolbarIcons()}
      </div>
    );
  }

  return (
    <div
      data-terminal-surface={terminalBg ? 'true' : undefined}
      style={terminalBg ? { backgroundColor: terminalBg } : undefined}
      className={`shrink-0 border-t border-white/10 px-2.5 py-1.5 ${
        terminalBg ? '' : 'bg-[#0d121c]'
      }`}
    >
      {/* Compact meta bar when multi-line / continuation */}
      {lineCount > 1 && (
        <div className="mb-1.5 flex items-center justify-between px-0.5 text-[10px] text-slate-400">
          <div className="flex items-center gap-1.5">
            <span className="rounded bg-sky-500/15 px-1.5 py-0.5 font-mono text-sky-300">
              {lineCount} 行
            </span>
            {hasContinuation && (
              <span className="rounded bg-violet-500/15 px-1.5 py-0.5 text-violet-300">
                自动解析 \ 续行
              </span>
            )}
          </div>
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => {
              setValue('');
              keepInputFocusedOnMobile();
            }}
            className="flex items-center gap-0.5 rounded px-1.5 py-0.5 text-slate-400 hover:bg-white/10 hover:text-white"
          >
            <X className="h-3 w-3" /> 清空
          </button>
        </div>
      )}

      <div className="flex items-end gap-1.5">
        {/* Collapse toggle */}
        <button
          type="button"
          onClick={toggleCollapsed}
          title="收起命令输入框"
          className="flex h-9 w-7 shrink-0 items-center justify-center rounded-lg text-slate-500 transition hover:bg-white/10 hover:text-slate-200"
        >
          <ChevronDown className="h-3.5 w-3.5" />
        </button>

        {/* Highlighted Shell Editor Overlay */}
        <div
          className={`relative min-w-0 flex-1 overflow-hidden rounded-lg border transition focus-within:border-sky-400/70 ${
            terminalBg
              ? 'border-white/10 bg-white/[0.06]'
              : 'border-white/10 bg-[#090d14]'
          }`}
        >
          <pre
            ref={highlightRef}
            aria-hidden="true"
            className="pointer-events-none m-0 w-full overflow-hidden whitespace-pre-wrap break-words px-3 py-2 font-mono text-[13px] leading-[1.45]"
            style={{ wordBreak: 'break-word' }}
          >
            {value ? (
              highlighted
            ) : !focused ? (
              <span className="text-slate-500">
                {isMobile
                  ? '输入或粘贴多行命令（回车换行，点右侧发送）'
                  : '输入或粘贴多行命令（Enter 发送 · Shift+Enter 换行 · 支持 \\ 续行）'}
              </span>
            ) : (
              ' '
            )}
          </pre>
          <textarea
            ref={textareaRef}
            rows={1}
            disabled={disabled}
            value={value}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            onChange={(e) => {
              setValue(e.target.value);
              if (histIdx !== -1) setHistIdx(-1);
            }}
            onKeyDown={handleKeyDown}
            onScroll={(e) => {
              if (highlightRef.current) {
                highlightRef.current.scrollTop = e.currentTarget.scrollTop;
                highlightRef.current.scrollLeft = e.currentTarget.scrollLeft;
              }
            }}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
            className="issh-cmd-caret absolute inset-0 m-0 h-full w-full resize-none overflow-auto whitespace-pre-wrap break-words bg-transparent px-3 py-2 font-mono text-[13px] leading-[1.45] text-transparent outline-none selection:bg-sky-500/30 disabled:cursor-not-allowed disabled:opacity-50"
            style={{ wordBreak: 'break-word' }}
          />
        </div>

        {/* Clear button (single-line) */}
        {value && lineCount === 1 && (
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => {
              setValue('');
              keepInputFocusedOnMobile();
            }}
            title="清空"
            className="flex h-9 w-8 shrink-0 items-center justify-center rounded-lg text-slate-400 hover:bg-white/10 hover:text-white"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}

        {/* Send button (empty input also allowed -> sends Enter \r; keeps virtual keyboard open on mobile) */}
        <button
          type="button"
          disabled={disabled}
          onMouseDown={(e) => e.preventDefault()}
          onPointerDown={(e) => e.preventDefault()}
          onClick={handleSend}
          title={isMobile ? '发送（空内容发送回车）' : '发送命令 / 空内容回车 (Enter)'}
          className="flex h-8 shrink-0 items-center justify-center gap-1 rounded-lg bg-sky-500 px-2.5 text-xs font-medium text-white transition hover:bg-sky-400 active:scale-95 disabled:opacity-40"
        >
          <CornerDownLeft className="h-3.5 w-3.5" />
          <span>发送</span>
        </button>

        {/* FinalShell-style quick terminal action icons */}
        {renderToolbarIcons()}
      </div>
    </div>
  );
}
