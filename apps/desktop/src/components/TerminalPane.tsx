import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { invoke } from '@tauri-apps/api/core';
import { Terminal, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';
import type { ConnectionStatus, ISshTransport, PtySize } from '@issh/core';
import { isTauriRuntime } from '../transport/runtime';
import { TerminalSemanticHighlighter } from '../utils/terminalHighlighter';
import { pushBackHandler } from '../utils/backStack';

const STRIP_ANSI_FOR_CTX =
  /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

export interface TerminalContextHandle {
  getRecentOutput: (maxLines?: number) => string;
  getSelection: () => string;
}

interface TerminalPaneProps {
  sessionId: string | null;
  status: ConnectionStatus;
  error?: string;
  hostLabel: string;
  active: boolean;
  disableAutoFocus?: boolean;
  theme: ITheme;
  transport: ISshTransport;
  onReady?: (size: PtySize) => void;
  onRegisterContext?: (handle: TerminalContextHandle) => void;
  onReconnect?: () => void;
}

export function TerminalPane({
  sessionId,
  status,
  error,
  hostLabel,
  active,
  disableAutoFocus = false,
  theme,
  transport,
  onReady,
  onRegisterContext,
  onReconnect,
}: TerminalPaneProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const sessionIdRef = useRef<string | null>(sessionId);
  const highlighterRef = useRef(new TerminalSemanticHighlighter());
  const connectedPrintedRef = useRef(false);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null);
  const [copiedToast, setCopiedToast] = useState(false);
  const toastTimerRef = useRef<number | null>(null);
  const [textSelectMode, setTextSelectMode] = useState(false);
  const textSelectModeRef = useRef(false);
  const [terminalText, setTerminalText] = useState('');
  const textSelectRef = useRef<HTMLPreElement>(null);
  const lastAutoCopiedRef = useRef('');
  const autoCopyTimerRef = useRef<number | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const lineBufferRef = useRef<string[]>([]);
  const ctxDecoderRef = useRef(new TextDecoder('utf-8', { fatal: false }));
  sessionIdRef.current = sessionId;

  useEffect(() => {
    onRegisterContext?.({
      getRecentOutput: (maxLines = 150) => {
        const lines = lineBufferRef.current;
        return lines.slice(-maxLines).join('\n');
      },
      getSelection: () => termRef.current?.getSelection() ?? '',
    });
  }, [onRegisterContext]);

  const readClipboard = async (): Promise<string> => {
    if (isTauriRuntime()) {
      try {
        return await invoke<string>('read_clipboard_text');
      } catch {
        // fallback below
      }
    }
    return await navigator.clipboard.readText();
  };

  const triggerCopiedToast = () => {
    setCopiedToast(true);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setCopiedToast(false), 1200);
  };

  const closeTextSelect = () => {
    window.getSelection()?.removeAllRanges();
    lastAutoCopiedRef.current = '';
    if (autoCopyTimerRef.current) {
      window.clearTimeout(autoCopyTimerRef.current);
      autoCopyTimerRef.current = null;
    }
    textSelectModeRef.current = false;
    setTextSelectMode(false);
  };

  // Scroll the native selectable terminal overlay to the bottom on open,
  // and auto-copy whenever the user finishes selecting text (matching Desktop/Web),
  // while letting Android show its native system floating selection popup.
  useEffect(() => {
    if (!textSelectMode) return;
    const el = textSelectRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }

    const scheduleAutoCopy = () => {
      if (autoCopyTimerRef.current) window.clearTimeout(autoCopyTimerRef.current);
      autoCopyTimerRef.current = window.setTimeout(() => {
        const sel = window.getSelection()?.toString() ?? '';
        if (sel && sel !== lastAutoCopiedRef.current) {
          lastAutoCopiedRef.current = sel;
          void navigator.clipboard.writeText(sel);
          triggerCopiedToast();
        }
      }, 280);
    };

    const onNativeCopy = () => {
      triggerCopiedToast();
      window.setTimeout(() => closeTextSelect(), 80);
    };

    document.addEventListener('selectionchange', scheduleAutoCopy);
    document.addEventListener('copy', onNativeCopy);
    return () => {
      document.removeEventListener('selectionchange', scheduleAutoCopy);
      document.removeEventListener('copy', onNativeCopy);
      if (autoCopyTimerRef.current) {
        window.clearTimeout(autoCopyTimerRef.current);
        autoCopyTimerRef.current = null;
      }
    };
  }, [textSelectMode]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: 'bar',
      fontFamily: '"JetBrainsMono Nerd Font", "Cascadia Code", Consolas, monospace',
      fontSize: 13.5,
      lineHeight: 1.35,
      scrollback: 10000,
      allowProposedApi: true,
      theme,
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(new WebLinksAddon());
    term.open(container);

    try {
      const webglAddon = new WebglAddon();
      webglAddon.onContextLoss(() => webglAddon.dispose());
      term.loadAddon(webglAddon);
    } catch {
      // Fallback gracefully to canvas/DOM renderer if WebGL is unavailable
    }

    fitAddon.fit();
    onReady?.({ cols: term.cols, rows: term.rows });
    term.writeln(`\x1b[36m连接主机 ${hostLabel}...\x1b[0m`);

    // Handle Ctrl+Shift+C (Copy) & Ctrl+Shift+V (Paste) without triggering WebView2 DevTools
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== 'keydown') return true;
      if (ev.ctrlKey && ev.shiftKey && ev.code === 'KeyC') {
        ev.preventDefault();
        const sel = term.getSelection();
        if (sel) {
          void navigator.clipboard.writeText(sel);
          triggerCopiedToast();
        }
        return false;
      }
      if (ev.ctrlKey && ev.shiftKey && ev.code === 'KeyV') {
        ev.preventDefault();
        void readClipboard().then((txt) => {
          const sid = sessionIdRef.current;
          if (sid && txt) void transport.writePty(sid, txt);
        });
        return false;
      }
      return true;
    });

    const dataDisposable = term.onData((data) => {
      const sid = sessionIdRef.current;
      if (sid) {
        void transport.writePty(sid, data);
      }
    });

    const observer = new ResizeObserver(() => {
      if (!container.offsetParent) return;
      fitAddon.fit();
      const sid = sessionIdRef.current;
      if (sid) {
        void transport.resizePty(sid, { cols: term.cols, rows: term.rows });
      }
    });
    observer.observe(container);

    const onMouseUp = (e: MouseEvent) => {
      if (e.button !== 0) return;
      const sel = term.getSelection();
      if (sel) {
        void navigator.clipboard.writeText(sel);
        triggerCopiedToast();
      }
    };
    container.addEventListener('mouseup', onMouseUp);

    // Termius-style mobile/tablet touch gestures:
    // - 1-finger horizontal swipe: Left/Right arrow cursor control
    // - 1-finger vertical swipe: Scroll terminal buffer (up/down)
    // - 2-finger vertical swipe: Up/Down arrow command history switching
    // - Double-tap: Tab autocomplete & focus
    let touchMode: 'none' | 'single' | 'history' = 'none';
    let lastX = 0;
    let lastY = 0;
    let accumX = 0;
    let accumY = 0;
    let totalMoved = 0;
    let lastTapAt = 0;
    let lastTapX = 0;
    let lastTapY = 0;

    const openTextSelect = () => {
      const term = termRef.current;
      if (term) {
        const buffer = term.buffer.active;
        const lines: string[] = [];
        for (let i = 0; i < buffer.length; i++) {
          const line = buffer.getLine(i);
          lines.push(line ? line.translateToString(true) : '');
        }
        setTerminalText(lines.join('\n'));
      }
      textSelectModeRef.current = true;
      setTextSelectMode(true);
    };
    const clearLongPress = () => {
      if (longPressTimerRef.current) {
        window.clearTimeout(longPressTimerRef.current);
        longPressTimerRef.current = null;
      }
    };

    const onTouchStart = (e: TouchEvent) => {
      // Text-select overlay open: ignore terminal touches
      if (textSelectModeRef.current) {
        touchMode = 'none';
        return;
      }
      if (e.touches.length === 1) {
        touchMode = 'single';
        lastX = e.touches[0].clientX;
        lastY = e.touches[0].clientY;
        accumX = 0;
        accumY = 0;
        totalMoved = 0;
        clearLongPress();
        longPressTimerRef.current = window.setTimeout(() => {
          if (touchMode === 'single' && totalMoved < 12) {
            openTextSelect();
          }
        }, 500);
      } else if (e.touches.length === 2) {
        touchMode = 'history';
        lastY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        accumY = 0;
      } else {
        touchMode = 'none';
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      // Text-select overlay open: ignore
      if (textSelectModeRef.current) return;
      const sid = sessionIdRef.current;
      if (touchMode === 'history' && e.touches.length === 2) {
        // 2-finger vertical swipe: Up/Down arrow command history switching
        e.preventDefault();
        const midY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        accumY += midY - lastY;
        lastY = midY;
        const step = 40;
        if (Math.abs(accumY) >= step) {
          const steps = Math.trunc(accumY / step);
          if (sid) {
            // swipe down (positive) -> DOWN arrow (newer); swipe up -> UP arrow (older)
            const seq = steps > 0 ? '\x1b[B' : '\x1b[A';
            void transport.writePty(sid, seq.repeat(Math.abs(steps)));
          }
          accumY -= steps * step;
        }
        return;
      }

      if (touchMode === 'single' && e.touches.length === 1) {
        const curX = e.touches[0].clientX;
        const curY = e.touches[0].clientY;
        const dx = curX - lastX;
        const dy = curY - lastY;
        lastX = curX;
        lastY = curY;
        totalMoved += Math.abs(dx) + Math.abs(dy);
        if (totalMoved >= 12) clearLongPress();
        accumX += dx;
        accumY += dy;

        // 1-finger vertical swipe: scroll terminal buffer (up/down)
        const vStep = 20;
        if (Math.abs(accumY) >= vStep && Math.abs(accumY) > Math.abs(accumX) * 1.2) {
          e.preventDefault();
          const lines = Math.trunc(accumY / vStep);
          // swipe up (negative accumY) -> scroll up to older content; swipe down -> newer
          term.scrollLines(-lines);
          accumY -= lines * vStep;
          accumX = 0;
          return;
        }

        if (!sid) return;
        const hStep = 28;

        // 1-finger horizontal swipe: Left/Right arrow cursor control
        if (Math.abs(accumX) >= hStep && Math.abs(accumX) > Math.abs(accumY) * 1.2) {
          e.preventDefault();
          const steps = Math.trunc(accumX / hStep);
          const seq = steps > 0 ? '\x1b[C' : '\x1b[D';
          void transport.writePty(sid, seq.repeat(Math.abs(steps)));
          accumX -= steps * hStep;
          accumY = 0;
        }
      }
    };

    const onTouchEnd = (e: TouchEvent) => {
      clearLongPress();
      if (textSelectModeRef.current) {
        touchMode = 'none';
        return;
      }
      if (touchMode === 'single' && totalMoved < 16 && e.changedTouches.length === 1) {
        const now = Date.now();
        const tx = e.changedTouches[0].clientX;
        const ty = e.changedTouches[0].clientY;
        if (
          now - lastTapAt < 260 &&
          Math.abs(tx - lastTapX) < 28 &&
          Math.abs(ty - lastTapY) < 28
        ) {
          const sid = sessionIdRef.current;
          if (sid) void transport.writePty(sid, '\t');
          term.focus();
          lastTapAt = 0;
        } else {
          lastTapAt = now;
          lastTapX = tx;
          lastTapY = ty;
        }
      }
      if (e.touches.length === 0) {
        touchMode = 'none';
      }
    };

    container.addEventListener('touchstart', onTouchStart, { passive: true });
    container.addEventListener('touchmove', onTouchMove, { passive: false });
    container.addEventListener('touchend', onTouchEnd, { passive: true });

    termRef.current = term;
    fitRef.current = fitAddon;

    return () => {
      clearLongPress();
      container.removeEventListener('mouseup', onMouseUp);
      container.removeEventListener('touchstart', onTouchStart);
      container.removeEventListener('touchmove', onTouchMove);
      container.removeEventListener('touchend', onTouchEnd);
      observer.disconnect();
      dataDisposable.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [transport, hostLabel]);

  useEffect(() => {
    const term = termRef.current;
    if (!term || !sessionId) return;

    if (!connectedPrintedRef.current) {
      connectedPrintedRef.current = true;
      term.writeln('\x1b[32m连接主机成功\x1b[0m');
    }

    const unsub = transport.onPtyData(sessionId, (chunk) => {
      term.write(highlighterRef.current.process(chunk));

      // Append clean plain-text lines to 300-line ring buffer for AI context
      const rawText = ctxDecoderRef.current
        .decode(chunk, { stream: true })
        .replace(STRIP_ANSI_FOR_CTX, '')
        .replace(/\r/g, '');
      if (rawText) {
        const buf = lineBufferRef.current;
        const parts = rawText.split('\n');
        if (buf.length > 0 && parts.length > 0) {
          buf[buf.length - 1] += parts[0];
          for (let i = 1; i < parts.length; i++) {
            buf.push(parts[i]);
          }
        } else {
          buf.push(...parts);
        }
        if (buf.length > 300) {
          lineBufferRef.current = buf.slice(-300);
        }
      }
    });

    return () => {
      unsub();
    };
  }, [sessionId, transport]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    if (status === 'error' && error) {
      term.writeln(`\r\n\x1b[31m连接失败: ${error}\x1b[0m`);
    } else if (status === 'disconnected' && connectedPrintedRef.current) {
      term.writeln('\r\n\x1b[33m会话已断开\x1b[0m');
    }
  }, [status, error]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.theme = theme;
  }, [theme]);

  useEffect(() => {
    const term = termRef.current;
    if (!active || !term) return;
    fitRef.current?.fit();
    if (!disableAutoFocus) {
      term.focus();
    }
    if (sessionId) {
      void transport.resizePty(sessionId, { cols: term.cols, rows: term.rows });
    }
  }, [active, disableAutoFocus, sessionId, transport]);

  useEffect(() => {
    const close = () => setCtxMenu(null);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, []);

  // Android back button closes the full-screen native text selection overlay first
  useEffect(() => {
    if (!textSelectMode) return;
    return pushBackHandler(() => {
      closeTextSelect();
      return true;
    });
  }, [textSelectMode]);

  const handleCopy = () => {
    const sel = termRef.current?.getSelection();
    if (sel) {
      void navigator.clipboard.writeText(sel);
      triggerCopiedToast();
    }
    setCtxMenu(null);
    termRef.current?.focus();
  };

  const handlePaste = () => {
    void readClipboard().then((txt) => {
      const sid = sessionIdRef.current;
      if (sid && txt) void transport.writePty(sid, txt);
    });
    setCtxMenu(null);
    termRef.current?.focus();
  };

  const handleClear = () => {
    termRef.current?.clear();
    setCtxMenu(null);
    termRef.current?.focus();
  };

  return (
    <div
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setCtxMenu({ x: e.clientX, y: e.clientY });
      }}
      style={{ backgroundColor: theme.background ?? '#090d14', touchAction: 'none' }}
      className={`relative h-full w-full overflow-hidden px-2 py-1.5 ${
        active ? 'block' : 'hidden'
      }`}
    >
      <div ref={containerRef} className="h-full w-full" />
      {copiedToast && (
        <div className="pointer-events-none absolute right-4 top-3 z-40 rounded-md border border-emerald-500/30 bg-emerald-500/20 px-2.5 py-1 text-[11px] font-medium text-emerald-300 shadow-lg backdrop-blur-sm">
          ✓ 已复制
        </div>
      )}
      {textSelectMode &&
        createPortal(
          <div
            data-native-select="true"
            style={{
              backgroundColor: theme.background ?? '#090d14',
              color: theme.foreground ?? '#e2e8f0',
            }}
            className="fixed inset-0 z-[100] flex flex-col pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]"
          >
            <pre
              ref={textSelectRef}
              data-native-select="true"
              onContextMenu={(e) => e.stopPropagation()}
              onClick={() => {
                // Tap with no active selection seamlessly returns to the live terminal
                window.setTimeout(() => {
                  const sel = window.getSelection()?.toString() ?? '';
                  if (!sel) closeTextSelect();
                }, 60);
              }}
              className="m-0 h-full w-full flex-1 overflow-auto whitespace-pre-wrap break-all px-2.5 py-2 font-mono text-[13.5px] leading-[1.35]"
              style={{
                touchAction: 'pan-y',
                userSelect: 'text',
                WebkitUserSelect: 'text',
                WebkitTouchCallout: 'default',
              }}
            >
              {terminalText}
            </pre>
            {copiedToast && (
              <div className="pointer-events-none fixed left-1/2 top-[calc(0.75rem+env(safe-area-inset-top))] z-[110] -translate-x-1/2 rounded-full border border-emerald-500/35 bg-emerald-500/20 px-3 py-1 text-[11px] font-medium text-emerald-300 shadow-lg backdrop-blur-md">
                ✓ 已复制
              </div>
            )}
          </div>,
          document.body
        )}
      {(status === 'disconnected' || status === 'error') && onReconnect && (
        <div className="absolute inset-0 z-30 flex flex-col items-center justify-center gap-3 bg-black/40 backdrop-blur-[1px]">
          <p className="max-w-[80%] text-center text-sm text-slate-300">
            {status === 'error' ? error || '连接失败' : '会话已断开'}
          </p>
          <button
            type="button"
            onClick={onReconnect}
            className="rounded-lg bg-sky-500 px-5 py-2 text-sm font-medium text-white shadow-lg transition hover:bg-sky-400 active:scale-95"
          >
            重连
          </button>
        </div>
      )}
      {ctxMenu && (
        <div
          style={{ left: ctxMenu.x, top: ctxMenu.y }}
          className="fixed z-50 w-44 rounded-lg border border-white/15 bg-[#111827] py-1 text-xs text-slate-200 shadow-2xl"
        >
          <button
            type="button"
            onClick={handleCopy}
            className="flex w-full items-center justify-between px-3 py-1.5 text-left hover:bg-white/10"
          >
            <span>复制</span>
            <span className="text-[10px] text-slate-500">Ctrl+Shift+C</span>
          </button>
          <button
            type="button"
            onClick={handlePaste}
            className="flex w-full items-center justify-between px-3 py-1.5 text-left hover:bg-white/10"
          >
            <span>粘贴</span>
            <span className="text-[10px] text-slate-500">Ctrl+Shift+V</span>
          </button>
          <div className="my-1 border-t border-white/10" />
          <button
            type="button"
            onClick={handleClear}
            className="flex w-full items-center justify-between px-3 py-1.5 text-left hover:bg-white/10"
          >
            <span>清屏</span>
          </button>
        </div>
      )}
    </div>
  );
}
