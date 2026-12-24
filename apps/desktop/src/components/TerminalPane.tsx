import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react';
import { Terminal, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import '@xterm/xterm/css/xterm.css';
import type { ConnectionStatus, ISshTransport, PtySize } from '@issh/core';
import { isTauriRuntime } from '../transport/runtime';
import { TerminalSemanticHighlighter } from '../utils/terminalHighlighter';
import { createMultilineWebLinkProvider } from '../utils/terminalLinks';
import {
  APP_PREFS_CHANGED_EVENT,
  readAppPreferences,
  type AppPreferences,
} from '../utils/appPreferences';
import { TerminalVideoRecorder } from '../utils/terminalVideoRecorder';
import { appendSessionLogChunk } from '../utils/sessionLogs';
import { useI18n } from '../i18n';

const STRIP_ANSI_FOR_CTX =
  /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

const TERM_FONT_SIZE_KEY = 'issh.terminal_font_size.v1';
const DEFAULT_TERM_FONT_SIZE = 13.5;
const MIN_TERM_FONT_SIZE = 9;
const MAX_TERM_FONT_SIZE = 22;

function loadTermFontSize(): number {
  try {
    const n = Number(localStorage.getItem(TERM_FONT_SIZE_KEY));
    if (Number.isFinite(n) && n >= MIN_TERM_FONT_SIZE && n <= MAX_TERM_FONT_SIZE) {
      return n;
    }
  } catch {
    // ignore
  }
  return DEFAULT_TERM_FONT_SIZE;
}

function detectTouchEnvironment(): boolean {
  if (typeof window === 'undefined') return false;
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)) {
    return true;
  }
  const hasCoarsePrimary = window.matchMedia?.('(pointer: coarse)').matches ?? false;
  const hasFinePrimary = window.matchMedia?.('(pointer: fine)').matches ?? false;
  return hasCoarsePrimary && !hasFinePrimary;
}

export type TerminalEncoding =
  | 'utf-8'
  | 'gb18030'
  | 'gbk'
  | 'gb2312'
  | 'big5'
  | 'shift_jis'
  | 'euc-jp'
  | 'euc-kr'
  | 'iso-8859-1'
  | 'iso-8859-15'
  | 'windows-1252'
  | 'koi8-r';

export interface TerminalContextHandle {
  getRecentOutput: (maxLines?: number) => string;
  getSelection: () => string;
  copySelection: () => void;
  pasteFromClipboard: () => void;
  openSearch: () => void;
  startRecording: () => void;
  stopRecording: () => Promise<boolean>;
  exportRecording: () => boolean;
  saveOutputAsText: () => void;
  setEncoding: (encoding: TerminalEncoding) => void;
  getEncoding: () => TerminalEncoding;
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
  /** Optional input transformer (e.g. mobile sticky/held Ctrl & Alt modifiers). */
  transformInput?: (data: string) => string;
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
  transformInput,
}: TerminalPaneProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const paneRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const touchOverlayRef = useRef<HTMLDivElement>(null);
  const kbWasOpenOnOverlayTouchRef = useRef(false);
  const lastOverlayTouchStartAtRef = useRef(0);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const sessionIdRef = useRef<string | null>(sessionId);
  const highlighterRef = useRef(new TerminalSemanticHighlighter());
  const connectedPrintedRef = useRef(false);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null);
  const [copiedToast, setCopiedToast] = useState(false);
  const [termFontSize, setTermFontSize] = useState<number>(loadTermFontSize);
  const [fontSizeToast, setFontSizeToast] = useState<number | null>(null);
  const fontToastTimerRef = useRef<number | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchMatches, setSearchMatches] = useState<Array<{ row: number; col: number; len: number }>>([]);
  const [searchIdx, setSearchIdx] = useState(-1);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const toastTimerRef = useRef<number | null>(null);
  const lastPointerTypeRef = useRef<string>('mouse');
  const lineBufferRef = useRef<string[]>([]);
  const ctxDecoderRef = useRef(new TextDecoder('utf-8', { fatal: false }));
  const encodingRef = useRef<TerminalEncoding>('utf-8');
  const ptyDecoderRef = useRef<TextDecoder | null>(null);
  const utf8EncoderRef = useRef(new TextEncoder());
  const themeRef = useRef<ITheme>(theme);
  themeRef.current = theme;
  const transformInputRef = useRef(transformInput);
  transformInputRef.current = transformInput;
  const videoRecorderRef = useRef<TerminalVideoRecorder>(new TerminalVideoRecorder());
  const isTouchEnv = detectTouchEnvironment();
  sessionIdRef.current = sessionId;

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

  const openSearchBar = () => {
    setSearchOpen(true);
    window.setTimeout(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    }, 20);
  };

  const triggerDownload = (filename: string, content: string, mime: string) => {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  useEffect(() => {
    const safeHost = hostLabel.replace(/[^a-zA-Z0-9._-]+/g, '_');
    const stamp = () => {
      const d = new Date();
      return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`;
    };
    onRegisterContext?.({
      getRecentOutput: (maxLines = 150) => {
        const lines = lineBufferRef.current;
        return lines.slice(-maxLines).join('\n');
      },
      getSelection: () =>
        termRef.current?.getSelection() || window.getSelection()?.toString() || '',
      copySelection: () => {
        const sel =
          termRef.current?.getSelection() || window.getSelection()?.toString() || '';
        if (sel) {
          void navigator.clipboard.writeText(sel);
          triggerCopiedToast();
        }
      },
      pasteFromClipboard: () => {
        void readClipboard().then((txt) => {
          const sid = sessionIdRef.current;
          if (sid && txt) void transport.writePty(sid, txt);
        });
      },
      openSearch: openSearchBar,
      startRecording: () => {
        const term = termRef.current;
        if (!term) return;
        videoRecorderRef.current.start(term, () => themeRef.current);
      },
      stopRecording: async () => {
        return await videoRecorderRef.current.stop();
      },
      exportRecording: () => {
        return videoRecorderRef.current.exportFile(`issh-rec-${safeHost}-${stamp()}`);
      },
      saveOutputAsText: () => {
        const term = termRef.current;
        if (!term) return;
        const buf = term.buffer.active;
        const out: string[] = [];
        for (let r = 0; r < buf.length; r++) {
          const line = buf.getLine(r);
          if (line) out.push(line.translateToString(true));
        }
        // Trim trailing empty lines
        while (out.length > 0 && out[out.length - 1] === '') out.pop();
        triggerDownload(
          `issh-output-${safeHost}-${stamp()}.txt`,
          `${out.join('\n')}\n`,
          'text/plain;charset=utf-8'
        );
      },
      setEncoding: (enc: TerminalEncoding) => {
        encodingRef.current = enc;
        ptyDecoderRef.current = null;
      },
      getEncoding: () => encodingRef.current,
    });
  }, [hostLabel, onRegisterContext, transport]);

  // Run buffer search whenever query changes while search bar is open
  useEffect(() => {
    if (!searchOpen) return;
    const term = termRef.current;
    const q = searchQuery.trim().toLowerCase();
    if (!term || !q) {
      setSearchMatches([]);
      setSearchIdx(-1);
      term?.clearSelection();
      return;
    }
    const buf = term.buffer.active;
    const found: Array<{ row: number; col: number; len: number }> = [];
    for (let r = 0; r < buf.length; r++) {
      const line = buf.getLine(r);
      if (!line) continue;
      const text = line.translateToString(true);
      const lower = text.toLowerCase();
      let from = 0;
      while (from < lower.length) {
        const pos = lower.indexOf(q, from);
        if (pos === -1) break;
        found.push({ row: r, col: pos, len: q.length });
        from = pos + q.length;
      }
    }
    setSearchMatches(found);
    if (found.length > 0) {
      const lastIdx = found.length - 1;
      setSearchIdx(lastIdx);
      const m = found[lastIdx];
      term.select(m.col, m.row, m.len);
      term.scrollToLine(Math.max(0, m.row - Math.floor(term.rows / 3)));
    } else {
      setSearchIdx(-1);
      term.clearSelection();
    }
  }, [searchOpen, searchQuery]);

  const jumpSearch = (delta: number) => {
    const term = termRef.current;
    if (!term || searchMatches.length === 0) return;
    const next = (searchIdx + delta + searchMatches.length) % searchMatches.length;
    setSearchIdx(next);
    const m = searchMatches[next];
    term.select(m.col, m.row, m.len);
    term.scrollToLine(Math.max(0, m.row - Math.floor(term.rows / 3)));
  };

  const closeSearch = () => {
    setSearchOpen(false);
    termRef.current?.clearSelection();
    termRef.current?.focus();
  };

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const initialPrefs = readAppPreferences();
    const term = new Terminal({
      cursorBlink: initialPrefs.cursorBlink,
      cursorStyle: initialPrefs.cursorStyle,
      fontFamily: initialPrefs.terminalFontFamily,
      fontSize: initialPrefs.terminalFontSize || loadTermFontSize(),
      lineHeight: initialPrefs.terminalLineHeight,
      scrollback: initialPrefs.scrollback,
      allowProposedApi: true,
      theme,
    });

    let copyOnSelectEnabled = initialPrefs.copyOnSelect;
    const selectionDisposable = term.onSelectionChange(() => {
      if (!copyOnSelectEnabled) return;
      const sel = term.getSelection();
      if (sel) {
        void navigator.clipboard.writeText(sel);
      }
    });

    const onPrefsChanged = (ev: Event) => {
      const next = (ev as CustomEvent<AppPreferences>).detail ?? readAppPreferences();
      copyOnSelectEnabled = next.copyOnSelect;
      term.options.cursorBlink = next.cursorBlink;
      term.options.cursorStyle = next.cursorStyle;
      term.options.fontFamily = next.terminalFontFamily;
      term.options.fontSize = next.terminalFontSize;
      term.options.lineHeight = next.terminalLineHeight;
      term.options.scrollback = next.scrollback;
      setTermFontSize(next.terminalFontSize);
      try {
        fitAddon.fit();
      } catch {
        // ignore if hidden
      }
    };
    window.addEventListener(APP_PREFS_CHANGED_EVENT, onPrefsChanged);

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(container);

    // Multiline-aware URL link provider (stitches soft-wrapped lines & opens OS default browser)
    const linkProviderDisposable = term.registerLinkProvider(
      createMultilineWebLinkProvider(term)
    );

    // Enable WebGL GPU renderer on all platforms (including Android/iOS touch devices) for
    // 120Hz/144Hz silky rendering; native touch selection is handled by the transparent touchOverlay.
    try {
      const webglAddon = new WebglAddon();
      webglAddon.onContextLoss(() => webglAddon.dispose());
      term.loadAddon(webglAddon);
    } catch {
      // Fallback gracefully to canvas/DOM renderer if WebGL is unavailable
    }

    let syncRafId: number | null = null;
    let syncDebounceTimer: number | null = null;
    let lastOverlaySig = '';
    let lastGeomSig = '';
    let lastFontSig = '';
    let lastLetterSpacing = '0px';
    let lastMeasuredGridSig = '';
    let isTouching = false;
    let inertiaRafId: number | null = null;
    let dragRafId: number | null = null;
    const measureCanvas = document.createElement('canvas');
    const measureCtx = measureCanvas.getContext('2d');

    const flushTouchOverlay = (forceMeasure = false) => {
      syncRafId = null;
      if (!isTouchEnv || isTouching || inertiaRafId !== null) return;
      const overlay = touchOverlayRef.current;
      const pane = paneRef.current;
      if (!overlay || !pane) return;
      // Never overwrite DOM while user has an active native selection / dragging handles
      if ((window.getSelection()?.toString() ?? '').length > 0) return;

      const fontSizePx = term.options.fontSize ?? DEFAULT_TERM_FONT_SIZE;
      const fontFamily =
        term.options.fontFamily ||
        '"JetBrainsMono Nerd Font", "Cascadia Code", Consolas, monospace';
      const gridSig = `${fontFamily}|${fontSizePx}|${term.cols}|${term.rows}`;

      let rowH = Math.round(fontSizePx * 1.35);
      // Only measure DOM bounding rects & canvas font metrics when layout/font/size actually changed
      if (forceMeasure || gridSig !== lastMeasuredGridSig) {
        lastMeasuredGridSig = gridSig;
        const screenEl = container.querySelector<HTMLElement>('.xterm-screen');
        const rowsEl = container.querySelector<HTMLElement>('.xterm-rows');
        const gridEl = screenEl && screenEl.getBoundingClientRect().width > 0 ? screenEl : rowsEl;
        const gridRect = gridEl?.getBoundingClientRect();
        const paneRect = pane.getBoundingClientRect();
        rowH =
          gridRect && gridRect.height > 0 && term.rows > 0
            ? gridRect.height / term.rows
            : Math.round(fontSizePx * 1.35);

        if (gridRect && gridRect.width > 0 && paneRect.width > 0) {
          const left = gridRect.left - paneRect.left;
          const top = gridRect.top - paneRect.top;
          const geomSig = `${left}|${top}|${gridRect.width}|${gridRect.height}|${rowH}|${fontSizePx}|${fontFamily}`;
          if (geomSig !== lastGeomSig) {
            lastGeomSig = geomSig;
            overlay.style.left = `${left}px`;
            overlay.style.top = `${top}px`;
            overlay.style.width = `${gridRect.width}px`;
            overlay.style.height = `${gridRect.height}px`;
            overlay.style.fontFamily = fontFamily;
            overlay.style.fontSize = `${fontSizePx}px`;
            overlay.style.fontWeight = '400';
            overlay.style.lineHeight = `${rowH}px`;
          }

          const fontSig = `${fontFamily}|${fontSizePx}|${gridRect.width}|${term.cols}`;
          if (measureCtx && term.cols > 0 && fontSig !== lastFontSig) {
            lastFontSig = fontSig;
            measureCtx.font = `400 ${fontSizePx}px ${fontFamily}`;
            const measuredCellW = measureCtx.measureText('M'.repeat(40)).width / 40;
            const xtermCellW = gridRect.width / term.cols;
            const diff = xtermCellW - measuredCellW;
            lastLetterSpacing =
              Math.abs(diff) > 0.02 && Math.abs(diff) < 8 ? `${diff.toFixed(3)}px` : '0px';
            overlay.style.letterSpacing = lastLetterSpacing;
          }
        }
      } else {
        const cachedH = parseFloat(overlay.style.lineHeight);
        if (Number.isFinite(cachedH) && cachedH > 0) {
          rowH = cachedH;
        }
      }

      const buf = term.buffer.active;
      const startY = buf.viewportY;
      const lines: string[] = [];
      for (let i = 0; i < term.rows; i++) {
        const line = buf.getLine(startY + i);
        lines.push(line ? line.translateToString(true) : '');
      }
      const sig = `${rowH}|${lines.join('\n')}`;
      if (sig !== lastOverlaySig) {
        lastOverlaySig = sig;
        // Reuse existing row <div> nodes in-place instead of replaceChildren() so
        // touchstart target nodes are NEVER detached from the DOM!
        const existingCount = overlay.children.length;
        const hStr = `${rowH}px`;
        for (let i = 0; i < lines.length; i++) {
          let div = overlay.children[i] as HTMLDivElement | undefined;
          if (!div) {
            div = document.createElement('div');
            div.style.whiteSpace = 'pre';
            div.style.margin = '0';
            div.style.padding = '0';
            overlay.appendChild(div);
          }
          if (div.style.height !== hStr) {
            div.style.height = hStr;
            div.style.lineHeight = hStr;
          }
          const nextText = lines[i] || '\n';
          if (div.textContent !== nextText) {
            div.textContent = nextText;
          }
        }
        for (let i = existingCount - 1; i >= lines.length; i--) {
          overlay.children[i]?.remove();
        }
      }
    };

    const syncTouchOverlay = (forceMeasure = false) => {
      if (!isTouchEnv || isTouching || inertiaRafId !== null) return;
      if (forceMeasure) {
        if (syncDebounceTimer !== null) {
          window.clearTimeout(syncDebounceTimer);
          syncDebounceTimer = null;
        }
        if (syncRafId === null) {
          syncRafId = window.requestAnimationFrame(() => flushTouchOverlay(true));
        }
        return;
      }
      // Debounce text-only updates during typing/streaming so the invisible selection overlay
      // never causes frame drops on every single echoed character.
      if (syncDebounceTimer !== null) {
        window.clearTimeout(syncDebounceTimer);
      }
      syncDebounceTimer = window.setTimeout(() => {
        syncDebounceTimer = null;
        if (syncRafId === null) {
          syncRafId = window.requestAnimationFrame(() => flushTouchOverlay(false));
        }
      }, 120);
    };

    const writeParsedDisposable = term.onWriteParsed(() => syncTouchOverlay(false));
    const scrollDisposable = term.onScroll(() => syncTouchOverlay(false));
    const resizeDisposable = term.onResize(() => syncTouchOverlay(true));

    fitAddon.fit();
    onReady?.({ cols: term.cols, rows: term.rows });
    term.writeln(`\x1b[36m连接主机 ${hostLabel}...\x1b[0m`);
    syncTouchOverlay();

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
        const payload = transformInputRef.current ? transformInputRef.current(data) : data;
        if (payload) {
          void transport.writePty(sid, payload);
        }
      }
    });

    let pendingFitAfterSelection = false;
    const isSoftKeyboardOpen = () => {
      const vv = window.visualViewport;
      if (vv && window.innerHeight > 0 && vv.height < window.innerHeight - 100) {
        return true;
      }
      return false;
    };

    const runFitAndResize = () => {
      if (!container.offsetParent) return;
      fitAddon.fit();
      const sid = sessionIdRef.current;
      if (sid) {
        void transport.resizePty(sid, { cols: term.cols, rows: term.rows });
      }
    };

    const observer = new ResizeObserver(() => {
      if (!container.offsetParent) return;
      // Do not reflow terminal rows/cols while the user is actively selecting text on touch
      if (isTouchEnv && (window.getSelection()?.toString() ?? '').length > 0) {
        pendingFitAfterSelection = true;
        return;
      }
      pendingFitAfterSelection = false;
      runFitAndResize();
    });
    observer.observe(container);

    const onSelectionChangeForFit = () => {
      if (!pendingFitAfterSelection) return;
      if ((window.getSelection()?.toString() ?? '').length === 0) {
        pendingFitAfterSelection = false;
        runFitAndResize();
      }
    };
    const onVisibilityBlurKeyboard = () => {
      if (document.visibilityState === 'hidden') {
        const activeEl = document.activeElement as HTMLElement | null;
        if (
          activeEl &&
          (activeEl.tagName === 'TEXTAREA' ||
            activeEl.tagName === 'INPUT' ||
            activeEl.isContentEditable)
        ) {
          activeEl.blur();
        }
      }
    };
    if (isTouchEnv) {
      document.addEventListener('selectionchange', onSelectionChangeForFit);
      document.addEventListener('visibilitychange', onVisibilityBlurKeyboard);
    }

    const onMouseUp = (e: MouseEvent) => {
      if (e.button !== 0 || lastPointerTypeRef.current === 'touch') return;
      const sel = term.getSelection();
      if (sel) {
        void navigator.clipboard.writeText(sel);
        triggerCopiedToast();
      }
    };
    container.addEventListener('mouseup', onMouseUp);

    // Termius-style mobile/tablet touch gestures (disabled while native text selection is active):
    // - 1-finger vertical swipe: Smooth continuous scroll with momentum inertia
    // - 1-finger horizontal swipe: Left/Right arrow cursor control
    // - 2-finger pinch: Zoom terminal font size (9px ~ 22px, persisted)
    // - 2-finger vertical swipe: Up/Down arrow command history switching
    // - Double-tap: Tab autocomplete & focus
    let touchMode: 'none' | 'single' | 'history' | 'pinch' = 'none';
    let singleAxis: 'none' | 'v' | 'h' = 'none';
    let lastX = 0;
    let lastY = 0;
    let velocityY = 0; // px/ms
    let accumX = 0;
    let accumY = 0;
    // Pixel delta already committed to term.scrollLines() but not yet painted by WebGL/DOM.
    // Added to translate3d until term.onRender fires, eliminating 1-frame phase flicker!
    let pendingRenderShiftPx = 0;
    let pendingDragY = 0;
    let totalMoved = 0;
    let wasInertialOnStart = false;
    let cachedRowH = Math.max(14, Math.round((term.options.fontSize ?? DEFAULT_TERM_FONT_SIZE) * 1.35));
    let cachedScreenEl: HTMLElement | null = null;
    let velocitySamples: Array<{ t: number; y: number }> = [];
    let lastTapAt = 0;
    let lastTapX = 0;
    let lastTapY = 0;
    let pinchStartDist = 0;
    let pinchBaseFontSize = term.options.fontSize ?? DEFAULT_TERM_FONT_SIZE;

    const resetSubpixelTransform = () => {
      accumY = 0;
      pendingRenderShiftPx = 0;
      pendingDragY = 0;
      if (dragRafId !== null) {
        window.cancelAnimationFrame(dragRafId);
        dragRafId = null;
      }
      if (cachedScreenEl) {
        cachedScreenEl.style.transform = '';
        cachedScreenEl.style.willChange = '';
      }
    };

    const applySubpixelTransform = (offsetPx: number) => {
      if (!cachedScreenEl) return;
      if (Math.abs(offsetPx) < 0.05) {
        cachedScreenEl.style.transform = '';
      } else {
        cachedScreenEl.style.transform = `translate3d(0, ${offsetPx.toFixed(2)}px, 0)`;
      }
    };

    // Atomically clear pendingRenderShiftPx in the exact same paint frame that xterm finishes
    // rendering the scrolled buffer, preventing the 1-frame backwards jump / strobe flicker.
    const renderDisposable = term.onRender(() => {
      if (pendingRenderShiftPx !== 0) {
        pendingRenderShiftPx = 0;
        if (isTouching || inertiaRafId !== null) {
          applySubpixelTransform(accumY);
        } else {
          applySubpixelTransform(0);
        }
      }
    });

    const stopInertia = () => {
      if (inertiaRafId !== null) {
        window.cancelAnimationFrame(inertiaRafId);
        inertiaRafId = null;
      }
      velocityY = 0;
    };

    const measureRowHeight = (): number => {
      const screenEl = container.querySelector<HTMLElement>('.xterm-screen');
      const screenH = screenEl?.getBoundingClientRect().height ?? 0;
      if (screenH > 0 && term.rows > 0) {
        const h = screenH / term.rows;
        if (h > 8 && h < 64) return h;
      }
      const firstRowEl = container.querySelector<HTMLElement>('.xterm-rows > div');
      const h = firstRowEl?.getBoundingClientRect().height ?? 0;
      if (h > 8 && h < 64) return h;
      return Math.max(14, Math.round((term.options.fontSize ?? DEFAULT_TERM_FONT_SIZE) * 1.35));
    };

    const scrollByPixels = (deltaPx: number): boolean => {
      if (deltaPx === 0) return false;
      accumY += deltaPx;
      const rowH = cachedRowH;
      const buf = term.buffer.active;

      if (buf.type === 'alternate') {
        const lines = Math.trunc(accumY / rowH);
        if (lines !== 0) {
          accumY -= lines * rowH;
          const sid = sessionIdRef.current;
          if (sid) {
            // Natural scroll in alternate screen (vim/less/htop): drag down -> up arrow, drag up -> down arrow
            const seq = lines > 0 ? '\x1b[A' : '\x1b[B';
            void transport.writePty(sid, seq.repeat(Math.abs(lines)));
          }
        }
        return false;
      }

      const lines = Math.trunc(accumY / rowH);
      if (lines !== 0) {
        const prevViewportY = buf.viewportY;
        // Natural touch scroll: drag down (positive) pulls older lines down (-lines); drag up pushes newer lines up
        term.scrollLines(-lines);
        const movedViewportRows = buf.viewportY - prevViewportY;
        // movedViewportRows < 0 means buffer moved up (visual content shifts DOWN by -movedViewportRows * rowH)
        const visualShiftPx = -movedViewportRows * rowH;
        accumY -= lines * rowH;
        if (visualShiftPx !== 0) {
          pendingRenderShiftPx += visualShiftPx;
        }
      }

      // Clamp sub-pixel offset at top/bottom scrollback boundaries
      const atTop = buf.viewportY <= 0 && accumY > 0;
      const atBottom = buf.viewportY >= buf.baseY && accumY < 0;
      if (atTop || atBottom) {
        accumY = 0;
        applySubpixelTransform(pendingRenderShiftPx);
        return true; // hit boundary
      }

      // GPU-accelerated sub-pixel offset stays phase-locked with xterm's WebGL paint frame
      applySubpixelTransform(accumY + pendingRenderShiftPx);
      return false;
    };

    const flushPendingDrag = () => {
      dragRafId = null;
      if (pendingDragY !== 0) {
        const dy = pendingDragY;
        pendingDragY = 0;
        scrollByPixels(dy);
      }
    };

    const startInertia = (initialVelocityY: number) => {
      stopInertia();
      velocityY = Math.max(-8.0, Math.min(8.0, initialVelocityY));
      if (cachedScreenEl) {
        cachedScreenEl.style.willChange = 'transform';
      }
      let prevTime = performance.now();
      const stepFrame = (now: number) => {
        const dt = Math.min(32, Math.max(1, now - prevTime));
        prevTime = now;
        const hitBoundary = scrollByPixels(velocityY * dt);
        velocityY *= Math.pow(0.955, dt / 16);
        if (hitBoundary || Math.abs(velocityY) < 0.035) {
          inertiaRafId = null;
          velocityY = 0;
          resetSubpixelTransform();
          syncTouchOverlay();
          return;
        }
        inertiaRafId = window.requestAnimationFrame(stepFrame);
      };
      inertiaRafId = window.requestAnimationFrame(stepFrame);
    };

    const getTouchDist = (t0: Touch, t1: Touch) =>
      Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);

    const hasNativeSelection = () => (window.getSelection()?.toString() ?? '').length > 0;

    const onTouchStart = (e: TouchEvent) => {
      lastOverlayTouchStartAtRef.current = Date.now();
      // Preserve current soft keyboard state on long-press copy/paste:
      // - Keyboard open -> keep inputmode="text" so Android does NOT dismiss it & drift selection
      // - Keyboard closed -> keep inputmode="none" so Android does NOT pop it open
      const kbOpen = isSoftKeyboardOpen();
      kbWasOpenOnOverlayTouchRef.current = kbOpen;
      const overlayEl = touchOverlayRef.current;
      if (overlayEl) {
        overlayEl.setAttribute('inputmode', kbOpen ? 'text' : 'none');
      }
      wasInertialOnStart = inertiaRafId !== null;
      stopInertia();
      if (hasNativeSelection()) {
        isTouching = false;
        touchMode = 'none';
        singleAxis = 'none';
        return;
      }
      isTouching = true;
      cachedScreenEl = container.querySelector<HTMLElement>('.xterm-screen');
      cachedRowH = measureRowHeight();
      if (e.touches.length === 1) {
        const now = performance.now();
        touchMode = 'single';
        singleAxis = 'none';
        lastX = e.touches[0].clientX;
        lastY = e.touches[0].clientY;
        velocityY = 0;
        velocitySamples = [{ t: now, y: lastY }];
        accumX = 0;
        pendingDragY = 0;
        totalMoved = 0;
      } else if (e.touches.length === 2) {
        resetSubpixelTransform();
        touchMode = 'history';
        singleAxis = 'none';
        lastY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
        accumY = 0;
        pinchStartDist = getTouchDist(e.touches[0], e.touches[1]);
        pinchBaseFontSize = term.options.fontSize ?? DEFAULT_TERM_FONT_SIZE;
      } else {
        touchMode = 'none';
        singleAxis = 'none';
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      // Never hijack finger drags when user is adjusting Android/iOS native text selection handles
      if (hasNativeSelection()) return;
      const sid = sessionIdRef.current;
      if ((touchMode === 'history' || touchMode === 'pinch') && e.touches.length === 2) {
        const curDist = getTouchDist(e.touches[0], e.touches[1]);
        if (touchMode === 'history' && pinchStartDist > 0 && Math.abs(curDist - pinchStartDist) >= 24) {
          touchMode = 'pinch';
        }
        if (touchMode === 'pinch') {
          e.preventDefault();
          if (pinchStartDist > 0) {
            const scale = curDist / pinchStartDist;
            const rawNext = pinchBaseFontSize * scale;
            const clamped = Math.min(
              MAX_TERM_FONT_SIZE,
              Math.max(MIN_TERM_FONT_SIZE, Math.round(rawNext * 2) / 2)
            );
            if (clamped !== term.options.fontSize) {
              term.options.fontSize = clamped;
              setTermFontSize(clamped);
              fitAddon.fit();
              syncTouchOverlay();
              if (sid) {
                void transport.resizePty(sid, { cols: term.cols, rows: term.rows });
              }
              try {
                localStorage.setItem(TERM_FONT_SIZE_KEY, String(clamped));
              } catch {
                // ignore
              }
              setFontSizeToast(clamped);
              if (fontToastTimerRef.current) window.clearTimeout(fontToastTimerRef.current);
              fontToastTimerRef.current = window.setTimeout(() => setFontSizeToast(null), 900);
            }
          }
          return;
        }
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
        // Prevent WebView from hijacking the drag on the very first touchmove frame
        if (e.cancelable) e.preventDefault();
        const now = performance.now();
        const curX = e.touches[0].clientX;
        const curY = e.touches[0].clientY;
        const dx = curX - lastX;
        const dy = curY - lastY;
        lastX = curX;
        lastY = curY;
        totalMoved += Math.abs(dx) + Math.abs(dy);

        // Keep a rolling 90ms window of Y samples for smooth, jitter-free flick inertia
        velocitySamples.push({ t: now, y: curY });
        const cutoff = now - 90;
        while (velocitySamples.length > 2 && velocitySamples[0].t < cutoff) {
          velocitySamples.shift();
        }

        if (singleAxis === 'none') {
          accumX += dx;
          accumY += dy;
          if (totalMoved >= 5) {
            if (Math.abs(accumX) > Math.abs(accumY) * 1.6) {
              singleAxis = 'h';
              accumY = 0;
            } else {
              singleAxis = 'v';
              accumX = 0;
              if (
                document.activeElement === touchOverlayRef.current &&
                !kbWasOpenOnOverlayTouchRef.current
              ) {
                touchOverlayRef.current?.blur();
              }
              if (cachedScreenEl) {
                cachedScreenEl.style.willChange = 'transform';
              }
              const initial = accumY;
              accumY = 0;
              pendingDragY += initial;
              if (dragRafId === null) {
                dragRafId = window.requestAnimationFrame(flushPendingDrag);
              }
            }
          }
          return;
        }

        if (singleAxis === 'v') {
          pendingDragY += dy;
          if (dragRafId === null) {
            dragRafId = window.requestAnimationFrame(flushPendingDrag);
          }
          return;
        }

        if (singleAxis === 'h') {
          if (!sid) return;
          accumX += dx;
          const hStep = 28;
          if (Math.abs(accumX) >= hStep) {
            const steps = Math.trunc(accumX / hStep);
            const seq = steps > 0 ? '\x1b[C' : '\x1b[D';
            void transport.writePty(sid, seq.repeat(Math.abs(steps)));
            accumX -= steps * hStep;
          }
        }
      }
    };

    const onTouchEnd = (e: TouchEvent) => {
      if (e.touches.length === 0) {
        isTouching = false;
      }
      if (hasNativeSelection()) {
        touchMode = 'none';
        singleAxis = 'none';
        return;
      }
      if (touchMode === 'single' && singleAxis === 'v') {
        if (dragRafId !== null) {
          window.cancelAnimationFrame(dragRafId);
          dragRafId = null;
        }
        if (pendingDragY !== 0) {
          const dy = pendingDragY;
          pendingDragY = 0;
          scrollByPixels(dy);
        }
        const now = performance.now();
        const first = velocitySamples[0];
        const last = velocitySamples[velocitySamples.length - 1];
        let releaseVel = 0;
        if (first && last && now - last.t < 85 && last.t - first.t >= 8) {
          releaseVel = (last.y - first.y) / (last.t - first.t);
        }
        if (Math.abs(releaseVel) > 0.12) {
          startInertia(releaseVel);
        } else {
          resetSubpixelTransform();
          syncTouchOverlay();
        }
      } else if (
        !wasInertialOnStart &&
        touchMode === 'single' &&
        totalMoved < 16 &&
        e.changedTouches.length === 1
      ) {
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
        syncTouchOverlay();
      } else if (e.touches.length === 0) {
        syncTouchOverlay();
      }
      if (e.touches.length === 0) {
        touchMode = 'none';
        singleAxis = 'none';
        velocitySamples = [];
      }
    };

    const onTouchCancel = () => {
      isTouching = false;
      stopInertia();
      resetSubpixelTransform();
      touchMode = 'none';
      singleAxis = 'none';
      velocitySamples = [];
      syncTouchOverlay();
    };

    const gestureTarget = paneRef.current ?? container;
    gestureTarget.addEventListener('touchstart', onTouchStart, { passive: true, capture: true });
    gestureTarget.addEventListener('touchmove', onTouchMove, { passive: false, capture: true });
    gestureTarget.addEventListener('touchend', onTouchEnd, { passive: true, capture: true });
    gestureTarget.addEventListener('touchcancel', onTouchCancel, { passive: true, capture: true });

    termRef.current = term;
    fitRef.current = fitAddon;

    return () => {
      stopInertia();
      resetSubpixelTransform();
      if (syncRafId !== null) window.cancelAnimationFrame(syncRafId);
      if (syncDebounceTimer !== null) window.clearTimeout(syncDebounceTimer);
      window.removeEventListener(APP_PREFS_CHANGED_EVENT, onPrefsChanged);
      selectionDisposable.dispose();
      container.removeEventListener('mouseup', onMouseUp);
      gestureTarget.removeEventListener('touchstart', onTouchStart, true);
      gestureTarget.removeEventListener('touchmove', onTouchMove, true);
      gestureTarget.removeEventListener('touchend', onTouchEnd, true);
      gestureTarget.removeEventListener('touchcancel', onTouchCancel, true);
      observer.disconnect();
      if (isTouchEnv) {
        document.removeEventListener('selectionchange', onSelectionChangeForFit);
        document.removeEventListener('visibilitychange', onVisibilityBlurKeyboard);
      }
      writeParsedDisposable.dispose();
      scrollDisposable.dispose();
      resizeDisposable.dispose();
      renderDisposable.dispose();
      linkProviderDisposable.dispose();
      dataDisposable.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [transport, hostLabel, isTouchEnv]);

  useEffect(() => {
    const term = termRef.current;
    if (!term || !sessionId) return;

    if (!connectedPrintedRef.current) {
      connectedPrintedRef.current = true;
      term.writeln('\x1b[32m连接主机成功\x1b[0m');
    }

    const unsub = transport.onPtyData(sessionId, (chunk) => {
      const enc = encodingRef.current;
      let bytesForTerm: Uint8Array = chunk;
      let decodedForRec: string | null = null;

      if (enc !== 'utf-8') {
        if (!ptyDecoderRef.current) {
          try {
            ptyDecoderRef.current = new TextDecoder(enc, { fatal: false });
          } catch {
            ptyDecoderRef.current = new TextDecoder('utf-8', { fatal: false });
          }
        }
        const decodedStr = ptyDecoderRef.current.decode(chunk, { stream: true });
        decodedForRec = decodedStr;
        bytesForTerm = utf8EncoderRef.current.encode(decodedStr);
      }

      term.write(highlighterRef.current.process(bytesForTerm));

      // Append clean plain-text lines to 300-line ring buffer for AI context
      const rawText = (
        decodedForRec ?? ctxDecoderRef.current.decode(bytesForTerm, { stream: true })
      )
        .replace(STRIP_ANSI_FOR_CTX, '')
        .replace(/\r/g, '');
      if (rawText) {
        appendSessionLogChunk(
          sessionId,
          { hostName: hostLabel, address: hostLabel },
          rawText
        );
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
    if (!disableAutoFocus && !isTouchEnv) {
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

  const handleCopy = () => {
    const sel = termRef.current?.getSelection() || window.getSelection()?.toString() || '';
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
      ref={paneRef}
      data-native-select={isTouchEnv ? 'true' : undefined}
      onPointerDown={(e) => {
        lastPointerTypeRef.current = e.pointerType;
      }}
      onContextMenu={(e) => {
        // Touch long-press: never open custom right-click menu; let Android/iOS show its native
        // floating selection / copy / paste bar directly on the live terminal.
        if (lastPointerTypeRef.current === 'touch') {
          return;
        }
        // Physical mouse right-click (Desktop or Mobile with mouse attached)
        e.preventDefault();
        e.stopPropagation();
        setCtxMenu({ x: e.clientX, y: e.clientY });
      }}
      style={{
        backgroundColor: theme.background ?? '#090d14',
        touchAction: 'none',
        overscrollBehavior: 'none',
      }}
      className={`relative h-full w-full overflow-hidden px-2 py-1.5 ${
        isTouchEnv ? 'issh-touch-terminal' : ''
      } ${active ? 'block' : 'hidden'}`}
    >
      <div ref={containerRef} className="h-full w-full" />
      {/*
        Touch-only 1:1 pixel-aligned transparent native selection & paste surface.
        Sits directly over the live xterm canvas with zero mode switch or animation:
        - Long-press text -> OS native selection handles & Copy/Select-All bar
        - Long-press empty/cursor area -> OS native Paste bar (writes directly to PTY)
        - Prevents xterm.js internal SelectionService from selecting whole lines on double-tap
      */}
      {isTouchEnv && (
        <div
          ref={touchOverlayRef}
          data-native-select="true"
          contentEditable={true}
          suppressContentEditableWarning={true}
          inputMode="none"
          spellCheck={false}
          autoCorrect="off"
          autoCapitalize="off"
          onFocus={(e) => {
            e.currentTarget.setAttribute(
              'inputmode',
              kbWasOpenOnOverlayTouchRef.current ? 'text' : 'none'
            );
          }}
          onClick={() => {
            // Only a genuine short tap (< 350ms) with no active selection opens the virtual keyboard;
            // long-press copy/paste must NEVER summon the keyboard.
            const elapsed = Date.now() - lastOverlayTouchStartAtRef.current;
            const sel = window.getSelection()?.toString() ?? '';
            if (!sel && elapsed < 350) {
              termRef.current?.focus();
            }
          }}
          onBeforeInput={(e) => {
            e.preventDefault();
          }}
          onCut={(e) => {
            e.preventDefault();
          }}
          onCopy={() => {
            triggerCopiedToast();
          }}
          onPaste={(e) => {
            e.preventDefault();
            const txt = e.clipboardData?.getData('text');
            const sid = sessionIdRef.current;
            if (sid && txt) {
              void transport.writePty(sid, txt);
            }
          }}
          onWheel={(e) => {
            const term = termRef.current;
            if (!term || e.deltaY === 0) return;
            e.preventDefault();
            const lines =
              e.deltaMode === 1
                ? Math.round(e.deltaY)
                : Math.sign(e.deltaY) * Math.max(1, Math.round(Math.abs(e.deltaY) / 30));
            term.scrollLines(lines);
          }}
          style={{
            fontFamily: '"JetBrainsMono Nerd Font", "Cascadia Code", Consolas, monospace',
            fontSize: `${termFontSize}px`,
            lineHeight: 1.35,
            color: 'transparent',
            caretColor: 'transparent',
            userSelect: 'text',
            WebkitUserSelect: 'text',
            WebkitTouchCallout: 'default',
            WebkitTextSizeAdjust: 'none',
            textSizeAdjust: 'none',
            whiteSpace: 'pre',
            touchAction: 'none',
          }}
          className="issh-touch-overlay absolute z-10 overflow-hidden outline-none"
        />
      )}
      {searchOpen && (
        <div
          data-terminal-surface="true"
          className="absolute right-3 top-2 z-40 flex items-center gap-1 rounded-lg border border-white/15 bg-[#111827]/95 px-2 py-1 text-xs text-slate-200 shadow-2xl backdrop-blur-md"
        >
          <Search className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          <input
            ref={searchInputRef}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                jumpSearch(e.shiftKey ? -1 : 1);
              } else if (e.key === 'Escape') {
                e.preventDefault();
                closeSearch();
              }
            }}
            placeholder={isEn ? 'Find in terminal...' : '查找终端内容...'}
            className="w-40 bg-transparent px-1 py-0.5 text-xs text-slate-100 outline-none placeholder:text-slate-500"
          />
          <span className="min-w-[38px] text-center font-mono text-[10px] text-slate-400">
            {searchMatches.length > 0 ? `${searchIdx + 1}/${searchMatches.length}` : '0/0'}
          </span>
          <button
            type="button"
            onClick={() => jumpSearch(-1)}
            disabled={searchMatches.length === 0}
            className="rounded p-0.5 text-slate-300 hover:bg-white/10 disabled:opacity-30"
            title={isEn ? 'Previous (Shift+Enter)' : '上一处 (Shift+Enter)'}
          >
            <ChevronUp className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => jumpSearch(1)}
            disabled={searchMatches.length === 0}
            className="rounded p-0.5 text-slate-300 hover:bg-white/10 disabled:opacity-30"
            title={isEn ? 'Next (Enter)' : '下一处 (Enter)'}
          >
            <ChevronDown className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={closeSearch}
            className="rounded p-0.5 text-slate-400 hover:bg-white/10 hover:text-white"
            title={isEn ? 'Close (Esc)' : '关闭 (Esc)'}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
      {copiedToast && (
        <div className="pointer-events-none absolute right-4 top-3 z-40 rounded-md border border-emerald-500/30 bg-emerald-500/20 px-2.5 py-1 text-[11px] font-medium text-emerald-300 shadow-lg backdrop-blur-sm">
          {isEn ? '✓ Copied' : '✓ 已复制'}
        </div>
      )}
      {fontSizeToast !== null && (
        <div className="pointer-events-none absolute left-1/2 top-3 z-40 -translate-x-1/2 rounded-full border border-sky-500/35 bg-[#111827]/90 px-3 py-1 font-mono text-[11px] font-medium text-sky-300 shadow-lg backdrop-blur-md">
          {isEn ? `Font ${fontSizeToast}px` : `字号 ${fontSizeToast}px`}
        </div>
      )}
      {(status === 'disconnected' || status === 'error') && onReconnect && (
        <div className="absolute inset-0 z-30 flex flex-col items-center justify-center gap-3 bg-black/40 backdrop-blur-[1px]">
          <p className="max-w-[80%] text-center text-sm text-slate-300">
            {status === 'error'
              ? error || (isEn ? 'Connection failed' : '连接失败')
              : isEn
                ? 'Session disconnected'
                : '会话已断开'}
          </p>
          <button
            type="button"
            onClick={onReconnect}
            className="rounded-lg bg-sky-500 px-5 py-2 text-sm font-medium text-white shadow-lg transition hover:bg-sky-400 active:scale-95"
          >
            {isEn ? 'Reconnect' : '重连'}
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
            <span>{isEn ? 'Copy' : '复制'}</span>
            <span className="text-[10px] text-slate-500">Ctrl+Shift+C</span>
          </button>
          <button
            type="button"
            onClick={handlePaste}
            className="flex w-full items-center justify-between px-3 py-1.5 text-left hover:bg-white/10"
          >
            <span>{isEn ? 'Paste' : '粘贴'}</span>
            <span className="text-[10px] text-slate-500">Ctrl+Shift+V</span>
          </button>
          <div className="my-1 border-t border-white/10" />
          <button
            type="button"
            onClick={handleClear}
            className="flex w-full items-center justify-between px-3 py-1.5 text-left hover:bg-white/10"
          >
            <span>{isEn ? 'Clear' : '清屏'}</span>
          </button>
        </div>
      )}
    </div>
  );
}
