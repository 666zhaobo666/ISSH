import { useCallback, useEffect, useRef, useState } from 'react';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import {
  ChevronDown,
  ChevronUp,
  ClipboardCopy,
  Command,
  Eye,
  Gauge,
  Hand,
  Keyboard,
  Maximize2,
  Minimize2,
  Monitor,
  MousePointer2,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Unplug,
  Upload,
} from 'lucide-react';
import type { ConnectionStatus, HostConfig } from '@issh/core';
import { isTauriRuntime } from '../transport/runtime';
import {
  codeToRdpScancode,
  listenRdpClipboard,
  listenRdpFileProgress,
  listenRdpStatus,
  rdpConnect,
  rdpDisconnect,
  rdpSendCombo,
  rdpSendKey,
  rdpSendMouse as rdpSendMouseRaw,
  rdpSendUnicode,
  rdpSetActive,
  rdpSetClipboardText,
  rdpSetTargetFps,
  rdpUploadFiles,
  type RdpFileProgressPayload,
  type RdpKeyCombo,
  type RdpUploadFileItem,
} from '../transport/rdpClient';
import {
  RdpGpuRenderer,
  detectDeviceMaxRefreshRate,
  getCachedDeviceMaxHz,
  getSelectableRdpFps,
  readRdpShowFpsOverlay,
  readRdpTargetFpsPref,
  readRdpTouchMode,
  resolveEffectiveRdpFps,
  writeRdpShowFpsOverlay,
  writeRdpTargetFpsPref,
  writeRdpTouchMode,
  type RdpFpsPref,
} from '../utils/rdpGpuRenderer';
import { isTouchDevice } from '../utils/touchEnv';

interface RdpPaneProps {
  host: HostConfig;
  active: boolean;
  isMobile?: boolean;
  onStatusChange?: (status: ConnectionStatus, error?: string) => void;
  onCloseTab?: () => void;
}

function parseResolution(
  preset: string | undefined,
  containerW: number,
  containerH: number
): { width: number; height: number } {
  if (preset && preset !== 'auto') {
    const [w, h] = preset.split('x').map(Number);
    if (w >= 640 && h >= 480) return { width: w & ~1, height: h & ~1 };
  }
  const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
  const w = Math.max(800, Math.min(2560, Math.round(containerW * dpr))) & ~1;
  const h = Math.max(600, Math.min(1600, Math.round(containerH * dpr))) & ~1;
  return { width: w || 1280, height: h || 720 };
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result ?? '');
      const idx = res.indexOf(',');
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'));
    reader.readAsDataURL(file);
  });
}

export function RdpPane({
  host,
  active,
  isMobile = false,
  onStatusChange,
  onCloseTab,
}: RdpPaneProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const gpuRendererRef = useRef<RdpGpuRenderer | null>(null);
  const desktopSizeRef = useRef<{ width: number; height: number }>({ width: 1280, height: 720 });
  const fileInputRef = useRef<HTMLInputElement>(null);
  const imeInputRef = useRef<HTMLInputElement>(null);
  const imeComposingRef = useRef(false);
  const sessionIdRef = useRef<string | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  const pendingMouseMoveRef = useRef<{ x: number; y: number } | null>(null);
  const mouseMoveRafRef = useRef<number | null>(null);

  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [desktopSize, setDesktopSize] = useState<{ width: number; height: number }>({
    width: 1280,
    height: 720,
  });
  const [deviceMaxHz, setDeviceMaxHz] = useState<number>(getCachedDeviceMaxHz);
  const [fpsPref, setFpsPref] = useState<RdpFpsPref>(readRdpTargetFpsPref);
  const [fpsMenuOpen, setFpsMenuOpen] = useState(false);
  const [showFpsOverlay, setShowFpsOverlay] = useState<boolean>(readRdpShowFpsOverlay);
  const [liveFps, setLiveFps] = useState<number>(0);
  const fpsFrameCountRef = useRef<number>(0);
  const [viewOnly, setViewOnly] = useState<boolean>(false);
  const viewOnlyRef = useRef<boolean>(false);
  viewOnlyRef.current = viewOnly;
  const effectiveFps = resolveEffectiveRdpFps(fpsPref, deviceMaxHz);
  const effectiveFpsRef = useRef(effectiveFps);
  effectiveFpsRef.current = effectiveFps;
  const selectableFps = getSelectableRdpFps(deviceMaxHz);
  const [toolbarCollapsed, setToolbarCollapsed] = useState(false);
  const [comboOpen, setComboOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [fitMode, setFitMode] = useState<'fit' | 'actual'>('fit');
  const [draggingFiles, setDraggingFiles] = useState(false);
  const [transferToast, setTransferToast] = useState<RdpFileProgressPayload | null>(null);
  const [infoToast, setInfoToast] = useState<string | null>(null);

  // Mobile / Touch state (Windows App + UU 远程 dual-mode, persisted)
  const touchModeEnv = isMobile || isTouchDevice();
  const [touchControlMode, setTouchControlMode] = useState<'trackpad' | 'direct'>(readRdpTouchMode);
  const [trackpadSensitivity, setTrackpadSensitivity] = useState<number>(() => {
    try {
      const v = Number(localStorage.getItem('issh.rdp_trackpad_sensitivity.v1'));
      if (Number.isFinite(v) && v >= 0.5 && v <= 3.0) return v;
    } catch {
      // ignore
    }
    return 1.5;
  });
  const trackpadSensitivityRef = useRef(trackpadSensitivity);
  trackpadSensitivityRef.current = trackpadSensitivity;
  const [sensitivityMenuOpen, setSensitivityMenuOpen] = useState(false);
  const [viewportSize, setViewportSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [virtualCursor, setVirtualCursor] = useState<{ x: number; y: number }>({ x: 640, y: 360 });
  const virtualCursorRef = useRef<{ x: number; y: number }>({ x: 640, y: 360 });
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const zoomRef = useRef(1);
  const panRef = useRef({ x: 0, y: 0 });
  const [mobileDockCollapsed, setMobileDockCollapsed] = useState(false);
  const [mobileKeyboardFocused, setMobileKeyboardFocused] = useState(false);
  const [mobileKeysOpen, setMobileKeysOpen] = useState(false);
  const [rightClickRing, setRightClickRing] = useState<{ x: number; y: number } | null>(null);
  const [connectSeq, setConnectSeq] = useState(0);

  const updateTrackpadSensitivity = (val: number) => {
    const clamped = Math.max(0.5, Math.min(3.0, Math.round(val * 10) / 10));
    setTrackpadSensitivity(clamped);
    trackpadSensitivityRef.current = clamped;
    try {
      localStorage.setItem('issh.rdp_trackpad_sensitivity.v1', String(clamped));
    } catch {
      // ignore
    }
  };

  // Track exact viewport dimensions (portrait & landscape) so canvas always fits 100% without clipping
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        setViewportSize((prev) =>
          Math.abs(prev.w - r.width) < 1 && Math.abs(prev.h - r.height) < 1
            ? prev
            : { w: r.width, h: r.height }
        );
      }
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    window.addEventListener('orientationchange', measure);
    return () => {
      ro.disconnect();
      window.removeEventListener('orientationchange', measure);
    };
  }, []);

  const showToast = useCallback((msg: string) => {
    setInfoToast(msg);
    window.setTimeout(() => {
      setInfoToast((cur) => (cur === msg ? null : cur));
    }, 2400);
  }, []);

  const updateStatus = useCallback(
    (next: ConnectionStatus, err?: string) => {
      setStatus(next);
      setErrorMsg(err ?? null);
      onStatusChange?.(next, err);
    },
    [onStatusChange]
  );

  // Probe device's native max refresh rate (60 / 90 / 120 / 144 / 165 / 240 Hz)
  useEffect(() => {
    let alive = true;
    void detectDeviceMaxRefreshRate().then((hz) => {
      if (alive) setDeviceMaxHz(hz);
    });
    return () => {
      alive = false;
    };
  }, []);

  // Push updated target FPS to active Rust RDP session live
  useEffect(() => {
    if (sessionIdRef.current) {
      rdpSetTargetFps(sessionIdRef.current, effectiveFps);
    }
  }, [effectiveFps]);

  // Measure live received/rendered FPS once per second only when the FPS overlay is enabled
  useEffect(() => {
    if (!showFpsOverlay || !active || status !== 'connected') {
      fpsFrameCountRef.current = 0;
      setLiveFps(0);
      return;
    }
    fpsFrameCountRef.current = 0;
    const timer = window.setInterval(() => {
      setLiveFps(fpsFrameCountRef.current);
      fpsFrameCountRef.current = 0;
    }, 1000);
    return () => window.clearInterval(timer);
  }, [showFpsOverlay, active, status]);

  const toggleShowFpsOverlay = () => {
    setShowFpsOverlay((prev) => {
      const next = !prev;
      writeRdpShowFpsOverlay(next);
      return next;
    });
  };

  const toggleViewOnly = () => {
    setViewOnly((prev) => {
      const next = !prev;
      showToast(next ? '已开启观看模式（禁止误触输入）' : '已恢复远程控制');
      return next;
    });
  };

  const handleSelectFps = (next: RdpFpsPref) => {
    setFpsPref(next);
    writeRdpTargetFpsPref(next);
    setFpsMenuOpen(false);
    const resolved = resolveEffectiveRdpFps(next, deviceMaxHz);
    if (sessionIdRef.current) {
      rdpSetTargetFps(sessionIdRef.current, resolved);
    }
    showToast(
      next === 'auto'
        ? `刷新率已设为自动 (${resolved}Hz)`
        : `刷新率已切换至 ${resolved}Hz`
    );
  };

  // Connect RDP session
  useEffect(() => {
    let cancelled = false;
    const rect = containerRef.current?.getBoundingClientRect();
    const { width, height } = parseResolution(
      host.rdp?.resolution,
      rect?.width || window.innerWidth,
      rect?.height || window.innerHeight
    );

    const password =
      host.auth.type === 'password'
        ? host.auth.password
        : host.auth.type === 'auto'
          ? host.auth.password ?? ''
          : '';

    desktopSizeRef.current = { width, height };
    updateStatus('connecting');

    void rdpConnect(
      {
        host: host.host,
        port: host.port || 3389,
        username: host.username || 'Administrator',
        password,
        domain: host.rdp?.domain,
        width,
        height,
        scaleFactor: host.rdp?.scaleFactor ?? 100,
        clipboard: host.rdp?.clipboard ?? true,
        active: activeRef.current,
        targetFps: effectiveFpsRef.current,
      },
      (frame) => {
        if (cancelled) return;
        fpsFrameCountRef.current += 1;
        const canvas = canvasRef.current;
        if (!canvas) return;
        let renderer = gpuRendererRef.current;
        if (!renderer) {
          const sz = desktopSizeRef.current;
          renderer = new RdpGpuRenderer(canvas, sz.width, sz.height);
          gpuRendererRef.current = renderer;
        }
        renderer.uploadDirtyRect(frame.x, frame.y, frame.width, frame.height, frame.rgba);
      }
    )
      .then((res) => {
        if (cancelled) {
          void rdpDisconnect(res.sessionId);
          return;
        }
        sessionIdRef.current = res.sessionId;
        desktopSizeRef.current = { width: res.width, height: res.height };
        setDesktopSize({ width: res.width, height: res.height });
        const canvas = canvasRef.current;
        if (canvas) {
          if (!gpuRendererRef.current) {
            gpuRendererRef.current = new RdpGpuRenderer(canvas, res.width, res.height);
          } else {
            gpuRendererRef.current.resize(res.width, res.height);
          }
        }
        const cx = Math.round(res.width / 2);
        const cy = Math.round(res.height / 2);
        virtualCursorRef.current = { x: cx, y: cy };
        setVirtualCursor({ x: cx, y: cy });
        rdpSetActive(res.sessionId, activeRef.current);
        rdpSetTargetFps(res.sessionId, effectiveFpsRef.current);
        updateStatus('connected');
      })
      .catch((err) => {
        if (cancelled) return;
        updateStatus('error', err instanceof Error ? err.message : String(err));
      });

    return () => {
      cancelled = true;
      if (mouseMoveRafRef.current !== null) {
        window.cancelAnimationFrame(mouseMoveRafRef.current);
        mouseMoveRafRef.current = null;
      }
      pendingMouseMoveRef.current = null;
      gpuRendererRef.current?.dispose();
      gpuRendererRef.current = null;
      const sid = sessionIdRef.current;
      sessionIdRef.current = null;
      if (sid) {
        void rdpDisconnect(sid);
      }
    };
  }, [host, connectSeq, updateStatus]);

  // Pause IPC frame streaming when this RDP tab is in the background; resume with instant full refresh
  useEffect(() => {
    if (sessionIdRef.current) {
      rdpSetActive(sessionIdRef.current, active);
    }
  }, [active]);

  // Listen to RDP status, clipboard & file progress
  useEffect(() => {
    let activeListener = true;
    const unsubs: Array<() => void> = [];

    void listenRdpStatus((st) => {
      if (!activeListener || st.sessionId !== sessionIdRef.current) return;
      if (st.status === 'error') {
        updateStatus('error', st.error ?? 'RDP 连接中断');
      } else if (st.status === 'disconnected') {
        updateStatus('disconnected');
      } else if (st.status === 'connected') {
        updateStatus('connected');
      }
    }).then((u) => unsubs.push(u));

    void listenRdpClipboard((clip) => {
      if (!activeListener || clip.sessionId !== sessionIdRef.current) return;
      if (clip.text) {
        void navigator.clipboard?.writeText(clip.text).catch(() => {});
      }
    }).then((u) => unsubs.push(u));

    void listenRdpFileProgress((prog) => {
      if (!activeListener || prog.sessionId !== sessionIdRef.current) return;
      setTransferToast(prog);
      if (prog.done) {
        window.setTimeout(() => {
          setTransferToast((cur) => (cur?.fileName === prog.fileName && cur.done ? null : cur));
        }, 2500);
      }
    }).then((u) => unsubs.push(u));

    return () => {
      activeListener = false;
      for (const u of unsubs) u();
    };
  }, [updateStatus]);

  // Native Tauri drag-and-drop file transfer onto RDP canvas
  useEffect(() => {
    if (!active || !isTauriRuntime()) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;

    void getCurrentWebview()
      .onDragDropEvent(async (event) => {
        if (cancelled || !sessionIdRef.current) return;
        if (event.payload.type === 'enter' || event.payload.type === 'over') {
          setDraggingFiles(true);
        } else if (event.payload.type === 'leave') {
          setDraggingFiles(false);
        } else if (event.payload.type === 'drop') {
          setDraggingFiles(false);
          const paths = event.payload.paths ?? [];
          if (paths.length === 0) return;
          const items: RdpUploadFileItem[] = paths.map((p) => ({
            name: p.split(/[/\\]/).pop() ?? p,
            path: p,
          }));
          try {
            await rdpUploadFiles(sessionIdRef.current, items, true);
            showToast(`已发送 ${items.length} 个文件（可按 Ctrl+V 粘贴）`);
          } catch (e) {
            showToast(e instanceof Error ? e.message : '文件传输失败');
          }
        }
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      });

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [active, showToast]);

  // Coordinate mapping: client (browser) pixel -> RDP desktop pixel
  const clientToDesktop = useCallback(
    (clientX: number, clientY: number) => {
      const canvas = canvasRef.current;
      if (!canvas) return { x: 0, y: 0 };
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
      const x = ((clientX - rect.left) / rect.width) * desktopSize.width;
      const y = ((clientY - rect.top) / rect.height) * desktopSize.height;
      return {
        x: Math.max(0, Math.min(desktopSize.width - 1, Math.round(x))),
        y: Math.max(0, Math.min(desktopSize.height - 1, Math.round(y))),
      };
    },
    [desktopSize]
  );

  // Unified mouse dispatcher: enforces View-Only mode and left/right button swap across PC & Mobile
  const rdpSendMouse = (
    sid: string,
    kind: 'move' | 'down' | 'up' | 'wheel',
    x: number,
    y: number,
    button?: 'left' | 'right' | 'middle' | 'back' | 'forward',
    wheelDelta?: number
  ) => {
    if (viewOnlyRef.current) return;
    let mappedBtn = button;
    if (host.rdp?.swapMouseButtons) {
      if (button === 'left') mappedBtn = 'right';
      else if (button === 'right') mappedBtn = 'left';
    }
    rdpSendMouseRaw(sid, kind, x, y, mappedBtn, wheelDelta);
  };

  // PC Mouse handlers (coalesce high-polling-rate mousemove to display VSync)
  const flushPendingMouseMove = () => {
    mouseMoveRafRef.current = null;
    const pt = pendingMouseMoveRef.current;
    pendingMouseMoveRef.current = null;
    if (pt && sessionIdRef.current && status === 'connected') {
      rdpSendMouse(sessionIdRef.current, 'move', pt.x, pt.y);
    }
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (touchModeEnv || viewOnlyRef.current || !sessionIdRef.current || status !== 'connected') return;
    pendingMouseMoveRef.current = clientToDesktop(e.clientX, e.clientY);
    if (mouseMoveRafRef.current === null) {
      mouseMoveRafRef.current = window.requestAnimationFrame(flushPendingMouseMove);
    }
  };

  const domButtonToRdp = (btn: number): 'left' | 'middle' | 'right' | 'back' | 'forward' => {
    if (btn === 2) return 'right';
    if (btn === 1) return 'middle';
    if (btn === 3) return 'back';
    if (btn === 4) return 'forward';
    return 'left';
  };

  const handleMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (touchModeEnv || viewOnlyRef.current || !sessionIdRef.current || status !== 'connected') return;
    e.preventDefault();
    containerRef.current?.focus();
    if (mouseMoveRafRef.current !== null) {
      window.cancelAnimationFrame(mouseMoveRafRef.current);
      mouseMoveRafRef.current = null;
    }
    pendingMouseMoveRef.current = null;
    const { x, y } = clientToDesktop(e.clientX, e.clientY);
    rdpSendMouse(sessionIdRef.current, 'down', x, y, domButtonToRdp(e.button));
  };

  const handleMouseUp = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (touchModeEnv || viewOnlyRef.current || !sessionIdRef.current || status !== 'connected') return;
    e.preventDefault();
    if (mouseMoveRafRef.current !== null) {
      window.cancelAnimationFrame(mouseMoveRafRef.current);
      mouseMoveRafRef.current = null;
    }
    pendingMouseMoveRef.current = null;
    const { x, y } = clientToDesktop(e.clientX, e.clientY);
    rdpSendMouse(sessionIdRef.current, 'up', x, y, domButtonToRdp(e.button));
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    if (viewOnlyRef.current || !sessionIdRef.current || status !== 'connected') return;
    e.preventDefault();
    const { x, y } = clientToDesktop(e.clientX, e.clientY);
    const delta = e.deltaY < 0 ? 120 : -120;
    rdpSendMouse(sessionIdRef.current, 'wheel', x, y, undefined, delta);
  };

  // PC Keyboard handlers (Scancode + Clipboard Ctrl+V sync)
  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!active || viewOnlyRef.current || !sessionIdRef.current || status !== 'connected') return;
    if ((e.target as HTMLElement)?.tagName === 'INPUT') return;

    // Sync local text clipboard right before Ctrl+V so pasting into Windows is seamless
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyV') {
      void navigator.clipboard
        ?.readText()
        .then((txt) => {
          if (txt && sessionIdRef.current) {
            rdpSetClipboardText(sessionIdRef.current, txt);
          }
        })
        .catch(() => {});
    }

    const mapped = codeToRdpScancode(e.code);
    if (mapped) {
      e.preventDefault();
      rdpSendKey(sessionIdRef.current, mapped.scancode, mapped.extended, true);
    }
  };

  const handleKeyUp = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!active || !sessionIdRef.current || status !== 'connected') return;
    if ((e.target as HTMLElement)?.tagName === 'INPUT') return;
    const mapped = codeToRdpScancode(e.code);
    if (mapped) {
      e.preventDefault();
      rdpSendKey(sessionIdRef.current, mapped.scancode, mapped.extended, false);
    }
  };

  // ============================================================================
  // Mobile / Tablet Touch Engine (Windows App + 网易 UU 远程 dual-mode)
  // ============================================================================
  const touchStateRef = useRef<{
    count: number;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    startTime: number;
    moved: boolean;
    draggingLeft: boolean;
    lastTapTime: number;
    longPressTimer: number | null;
    pinchStartDist: number;
    pinchStartZoom: number;
    twoFingerMidX: number;
    twoFingerMidY: number;
    twoFingerMoved: boolean;
    wheelAccum: number;
  }>({
    count: 0,
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    startTime: 0,
    moved: false,
    draggingLeft: false,
    lastTapTime: 0,
    longPressTimer: null,
    pinchStartDist: 0,
    pinchStartZoom: 1,
    twoFingerMidX: 0,
    twoFingerMidY: 0,
    twoFingerMoved: false,
    wheelAccum: 0,
  });

  const clearLongPress = () => {
    if (touchStateRef.current.longPressTimer !== null) {
      window.clearTimeout(touchStateRef.current.longPressTimer);
      touchStateRef.current.longPressTimer = null;
    }
  };

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!sessionIdRef.current || status !== 'connected') return;
    const st = touchStateRef.current;
    clearLongPress();

    if (e.touches.length === 2) {
      const t0 = e.touches[0];
      const t1 = e.touches[1];
      st.count = 2;
      st.pinchStartDist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
      st.pinchStartZoom = zoomRef.current;
      st.twoFingerMidX = (t0.clientX + t1.clientX) / 2;
      st.twoFingerMidY = (t0.clientY + t1.clientY) / 2;
      st.twoFingerMoved = false;
      st.wheelAccum = 0;
      st.startTime = Date.now();
      return;
    }

    if (e.touches.length === 1) {
      const t = e.touches[0];
      const now = Date.now();
      st.count = 1;
      st.startX = t.clientX;
      st.startY = t.clientY;
      st.lastX = t.clientX;
      st.lastY = t.clientY;
      st.startTime = now;
      st.moved = false;
      st.draggingLeft = false;

      if (touchControlMode === 'trackpad') {
        // Double-tap-and-hold starts left-button drag (UU 远程 / Windows App signature gesture!)
        if (now - st.lastTapTime < 280) {
          st.draggingLeft = true;
          const vc = virtualCursorRef.current;
          rdpSendMouse(sessionIdRef.current, 'down', vc.x, vc.y, 'left');
        }
      } else {
        // Direct touch mode: long-press triggers right-click
        const pos = clientToDesktop(t.clientX, t.clientY);
        virtualCursorRef.current = pos;
        setVirtualCursor(pos);
        rdpSendMouse(sessionIdRef.current, 'move', pos.x, pos.y);
        st.longPressTimer = window.setTimeout(() => {
          if (!st.moved && sessionIdRef.current) {
            rdpSendMouse(sessionIdRef.current, 'down', pos.x, pos.y, 'right');
            rdpSendMouse(sessionIdRef.current, 'up', pos.x, pos.y, 'right');
            setRightClickRing({ x: t.clientX, y: t.clientY });
            window.setTimeout(() => setRightClickRing(null), 350);
            st.moved = true; // suppress click on lift
          }
        }, 420);
      }
    }
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!sessionIdRef.current || status !== 'connected') return;
    const st = touchStateRef.current;

    if (e.touches.length === 2) {
      const t0 = e.touches[0];
      const t1 = e.touches[1];
      const dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
      const midX = (t0.clientX + t1.clientX) / 2;
      const midY = (t0.clientY + t1.clientY) / 2;
      const dMidX = midX - st.twoFingerMidX;
      const dMidY = midY - st.twoFingerMidY;
      st.twoFingerMidX = midX;
      st.twoFingerMidY = midY;

      const distRatio = st.pinchStartDist > 10 ? dist / st.pinchStartDist : 1;
      if (Math.abs(distRatio - 1) > 0.08) {
        // Pinch zoom
        st.twoFingerMoved = true;
        const nextZoom = Math.max(1, Math.min(3.5, st.pinchStartZoom * distRatio));
        zoomRef.current = nextZoom;
        setZoom(nextZoom);
        if (nextZoom <= 1.02) {
          panRef.current = { x: 0, y: 0 };
          setPan({ x: 0, y: 0 });
        }
      } else if (zoomRef.current > 1.05 && (Math.abs(dMidX) > 2 || Math.abs(dMidY) > 2)) {
        // Two-finger pan when zoomed in
        st.twoFingerMoved = true;
        const nextPan = { x: panRef.current.x + dMidX, y: panRef.current.y + dMidY };
        panRef.current = nextPan;
        setPan(nextPan);
      } else if (Math.abs(dMidY) > 2) {
        // Two-finger vertical scroll -> smooth mouse wheel
        st.twoFingerMoved = true;
        st.wheelAccum += dMidY;
        if (Math.abs(st.wheelAccum) >= 18) {
          const vc = virtualCursorRef.current;
          const delta = st.wheelAccum > 0 ? 120 : -120;
          rdpSendMouse(sessionIdRef.current, 'wheel', vc.x, vc.y, undefined, delta);
          st.wheelAccum = 0;
        }
      }
      return;
    }

    if (e.touches.length === 1 && st.count === 1) {
      const t = e.touches[0];
      const dx = t.clientX - st.lastX;
      const dy = t.clientY - st.lastY;
      st.lastX = t.clientX;
      st.lastY = t.clientY;

      if (Math.hypot(t.clientX - st.startX, t.clientY - st.startY) > 6) {
        st.moved = true;
        clearLongPress();
      }

      if (touchControlMode === 'trackpad') {
        // Resolution-normalized & user-adjustable relative trackpad cursor
        const rect = canvasRef.current?.getBoundingClientRect();
        const scaleX = rect && rect.width > 0 ? desktopSize.width / rect.width : 2.5;
        const scaleY = rect && rect.height > 0 ? desktopSize.height / rect.height : 2.5;
        const speed = Math.hypot(dx, dy);
        const velBoost = speed > 14 ? 1.55 : speed > 6 ? 1.2 : 0.9;
        const sens = trackpadSensitivityRef.current;
        const nx = Math.max(
          0,
          Math.min(
            desktopSize.width - 1,
            Math.round(virtualCursorRef.current.x + dx * scaleX * sens * velBoost)
          )
        );
        const ny = Math.max(
          0,
          Math.min(
            desktopSize.height - 1,
            Math.round(virtualCursorRef.current.y + dy * scaleY * sens * velBoost)
          )
        );
        virtualCursorRef.current = { x: nx, y: ny };
        setVirtualCursor({ x: nx, y: ny });
        rdpSendMouse(sessionIdRef.current, 'move', nx, ny);
      } else if (st.moved) {
        // Direct touch drag
        const pos = clientToDesktop(t.clientX, t.clientY);
        if (!st.draggingLeft) {
          st.draggingLeft = true;
          rdpSendMouse(sessionIdRef.current, 'down', pos.x, pos.y, 'left');
        }
        virtualCursorRef.current = pos;
        setVirtualCursor(pos);
        rdpSendMouse(sessionIdRef.current, 'move', pos.x, pos.y);
      }
    }
  };

  const handleTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    clearLongPress();
    if (!sessionIdRef.current || status !== 'connected') return;
    const st = touchStateRef.current;

    if (st.count === 2 && e.touches.length === 0) {
      if (!st.twoFingerMoved && Date.now() - st.startTime < 280) {
        // Two-finger tap -> Right click
        const vc = virtualCursorRef.current;
        rdpSendMouse(sessionIdRef.current, 'down', vc.x, vc.y, 'right');
        rdpSendMouse(sessionIdRef.current, 'up', vc.x, vc.y, 'right');
      }
      st.count = 0;
      return;
    }

    if (st.count === 1 && e.touches.length === 0) {
      const vc = virtualCursorRef.current;
      if (st.draggingLeft) {
        rdpSendMouse(sessionIdRef.current, 'up', vc.x, vc.y, 'left');
        st.draggingLeft = false;
      } else if (!st.moved && Date.now() - st.startTime < 300) {
        // Tap -> Left click
        rdpSendMouse(sessionIdRef.current, 'down', vc.x, vc.y, 'left');
        rdpSendMouse(sessionIdRef.current, 'up', vc.x, vc.y, 'left');
        st.lastTapTime = Date.now();
      }
      st.count = 0;
    }
  };

  const handleFilePickerChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileList = e.target.files;
    e.target.value = '';
    if (!fileList || fileList.length === 0 || !sessionIdRef.current) return;
    try {
      const items: RdpUploadFileItem[] = [];
      for (const f of Array.from(fileList)) {
        const dataB64 = await fileToBase64(f);
        items.push({ name: f.name, dataB64, size: f.size });
      }
      await rdpUploadFiles(sessionIdRef.current, items, true);
      showToast(`已发送 ${items.length} 个文件`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '文件发送失败');
    }
  };

  const handleHtmlDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDraggingFiles(false);
    if (!sessionIdRef.current || isTauriRuntime()) return; // Tauri uses native onDragDropEvent
    const fileList = e.dataTransfer?.files;
    if (!fileList || fileList.length === 0) return;
    try {
      const items: RdpUploadFileItem[] = [];
      for (const f of Array.from(fileList)) {
        const dataB64 = await fileToBase64(f);
        items.push({ name: f.name, dataB64, size: f.size });
      }
      await rdpUploadFiles(sessionIdRef.current, items, true);
      showToast(`已发送 ${items.length} 个文件`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : '文件发送失败');
    }
  };

  const toggleFullscreen = () => {
    const el = containerRef.current;
    if (!el) return;
    if (!document.fullscreenElement) {
      void el.requestFullscreen?.().then(() => setIsFullscreen(true)).catch(() => {});
    } else {
      void document.exitFullscreen?.().then(() => setIsFullscreen(false)).catch(() => {});
    }
  };

  const sendCombo = (combo: RdpKeyCombo) => {
    setComboOpen(false);
    if (sessionIdRef.current) {
      rdpSendCombo(sessionIdRef.current, combo);
    }
  };

  const toggleMobileKeyboard = () => {
    const input = imeInputRef.current;
    if (!input) return;
    if (mobileKeyboardFocused) {
      input.blur();
      setMobileKeyboardFocused(false);
    } else {
      input.value = '';
      input.focus();
      setMobileKeyboardFocused(true);
    }
  };

  const tapScancode = (sc: number, ext = false) => {
    if (!sessionIdRef.current) return;
    rdpSendKey(sessionIdRef.current, sc, ext, true);
    rdpSendKey(sessionIdRef.current, sc, ext, false);
  };

  const resetZoom = () => {
    zoomRef.current = 1;
    panRef.current = { x: 0, y: 0 };
    setZoom(1);
    setPan({ x: 0, y: 0 });
  };

  return (
    <div
      ref={containerRef}
      tabIndex={0}
      onKeyDown={handleKeyDown}
      onKeyUp={handleKeyUp}
      onDragOver={(e) => {
        e.preventDefault();
        setDraggingFiles(true);
      }}
      onDragLeave={() => setDraggingFiles(false)}
      onDrop={(e) => void handleHtmlDrop(e)}
      className="relative flex h-full w-full flex-col overflow-hidden bg-[#05080f] outline-none select-none"
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => void handleFilePickerChange(e)}
      />

      {/* PC Floating Top Control Pill (Windows App / UU 远程 style) */}
      {!touchModeEnv && (
        <div className="pointer-events-none absolute inset-x-0 top-2 z-30 flex justify-center">
          {toolbarCollapsed ? (
            <button
              type="button"
              onClick={() => setToolbarCollapsed(false)}
              className="pointer-events-auto flex items-center gap-1.5 rounded-full border border-white/15 bg-[#101622]/85 px-3 py-1 text-[11px] text-slate-300 shadow-lg backdrop-blur-md hover:text-white"
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  status === 'connected'
                    ? 'bg-emerald-400'
                    : status === 'connecting'
                      ? 'bg-amber-400 animate-pulse'
                      : 'bg-rose-400'
                }`}
              />
              <span>{host.name}</span>
              <ChevronDown className="h-3 w-3" />
            </button>
          ) : (
            <div className="pointer-events-auto flex items-center gap-1 rounded-full border border-white/15 bg-[#101622]/90 px-2.5 py-1 text-[11px] text-slate-200 shadow-2xl backdrop-blur-md">
              <span
                className={`h-2 w-2 rounded-full ${
                  status === 'connected'
                    ? 'bg-emerald-400'
                    : status === 'connecting'
                      ? 'bg-amber-400 animate-pulse'
                      : 'bg-rose-400'
                }`}
              />
              <span className="max-w-[140px] truncate px-1 font-medium">{host.name}</span>
              <span className="hidden font-mono text-[10px] text-slate-400 sm:inline">
                {desktopSize.width}×{desktopSize.height}
              </span>
              <div className="mx-1 h-3.5 w-px bg-white/15" />

              {/* Shortcuts Menu */}
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setComboOpen((v) => !v)}
                  className="flex items-center gap-1 rounded-full px-2 py-1 text-slate-300 hover:bg-white/10 hover:text-white"
                  title="发送快捷键"
                >
                  <Command className="h-3.5 w-3.5" />
                  <span>快捷键</span>
                </button>
                {comboOpen && (
                  <>
                    <div className="fixed inset-0 z-40" onClick={() => setComboOpen(false)} />
                    <div className="jelly-modal-enter absolute left-0 top-full z-50 mt-2 w-40 rounded-xl border border-white/15 bg-[#121826] p-1 shadow-2xl">
                      {(
                        [
                          ['ctrl_alt_del', 'Ctrl + Alt + Del'],
                          ['ctrl_shift_esc', '任务管理器'],
                          ['win', 'Win 开始菜单'],
                          ['win_d', 'Win + D 桌面'],
                          ['win_r', 'Win + R 运行'],
                          ['alt_tab', 'Alt + Tab 切换'],
                          ['alt_f4', 'Alt + F4 关闭'],
                        ] as Array<[RdpKeyCombo, string]>
                      ).map(([id, label]) => (
                        <button
                          key={id}
                          type="button"
                          onClick={() => sendCombo(id)}
                          className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-left text-[11px] text-slate-200 hover:bg-white/10"
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </div>

              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="flex items-center gap-1 rounded-full px-2 py-1 text-slate-300 hover:bg-white/10 hover:text-white"
                title="发送文件（也支持直接拖入画面）"
              >
                <Upload className="h-3.5 w-3.5 text-emerald-400" />
                <span>传文件</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard
                    ?.readText()
                    .then((txt) => {
                      if (txt && sessionIdRef.current) {
                        rdpSetClipboardText(sessionIdRef.current, txt);
                        showToast('已同步本地剪贴板到远程');
                      }
                    })
                    .catch(() => {});
                }}
                className="rounded-full p-1.5 text-slate-300 hover:bg-white/10 hover:text-white"
                title="同步剪贴板"
              >
                <ClipboardCopy className="h-3.5 w-3.5" />
              </button>

              {/* Refresh Rate & Live FPS Display Toggle Menu (clean, no GPU label) */}
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setFpsMenuOpen((v) => !v)}
                  className="flex items-center gap-1 rounded-full px-2 py-1 font-mono text-[10.5px] text-sky-300 hover:bg-white/10 hover:text-sky-200"
                  title="刷新率与实时帧率显示"
                >
                  <Gauge className="h-3.5 w-3.5" />
                  <span>{effectiveFps}Hz</span>
                </button>
                {fpsMenuOpen && (
                  <>
                    <div className="fixed inset-0 z-40" onClick={() => setFpsMenuOpen(false)} />
                    <div className="jelly-modal-enter absolute right-0 top-full z-50 mt-2 w-44 rounded-xl border border-white/15 bg-[#121826] p-1.5 shadow-2xl">
                      <button
                        type="button"
                        onClick={toggleShowFpsOverlay}
                        className="mb-1 flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[11px] text-slate-200 hover:bg-white/10"
                      >
                        <span>显示实时帧率</span>
                        <span
                          className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                            showFpsOverlay
                              ? 'bg-emerald-500/20 text-emerald-300'
                              : 'bg-white/10 text-slate-400'
                          }`}
                        >
                          {showFpsOverlay ? '开' : '关'}
                        </span>
                      </button>
                      <div className="my-1 h-px bg-white/10" />
                      <div className="px-2.5 py-0.5 text-[10px] text-slate-400">
                        刷新率上限（设备最高 {deviceMaxHz}Hz）
                      </div>
                      {selectableFps.map((opt) => {
                        const isCur = fpsPref === opt;
                        const label =
                          opt === 'auto' ? `自动 (${deviceMaxHz}Hz)` : `${opt} Hz`;
                        return (
                          <button
                            key={String(opt)}
                            type="button"
                            onClick={() => handleSelectFps(opt)}
                            className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[11px] transition ${
                              isCur
                                ? 'bg-sky-500/20 font-medium text-sky-300'
                                : 'text-slate-200 hover:bg-white/10'
                            }`}
                          >
                            <span>{label}</span>
                            {isCur && <span className="h-1.5 w-1.5 rounded-full bg-sky-400" />}
                          </button>
                        );
                      })}
                    </div>
                  </>
                )}
              </div>

              <button
                type="button"
                onClick={toggleViewOnly}
                className={`rounded-full p-1.5 transition ${
                  viewOnly
                    ? 'bg-amber-500/25 text-amber-300'
                    : 'text-slate-300 hover:bg-white/10 hover:text-white'
                }`}
                title={viewOnly ? '观看模式（点击恢复控制）' : '切换观看模式（只读）'}
              >
                <Eye className="h-3.5 w-3.5" />
              </button>

              <button
                type="button"
                onClick={() => setFitMode((m) => (m === 'fit' ? 'actual' : 'fit'))}
                className="rounded-full px-2 py-1 font-mono text-[10.5px] text-slate-300 hover:bg-white/10 hover:text-white"
                title="自适应 / 1:1"
              >
                {fitMode === 'fit' ? '自适应' : '1:1'}
              </button>

              <button
                type="button"
                onClick={toggleFullscreen}
                className="rounded-full p-1.5 text-slate-300 hover:bg-white/10 hover:text-white"
                title="全屏"
              >
                {isFullscreen ? (
                  <Minimize2 className="h-3.5 w-3.5" />
                ) : (
                  <Maximize2 className="h-3.5 w-3.5" />
                )}
              </button>

              <button
                type="button"
                onClick={() => setConnectSeq((n) => n + 1)}
                className="rounded-full p-1.5 text-slate-300 hover:bg-white/10 hover:text-white"
                title="重新连接"
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </button>

              {onCloseTab && (
                <button
                  type="button"
                  onClick={onCloseTab}
                  className="rounded-full p-1.5 text-rose-400 hover:bg-rose-500/20"
                  title="断开连接"
                >
                  <Unplug className="h-3.5 w-3.5" />
                </button>
              )}

              <button
                type="button"
                onClick={() => setToolbarCollapsed(true)}
                className="rounded-full p-1 text-slate-400 hover:bg-white/10 hover:text-white"
                title="收起工具栏"
              >
                <ChevronUp className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
      )}

      {/* Live FPS Overlay Pill (optional, toggleable off for a clean screen, no GPU text) */}
      {showFpsOverlay && status === 'connected' && (
        <div className="pointer-events-none absolute left-3 top-2.5 z-20 flex items-center gap-1.5 rounded-full border border-white/10 bg-[#0b0f17]/75 px-2.5 py-0.5 font-mono text-[11px] font-medium text-emerald-300 shadow backdrop-blur-sm">
          <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
          <span>{liveFps} FPS</span>
        </div>
      )}

      {/* View-Only Mode Indicator */}
      {viewOnly && status === 'connected' && (
        <div className="pointer-events-none absolute right-3 top-2.5 z-20 flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/15 px-2.5 py-0.5 text-[11px] font-medium text-amber-300 backdrop-blur-sm">
          <Eye className="h-3 w-3" />
          <span>观看模式</span>
        </div>
      )}

      {/* Canvas Viewport */}
      <div
        ref={viewportRef}
        onTouchStart={touchModeEnv ? handleTouchStart : undefined}
        onTouchMove={touchModeEnv ? handleTouchMove : undefined}
        onTouchEnd={touchModeEnv ? handleTouchEnd : undefined}
        className={`relative flex min-h-0 flex-1 items-center justify-center touch-none ${
          fitMode === 'actual' ? 'overflow-auto' : 'overflow-hidden'
        }`}
      >
        {(() => {
          const fitted =
            fitMode === 'fit' && viewportSize.w > 0 && viewportSize.h > 0
              ? (() => {
                  const s = Math.min(
                    viewportSize.w / Math.max(1, desktopSize.width),
                    viewportSize.h / Math.max(1, desktopSize.height)
                  );
                  return {
                    w: Math.max(1, Math.floor(desktopSize.width * s)),
                    h: Math.max(1, Math.floor(desktopSize.height * s)),
                  };
                })()
              : null;

          return (
            <div
              style={{
                width: fitted ? `${fitted.w}px` : undefined,
                height: fitted ? `${fitted.h}px` : undefined,
                transform:
                  touchModeEnv && (zoom !== 1 || pan.x !== 0 || pan.y !== 0)
                    ? `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`
                    : undefined,
                transformOrigin: 'center center',
              }}
              className="relative flex shrink-0 items-center justify-center"
            >
              <canvas
                ref={canvasRef}
                width={desktopSize.width}
                height={desktopSize.height}
                onMouseMove={handleMouseMove}
                onMouseDown={handleMouseDown}
                onMouseUp={handleMouseUp}
                onWheel={handleWheel}
                onContextMenu={(e) => e.preventDefault()}
                className="block bg-black shadow-2xl"
                style={
                  fitted
                    ? { width: `${fitted.w}px`, height: `${fitted.h}px` }
                    : fitMode === 'fit'
                      ? { maxWidth: '100%', maxHeight: '100%', width: 'auto', height: 'auto' }
                      : undefined
                }
              />

              {/* Mobile Virtual Precision Cursor (Crisp 14px pointer, GPU-aligned) */}
              {touchModeEnv && touchControlMode === 'trackpad' && status === 'connected' && (
                <div
                  className="pointer-events-none absolute left-0 top-0 z-20 will-change-transform"
                  style={{
                    transform: fitted
                      ? `translate3d(${(virtualCursor.x / Math.max(1, desktopSize.width)) * fitted.w}px, ${(virtualCursor.y / Math.max(1, desktopSize.height)) * fitted.h}px, 0)`
                      : undefined,
                    left: fitted
                      ? undefined
                      : `${(virtualCursor.x / Math.max(1, desktopSize.width)) * 100}%`,
                    top: fitted
                      ? undefined
                      : `${(virtualCursor.y / Math.max(1, desktopSize.height)) * 100}%`,
                  }}
                >
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    className="-ml-0.5 -mt-0.5 drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)]"
                  >
                    <path
                      d="M4 3L19 12.5L12 14L9 21L4 3Z"
                      fill="#ffffff"
                      stroke="#0f172a"
                      strokeWidth="2"
                      strokeLinejoin="round"
                    />
                  </svg>
                </div>
              )}
            </div>
          );
        })()}

        {/* Direct-touch Right-Click Ripple Feedback */}
        {rightClickRing && (
          <div
            className="pointer-events-none fixed z-40 h-10 w-10 -translate-x-1/2 -translate-y-1/2 animate-ping rounded-full border-2 border-emerald-400"
            style={{ left: rightClickRing.x, top: rightClickRing.y }}
          />
        )}

        {/* Connecting / Error Overlay */}
        {status !== 'connected' && (
          <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-[#080c14]/90 p-6 text-center backdrop-blur-sm">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-500/18 text-indigo-400">
              <Monitor className={`h-6 w-6 ${status === 'connecting' ? 'animate-pulse' : ''}`} />
            </div>
            <div className="text-sm font-semibold text-white">
              {status === 'connecting'
                ? `正在连接 ${host.name}...`
                : status === 'error'
                  ? 'RDP 连接失败'
                  : 'RDP 会话已断开'}
            </div>
            {errorMsg && (
              <p className="max-w-md break-words text-xs text-rose-300">{errorMsg}</p>
            )}
            {status !== 'connecting' && (
              <button
                type="button"
                onClick={() => setConnectSeq((n) => n + 1)}
                className="jelly-press mt-1 flex items-center gap-1.5 rounded-lg bg-emerald-500 px-4 py-2 text-xs font-medium text-white hover:bg-emerald-400"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>重新连接</span>
              </button>
            )}
          </div>
        )}

        {/* Drag-and-Drop File Upload Overlay */}
        {draggingFiles && status === 'connected' && (
          <div className="pointer-events-none absolute inset-3 z-40 flex flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-emerald-400 bg-emerald-500/12 backdrop-blur-[2px]">
            <Upload className="h-8 w-8 text-emerald-300" />
            <div className="text-sm font-semibold text-emerald-200">松开即可传输到远程桌面</div>
          </div>
        )}
      </div>

      {/* File Transfer Progress / Toast */}
      {(transferToast || infoToast) && (
        <div className="pointer-events-none absolute bottom-16 right-4 z-40 flex flex-col items-end gap-2">
          {transferToast && (
            <div className="w-64 rounded-xl border border-emerald-500/35 bg-[#101622]/95 p-3 text-xs text-slate-200 shadow-2xl backdrop-blur-md">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-medium">{transferToast.fileName}</span>
                <span className="shrink-0 font-mono text-[10.5px] text-emerald-400">
                  {transferToast.done
                    ? '完成'
                    : `${Math.round((transferToast.transferred / Math.max(1, transferToast.total)) * 100)}%`}
                </span>
              </div>
              <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-white/10">
                <div
                  className="h-full bg-emerald-400 transition-all"
                  style={{
                    width: `${Math.min(
                      100,
                      Math.round((transferToast.transferred / Math.max(1, transferToast.total)) * 100)
                    )}%`,
                  }}
                />
              </div>
            </div>
          )}
          {infoToast && (
            <div className="rounded-lg border border-white/15 bg-[#101622]/95 px-3 py-1.5 text-xs text-slate-200 shadow-xl">
              {infoToast}
            </div>
          )}
        </div>
      )}

      {/* Mobile / Tablet Touch Controls (Windows App + UU 远程 style) */}
      {touchModeEnv && status === 'connected' && (
        <div className="pointer-events-none absolute inset-x-0 bottom-2 z-30 flex flex-col items-center gap-2 px-3">
          {/* Hidden Direct Native Keyboard Proxy (no chat bar; live typing straight to Windows) */}
          <input
            ref={imeInputRef}
            type="text"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            onFocus={() => setMobileKeyboardFocused(true)}
            onBlur={() => setMobileKeyboardFocused(false)}
            onCompositionStart={() => {
              imeComposingRef.current = true;
            }}
            onCompositionEnd={(e) => {
              imeComposingRef.current = false;
              const txt = e.currentTarget.value;
              if (txt && sessionIdRef.current) {
                rdpSendUnicode(sessionIdRef.current, txt);
              }
              e.currentTarget.value = '';
            }}
            onInput={(e) => {
              if (imeComposingRef.current) return;
              const txt = e.currentTarget.value;
              if (txt && sessionIdRef.current) {
                rdpSendUnicode(sessionIdRef.current, txt);
                e.currentTarget.value = '';
              }
            }}
            onKeyDown={(e) => {
              if (imeComposingRef.current) return;
              if (e.key === 'Backspace') {
                e.preventDefault();
                tapScancode(0x0e);
              } else if (e.key === 'Enter') {
                e.preventDefault();
                tapScancode(0x1c);
              } else if (e.key === 'Tab') {
                e.preventDefault();
                tapScancode(0x0f);
              } else if (e.key === 'Escape') {
                e.preventDefault();
                tapScancode(0x01);
              }
            }}
            className="fixed -left-[9999px] top-0 h-px w-px opacity-0"
            aria-label="远程桌面键盘输入"
          />

          {/* Trackpad Sensitivity Strip */}
          {sensitivityMenuOpen && touchControlMode === 'trackpad' && (
            <div className="pointer-events-auto flex max-w-full items-center gap-2 rounded-2xl border border-white/15 bg-[#101622]/95 px-3 py-2 text-[11px] text-slate-200 shadow-2xl backdrop-blur-md">
              <span className="shrink-0 text-slate-400">灵敏度</span>
              <input
                type="range"
                min={0.5}
                max={3.0}
                step={0.1}
                value={trackpadSensitivity}
                onChange={(e) => updateTrackpadSensitivity(Number(e.target.value))}
                className="h-1.5 w-28 accent-emerald-400"
              />
              <span className="w-8 shrink-0 font-mono text-emerald-300">
                {trackpadSensitivity.toFixed(1)}x
              </span>
              <div className="flex items-center gap-1">
                {[1.0, 1.5, 2.0, 2.5].map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => updateTrackpadSensitivity(preset)}
                    className={`rounded-md px-1.5 py-0.5 font-mono text-[10px] ${
                      Math.abs(trackpadSensitivity - preset) < 0.05
                        ? 'bg-emerald-500/25 text-emerald-300'
                        : 'bg-white/8 text-slate-400'
                    }`}
                  >
                    {preset}x
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Mobile Windows Shortcut Strip */}
          {mobileKeysOpen && (
            <div className="pointer-events-auto flex max-w-full items-center gap-1 overflow-x-auto rounded-2xl border border-white/15 bg-[#101622]/95 px-2 py-1.5 text-[11px] font-medium text-slate-200 shadow-2xl backdrop-blur-md">
              <button type="button" onClick={() => sendCombo('win')} className="shrink-0 rounded-lg bg-white/8 px-2.5 py-1.5 active:bg-emerald-500/30">Win</button>
              <button type="button" onClick={() => tapScancode(0x01)} className="shrink-0 rounded-lg bg-white/8 px-2.5 py-1.5 active:bg-emerald-500/30">Esc</button>
              <button type="button" onClick={() => tapScancode(0x0f)} className="shrink-0 rounded-lg bg-white/8 px-2.5 py-1.5 active:bg-emerald-500/30">Tab</button>
              <button type="button" onClick={() => sendCombo('alt_tab')} className="shrink-0 rounded-lg bg-white/8 px-2.5 py-1.5 active:bg-emerald-500/30">Alt+Tab</button>
              <button type="button" onClick={() => sendCombo('win_d')} className="shrink-0 rounded-lg bg-white/8 px-2.5 py-1.5 active:bg-emerald-500/30">桌面</button>
              <button type="button" onClick={() => sendCombo('ctrl_c')} className="shrink-0 rounded-lg bg-white/8 px-2.5 py-1.5 active:bg-emerald-500/30">复制</button>
              <button type="button" onClick={() => sendCombo('ctrl_v')} className="shrink-0 rounded-lg bg-white/8 px-2.5 py-1.5 active:bg-emerald-500/30">粘贴</button>
              <button type="button" onClick={() => tapScancode(0x53, true)} className="shrink-0 rounded-lg bg-white/8 px-2.5 py-1.5 active:bg-emerald-500/30">Del</button>
              <button type="button" onClick={() => sendCombo('ctrl_alt_del')} className="shrink-0 rounded-lg bg-rose-500/20 px-2.5 py-1.5 text-rose-300 active:bg-rose-500/40">Ctrl+Alt+Del</button>
            </div>
          )}

          {/* Mobile Refresh Rate & Live FPS Display Picker Strip */}
          {fpsMenuOpen && (
            <div className="pointer-events-auto flex max-w-full items-center gap-1 overflow-x-auto rounded-2xl border border-white/15 bg-[#101622]/95 px-2 py-1.5 text-[11px] font-medium text-slate-200 shadow-2xl backdrop-blur-md">
              <button
                type="button"
                onClick={toggleShowFpsOverlay}
                className={`shrink-0 rounded-lg px-2.5 py-1.5 transition ${
                  showFpsOverlay
                    ? 'bg-emerald-500/25 text-emerald-300 ring-1 ring-emerald-400/50'
                    : 'bg-white/8 text-slate-400 active:bg-white/15'
                }`}
              >
                {showFpsOverlay ? '帧率显示: 开' : '帧率显示: 关'}
              </button>
              <div className="mx-0.5 h-4 w-px shrink-0 bg-white/15" />
              {selectableFps.map((opt) => {
                const isCur = fpsPref === opt;
                return (
                  <button
                    key={String(opt)}
                    type="button"
                    onClick={() => handleSelectFps(opt)}
                    className={`shrink-0 rounded-lg px-2.5 py-1.5 font-mono transition ${
                      isCur
                        ? 'bg-sky-500/30 text-sky-200 ring-1 ring-sky-400/50'
                        : 'bg-white/8 text-slate-300 active:bg-white/15'
                    }`}
                  >
                    {opt === 'auto' ? `自动(${deviceMaxHz})` : `${opt}Hz`}
                  </button>
                );
              })}
            </div>
          )}

          {/* Compact Floating Control Dock */}
          {mobileDockCollapsed ? (
            <button
              type="button"
              onClick={() => setMobileDockCollapsed(false)}
              className="pointer-events-auto self-end rounded-full border border-white/15 bg-[#101622]/90 p-2.5 text-emerald-400 shadow-2xl backdrop-blur-md active:scale-95"
              title="展开操控栏"
            >
              <MousePointer2 className="h-4 w-4" />
            </button>
          ) : (
            <div className="pointer-events-auto flex items-center gap-1 rounded-full border border-white/15 bg-[#101622]/92 px-2 py-1.5 text-[11px] text-slate-200 shadow-2xl backdrop-blur-md">
              <button
                type="button"
                onClick={() =>
                  setTouchControlMode((m) => {
                    const next = m === 'trackpad' ? 'direct' : 'trackpad';
                    writeRdpTouchMode(next);
                    return next;
                  })
                }
                className="flex items-center gap-1 rounded-full bg-emerald-500/18 px-2.5 py-1 font-medium text-emerald-300 active:scale-95"
              >
                {touchControlMode === 'trackpad' ? (
                  <>
                    <MousePointer2 className="h-3.5 w-3.5" />
                    <span>触控板</span>
                  </>
                ) : (
                  <>
                    <Hand className="h-3.5 w-3.5" />
                    <span>直触</span>
                  </>
                )}
              </button>

              {touchControlMode === 'trackpad' && (
                <button
                  type="button"
                  onClick={() => setSensitivityMenuOpen((v) => !v)}
                  className={`rounded-full p-2 transition ${
                    sensitivityMenuOpen
                      ? 'bg-emerald-500/25 text-emerald-300'
                      : 'text-slate-300 active:bg-white/10'
                  }`}
                  title={`灵敏度 ${trackpadSensitivity.toFixed(1)}x`}
                >
                  <SlidersHorizontal className="h-4 w-4" />
                </button>
              )}

              <button
                type="button"
                onClick={toggleViewOnly}
                className={`rounded-full p-2 transition ${
                  viewOnly ? 'bg-amber-500/25 text-amber-300' : 'text-slate-300 active:bg-white/10'
                }`}
                title={viewOnly ? '退出观看模式' : '观看模式（只读）'}
              >
                <Eye className="h-4 w-4" />
              </button>

              <button
                type="button"
                onClick={toggleMobileKeyboard}
                className={`rounded-full p-2 transition ${
                  mobileKeyboardFocused ? 'bg-sky-500/25 text-sky-300' : 'text-slate-300 active:bg-white/10'
                }`}
                title="调出键盘"
              >
                <Keyboard className="h-4 w-4" />
              </button>

              <button
                type="button"
                onClick={() => setMobileKeysOpen((v) => !v)}
                className={`rounded-full p-2 transition ${
                  mobileKeysOpen ? 'bg-sky-500/25 text-sky-300' : 'text-slate-300 active:bg-white/10'
                }`}
                title="快捷键"
              >
                <Command className="h-4 w-4" />
              </button>

              <button
                type="button"
                onClick={() => setFpsMenuOpen((v) => !v)}
                className={`flex items-center gap-1 rounded-full px-2 py-1.5 font-mono text-[10.5px] transition ${
                  fpsMenuOpen ? 'bg-sky-500/25 text-sky-300' : 'text-sky-300 active:bg-white/10'
                }`}
                title={`${effectiveFps}Hz`}
              >
                <Gauge className="h-3.5 w-3.5" />
                <span>{effectiveFps}Hz</span>
              </button>

              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="rounded-full p-2 text-emerald-400 active:bg-white/10"
                title="传文件"
              >
                <Upload className="h-4 w-4" />
              </button>

              {zoom > 1.02 && (
                <button
                  type="button"
                  onClick={resetZoom}
                  className="flex items-center gap-1 rounded-full bg-white/10 px-2 py-1 font-mono text-[10px] text-slate-200"
                  title="重置缩放"
                >
                  <RotateCcw className="h-3 w-3" />
                  <span>{zoom.toFixed(1)}x</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => setMobileDockCollapsed(true)}
                className="rounded-full p-2 text-slate-400 active:bg-white/10"
                title="收起"
              >
                <ChevronDown className="h-4 w-4" />
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
