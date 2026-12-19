import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { isTouchDevice } from '../utils/touchEnv';
import { isLightHexColor } from '../themes/terminalThemes';
import { useI18n } from '../i18n';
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
function highlightShellLines(code: string, isLightSurface = false): ReactNode[] {
  const lines = code.split('\n');
  const nodes: ReactNode[] = [];
  let keyIdx = 0;

  const clsComment = isLightSurface ? 'italic text-slate-500' : 'italic text-slate-500';
  const clsOp = isLightSurface ? 'font-semibold text-violet-700' : 'font-semibold text-violet-400';
  const clsBackslash = isLightSurface ? 'font-bold text-violet-700' : 'font-bold text-violet-400';
  const clsString = isLightSurface ? 'text-emerald-700' : 'text-emerald-400';
  const clsVar = isLightSurface ? 'text-cyan-700' : 'text-cyan-300';
  const clsCmd = isLightSurface ? 'font-semibold text-blue-700' : 'font-semibold text-sky-400';
  const clsFlag = isLightSurface ? 'text-amber-700' : 'text-amber-300';
  const clsToken = isLightSurface ? 'text-slate-900' : 'text-slate-200';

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
          <span key={keyIdx++} className={clsComment}>
            {line.slice(i)}
          </span>
        );
        i = line.length;
        continue;
      }

      // Line continuation backslash at end of line (with optional trailing spaces)
      if (line[i] === '\\' && /^[ \t]*$/.test(line.slice(i + 1))) {
        nodes.push(
          <span key={keyIdx++} className={clsBackslash}>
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
          <span key={keyIdx++} className={clsString}>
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
          <span key={keyIdx++} className={clsOp}>
            {two}
          </span>
        );
        if (two === '&&' || two === '||') expectCmd = true;
        i += 2;
        continue;
      }
      if (line[i] === '|' || line[i] === ';' || line[i] === '>' || line[i] === '<') {
        nodes.push(
          <span key={keyIdx++} className={clsOp}>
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
          <span key={keyIdx++} className={clsVar}>
            {token}
          </span>
        );
        expectCmd = false;
      } else if (expectCmd) {
        nodes.push(
          <span key={keyIdx++} className={clsCmd}>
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
          <span key={keyIdx++} className={clsFlag}>
            {token}
          </span>
        );
      } else {
        nodes.push(
          <span key={keyIdx++} className={clsToken}>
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
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const isLightSurface = isLightHexColor(terminalBg);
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
  const highlighted = useMemo(
    () => highlightShellLines(value, isLightSurface),
    [value, isLightSurface]
  );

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

  const iconBtnCls = isLightSurface
    ? 'flex h-7 w-7 items-center justify-center rounded-md text-slate-600 transition hover:bg-black/10 hover:text-slate-950'
    : 'flex h-7 w-7 items-center justify-center rounded-md text-slate-300 transition hover:bg-white/10 hover:text-white';

  const renderToolbarIcons = () => {
    if (!showDesktopToolbar) return null;
    return (
      <div
        className={`flex shrink-0 items-center gap-0.5 border-l pl-1.5 ${
          isLightSurface ? 'border-slate-900/15' : 'border-white/10'
        }`}
      >
        {onToggleConnection && (
          <button
            type="button"
            onClick={onToggleConnection}
            title={
              isConnected
                ? isEn
                  ? 'Connected (click to disconnect)'
                  : '已连接（点击断开）'
                : isConnecting
                  ? isEn
                    ? 'Connecting...'
                    : '正在连接...'
                  : isEn
                    ? 'Disconnected (click to reconnect)'
                    : '已断开（点击重连）'
            }
            className={`flex h-7 w-7 items-center justify-center rounded-md transition ${
              isLightSurface ? 'hover:bg-black/10' : 'hover:bg-white/10'
            } ${
              isConnected
                ? isLightSurface
                  ? 'text-emerald-600'
                  : 'text-emerald-400'
                : isConnecting
                  ? isLightSurface
                    ? 'animate-pulse text-amber-600'
                    : 'animate-pulse text-amber-300'
                  : isLightSurface
                    ? 'text-rose-600'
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
            title={isEn ? 'Copy' : '复制'}
            className={iconBtnCls}
          >
            <Copy className="h-3.5 w-3.5" />
          </button>
        )}
        {onPaste && (
          <button
            type="button"
            onClick={onPaste}
            title={isEn ? 'Paste' : '粘贴'}
            className={iconBtnCls}
          >
            <ClipboardPaste className="h-3.5 w-3.5" />
          </button>
        )}
        {onSearch && (
          <button
            type="button"
            onClick={onSearch}
            title={isEn ? 'Find' : '查找'}
            className={iconBtnCls}
          >
            <Search className="h-3.5 w-3.5" />
          </button>
        )}
        {onEditHost && (
          <button
            type="button"
            onClick={onEditHost}
            title={isEn ? 'Host Settings' : '设置（编辑主机）'}
            className={iconBtnCls}
          >
            <Settings className="h-3.5 w-3.5" />
          </button>
        )}
        {onToggleBottom && !isFullscreen && (
          <button
            type="button"
            onClick={onToggleBottom}
            title={
              bottomVisible
                ? isEn
                  ? 'Hide Bottom Bar'
                  : '隐藏底栏'
                : isEn
                  ? 'Show Bottom Bar'
                  : '显示底栏'
            }
            className={`flex h-7 w-7 items-center justify-center rounded-md transition ${
              isLightSurface ? 'hover:bg-black/10' : 'hover:bg-white/10'
            } ${
              bottomVisible
                ? isLightSurface
                  ? 'text-slate-600 hover:text-slate-950'
                  : 'text-slate-300 hover:text-white'
                : isLightSurface
                  ? 'text-sky-600'
                  : 'text-sky-400'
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
            title={
              isFullscreen
                ? isEn
                  ? 'Exit Fullscreen (Esc)'
                  : '退出全屏 (Esc)'
                : isEn
                  ? 'Fullscreen'
                  : '全屏'
            }
            className={`flex h-7 w-7 items-center justify-center rounded-md transition ${
              isLightSurface ? 'hover:bg-black/10' : 'hover:bg-white/10'
            } ${
              isFullscreen
                ? isLightSurface
                  ? 'text-sky-600'
                  : 'text-sky-400'
                : isLightSurface
                  ? 'text-slate-600 hover:text-slate-950'
                  : 'text-slate-300 hover:text-white'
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
        data-terminal-surface={terminalBg ? (isLightSurface ? 'light' : 'true') : undefined}
        style={terminalBg ? { backgroundColor: terminalBg } : undefined}
        className={`flex h-8 shrink-0 items-center justify-between border-t px-3 text-[11px] ${
          isLightSurface
            ? 'border-slate-900/15 text-slate-600'
            : 'border-white/10 text-slate-400'
        } ${terminalBg ? '' : 'bg-[#0d121c]'}`}
      >
        <button
          type="button"
          onClick={toggleCollapsed}
          className={`flex items-center gap-1.5 transition ${
            isLightSurface ? 'hover:text-sky-700' : 'hover:text-sky-300'
          }`}
        >
          <Terminal className={`h-3 w-3 ${isLightSurface ? 'text-sky-600' : 'text-sky-400'}`} />
          <span>{isEn ? 'Command Input' : '命令输入框'}</span>
          <ChevronUp className="h-3 w-3" />
        </button>
        {renderToolbarIcons()}
      </div>
    );
  }

  return (
    <div
      data-terminal-surface={terminalBg ? (isLightSurface ? 'light' : 'true') : undefined}
      style={terminalBg ? { backgroundColor: terminalBg } : undefined}
      className={`shrink-0 border-t px-2.5 py-1.5 ${
        isLightSurface ? 'border-slate-900/15' : 'border-white/10'
      } ${terminalBg ? '' : 'bg-[#0d121c]'}`}
    >
      {/* Compact meta bar when multi-line / continuation */}
      {lineCount > 1 && (
        <div
          className={`mb-1.5 flex items-center justify-between px-0.5 text-[10px] ${
            isLightSurface ? 'text-slate-600' : 'text-slate-400'
          }`}
        >
          <div className="flex items-center gap-1.5">
            <span
              className={`rounded px-1.5 py-0.5 font-mono ${
                isLightSurface
                  ? 'bg-sky-600/12 text-sky-700'
                  : 'bg-sky-500/15 text-sky-300'
              }`}
            >
              {isEn ? `${lineCount} lines` : `${lineCount} 行`}
            </span>
            {hasContinuation && (
              <span
                className={`rounded px-1.5 py-0.5 ${
                  isLightSurface
                    ? 'bg-violet-600/12 text-violet-700'
                    : 'bg-violet-500/15 text-violet-300'
                }`}
              >
                {isEn ? 'Auto-join \\ lines' : '自动解析 \\ 续行'}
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
            className={`flex items-center gap-0.5 rounded px-1.5 py-0.5 ${
              isLightSurface
                ? 'text-slate-600 hover:bg-black/10 hover:text-slate-950'
                : 'text-slate-400 hover:bg-white/10 hover:text-white'
            }`}
          >
            <X className="h-3 w-3" /> {isEn ? 'Clear' : '清空'}
          </button>
        </div>
      )}

      <div className="flex items-end gap-1.5">
        {/* Collapse toggle */}
        <button
          type="button"
          onClick={toggleCollapsed}
          title={isEn ? 'Collapse Command Input' : '收起命令输入框'}
          className={`flex h-9 w-7 shrink-0 items-center justify-center rounded-lg transition ${
            isLightSurface
              ? 'text-slate-500 hover:bg-black/10 hover:text-slate-900'
              : 'text-slate-500 hover:bg-white/10 hover:text-slate-200'
          }`}
        >
          <ChevronDown className="h-3.5 w-3.5" />
        </button>

        {/* Highlighted Shell Editor Overlay */}
        <div
          className={`relative min-w-0 flex-1 overflow-hidden rounded-lg border transition ${
            isLightSurface
              ? 'border-slate-900/20 bg-black/[0.045] shadow-inner focus-within:border-sky-600 focus-within:bg-black/[0.025] focus-within:ring-1 focus-within:ring-sky-600/25'
              : terminalBg
                ? 'border-white/15 bg-white/[0.06] focus-within:border-sky-400/70'
                : 'border-white/10 bg-[#090d14] focus-within:border-sky-400/70'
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
              <span className={isLightSurface ? 'text-slate-500' : 'text-slate-500'}>
                {isEn ? 'Type or paste command' : '输入或粘贴命令'}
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
            className={`absolute inset-0 m-0 h-full w-full resize-none overflow-auto whitespace-pre-wrap break-words bg-transparent px-3 py-2 font-mono text-[13px] leading-[1.45] text-transparent outline-none selection:bg-sky-500/30 disabled:cursor-not-allowed disabled:opacity-50 ${
              isLightSurface ? '' : 'issh-cmd-caret'
            }`}
            style={{
              wordBreak: 'break-word',
              caretColor: isLightSurface ? '#0f172a' : undefined,
            }}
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
            title={isEn ? 'Clear' : '清空'}
            className={`flex h-9 w-8 shrink-0 items-center justify-center rounded-lg ${
              isLightSurface
                ? 'text-slate-500 hover:bg-black/10 hover:text-slate-900'
                : 'text-slate-400 hover:bg-white/10 hover:text-white'
            }`}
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
          title={
            isMobile
              ? isEn
                ? 'Send (empty sends Enter)'
                : '发送（空内容发送回车）'
              : isEn
                ? 'Send command / Enter when empty'
                : '发送命令 / 空内容回车 (Enter)'
          }
          className="flex h-8 shrink-0 items-center justify-center gap-1 rounded-lg bg-sky-500 px-2.5 text-xs font-medium text-white transition hover:bg-sky-400 active:scale-95 disabled:opacity-40"
        >
          <CornerDownLeft className="h-3.5 w-3.5" />
          <span>{isEn ? 'Send' : '发送'}</span>
        </button>

        {/* FinalShell-style quick terminal action icons */}
        {renderToolbarIcons()}
      </div>
    </div>
  );
}
