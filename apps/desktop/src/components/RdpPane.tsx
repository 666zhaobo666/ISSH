import { useCallback, useEffect, useRef, useState } from 'react';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getCurrentWindow } from '@tauri-apps/api/window';
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronUp,
  Command,
  Copy,
  Download,
  Eye,
  FolderDown,
  Gauge,
  Hand,
  Keyboard,
  Maximize2,
  Minimize2,
  Minus,
  Monitor,
  MoreHorizontal,
  MousePointer2,
  Pin,
  PinOff,
  RefreshCw,
  Signal,
  SlidersHorizontal,
  Unplug,
  Upload,
  X,
} from 'lucide-react';
import { parseHostPort, type ConnectionStatus, type HostConfig } from '@issh/core';
import { isTauriRuntime } from '../transport/runtime';
import { resolveBestEndpoint } from '../transport/endpointResolver';
import {
  keyboardEventToRdpScancode,
  listenRdpClipboard,
  listenRdpCursor,
  listenRdpDownloadDone,
  listenRdpFileProgress,
  listenRdpResize,
  listenRdpStatus,
  listenRdpTransport,
  rdpConnect,
  rdpDisconnect,
  rdpDownloadSelectedFiles,
  rdpGetDefaultDownloadDir,
  rdpResize,
  rdpSendCombo,
  rdpSendKey,
  rdpSendMouse as rdpSendMouseRaw,
  rdpSendTouch,
  rdpSendUnicode,
  rdpSetActive,
  rdpSetClipboardText,
  rdpSetDownloadDir,
  rdpSyncLocalClipboard,
  rdpSetTargetFps,
  rdpUploadFiles,
  type RdpFileProgressPayload,
  type RdpKeyCombo,
  type RdpUploadFileItem,
} from '../transport/rdpClient';
import {
  RdpGpuRenderer,
  readRdpShowFpsOverlay,
  readRdpTouchMode,
  writeRdpShowFpsOverlay,
  writeRdpTouchMode,
} from '../utils/rdpGpuRenderer';
import { RdpAudioPlayer } from '../utils/rdpAudioPlayer';
import { pushBackHandler } from '../utils/backStack';
import { isTouchDevice } from '../utils/touchEnv';
import {
  checkLocalDirExists,
  getLocalDisplayCapabilities,
  readLocalFileBase64,
  type LocalDisplayCapabilities,
} from '../transport/localFsClient';
import {
  RemoteTransferModal,
  type TransferProgressItem,
  type UploadSourceItem,
} from './RemoteTransferModal';

interface RdpPaneProps {
  host: HostConfig;
  active: boolean;
  isMobile?: boolean;
  standalone?: boolean;
  onStatusChange?: (status: ConnectionStatus, error?: string) => void;
  onCloseTab?: () => void;
}

const RDP_QUALITY_STORAGE_KEY = 'issh.rdp_quality.v1';

interface RdpQualityPrefs {
  colorDepth: 16 | 24 | 32;
  scaleMode: 'auto' | '100';
  wallpaper: boolean;
  fontSmoothing: boolean;
  composition: boolean;
  fullWindowDrag: boolean;
  menuAnimations: boolean;
  theming: boolean;
  cursorShadow: boolean;
}

const DEFAULT_RDP_QUALITY: RdpQualityPrefs = {
  colorDepth: 32,
  scaleMode: 'auto',
  wallpaper: true,
  fontSmoothing: true,
  composition: false,
  fullWindowDrag: false,
  menuAnimations: false,
  theming: true,
  cursorShadow: true,
};

function loadRdpQualityPrefs(): RdpQualityPrefs {
  try {
    const raw = localStorage.getItem(RDP_QUALITY_STORAGE_KEY);
    if (!raw) return DEFAULT_RDP_QUALITY;
    const parsed = JSON.parse(raw) as Partial<RdpQualityPrefs>;
    return {
      colorDepth: parsed.colorDepth === 16 || parsed.colorDepth === 24 ? parsed.colorDepth : 32,
      scaleMode: parsed.scaleMode === '100' ? '100' : 'auto',
      wallpaper: Boolean(parsed.wallpaper ?? DEFAULT_RDP_QUALITY.wallpaper),
      fontSmoothing: Boolean(parsed.fontSmoothing ?? DEFAULT_RDP_QUALITY.fontSmoothing),
      composition: Boolean(parsed.composition ?? DEFAULT_RDP_QUALITY.composition),
      fullWindowDrag: Boolean(parsed.fullWindowDrag ?? DEFAULT_RDP_QUALITY.fullWindowDrag),
      menuAnimations: Boolean(parsed.menuAnimations ?? DEFAULT_RDP_QUALITY.menuAnimations),
      theming: Boolean(parsed.theming ?? DEFAULT_RDP_QUALITY.theming),
      cursorShadow: Boolean(parsed.cursorShadow ?? DEFAULT_RDP_QUALITY.cursorShadow),
    };
  } catch {
    return DEFAULT_RDP_QUALITY;
  }
}

function saveRdpQualityPrefs(prefs: RdpQualityPrefs): void {
  try {
    localStorage.setItem(RDP_QUALITY_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // ignore
  }
}

const WINDOWS_SCALE_LEVELS = [100, 125, 150, 175, 200, 225, 250, 300, 350, 400];

function resolveScaleFactor(scaleMode: 'auto' | '100', explicitScale?: number): number {
  if (scaleMode === '100') return 100;
  if (explicitScale && explicitScale >= 100 && explicitScale <= 500) return explicitScale;
  const wanted = (window.devicePixelRatio || 1) * 100;
  let nearest = 100;
  let bestDiff = Infinity;
  for (const level of WINDOWS_SCALE_LEVELS) {
    const diff = Math.abs(level - wanted);
    if (diff < bestDiff) {
      bestDiff = diff;
      nearest = level;
    }
  }
  return nearest;
}

function parseResolution(
  preset: string | undefined,
  isMobileEnv: boolean,
  containerW?: number,
  containerH?: number
): { width: number; height: number } {
  const maxW = isMobileEnv ? 2560 : 3840;
  const maxH = isMobileEnv ? 2560 : 2160;

  if (preset && preset !== 'auto' && preset !== 'window') {
    const [w, h] = preset.split('x').map(Number);
    if (w >= 640 && h >= 480) return { width: Math.min(maxW, w) & ~1, height: Math.min(maxH, h) & ~1 };
  }

  const cw =
    containerW && containerW >= 160 ? containerW : window.innerWidth || (isMobileEnv ? 390 : 1600);
  const ch =
    containerH && containerH >= 160 ? containerH : window.innerHeight || (isMobileEnv ? 844 : 900);

  if (isMobileEnv) {
    // Mobile / Tablet: match exact device aspect ratio (0% black bars in portrait & landscape)
    // with Windows App-style comfortable touch sizing (phone ~1280px, tablet ~1440px long edge)
    // so icons are easy to tap AND GPU video streaming stays butter-smooth at 60fps!
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    let w = cw * dpr;
    let h = ch * dpr;
    const longEdge = Math.max(w, h);
    const cssLongEdge = Math.max(cw, ch);
    const idealLong = cssLongEdge >= 960 ? 1440 : 1280;
    const targetLong = Math.min(idealLong, Math.max(960, longEdge));
    if (longEdge > 0 && Math.abs(targetLong - longEdge) > 1) {
      const ratio = targetLong / longEdge;
      w *= ratio;
      h *= ratio;
    }
    const finalW = Math.max(480, Math.min(maxW, Math.round(w))) & ~1;
    const finalH = Math.max(480, Math.min(maxH, Math.round(h))) & ~1;
    return { width: finalW, height: finalH };
  }

  // Desktop 'auto' (自动跟随窗口): match physical viewport pixels for native retina sharpness
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  const w = Math.max(640, Math.min(maxW, Math.round(cw * dpr))) & ~1;
  const h = Math.max(480, Math.min(maxH, Math.round(ch * dpr))) & ~1;
  return { width: w || 1600, height: h || 900 };
}

function asciiCharToRdpScancode(ch: string): { scancode: number; extended: boolean } | null {
  if (!ch || ch.length !== 1) return null;
  const c = ch.toLowerCase();
  const map: Record<string, number> = {
    '1': 0x02, '2': 0x03, '3': 0x04, '4': 0x05, '5': 0x06,
    '6': 0x07, '7': 0x08, '8': 0x09, '9': 0x0a, '0': 0x0b,
    '-': 0x0c, '=': 0x0d,
    q: 0x10, w: 0x11, e: 0x12, r: 0x13, t: 0x14, y: 0x15, u: 0x16, i: 0x17, o: 0x18, p: 0x19,
    '[': 0x1a, ']': 0x1b,
    a: 0x1e, s: 0x1f, d: 0x20, f: 0x21, g: 0x22, h: 0x23, j: 0x24, k: 0x25, l: 0x26,
    ';': 0x27, "'": 0x28, '`': 0x29, '\\': 0x2b,
    z: 0x2c, x: 0x2d, c: 0x2e, v: 0x2f, b: 0x30, n: 0x31, m: 0x32,
    ',': 0x33, '.': 0x34, '/': 0x35, ' ': 0x39,
  };
  const sc = map[c];
  return sc !== undefined ? { scancode: sc, extended: false } : null;
}

type MobileModifierId = 'win' | 'shift' | 'ctrl' | 'alt' | 'altgr';

const MOBILE_MODIFIER_SCANCODES: Record<MobileModifierId, { scancode: number; extended: boolean }> = {
  win: { scancode: 0x5b, extended: true },
  shift: { scancode: 0x2a, extended: false },
  ctrl: { scancode: 0x1d, extended: false },
  alt: { scancode: 0x38, extended: false },
  altgr: { scancode: 0x38, extended: true },
};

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
  standalone = false,
  onStatusChange,
  onCloseTab,
}: RdpPaneProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const gpuRendererRef = useRef<RdpGpuRenderer | null>(null);
  const audioPlayerRef = useRef<RdpAudioPlayer | null>(null);
  const desktopSizeRef = useRef<{ width: number; height: number }>({ width: 1280, height: 720 });
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [showDownloadMenu, setShowDownloadMenu] = useState(false);
  const [downloadDir, setDownloadDir] = useState<string>(() => {
    // Device-local only (never synced via host config): local usernames/paths differ per PC
    try {
      return localStorage.getItem('issh.rdp_download_dir.v1') ?? '';
    } catch {
      return '';
    }
  });
  const uploadDirRef = useRef<string | undefined>(host.rdp?.uploadDir);
  uploadDirRef.current = host.rdp?.uploadDir;
  const [downloadDirDraft, setDownloadDirDraft] = useState<string>('');
  const downloadDirRef = useRef(downloadDir);
  downloadDirRef.current = downloadDir;

  useEffect(() => {
    if (downloadDir) return;
    void rdpGetDefaultDownloadDir()
      .then((def) => {
        if (def && !downloadDirRef.current) setDownloadDir(def);
      })
      .catch(() => {});
  }, [downloadDir]);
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
  const showFpsOverlay = Boolean(host.rdp?.showFps);
  const [liveFps, setLiveFps] = useState<number>(0);
  const fpsFrameCountRef = useRef<number>(0);
  const [fsPinned, setFsPinned] = useState<boolean>(true);
  const [fsHoverTop, setFsHoverTop] = useState<boolean>(false);
  const [connInfoOpen, setConnInfoOpen] = useState<boolean>(false);
  const [transportProto, setTransportProto] = useState<string>('TCP');
  const [resolvedEndpoint, setResolvedEndpoint] = useState<{ host: string; port: number }>(() =>
    parseHostPort(host.host, host.port || 3389)
  );
  const [remoteCursorCss, setRemoteCursorCss] = useState<string>('default');
  const [remoteCursorImg, setRemoteCursorImg] = useState<{
    kind: 'default' | 'hidden' | 'custom';
    url?: string;
    width?: number;
    height?: number;
    hotX?: number;
    hotY?: number;
  }>({ kind: 'default' });
  const exitingFsRef = useRef<boolean>(false);
  const [viewOnly, setViewOnly] = useState<boolean>(false);
  const viewOnlyRef = useRef<boolean>(false);
  viewOnlyRef.current = viewOnly;
  const [comboOpen, setComboOpen] = useState(false);
  const [resMenuOpen, setResMenuOpen] = useState(false);
  const [qualityMenuOpen, setQualityMenuOpen] = useState(false);
  const [customResOpen, setCustomResOpen] = useState(false);
  const [customW, setCustomW] = useState('1920');
  const [customH, setCustomH] = useState('1080');
  const [qualityPrefs, setQualityPrefs] = useState<RdpQualityPrefs>(() => {
    const base = loadRdpQualityPrefs();
    const r = host.rdp;
    return {
      colorDepth: r?.colorDepth ?? base.colorDepth,
      scaleMode: r?.scaleMode ?? base.scaleMode,
      wallpaper: r?.wallpaper ?? base.wallpaper,
      fontSmoothing: r?.fontSmoothing ?? base.fontSmoothing,
      composition: r?.composition ?? base.composition,
      fullWindowDrag: r?.fullWindowDrag ?? base.fullWindowDrag,
      menuAnimations: r?.menuAnimations ?? base.menuAnimations,
      theming: r?.theming ?? base.theming,
      cursorShadow: r?.cursorShadow ?? base.cursorShadow,
    };
  });
  const touchModeEnv = isMobile || isTouchDevice();
  const [activeResPreset, setActiveResPreset] = useState<string>(() => {
    if (standalone && !touchModeEnv) {
      return host.rdp?.resolution || 'auto';
    }
    const key = touchModeEnv ? `issh.rdp_res_mobile.${host.id}` : `issh.rdp_res.${host.id}`;
    try {
      const saved = localStorage.getItem(key);
      if (saved) return saved;
    } catch {
      // ignore
    }
    // On mobile always default to 'auto' so phone screen ratio & orientation hot-resize work out of the box
    if (!touchModeEnv && host.rdp?.resolution) return host.rdp.resolution;
    return 'auto';
  });
  const [localDisplayCaps, setLocalDisplayCaps] = useState<LocalDisplayCapabilities | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);

  useEffect(() => {
    void getLocalDisplayCapabilities()
      .then(setLocalDisplayCaps)
      .catch(() => {});
  }, []);
  const [fitMode, setFitMode] = useState<'fit' | 'actual'>('fit');
  const [viewportDims, setViewportDims] = useState<{ width: number; height: number }>({ width: 0, height: 0 });
  const [draggingFiles, setDraggingFiles] = useState(false);
  const [transferToast, setTransferToast] = useState<RdpFileProgressPayload | null>(null);
  const [infoToast, setInfoToast] = useState<string | null>(null);
  const [rdpTransferModal, setRdpTransferModal] = useState<'upload' | 'download' | null>(null);
  const [rdpUploadDirInput, setRdpUploadDirInput] = useState<string>(() => {
    try {
      return localStorage.getItem(`issh.rdp.uploadDir.${host.id}`) ?? host.rdp?.uploadDir ?? '';
    } catch {
      return host.rdp?.uploadDir ?? '';
    }
  });
  const [rdpModalBusy, setRdpModalBusy] = useState(false);
  const [rdpModalError, setRdpModalError] = useState<string | null>(null);
  const [rdpModalDone, setRdpModalDone] = useState<string | null>(null);
  const [rdpModalProgress, setRdpModalProgress] = useState<TransferProgressItem[]>([]);
  const rdpDlTimeoutRef = useRef<number | null>(null);

  // Mobile / Touch state (Windows App + UU 远程 dual-mode, persisted)
  const [touchControlMode, setTouchControlMode] = useState<'trackpad' | 'direct'>(readRdpTouchMode);
  const [trackpadSensitivity, setTrackpadSensitivity] = useState<number>(() => {
    try {
      const v = Number(localStorage.getItem('issh.rdp_trackpad_sensitivity.v2'));
      if (Number.isFinite(v) && v >= 0.5 && v <= 3.0) return v;
    } catch {
      // ignore
    }
    return 1.0;
  });
  const trackpadSensitivityRef = useRef(trackpadSensitivity);
  trackpadSensitivityRef.current = trackpadSensitivity;
  const [sensitivityMenuOpen, setSensitivityMenuOpen] = useState(false);
  const [viewportSize, setViewportSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [virtualCursor, setVirtualCursor] = useState<{ x: number; y: number }>({ x: 640, y: 360 });
  const virtualCursorRef = useRef<{ x: number; y: number }>({ x: 640, y: 360 });
  const virtualCursorElRef = useRef<HTMLDivElement>(null);
  const [hwMouseHovering, setHwMouseHovering] = useState(false);
  const hwMouseHoveringRef = useRef(false);
  const fittedSizeRef = useRef<{ w: number; h: number } | null>(null);
  const lastTouchMouseSentRef = useRef<number>(0);
  const lastTouchRdpeiSentRef = useRef<number>(0);
  const rdpeiSupportedRef = useRef<boolean | null>(null);
  const edgePanRafRef = useRef<number | null>(null);
  const edgePanDirRef = useRef<{ vx: number; vy: number }>({ vx: 0, vy: 0 });
  const edgePanLastTsRef = useRef<number>(0);

  // Zero-React-rerender DOM update for mobile virtual cursor (60-120fps with 0% React overhead)
  const syncVirtualCursorDom = useCallback((x: number, y: number) => {
    virtualCursorRef.current = { x, y };
    const el = virtualCursorElRef.current;
    if (!el) return;
    const sz = desktopSizeRef.current;
    const fitted = fittedSizeRef.current;
    if (fitted && fitted.w > 0 && fitted.h > 0) {
      const px = (x / Math.max(1, sz.width)) * fitted.w;
      const py = (y / Math.max(1, sz.height)) * fitted.h;
      el.style.transform = `translate3d(${px}px, ${py}px, 0)`;
    } else {
      el.style.left = `${(x / Math.max(1, sz.width)) * 100}%`;
      el.style.top = `${(y / Math.max(1, sz.height)) * 100}%`;
    }
  }, []);

  const stopEdgePan = useCallback(() => {
    edgePanDirRef.current = { vx: 0, vy: 0 };
    if (edgePanRafRef.current !== null) {
      window.cancelAnimationFrame(edgePanRafRef.current);
      edgePanRafRef.current = null;
    }
  }, []);

  useEffect(() => () => stopEdgePan(), [stopEdgePan]);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const zoomRef = useRef(1);
  const panRef = useRef({ x: 0, y: 0 });
  const [mobileDockCollapsed, setMobileDockCollapsed] = useState(true);
  const [pillPos, setPillPos] = useState<{ x: number; y: number }>(() => ({
    x: typeof window !== 'undefined' ? Math.max(12, Math.round(window.innerWidth / 2 - 48)) : 120,
    y: 12,
  }));
  const dockRef = useRef<HTMLDivElement>(null);
  const lastDockToggleAtRef = useRef<number>(0);
  const pillDragRef = useRef<{
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    moved: boolean;
  } | null>(null);
  const [mobileKeyboardFocused, setMobileKeyboardFocused] = useState(false);
  const mobileKeyboardFocusedRef = useRef(false);
  mobileKeyboardFocusedRef.current = mobileKeyboardFocused;
  const [androidImeHeight, setAndroidImeHeight] = useState(0);
  const androidImeHeightRef = useRef(0);
  androidImeHeightRef.current = androidImeHeight;
  const lastFullMobileViewportRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 });
  const [stickyMods, setStickyMods] = useState<Record<MobileModifierId, boolean>>({
    win: false,
    shift: false,
    ctrl: false,
    alt: false,
    altgr: false,
  });
  const stickyModsRef = useRef(stickyMods);
  stickyModsRef.current = stickyMods;
  const [mobileKeysOpen, setMobileKeysOpen] = useState(false);
  const [rightClickRing, setRightClickRing] = useState<{ x: number; y: number } | null>(null);
  const [connectSeq, setConnectSeq] = useState(0);

  const updateTrackpadSensitivity = (val: number) => {
    const clamped = Math.max(0.5, Math.min(3.0, Math.round(val * 10) / 10));
    setTrackpadSensitivity(clamped);
    trackpadSensitivityRef.current = clamped;
    try {
      localStorage.setItem('issh.rdp_trackpad_sensitivity.v2', String(clamped));
    } catch {
      // ignore
    }
  };

  // Track Android native IME height (from MainActivity WindowInsets) + visualViewport fallback
  useEffect(() => {
    if (!touchModeEnv) return;
    const w = window as unknown as {
      __isshOnAndroidImeHeight?: (px: number) => void;
    };
    const onNativeIme = (px: number) => {
      const h = Math.max(0, Math.round(px));
      setAndroidImeHeight(h);
      if (h === 0 && !document.activeElement?.isSameNode(imeInputRef.current)) {
        setMobileKeyboardFocused(false);
      }
    };
    w.__isshOnAndroidImeHeight = onNativeIme;

    const vv = window.visualViewport;
    const onVvResize = () => {
      if (!vv) return;
      const diff = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
      if (diff > 80) {
        setAndroidImeHeight((prev) => (prev > 0 ? prev : diff));
      } else if (diff < 40 && !mobileKeyboardFocusedRef.current) {
        setAndroidImeHeight(0);
      }
    };
    vv?.addEventListener('resize', onVvResize);
    return () => {
      if (w.__isshOnAndroidImeHeight === onNativeIme) {
        delete w.__isshOnAndroidImeHeight;
      }
      vv?.removeEventListener('resize', onVvResize);
    };
  }, [touchModeEnv]);

  // Keep floating dock inside screen bounds when expanding/collapsing or rotating
  useEffect(() => {
    if (!touchModeEnv) return;
    const clampDock = () => {
      const el = dockRef.current;
      const dw = el ? el.offsetWidth : mobileDockCollapsed ? 96 : 300;
      const dh = el ? el.offsetHeight : 44;
      const maxX = Math.max(8, window.innerWidth - dw - 8);
      const maxY = Math.max(8, window.innerHeight - dh - 8);
      setPillPos((prev) => ({
        x: Math.max(8, Math.min(maxX, prev.x)),
        y: Math.max(8, Math.min(maxY, prev.y)),
      }));
    };
    const raf = window.requestAnimationFrame(clampDock);
    window.addEventListener('resize', clampDock);
    window.addEventListener('orientationchange', clampDock);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('resize', clampDock);
      window.removeEventListener('orientationchange', clampDock);
    };
  }, [touchModeEnv, mobileDockCollapsed]);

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

  const hostRef = useRef(host);
  hostRef.current = host;
  const onStatusChangeRef = useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;

  const updateStatus = useCallback((next: ConnectionStatus, err?: string) => {
    setStatus(next);
    setErrorMsg(err ?? null);
    onStatusChangeRef.current?.(next, err);
  }, []);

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

  // Standalone Desktop Window: auto-promote Maximize -> True OS Fullscreen (covers local taskbar)
  useEffect(() => {
    if (!standalone || touchModeEnv || !isTauriRuntime()) return;
    const win = getCurrentWindow();
    let unlisten: (() => void) | null = null;
    let checkTimer: number | null = null;
    void win
      .onResized(() => {
        if (checkTimer !== null) window.clearTimeout(checkTimer);
        checkTimer = window.setTimeout(async () => {
          checkTimer = null;
          if (exitingFsRef.current) return;
          try {
            const fs = await win.isFullscreen();
            if (fs) {
              setIsFullscreen(true);
              return;
            }
            const max = await win.isMaximized();
            if (max) {
              await win.setFullscreen(true);
              setIsFullscreen(true);
            } else {
              setIsFullscreen(false);
            }
          } catch {
            // ignore
          }
        }, 80);
      })
      .then((fn) => {
        unlisten = fn;
      });
    return () => {
      if (checkTimer !== null) window.clearTimeout(checkTimer);
      unlisten?.();
    };
  }, [standalone, touchModeEnv]);

  // Android system Back gesture/button exits fullscreen RDP cleanly
  useEffect(() => {
    if (!touchModeEnv || !active || !onCloseTab) return;
    return pushBackHandler(() => {
      onCloseTab();
      return true;
    });
  }, [touchModeEnv, active, onCloseTab]);

  // Mobile True Immersive Fullscreen (Android LAN routing is handled synchronously in Rust NDK)
  useEffect(() => {
    if (!touchModeEnv) return;
    const bridge = (window as unknown as {
      ISSHAndroidSystemUI?: {
        setFullscreen?: (enabled: boolean) => void;
      };
    }).ISSHAndroidSystemUI;
    if (active) {
      bridge?.setFullscreen?.(true);
      if (!document.fullscreenElement) {
        void document.documentElement.requestFullscreen?.().catch(() => {});
      }
    } else {
      bridge?.setFullscreen?.(false);
      if (document.fullscreenElement) {
        void document.exitFullscreen?.().catch(() => {});
      }
    }
    return () => {
      bridge?.setFullscreen?.(false);
      if (document.fullscreenElement) {
        void document.exitFullscreen?.().catch(() => {});
      }
    };
  }, [touchModeEnv, active]);

  const toggleShowFpsOverlay = () => {
    writeRdpShowFpsOverlay(!showFpsOverlay);
  };

  const toggleViewOnly = () => {
    setViewOnly((prev) => {
      const next = !prev;
      showToast(next ? '已开启观看模式（禁止误触输入）' : '已恢复远程控制');
      return next;
    });
  };

  // Connect RDP session (strictly keyed on primitive connection fields so parent re-renders never trigger reconnect loops)
  const rdpHostAddr = host.host;
  const rdpPort = host.port || 3389;
  const rdpBackupHost = host.backupHost;
  const rdpUsername = host.username || 'Administrator';
  const rdpPassword =
    host.auth.type === 'password'
      ? host.auth.password
      : host.auth.type === 'auto'
        ? host.auth.password ?? ''
        : '';
  const rdpDomain = host.rdp?.domain;
  const rdpResolution = activeResPreset;
  const rdpScaleFactor = resolveScaleFactor(qualityPrefs.scaleMode, host.rdp?.scaleFactor);
  const rdpAudioPlayback = host.rdp?.audioPlayback ?? 'local';
  const rdpClipboard = host.rdp?.clipboard ?? true;
  const rdpHideToolbar = host.rdp?.hideToolbar ?? false;
  const rdpEnableH264 = host.rdp?.enableH264 ?? true;
  const rdpTlsOnly = host.rdp?.tlsOnly ?? false;
  const rdpStandardSecurity = host.rdp?.standardSecurity ?? false;

  const updateQuality = (patch: Partial<RdpQualityPrefs>) => {
    setQualityPrefs((prev) => {
      const next = { ...prev, ...patch };
      saveRdpQualityPrefs(next);
      return next;
    });
  };

  useEffect(() => {
    if (standalone && !touchModeEnv) {
      setActiveResPreset(host.rdp?.resolution || 'auto');
      return;
    }
    const key = touchModeEnv ? `issh.rdp_res_mobile.${host.id}` : `issh.rdp_res.${host.id}`;
    try {
      const saved = localStorage.getItem(key);
      if (saved) {
        setActiveResPreset(saved);
        return;
      }
    } catch {
      // ignore
    }
    if (!touchModeEnv && host.rdp?.resolution) {
      setActiveResPreset(host.rdp.resolution);
      return;
    }
    setActiveResPreset('auto');
  }, [host.id, host.rdp?.resolution, standalone, touchModeEnv]);

  const handleHotSwitchResolution = (preset: string) => {
    setResMenuOpen(false);
    setCustomResOpen(false);
    const key = touchModeEnv ? `issh.rdp_res_mobile.${host.id}` : `issh.rdp_res.${host.id}`;
    try {
      localStorage.setItem(key, preset);
    } catch {
      // ignore
    }
    if (preset === activeResPreset) {
      if (preset === 'auto' && sessionIdRef.current && status === 'connected') {
        const rect = viewportRef.current?.getBoundingClientRect();
        if (rect && rect.width >= 160 && rect.height >= 160) {
          const { width: w, height: h } = parseResolution('auto', touchModeEnv, rect.width, rect.height);
          rdpResize(sessionIdRef.current, w, h, 100);
          showToast(`已适配当前屏幕 (${w} × ${h})`);
        }
      }
      return;
    }
    setActiveResPreset(preset);
    const label = preset === 'auto' ? '自动（跟随屏幕）' : preset.replace('x', ' × ');
    showToast(`正在切换分辨率至 ${label}...`);
  };

  useEffect(() => {
    let cancelled = false;
    const rect = viewportRef.current?.getBoundingClientRect() ?? containerRef.current?.getBoundingClientRect();
    const { width, height } = parseResolution(rdpResolution, touchModeEnv, rect?.width, rect?.height);

    desktopSizeRef.current = { width, height };
    updateStatus('connecting');

    if (rdpAudioPlayback === 'local') {
      audioPlayerRef.current?.dispose();
      audioPlayerRef.current = new RdpAudioPlayer();
    } else {
      audioPlayerRef.current?.dispose();
      audioPlayerRef.current = null;
    }

    const onBeforeUnload = () => {
      const sid = sessionIdRef.current;
      if (sid) {
        sessionIdRef.current = null;
        void rdpDisconnect(sid);
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);

    // Defer by one macrotask so React StrictMode's immediate unmount cancels the first
    // mount before any IPC rdp_connect is dispatched (prevents out-of-order preemption races).
    const startTimer = window.setTimeout(() => {
      if (cancelled) return;
      void (async () => {
        const ep = await resolveBestEndpoint(rdpHostAddr, rdpPort, rdpBackupHost);
        if (cancelled) return;
        setResolvedEndpoint(ep);
        return rdpConnect(
          {
            host: ep.host,
            port: ep.port,
            username: rdpUsername,
            password: rdpPassword,
            domain: rdpDomain,
            width,
            height,
            scaleFactor: touchModeEnv ? 100 : rdpScaleFactor,
            audioPlayback: rdpAudioPlayback,
            clipboard: rdpClipboard,
            downloadDir: downloadDirRef.current || undefined,
            active: activeRef.current,
            targetFps: 60,
            colorDepth: qualityPrefs.colorDepth,
            wallpaper: qualityPrefs.wallpaper,
            fontSmoothing: qualityPrefs.fontSmoothing,
            composition: qualityPrefs.composition,
            fullWindowDrag: qualityPrefs.fullWindowDrag,
            menuAnimations: qualityPrefs.menuAnimations,
            theming: qualityPrefs.theming,
            cursorShadow: qualityPrefs.cursorShadow,
            enableH264: rdpEnableH264,
            tlsOnly: rdpTlsOnly,
            standardSecurity: rdpStandardSecurity,
          },
          (frame) => {
            if (cancelled) return;
            const canvas = canvasRef.current;
            if (!canvas) return;
            let renderer = gpuRendererRef.current;
            if (!renderer) {
              const sz = desktopSizeRef.current;
              renderer = new RdpGpuRenderer(canvas, sz.width, sz.height, () => {
                fpsFrameCountRef.current += 1;
              });
              gpuRendererRef.current = renderer;
            }
            // Synchronously resize WebGL texture on hot MS-RDPEDISP resolution change (zero race!)
            if (
              frame.desktopWidth &&
              frame.desktopHeight &&
              (frame.desktopWidth !== desktopSizeRef.current.width ||
                frame.desktopHeight !== desktopSizeRef.current.height)
            ) {
              desktopSizeRef.current = { width: frame.desktopWidth, height: frame.desktopHeight };
              setDesktopSize({ width: frame.desktopWidth, height: frame.desktopHeight });
              renderer.resize(frame.desktopWidth, frame.desktopHeight);
            }
            renderer.uploadDirtyRect(frame.x, frame.y, frame.width, frame.height, frame.rgba);
          },
          (audioChunk) => {
            if (cancelled) return;
            audioPlayerRef.current?.feedBinaryChunk(audioChunk);
          }
        );
      })()
        .then((res) => {
          if (!res) return;
          if (cancelled) {
            void rdpDisconnect(res.sessionId);
            return;
          }
          sessionIdRef.current = res.sessionId;
          if (res.transport) setTransportProto(res.transport);
          desktopSizeRef.current = { width: res.width, height: res.height };
          setDesktopSize({ width: res.width, height: res.height });
          const canvas = canvasRef.current;
          if (canvas) {
            if (!gpuRendererRef.current) {
              gpuRendererRef.current = new RdpGpuRenderer(canvas, res.width, res.height, () => {
                fpsFrameCountRef.current += 1;
              });
            } else {
              gpuRendererRef.current.resize(res.width, res.height);
            }
          }
          const cx = Math.round(res.width / 2);
          const cy = Math.round(res.height / 2);
          rdpeiSupportedRef.current = null;
          syncVirtualCursorDom(cx, cy);
          setVirtualCursor({ x: cx, y: cy });
          rdpSetActive(res.sessionId, activeRef.current);
          rdpSetTargetFps(res.sessionId, 60);
          updateStatus('connected');
        })
        .catch((err) => {
          if (cancelled) return;
          const msg = err instanceof Error ? err.message : String(err);
          // Silently ignore preemption sentinel so a superseded handshake never flashes an error
          if (msg.includes('__PREEMPTED__')) return;
          updateStatus('error', msg);
        });
    }, 0);

    return () => {
      cancelled = true;
      window.clearTimeout(startTimer);
      window.removeEventListener('beforeunload', onBeforeUnload);
      if (mouseMoveRafRef.current !== null) {
        window.cancelAnimationFrame(mouseMoveRafRef.current);
        mouseMoveRafRef.current = null;
      }
      pendingMouseMoveRef.current = null;
      gpuRendererRef.current?.dispose();
      gpuRendererRef.current = null;
      audioPlayerRef.current?.dispose();
      audioPlayerRef.current = null;
      const sid = sessionIdRef.current;
      sessionIdRef.current = null;
      if (sid) {
        void rdpDisconnect(sid);
      }
    };
  }, [
    host.id,
    rdpHostAddr,
    rdpPort,
    rdpBackupHost,
    rdpUsername,
    rdpPassword,
    rdpDomain,
    rdpResolution,
    rdpScaleFactor,
    rdpAudioPlayback,
    rdpClipboard,
    qualityPrefs.colorDepth,
    qualityPrefs.scaleMode,
    qualityPrefs.wallpaper,
    qualityPrefs.fontSmoothing,
    qualityPrefs.composition,
    qualityPrefs.fullWindowDrag,
    qualityPrefs.menuAnimations,
    qualityPrefs.theming,
    qualityPrefs.cursorShadow,
    rdpEnableH264,
    rdpTlsOnly,
    rdpStandardSecurity,
    touchModeEnv,
    connectSeq,
    updateStatus,
  ]);

  // Hot window/screen-follow resolution via MS-RDPEDISP (DisplayControl DVC) without reconnecting!
  // Handles desktop window resize AND mobile portrait/landscape rotation smoothly.
  const lastOrientationRef = useRef<'portrait' | 'landscape' | null>(null);
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    let timer: number | null = null;

    const triggerSync = (delayMs: number) => {
      const rect = vp.getBoundingClientRect();
      if (rect.width < 160 || rect.height < 160) return;
      const rw = Math.round(rect.width);
      const rh = Math.round(rect.height);

      // Mobile soft keyboard opens as an overlay and must NEVER shrink/recalculate remote RDP resolution!
      if (touchModeEnv) {
        const prevFull = lastFullMobileViewportRef.current;
        const imeOpen = mobileKeyboardFocusedRef.current || androidImeHeightRef.current > 0;
        const looksLikeKeyboardShrink =
          prevFull.w > 0 && Math.abs(rw - prevFull.w) < 8 && rh < prevFull.h * 0.85;
        if (imeOpen || looksLikeKeyboardShrink) {
          return;
        }
        lastFullMobileViewportRef.current = { w: rw, h: rh };
      }

      setViewportDims({ width: rw, height: rh });
      setViewportSize((prev) =>
        Math.abs(prev.w - rect.width) < 1 && Math.abs(prev.h - rect.height) < 1
          ? prev
          : { w: rect.width, h: rect.height }
      );

      const orient: 'portrait' | 'landscape' = rw >= rh ? 'landscape' : 'portrait';
      if (lastOrientationRef.current && lastOrientationRef.current !== orient) {
        // Orientation flipped: reset pinch zoom & pan so the full rotated desktop is centered
        zoomRef.current = 1;
        panRef.current = { x: 0, y: 0 };
        setZoom(1);
        setPan({ x: 0, y: 0 });
      }
      lastOrientationRef.current = orient;

      const isAutoRes = activeResPreset === 'auto' || activeResPreset === 'window';
      if (!isAutoRes || status !== 'connected' || !sessionIdRef.current) return;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        const sid = sessionIdRef.current;
        if (!sid) return;
        if (touchModeEnv && (mobileKeyboardFocusedRef.current || androidImeHeightRef.current > 0)) {
          return;
        }
        const latest = vp.getBoundingClientRect();
        if (latest.width < 160 || latest.height < 160) return;
        const { width: w, height: h } = parseResolution('auto', touchModeEnv, latest.width, latest.height);
        const cur = desktopSizeRef.current;
        if (Math.abs(w - cur.width) >= 4 || Math.abs(h - cur.height) >= 4) {
          rdpResize(sid, w, h, touchModeEnv ? 100 : rdpScaleFactor);
        }
      }, delayMs);
    };

    // Reconcile immediately once connected (in case layout settled or phone rotated during handshake)
    if (status === 'connected') {
      triggerSync(180);
    }

    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => triggerSync(touchModeEnv ? 260 : 220))
        : null;
    ro?.observe(vp);

    const onWinResize = () => triggerSync(touchModeEnv ? 300 : 220);
    window.addEventListener('resize', onWinResize);
    window.addEventListener('orientationchange', onWinResize);

    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', onWinResize);
      window.removeEventListener('orientationchange', onWinResize);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [activeResPreset, status, touchModeEnv, qualityPrefs.scaleMode, rdpScaleFactor]);

  // Listen for server-confirmed hot display resize (ResetGraphics)
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    void listenRdpResize((payload) => {
      if (payload.sessionId !== sessionIdRef.current) return;
      desktopSizeRef.current = { width: payload.width, height: payload.height };
      setDesktopSize({ width: payload.width, height: payload.height });
      gpuRendererRef.current?.resize(payload.width, payload.height);
      const clampedX = Math.max(0, Math.min(payload.width - 1, virtualCursorRef.current.x));
      const clampedY = Math.max(0, Math.min(payload.height - 1, virtualCursorRef.current.y));
      virtualCursorRef.current = { x: clampedX, y: clampedY };
      setVirtualCursor({ x: clampedX, y: clampedY });
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, []);

  // Pause IPC frame streaming when this RDP tab is in the background; resume with instant full refresh
  useEffect(() => {
    if (sessionIdRef.current) {
      rdpSetActive(sessionIdRef.current, active);
    }
  }, [active]);

  // Auto-focus RDP keyboard target on connect and whenever the window regains focus
  // (containerRef is a <div tabIndex={0}>, so focusing it enables hardware keyboards on
  // Android tablets/phones without popping up the on-screen soft keyboard!)
  useEffect(() => {
    if (!active || status !== 'connected') return;
    const focusCanvas = () => {
      const ae = document.activeElement as HTMLElement | null;
      if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT')) return;
      containerRef.current?.focus({ preventScroll: true });
    };
    focusCanvas();
    window.addEventListener('focus', focusCanvas);
    return () => window.removeEventListener('focus', focusCanvas);
  }, [active, status]);

  // Android Native Hardware Mouse Cursor Hiding:
  // When a Bluetooth/USB mouse hovers inside the RDP canvas on Android phone/tablet,
  // hide Android's local system pointer (PointerIcon.TYPE_NULL) so ONLY the remote Windows
  // cursor style is shown. Restore Android's pointer as soon as the mouse leaves or RDP deactivates.
  useEffect(() => {
    if (!touchModeEnv) return;
    const bridge = (window as unknown as {
      ISSHAndroidSystemUI?: {
        setHidePointerCursor?: (hidden: boolean) => void;
      };
    }).ISSHAndroidSystemUI;
    const shouldHide = active && status === 'connected' && hwMouseHovering;
    bridge?.setHidePointerCursor?.(shouldHide);
    return () => {
      bridge?.setHidePointerCursor?.(false);
    };
  }, [touchModeEnv, active, status, hwMouseHovering]);

  // Reset hardware mouse hover state when RDP tab is inactive or disconnected
  useEffect(() => {
    if (!active || status !== 'connected') {
      hwMouseHoveringRef.current = false;
      setHwMouseHovering(false);
    }
  }, [active, status]);

  // Android Native Hardware Keyboard Shortcut Capture:
  // Intercepts physical keyboard shortcuts (Alt+Tab, Win, Esc, F1-F12, Ctrl+...) in MainActivity.dispatchKeyEvent
  // before Android OS / WebView consumes them locally, and forwards raw PS/2 Set 1 scancodes to Windows RDP.
  useEffect(() => {
    if (!touchModeEnv || !active || status !== 'connected') return;
    const w = window as unknown as {
      ISSHAndroidSystemUI?: {
        setRdpHardwareCapture?: (enabled: boolean) => void;
      };
      __isshOnAndroidRdpKey?: (
        scancode: number,
        extended: boolean,
        pressed: boolean,
        ctrl: boolean,
        alt: boolean,
        meta: boolean
      ) => void;
    };
    const onNativeKey = (
      scancode: number,
      extended: boolean,
      pressed: boolean,
      ctrl: boolean,
      _alt: boolean,
      meta: boolean
    ) => {
      if (viewOnlyRef.current || !sessionIdRef.current) return;
      const ae = document.activeElement as HTMLElement | null;
      if (
        ae &&
        ae !== imeInputRef.current &&
        (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT')
      ) {
        return;
      }
      // Sync Android clipboard text before Ctrl+V (scancode 0x2f) without breaking held Ctrl state
      if (pressed && (ctrl || meta) && scancode === 0x2f && (hostRef.current.rdp?.clipboard ?? true)) {
        const androidClip = (window as unknown as {
          ISSHAndroidSystemUI?: { getClipboardText?: () => string };
        }).ISSHAndroidSystemUI?.getClipboardText?.();
        if (androidClip && androidClip !== lastSyncedClipRef.current) {
          lastSyncedClipRef.current = androidClip;
          rdpSetClipboardText(sessionIdRef.current, androidClip);
          const sid = sessionIdRef.current;
          window.setTimeout(() => {
            if (sessionIdRef.current === sid) {
              rdpSendKey(sid, scancode, extended, pressed);
            }
          }, 40);
          return;
        }
      }
      rdpSendKey(sessionIdRef.current, scancode, extended, pressed);
    };
    const syncCaptureForFocus = () => {
      const ae = document.activeElement as HTMLElement | null;
      const inLocalField =
        !!ae &&
        ae !== imeInputRef.current &&
        (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT');
      w.ISSHAndroidSystemUI?.setRdpHardwareCapture?.(!inLocalField);
    };
    w.__isshOnAndroidRdpKey = onNativeKey;
    syncCaptureForFocus();
    document.addEventListener('focusin', syncCaptureForFocus, true);
    document.addEventListener('focusout', syncCaptureForFocus, true);
    return () => {
      document.removeEventListener('focusin', syncCaptureForFocus, true);
      document.removeEventListener('focusout', syncCaptureForFocus, true);
      w.ISSHAndroidSystemUI?.setRdpHardwareCapture?.(false);
      if (w.__isshOnAndroidRdpKey === onNativeKey) {
        delete w.__isshOnAndroidRdpKey;
      }
    };
  }, [touchModeEnv, active, status]);

  // Auto-sync local clipboard (Windows CF_HDROP files + text) whenever the window regains focus
  const lastSyncedClipRef = useRef<string>('');
  useEffect(() => {
    if (!active || status !== 'connected' || !(host.rdp?.clipboard ?? true)) return;
    const syncClipboard = () => {
      const sid = sessionIdRef.current;
      if (!sid) return;
      if (isTauriRuntime()) {
        rdpSyncLocalClipboard(sid, false);
        return;
      }
      void navigator.clipboard
        ?.readText()
        .then((txt) => {
          if (txt && txt !== lastSyncedClipRef.current && sessionIdRef.current === sid) {
            lastSyncedClipRef.current = txt;
            rdpSetClipboardText(sid, txt);
          }
        })
        .catch(() => {});
    };
    syncClipboard();
    window.addEventListener('focus', syncClipboard);
    return () => window.removeEventListener('focus', syncClipboard);
  }, [active, status, host.rdp?.clipboard]);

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

    void listenRdpTransport((tr) => {
      if (!activeListener || tr.sessionId !== sessionIdRef.current) return;
      if (tr.protocol) setTransportProto(tr.protocol);
    }).then((u) => unsubs.push(u));

    void listenRdpCursor((cur) => {
      if (!activeListener || cur.sessionId !== sessionIdRef.current) return;
      if (cur.kind === 'hidden') {
        setRemoteCursorCss('none');
        setRemoteCursorImg({ kind: 'hidden' });
      } else if (cur.kind === 'custom' && cur.rgbaB64 && cur.width > 0 && cur.height > 0) {
        try {
          const bin = atob(cur.rgbaB64);
          const bytes = new Uint8ClampedArray(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          if (bytes.length >= cur.width * cur.height * 4) {
            const c = document.createElement('canvas');
            c.width = cur.width;
            c.height = cur.height;
            const ctx = c.getContext('2d');
            if (ctx) {
              const imgData = new ImageData(
                bytes.subarray(0, cur.width * cur.height * 4),
                cur.width,
                cur.height
              );
              ctx.putImageData(imgData, 0, 0);
              const url = c.toDataURL('image/png');
              const hx = Math.max(0, Math.min(cur.width - 1, cur.hotX));
              const hy = Math.max(0, Math.min(cur.height - 1, cur.hotY));
              setRemoteCursorCss(`url(${url}) ${hx} ${hy}, default`);
              setRemoteCursorImg({
                kind: 'custom',
                url,
                width: cur.width,
                height: cur.height,
                hotX: hx,
                hotY: hy,
              });
            }
          }
        } catch {
          setRemoteCursorCss('default');
          setRemoteCursorImg({ kind: 'default' });
        }
      } else {
        setRemoteCursorCss('default');
        setRemoteCursorImg({ kind: 'default' });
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
      if (rdpDlTimeoutRef.current !== null) {
        window.clearTimeout(rdpDlTimeoutRef.current);
        rdpDlTimeoutRef.current = null;
      }
      const pct =
        prog.total > 0
          ? Math.min(100, Math.round((prog.transferred / prog.total) * 100))
          : prog.done
            ? 100
            : 25;
      if (touchModeEnv) {
        const bridge = (window as unknown as {
          ISSHAndroidSystemUI?: {
            notifyTransferProgress?: (title: string, text: string, progress: number, done: boolean) => void;
          };
        }).ISSHAndroidSystemUI;
        bridge?.notifyTransferProgress?.(
          'ISSH 文件传输',
          prog.done ? '传输完成' : `正在传输 (${pct}%)`,
          pct,
          prog.done
        );
      }
      setRdpModalProgress((prev) => {
        const idx = prev.findIndex((p) => p.name === prog.fileName);
        const entry: TransferProgressItem = {
          name: prog.fileName,
          pct: prog.done ? 100 : pct,
          status: prog.done ? 'done' : 'active',
        };
        if (idx >= 0) {
          const copy = [...prev];
          copy[idx] = entry;
          return copy;
        }
        return [...prev, entry];
      });
      if (prog.done) {
        window.setTimeout(() => {
          setTransferToast((cur) => (cur?.fileName === prog.fileName && cur.done ? null : cur));
        }, 2500);
      }
    }).then((u) => unsubs.push(u));

    void listenRdpDownloadDone((ev) => {
      if (!activeListener || ev.sessionId !== sessionIdRef.current) return;
      if (rdpDlTimeoutRef.current !== null) {
        window.clearTimeout(rdpDlTimeoutRef.current);
        rdpDlTimeoutRef.current = null;
      }
      setRdpModalBusy(false);
      setRdpModalDone(`下载完成！已保存 ${ev.files.length} 个文件至：${ev.downloadDir}`);
      if (touchModeEnv) {
        const bridge = (window as unknown as {
          ISSHAndroidSystemUI?: {
            notifyTransferProgress?: (title: string, text: string, progress: number, done: boolean) => void;
          };
        }).ISSHAndroidSystemUI;
        bridge?.notifyTransferProgress?.(
          'ISSH 下载完成',
          `已保存 ${ev.files.length} 个文件至 ${ev.downloadDir}`,
          100,
          true
        );
      }
      if (ev.triggeredByButton) {
        showToast(`已下载 ${ev.files.length} 个文件`);
      } else {
        showToast(`已复制 ${ev.files.length} 个远程文件`);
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
            await rdpUploadFiles(sessionIdRef.current, items, true, uploadDirRef.current);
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

  // PC Mouse handlers (leading-edge 8ms throttle = 0ms initial latency, up to 125Hz responsive tracking)
  const lastMouseMoveSentRef = useRef<number>(0);
  const flushPendingMouseMove = () => {
    mouseMoveRafRef.current = null;
    const pt = pendingMouseMoveRef.current;
    pendingMouseMoveRef.current = null;
    if (pt && sessionIdRef.current && status === 'connected') {
      lastMouseMoveSentRef.current = performance.now();
      rdpSendMouse(sessionIdRef.current, 'move', pt.x, pt.y);
    }
  };

  const setHwMouseActive = (next: boolean, initPt?: { x: number; y: number }) => {
    if (hwMouseHoveringRef.current !== next) {
      hwMouseHoveringRef.current = next;
      if (touchModeEnv) {
        const bridge = (window as unknown as {
          ISSHAndroidSystemUI?: { setHidePointerCursor?: (hidden: boolean) => void };
        }).ISSHAndroidSystemUI;
        bridge?.setHidePointerCursor?.(next && active && status === 'connected');
      }
      if (next && initPt) {
        virtualCursorRef.current = initPt;
        setVirtualCursor(initPt);
      }
      setHwMouseHovering(next);
    }
  };

  const handlePointerEnter = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.pointerType === 'touch') return;
    if (viewOnlyRef.current || !sessionIdRef.current || status !== 'connected') return;
    if (touchModeEnv) {
      const pt = clientToDesktop(e.clientX, e.clientY);
      setHwMouseActive(true, pt);
      syncVirtualCursorDom(pt.x, pt.y);
      rdpSendMouse(sessionIdRef.current, 'move', pt.x, pt.y);
    }
  };

  const handlePointerLeave = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'touch') return;
    if (touchModeEnv && e.buttons === 0) {
      setHwMouseActive(false);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.pointerType === 'touch') return;
    if (viewOnlyRef.current || !sessionIdRef.current || status !== 'connected') return;
    const pt = clientToDesktop(e.clientX, e.clientY);
    if (touchModeEnv) {
      setHwMouseActive(true, pt);
      syncVirtualCursorDom(pt.x, pt.y);
    }
    const now = performance.now();
    if (now - lastMouseMoveSentRef.current >= 8) {
      lastMouseMoveSentRef.current = now;
      pendingMouseMoveRef.current = null;
      if (mouseMoveRafRef.current !== null) {
        window.cancelAnimationFrame(mouseMoveRafRef.current);
        mouseMoveRafRef.current = null;
      }
      rdpSendMouse(sessionIdRef.current, 'move', pt.x, pt.y);
    } else {
      pendingMouseMoveRef.current = pt;
      if (mouseMoveRafRef.current === null) {
        mouseMoveRafRef.current = window.requestAnimationFrame(flushPendingMouseMove);
      }
    }
  };

  const domButtonToRdp = (btn: number): 'left' | 'middle' | 'right' | 'back' | 'forward' => {
    if (btn === 2) return 'right';
    if (btn === 1) return 'middle';
    if (btn === 3) return 'back';
    if (btn === 4) return 'forward';
    return 'left';
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.pointerType === 'touch') return;
    if (viewOnlyRef.current || !sessionIdRef.current || status !== 'connected') return;
    e.preventDefault();
    containerRef.current?.focus({ preventScroll: true });
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore if capture not supported
    }
    if (mouseMoveRafRef.current !== null) {
      window.cancelAnimationFrame(mouseMoveRafRef.current);
      mouseMoveRafRef.current = null;
    }
    pendingMouseMoveRef.current = null;
    const { x, y } = clientToDesktop(e.clientX, e.clientY);
    if (touchModeEnv) {
      setHwMouseActive(true, { x, y });
      syncVirtualCursorDom(x, y);
    }
    rdpSendMouse(sessionIdRef.current, 'down', x, y, domButtonToRdp(e.button));
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.pointerType === 'touch') return;
    if (viewOnlyRef.current || !sessionIdRef.current || status !== 'connected') return;
    e.preventDefault();
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
    if (mouseMoveRafRef.current !== null) {
      window.cancelAnimationFrame(mouseMoveRafRef.current);
      mouseMoveRafRef.current = null;
    }
    pendingMouseMoveRef.current = null;
    const { x, y } = clientToDesktop(e.clientX, e.clientY);
    if (touchModeEnv) {
      syncVirtualCursorDom(x, y);
    }
    rdpSendMouse(sessionIdRef.current, 'up', x, y, domButtonToRdp(e.button));
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    if (viewOnlyRef.current || !sessionIdRef.current || status !== 'connected') return;
    e.preventDefault();
    const { x, y } = clientToDesktop(e.clientX, e.clientY);
    if (touchModeEnv) {
      setHwMouseActive(true);
      syncVirtualCursorDom(x, y);
    }
    const delta = e.deltaY < 0 ? 120 : -120;
    rdpSendMouse(sessionIdRef.current, 'wheel', x, y, undefined, delta);
  };

  // PC & Hardware Keyboard handlers (Scancode + Clipboard Ctrl+V sync)
  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!active || viewOnlyRef.current || !sessionIdRef.current || status !== 'connected') return;
    const targetTag = (e.target as HTMLElement)?.tagName;
    if (targetTag === 'INPUT' || targetTag === 'TEXTAREA' || targetTag === 'SELECT') return;

    // F11 toggles true OS fullscreen on standalone desktop RDP window
    if (standalone && !touchModeEnv && e.code === 'F11') {
      e.preventDefault();
      const win = getCurrentWindow();
      if (isFullscreen) {
        exitingFsRef.current = true;
        setIsFullscreen(false);
        setConnInfoOpen(false);
        void win
          .setFullscreen(false)
          .then(() => win.unmaximize())
          .finally(() => {
            window.setTimeout(() => {
              exitingFsRef.current = false;
            }, 400);
          });
      } else {
        void win.setFullscreen(true).then(() => setIsFullscreen(true));
      }
      return;
    }

    // Sync local OS clipboard (files CF_HDROP + text) right before Ctrl+V so pasting into Windows is atomic
    if ((e.ctrlKey || e.metaKey) && (e.code === 'KeyV' || e.key.toLowerCase() === 'v') && (host.rdp?.clipboard ?? true)) {
      if (touchModeEnv) {
        const androidClip = (window as unknown as {
          ISSHAndroidSystemUI?: { getClipboardText?: () => string };
        }).ISSHAndroidSystemUI?.getClipboardText?.();
        if (androidClip && androidClip !== lastSyncedClipRef.current) {
          lastSyncedClipRef.current = androidClip;
          rdpSetClipboardText(sessionIdRef.current, androidClip);
        }
      } else if (isTauriRuntime()) {
        e.preventDefault();
        e.stopPropagation();
        rdpSyncLocalClipboard(sessionIdRef.current, true);
        return;
      } else {
        void navigator.clipboard
          ?.readText()
          .then((txt) => {
            if (txt && sessionIdRef.current) {
              rdpSetClipboardText(sessionIdRef.current, txt);
            }
          })
          .catch(() => {});
      }
    }

    if ((e.nativeEvent.isComposing || e.keyCode === 229) && !e.ctrlKey && !e.altKey && !e.metaKey) {
      return;
    }

    const mapped = keyboardEventToRdpScancode(e.code, e.key, e.location);
    if (mapped) {
      e.preventDefault();
      e.stopPropagation();
      rdpSendKey(sessionIdRef.current, mapped.scancode, mapped.extended, true);
    }
  };

  const handleKeyUp = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!active || !sessionIdRef.current || status !== 'connected') return;
    const targetTag = (e.target as HTMLElement)?.tagName;
    if (targetTag === 'INPUT' || targetTag === 'TEXTAREA' || targetTag === 'SELECT') return;
    if ((e.nativeEvent.isComposing || e.keyCode === 229) && !e.ctrlKey && !e.altKey && !e.metaKey) {
      return;
    }
    const mapped = keyboardEventToRdpScancode(e.code, e.key, e.location);
    if (mapped) {
      e.preventDefault();
      e.stopPropagation();
      rdpSendKey(sessionIdRef.current, mapped.scancode, mapped.extended, false);
    }
  };

  // ============================================================================
  // Mobile / Tablet Touch Engine (Windows Precision Touchpad + Native Direct Touch)
  // - Trackpad: 1:1 cursor tracking, 200ms deferred tap so double-tap+drag drags cleanly,
  //   two-finger swipe = smooth scroll wheel, two-finger tap = right click
  // - Direct Touch (Windows Native):
  //   * Single tap = instant left click
  //   * Drag at ANY time (even after long-press!) = smooth left-button drag
  //   * Long-press + lift (without dragging) = right click
  //   * Bottom-edge swipe up = Win Start Menu; Right-edge swipe left = Win+N Notifications
  //   * 3-finger swipe up = Win+Tab (Task View); 3-finger swipe down = Win+D (Desktop)
  // ============================================================================
  const touchStateRef = useRef<{
    count: number;
    startX: number;
    startY: number;
    startDesktopPos: { x: number; y: number };
    lastX: number;
    lastY: number;
    startTime: number;
    moved: boolean;
    draggingLeft: boolean;
    secondTapActive: boolean;
    longPressReady: boolean;
    edgeGesture: 'none' | 'bottom' | 'right';
    edgeTriggered: boolean;
    threeFingerStartY: number;
    threeFingerTriggered: boolean;
    pendingTapTimer: number | null;
    pendingTapPos: { x: number; y: number } | null;
    longPressTimer: number | null;
    twoFingerMidY: number;
    twoFingerMoved: boolean;
    wheelAccum: number;
  }>({
    count: 0,
    startX: 0,
    startY: 0,
    startDesktopPos: { x: 0, y: 0 },
    lastX: 0,
    lastY: 0,
    startTime: 0,
    moved: false,
    draggingLeft: false,
    secondTapActive: false,
    longPressReady: false,
    edgeGesture: 'none',
    edgeTriggered: false,
    threeFingerStartY: 0,
    threeFingerTriggered: false,
    pendingTapTimer: null,
    pendingTapPos: null,
    longPressTimer: null,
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

  const clearPendingTap = () => {
    if (touchStateRef.current.pendingTapTimer !== null) {
      window.clearTimeout(touchStateRef.current.pendingTapTimer);
      touchStateRef.current.pendingTapTimer = null;
      touchStateRef.current.pendingTapPos = null;
    }
  };

  const startEdgePan = (vx: number, vy: number) => {
    edgePanDirRef.current = { vx, vy };
    if (edgePanRafRef.current !== null) return;
    edgePanLastTsRef.current = performance.now();
    const tick = (now: number) => {
      const dir = edgePanDirRef.current;
      const sid = sessionIdRef.current;
      if ((dir.vx === 0 && dir.vy === 0) || !sid || viewOnlyRef.current) {
        edgePanRafRef.current = null;
        return;
      }
      const dt = Math.min(0.05, Math.max(0.001, (now - edgePanLastTsRef.current) / 1000));
      edgePanLastTsRef.current = now;
      const len = Math.hypot(dir.vx, dir.vy) || 1;
      const sz = desktopSizeRef.current;
      // Steady ~620 desktop-px/sec glide toward the held screen edge (Windows App style)
      const speedPx = Math.max(520, Math.min(820, Math.max(sz.width, sz.height) * 0.32));
      const cur = virtualCursorRef.current;
      const nx = Math.max(0, Math.min(sz.width - 1, Math.round(cur.x + (dir.vx / len) * speedPx * dt)));
      const ny = Math.max(0, Math.min(sz.height - 1, Math.round(cur.y + (dir.vy / len) * speedPx * dt)));
      if (nx !== cur.x || ny !== cur.y) {
        syncVirtualCursorDom(nx, ny);
        if (now - lastTouchMouseSentRef.current >= 8) {
          lastTouchMouseSentRef.current = now;
          rdpSendMouse(sid, 'move', nx, ny);
        }
      }
      edgePanRafRef.current = window.requestAnimationFrame(tick);
    };
    edgePanRafRef.current = window.requestAnimationFrame(tick);
  };

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (hwMouseHoveringRef.current) {
      setHwMouseActive(false);
    }
    if (!sessionIdRef.current || status !== 'connected') return;
    const sid = sessionIdRef.current;

    // Direct Touch mode: use native Windows RDPEI multi-touch (Surface Pro behavior:
    // scrolling pages never selects text, native pinch-zoom, native long-press & drag!)
    if (touchControlMode === 'direct' && !viewOnlyRef.current && rdpeiSupportedRef.current !== false) {
      const changed = Array.from(e.changedTouches);
      if (rdpeiSupportedRef.current === true) {
        for (const t of changed) {
          const pos = clientToDesktop(t.clientX, t.clientY);
          void rdpSendTouch(sid, 'begin', t.identifier, pos.x, pos.y, true);
        }
        return;
      }
      // First touch on this session: probe RDPEI support via invoke (fast ~1ms)
      const first = changed[0];
      if (first) {
        const pos = clientToDesktop(first.clientX, first.clientY);
        void rdpSendTouch(sid, 'begin', first.identifier, pos.x, pos.y, false).then((ok) => {
          rdpeiSupportedRef.current = ok;
          if (ok) {
            for (let i = 1; i < changed.length; i++) {
              const t = changed[i];
              const p = clientToDesktop(t.clientX, t.clientY);
              void rdpSendTouch(sid, 'begin', t.identifier, p.x, p.y, true);
            }
          }
        });
        return;
      }
    }

    const st = touchStateRef.current;
    clearLongPress();
    stopEdgePan();

    if (e.touches.length === 3) {
      clearPendingTap();
      if (st.draggingLeft) {
        const vc = virtualCursorRef.current;
        rdpSendMouse(sessionIdRef.current, 'up', vc.x, vc.y, 'left');
        st.draggingLeft = false;
        st.secondTapActive = false;
      }
      st.count = 3;
      st.threeFingerStartY = (e.touches[0].clientY + e.touches[1].clientY + e.touches[2].clientY) / 3;
      st.threeFingerTriggered = false;
      return;
    }

    if (e.touches.length === 2) {
      clearPendingTap();
      if (st.draggingLeft) {
        const vc = virtualCursorRef.current;
        rdpSendMouse(sessionIdRef.current, 'up', vc.x, vc.y, 'left');
        st.draggingLeft = false;
        st.secondTapActive = false;
      }
      const t0 = e.touches[0];
      const t1 = e.touches[1];
      st.count = 2;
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
      st.secondTapActive = false;
      st.longPressReady = false;
      st.edgeGesture = 'none';
      st.edgeTriggered = false;

      if (touchControlMode === 'trackpad') {
        if (st.pendingTapTimer !== null) {
          clearPendingTap();
          st.secondTapActive = true;
          st.draggingLeft = true;
          const vc = virtualCursorRef.current;
          rdpSendMouse(sessionIdRef.current, 'down', vc.x, vc.y, 'left');
        }
      } else {
        // Direct touch mode (Windows Native Touch):
        // Detect edge swipes (bottom -> Start Menu, right -> Notifications)
        const rect = canvasRef.current?.getBoundingClientRect();
        if (rect && rect.height > 0 && rect.width > 0) {
          if (t.clientY >= rect.bottom - Math.max(28, rect.height * 0.08)) {
            st.edgeGesture = 'bottom';
          } else if (t.clientX >= rect.right - Math.max(24, rect.width * 0.06)) {
            st.edgeGesture = 'right';
          }
        }
        const pos = clientToDesktop(t.clientX, t.clientY);
        st.startDesktopPos = pos;
        virtualCursorRef.current = pos;
        setVirtualCursor(pos);
        rdpSendMouse(sessionIdRef.current, 'move', pos.x, pos.y);

        // Long-press shows visual ring & arms right-click on release ONLY if user doesn't drag.
        // Moving the finger at ANY time (before OR after the ring) cancels right-click and drags cleanly!
        st.longPressTimer = window.setTimeout(() => {
          if (!st.moved && !st.draggingLeft && !st.edgeTriggered && sessionIdRef.current) {
            st.longPressReady = true;
            setRightClickRing({ x: t.clientX, y: t.clientY });
            window.setTimeout(() => setRightClickRing(null), 450);
          }
        }, 480);
      }
    }
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!sessionIdRef.current || status !== 'connected') return;
    const sid = sessionIdRef.current;

    // Direct Touch native RDPEI multi-touch updates (8ms throttled -> zero main-thread/IPC flood)
    if (touchControlMode === 'direct' && !viewOnlyRef.current && rdpeiSupportedRef.current !== false) {
      const now = performance.now();
      if (now - lastTouchRdpeiSentRef.current >= 8) {
        lastTouchRdpeiSentRef.current = now;
        for (const t of Array.from(e.changedTouches)) {
          const pos = clientToDesktop(t.clientX, t.clientY);
          void rdpSendTouch(sid, 'update', t.identifier, pos.x, pos.y, true);
        }
      }
      return;
    }

    const st = touchStateRef.current;

    if (e.touches.length === 3 && st.count === 3) {
      if (st.threeFingerTriggered) return;
      const midY = (e.touches[0].clientY + e.touches[1].clientY + e.touches[2].clientY) / 3;
      const dy = midY - st.threeFingerStartY;
      if (dy < -42) {
        st.threeFingerTriggered = true;
        // 3-finger swipe up -> Win+Tab (Windows Task View)
        rdpSendKey(sessionIdRef.current, 0x5b, true, true);
        rdpSendKey(sessionIdRef.current, 0x0f, false, true);
        rdpSendKey(sessionIdRef.current, 0x0f, false, false);
        rdpSendKey(sessionIdRef.current, 0x5b, true, false);
      } else if (dy > 42) {
        st.threeFingerTriggered = true;
        // 3-finger swipe down -> Win+D (Show Desktop)
        rdpSendCombo(sessionIdRef.current, 'win_d');
      }
      return;
    }

    if (e.touches.length === 2) {
      const t0 = e.touches[0];
      const t1 = e.touches[1];
      const midY = (t0.clientY + t1.clientY) / 2;
      const dMidY = midY - st.twoFingerMidY;
      st.twoFingerMidY = midY;

      if (Math.abs(dMidY) > 1.5) {
        st.twoFingerMoved = true;
        st.wheelAccum += dMidY;
        if (Math.abs(st.wheelAccum) >= 12) {
          const vc = virtualCursorRef.current;
          const steps = Math.trunc(st.wheelAccum / 12);
          st.wheelAccum -= steps * 12;
          const delta = steps * 60;
          rdpSendMouse(sessionIdRef.current, 'wheel', vc.x, vc.y, undefined, delta);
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

      const totalDist = Math.hypot(t.clientX - st.startX, t.clientY - st.startY);
      if (totalDist > 7) {
        st.moved = true;
        st.longPressReady = false;
        clearLongPress();
      }

      if (touchControlMode === 'trackpad') {
        const rect = canvasRef.current?.getBoundingClientRect();
        const scaleX = rect && rect.width > 0 ? desktopSize.width / rect.width : 1.5;
        const scaleY = rect && rect.height > 0 ? desktopSize.height / rect.height : 1.5;
        const speed = Math.hypot(dx, dy);
        // 1:1 physical finger-to-cursor tracking (gentle boost only on very fast flicks)
        const velBoost = speed > 28 ? 1.15 : 1.0;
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
        // Direct DOM update (0 React re-renders!) + 8ms throttled RDP mouse move
        syncVirtualCursorDom(nx, ny);
        const now = performance.now();
        if (now - lastTouchMouseSentRef.current >= 8) {
          lastTouchMouseSentRef.current = now;
          rdpSendMouse(sessionIdRef.current, 'move', nx, ny);
        }

        // Edge Auto-Pan (Windows App style): holding finger near screen edges glides cursor steadily!
        const EDGE_ZONE = 26;
        const evx = t.clientX <= EDGE_ZONE ? -1 : t.clientX >= window.innerWidth - EDGE_ZONE ? 1 : 0;
        const evy = t.clientY <= EDGE_ZONE ? -1 : t.clientY >= window.innerHeight - EDGE_ZONE ? 1 : 0;
        if (evx !== 0 || evy !== 0) {
          startEdgePan(evx, evy);
        } else {
          stopEdgePan();
        }
      } else {
        // Direct touch: check Windows native edge swipes first
        if (st.edgeTriggered) return;
        if (st.edgeGesture === 'bottom' && st.startY - t.clientY > 36 && !st.draggingLeft) {
          st.edgeTriggered = true;
          clearLongPress();
          rdpSendCombo(sessionIdRef.current, 'win');
          return;
        }
        if (st.edgeGesture === 'right' && st.startX - t.clientX > 36 && !st.draggingLeft) {
          st.edgeTriggered = true;
          clearLongPress();
          // Win+N opens Windows 11 Notification Center
          rdpSendKey(sessionIdRef.current, 0x5b, true, true);
          rdpSendKey(sessionIdRef.current, 0x31, false, true);
          rdpSendKey(sessionIdRef.current, 0x31, false, false);
          rdpSendKey(sessionIdRef.current, 0x5b, true, false);
          return;
        }

        if (st.moved) {
          // Seamless Windows native drag (works immediately OR even after holding!)
          const pos = clientToDesktop(t.clientX, t.clientY);
          if (!st.draggingLeft) {
            st.draggingLeft = true;
            setRightClickRing(null);
            rdpSendMouse(
              sessionIdRef.current,
              'down',
              st.startDesktopPos.x,
              st.startDesktopPos.y,
              'left'
            );
          }
          virtualCursorRef.current = pos;
          setVirtualCursor(pos);
          rdpSendMouse(sessionIdRef.current, 'move', pos.x, pos.y);
        }
      }
    }
  };

  const handleTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    clearLongPress();
    stopEdgePan();
    if (!sessionIdRef.current || status !== 'connected') return;
    const sid = sessionIdRef.current;

    if (touchControlMode === 'direct' && !viewOnlyRef.current && rdpeiSupportedRef.current !== false) {
      for (const t of Array.from(e.changedTouches)) {
        const pos = clientToDesktop(t.clientX, t.clientY);
        void rdpSendTouch(sid, 'end', t.identifier, pos.x, pos.y, true);
      }
      return;
    }

    const st = touchStateRef.current;

    if (st.count === 3 && e.touches.length === 0) {
      st.count = 0;
      st.threeFingerTriggered = false;
      return;
    }

    if (st.count === 2 && e.touches.length === 0) {
      if (!st.twoFingerMoved && Date.now() - st.startTime < 280) {
        const vc = virtualCursorRef.current;
        rdpSendMouse(sessionIdRef.current, 'down', vc.x, vc.y, 'right');
        rdpSendMouse(sessionIdRef.current, 'up', vc.x, vc.y, 'right');
      }
      st.count = 0;
      return;
    }

    if (st.count === 1 && e.touches.length === 0) {
      const vc = virtualCursorRef.current;
      const elapsed = Date.now() - st.startTime;
      if (st.edgeTriggered) {
        st.edgeTriggered = false;
        st.count = 0;
        return;
      }
      if (st.secondTapActive) {
        rdpSendMouse(sessionIdRef.current, 'up', vc.x, vc.y, 'left');
        if (!st.moved && elapsed < 250) {
          rdpSendMouse(sessionIdRef.current, 'down', vc.x, vc.y, 'left');
          rdpSendMouse(sessionIdRef.current, 'up', vc.x, vc.y, 'left');
        }
        st.draggingLeft = false;
        st.secondTapActive = false;
      } else if (st.draggingLeft) {
        rdpSendMouse(sessionIdRef.current, 'up', vc.x, vc.y, 'left');
        st.draggingLeft = false;
      } else if (touchControlMode === 'direct' && st.longPressReady && !st.moved) {
        // Direct touch long-press + lift (without dragging) -> right click!
        st.longPressReady = false;
        rdpSendMouse(sessionIdRef.current, 'down', vc.x, vc.y, 'right');
        rdpSendMouse(sessionIdRef.current, 'up', vc.x, vc.y, 'right');
      } else if (!st.moved && elapsed < 300) {
        if (touchControlMode === 'trackpad') {
          const clickPos = { x: vc.x, y: vc.y };
          st.pendingTapPos = clickPos;
          const sid = sessionIdRef.current;
          st.pendingTapTimer = window.setTimeout(() => {
            st.pendingTapTimer = null;
            st.pendingTapPos = null;
            if (sessionIdRef.current === sid) {
              rdpSendMouse(sid, 'down', clickPos.x, clickPos.y, 'left');
              rdpSendMouse(sid, 'up', clickPos.x, clickPos.y, 'left');
            }
          }, 200);
        } else {
          rdpSendMouse(sessionIdRef.current, 'down', vc.x, vc.y, 'left');
          rdpSendMouse(sessionIdRef.current, 'up', vc.x, vc.y, 'left');
        }
      }
      st.longPressReady = false;
      st.count = 0;
    }
  };

  const handleFilePickerChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length === 0 || !sessionIdRef.current) return;
    const label = files.length === 1 ? files[0].name : `${files[0].name} 等 ${files.length} 个文件`;
    const totalBytes = files.reduce((acc, f) => acc + Math.max(1, f.size), 0);
    setTransferToast({
      sessionId: sessionIdRef.current,
      fileName: label,
      transferred: 0,
      total: totalBytes,
      done: false,
    });
    try {
      const items: RdpUploadFileItem[] = [];
      let loaded = 0;
      for (const f of files) {
        const dataB64 = await fileToBase64(f);
        items.push({ name: f.name, dataB64, size: f.size });
        loaded += Math.max(1, f.size);
        setTransferToast({
          sessionId: sessionIdRef.current,
          fileName: label,
          transferred: Math.round(loaded * 0.5),
          total: totalBytes,
          done: false,
        });
      }
      await rdpUploadFiles(sessionIdRef.current, items, true, uploadDirRef.current);
      showToast(`已发送 ${items.length} 个文件（若未自动粘贴，可在远程文件夹按 Ctrl+V）`);
      window.setTimeout(() => {
        setTransferToast((cur) => (cur?.fileName === label && !cur.done ? null : cur));
      }, 4500);
    } catch (err) {
      setTransferToast(null);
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
      await rdpUploadFiles(sessionIdRef.current, items, true, uploadDirRef.current);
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

  const hasActiveStickyMods = () => {
    const m = stickyModsRef.current;
    return m.win || m.shift || m.ctrl || m.alt || m.altgr;
  };

  const releaseAllStickyMods = () => {
    const sid = sessionIdRef.current;
    const cur = stickyModsRef.current;
    const ids: MobileModifierId[] = ['win', 'shift', 'ctrl', 'alt', 'altgr'];
    let any = false;
    for (const id of ids) {
      if (cur[id]) {
        any = true;
        if (sid) {
          const { scancode, extended } = MOBILE_MODIFIER_SCANCODES[id];
          rdpSendKey(sid, scancode, extended, false);
        }
      }
    }
    if (any) {
      const cleared = { win: false, shift: false, ctrl: false, alt: false, altgr: false };
      stickyModsRef.current = cleared;
      setStickyMods(cleared);
    }
  };

  const toggleStickyMod = (id: MobileModifierId) => {
    const sid = sessionIdRef.current;
    const nextVal = !stickyModsRef.current[id];
    if (sid) {
      const { scancode, extended } = MOBILE_MODIFIER_SCANCODES[id];
      rdpSendKey(sid, scancode, extended, nextVal);
    }
    setStickyMods((prev) => {
      const next = { ...prev, [id]: nextVal };
      stickyModsRef.current = next;
      return next;
    });
  };

  const tapScancode = (sc: number, ext = false) => {
    if (!sessionIdRef.current) return;
    rdpSendKey(sessionIdRef.current, sc, ext, true);
    rdpSendKey(sessionIdRef.current, sc, ext, false);
    if (hasActiveStickyMods()) {
      releaseAllStickyMods();
    }
  };

  const sendMobileText = (txt: string) => {
    const sid = sessionIdRef.current;
    if (!sid || !txt) return;
    if (hasActiveStickyMods()) {
      // Send real PS/2 scancode so Windows processes Ctrl+C / Ctrl+V / Win+R / Alt+F4 properly!
      for (const ch of txt) {
        const mapped = asciiCharToRdpScancode(ch);
        if (mapped) {
          rdpSendKey(sid, mapped.scancode, mapped.extended, true);
          rdpSendKey(sid, mapped.scancode, mapped.extended, false);
        } else {
          rdpSendUnicode(sid, ch);
        }
      }
      releaseAllStickyMods();
    } else {
      rdpSendUnicode(sid, txt);
    }
  };

  const resetZoom = () => {
    zoomRef.current = 1;
    panRef.current = { x: 0, y: 0 };
    setZoom(1);
    setPan({ x: 0, y: 0 });
  };

  const handleMobileDownload = async () => {
    const sid = sessionIdRef.current;
    if (!sid || status !== 'connected') return;
    const bridge = (window as unknown as {
      ISSHAndroidSystemUI?: {
        pickDownloadDir?: () => void;
        notifyTransferProgress?: (title: string, text: string, progress: number, done: boolean) => void;
      };
    }).ISSHAndroidSystemUI;

    const startDownload = async (targetDir?: string) => {
      if (targetDir) {
        setDownloadDir(targetDir);
        try {
          localStorage.setItem('issh.rdp_download_dir.v1', targetDir);
        } catch {
          // ignore
        }
        await rdpSetDownloadDir(sid, targetDir).catch(() => {});
      }
      bridge?.notifyTransferProgress?.('ISSH 正在下载', '正在准备下载远程选中文件...', 0, false);
      showToast('正在获取远程选中的文件/文件夹...');
      try {
        await rdpDownloadSelectedFiles(sid);
      } catch (err) {
        bridge?.notifyTransferProgress?.('ISSH 下载失败', '未检测到远程选中文件', 100, true);
        showToast(err instanceof Error ? err.message : '请先在远程电脑选中要下载的文件或文件夹');
      }
    };

    if (bridge?.pickDownloadDir) {
      (window as unknown as { __isshOnDownloadDirPicked?: (dir: string) => void }).__isshOnDownloadDirPicked =
        (pickedDir: string) => {
          delete (window as unknown as { __isshOnDownloadDirPicked?: (dir: string) => void })
            .__isshOnDownloadDirPicked;
          if (!pickedDir) return; // user cancelled
          void startDownload(pickedDir);
        };
      bridge.pickDownloadDir();
      return;
    }

    await startDownload(downloadDirRef.current || undefined);
  };

  return (
    <div
      ref={containerRef}
      tabIndex={0}
      onPointerDown={(e) => {
        audioPlayerRef.current?.resume();
        const tag = (e.target as HTMLElement)?.tagName;
        if ((!touchModeEnv || e.pointerType !== 'touch') && tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
          containerRef.current?.focus({ preventScroll: true });
        }
      }}
      onKeyDown={handleKeyDown}
      onKeyUp={handleKeyUp}
      onDragOver={(e) => {
        e.preventDefault();
        setDraggingFiles(true);
      }}
      onDragLeave={() => setDraggingFiles(false)}
      onDrop={(e) => void handleHtmlDrop(e)}
      data-terminal-surface="true"
      className="relative flex h-full w-full flex-col overflow-hidden bg-[#05080f] outline-none select-none"
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => void handleFilePickerChange(e)}
      />

      {/* Bare Transparent Green FPS Counter (top-left, controlled via Edit Host config) */}
      {showFpsOverlay && status === 'connected' && (
        <div className="pointer-events-none absolute left-2.5 top-1.5 z-40 font-mono text-xs font-semibold text-emerald-400 drop-shadow-[0_1px_2px_rgba(0,0,0,0.95)]">
          {liveFps}
        </div>
      )}

      {/* Standalone Desktop Fullscreen Top Floating Bar (Windows Remote Desktop mstsc style) */}
      {standalone && !touchModeEnv && isFullscreen && (
        <>
          {!fsPinned && (
            <div
              onMouseEnter={() => setFsHoverTop(true)}
              className="fixed inset-x-0 top-0 z-40 h-2"
            />
          )}
          <div
            onMouseEnter={() => setFsHoverTop(true)}
            onMouseLeave={() => {
              setFsHoverTop(false);
            }}
            className={`fixed left-1/2 top-0 z-50 -translate-x-1/2 transition-transform duration-150 ${
              fsPinned || fsHoverTop || connInfoOpen ? 'translate-y-0' : '-translate-y-full'
            }`}
          >
            <div className="flex items-center gap-1 rounded-b-lg border border-t-0 border-white/20 bg-[#f3f4f6]/95 px-2.5 py-1 text-xs text-slate-800 shadow-xl backdrop-blur-md">
              <button
                type="button"
                onClick={() => setFsPinned((p) => !p)}
                className="rounded p-1 text-slate-600 transition hover:bg-black/10 hover:text-slate-900"
                title={fsPinned ? '取消固定连接栏' : '固定连接栏'}
              >
                {fsPinned ? <Pin className="h-3.5 w-3.5" /> : <PinOff className="h-3.5 w-3.5" />}
              </button>
              <button
                type="button"
                onClick={() => setConnInfoOpen((v) => !v)}
                className="rounded p-1 text-emerald-600 transition hover:bg-black/10"
                title="连接详细信息"
              >
                <Signal className="h-3.5 w-3.5" />
              </button>
              <span className="max-w-[200px] truncate px-3 text-[12px] font-medium text-slate-900">
                {host.name || host.host}
              </span>
              <button
                type="button"
                onClick={() => void getCurrentWindow().minimize()}
                className="rounded p-1 text-slate-600 transition hover:bg-black/10 hover:text-slate-900"
                title="最小化"
              >
                <Minus className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => {
                  exitingFsRef.current = true;
                  setIsFullscreen(false);
                  setConnInfoOpen(false);
                  const win = getCurrentWindow();
                  void win
                    .setFullscreen(false)
                    .then(() => win.unmaximize())
                    .finally(() => {
                      window.setTimeout(() => {
                        exitingFsRef.current = false;
                      }, 400);
                    });
                }}
                className="rounded p-1 text-slate-600 transition hover:bg-black/10 hover:text-slate-900"
                title="窗口化"
              >
                <Copy className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => onCloseTab?.()}
                className="rounded p-1 text-slate-600 transition hover:bg-rose-500 hover:text-white"
                title="断开连接"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            {connInfoOpen && (
              <div className="mt-1.5 w-72 rounded-xl border border-black/10 bg-[#f8fafc]/95 p-3.5 text-xs text-slate-800 shadow-2xl backdrop-blur-md">
                <div className="mb-2 flex items-center justify-between border-b border-black/10 pb-2">
                  <span className="font-semibold text-slate-900">远程桌面连接信息</span>
                  <button
                    type="button"
                    onClick={() => setConnInfoOpen(false)}
                    className="rounded p-0.5 text-slate-500 hover:bg-black/10"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
                <div className="space-y-1.5 text-[11.5px]">
                  <div className="flex justify-between">
                    <span className="text-slate-500">主机名称</span>
                    <span className="font-medium text-slate-900">{host.name}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">远程地址</span>
                    <span className="font-mono text-slate-800">
                      {resolvedEndpoint.host}:{resolvedEndpoint.port}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">连接状态</span>
                    <span className="font-medium text-emerald-600">
                      {status === 'connected' ? '已连接' : status}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">传输协议</span>
                    <span
                      className={`font-mono font-medium ${
                        transportProto === 'UDP' ? 'text-emerald-600' : 'text-sky-600'
                      }`}
                    >
                      {transportProto === 'UDP' ? 'UDP (多路传输)' : 'TCP'}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">当前分辨率</span>
                    <span className="font-mono text-slate-800">
                      {desktopSize.width} × {desktopSize.height}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">视频编码</span>
                    <span className="font-mono text-slate-800">
                      {rdpEnableH264 ? 'EGFX / H.264' : 'RemoteFX'}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">剪切板与文件透传</span>
                    <span className="text-emerald-600">已开启</span>
                  </div>
                </div>
                <div className="mt-3 flex justify-end gap-2 border-t border-black/10 pt-2.5">
                  <button
                    type="button"
                    onClick={() => onCloseTab?.()}
                    className="rounded-md bg-rose-500 px-3 py-1 text-[11px] font-medium text-white hover:bg-rose-600"
                  >
                    断开连接
                  </button>
                  <button
                    type="button"
                    onClick={() => setConnInfoOpen(false)}
                    className="rounded-md bg-slate-200 px-3 py-1 text-[11px] font-medium text-slate-800 hover:bg-slate-300"
                  >
                    确定
                  </button>
                </div>
              </div>
            )}
          </div>
        </>
      )}

      {/* Embedded Web Fallback Top Bar (hidden on standalone Windows & Mobile) */}
      {!touchModeEnv && !standalone && !rdpHideToolbar && (
        <div
          className="relative z-30 flex h-9 shrink-0 items-center justify-between border-b border-white/10 bg-[#0d111a] px-3 text-[11.5px] select-none"
          style={{ color: '#cbd5e1' }}
        >
          {/* Left: Status dot + Host name + Live resolution & zoom */}
          <div className="flex min-w-0 items-center gap-2">
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${
                status === 'connected'
                  ? 'bg-emerald-400'
                  : status === 'connecting'
                    ? 'bg-amber-400 animate-pulse'
                    : 'bg-rose-400'
              }`}
            />
            <span className="max-w-[180px] truncate font-medium" style={{ color: '#f1f5f9' }}>
              {host.name}
            </span>
            <span className="shrink-0 whitespace-nowrap font-mono text-[10.5px]" style={{ color: '#94a3b8' }}>
              {desktopSize.width} × {desktopSize.height}
              {fitMode === 'fit' && viewportDims.width > 0 && desktopSize.width > 0
                ? ` · ${Math.min(
                    100,
                    Math.round(
                      Math.min(
                        viewportDims.width / desktopSize.width,
                        viewportDims.height / desktopSize.height
                      ) * 100
                    )
                  )}%`
                : ''}
            </span>
            {showFpsOverlay && status === 'connected' && (
              <span
                className="rounded px-1.5 py-0.5 font-mono text-[10px] font-medium"
                style={{ backgroundColor: 'rgba(16,185,129,0.16)', color: '#6ee7b7' }}
              >
                {liveFps} FPS
              </span>
            )}
          </div>

          {/* Right: Motty-style controls (Ctrl+Alt+Del | 适应 | 100% | 分辨率 | 全屏 | 画质 | tools) */}
          <div className="flex shrink-0 items-center gap-1 whitespace-nowrap">
            {/* Ctrl+Alt+Del + extra combos dropdown */}
            <div className="relative flex items-center">
              <button
                type="button"
                onClick={() => sendCombo('ctrl_alt_del')}
                className="whitespace-nowrap rounded-l-md px-2 py-1 text-[11px] font-medium transition hover:bg-white/10"
                style={{ color: '#e2e8f0' }}
                title="发送 Ctrl + Alt + Del"
              >
                Ctrl+Alt+Del
              </button>
              <button
                type="button"
                onClick={() => {
                  setComboOpen((v) => !v);
                  setResMenuOpen(false);
                  setQualityMenuOpen(false);
                }}
                className="rounded-r-md px-1 py-1 transition hover:bg-white/10"
                style={{ color: '#94a3b8' }}
                title="更多快捷键"
              >
                <ChevronDown className="h-3 w-3" />
              </button>
              {comboOpen && (
                <>
                  <div className="fixed inset-0 z-40" onClick={() => setComboOpen(false)} />
                  <div
                    className="jelly-modal-enter absolute right-0 top-full z-50 mt-1.5 w-40 rounded-xl border border-white/15 p-1 shadow-2xl"
                    style={{ backgroundColor: '#151c28', color: '#e2e8f0' }}
                  >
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
                        className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-left text-[11.5px] transition hover:bg-white/10"
                        style={{ color: '#e2e8f0' }}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>

            {/* 适应 / 100% Segmented Buttons */}
            <div className="flex shrink-0 items-center rounded-md bg-white/[0.06] p-0.5">
              <button
                type="button"
                onClick={() => setFitMode('fit')}
                className="whitespace-nowrap rounded px-2 py-0.5 text-[11px] font-medium transition"
                style={
                  fitMode === 'fit'
                    ? { backgroundColor: '#334155', color: '#ffffff' }
                    : { color: '#94a3b8' }
                }
              >
                适应
              </button>
              <button
                type="button"
                onClick={() => setFitMode('actual')}
                className="whitespace-nowrap rounded px-2 py-0.5 text-[11px] font-medium transition"
                style={
                  fitMode === 'actual'
                    ? { backgroundColor: '#334155', color: '#ffffff' }
                    : { color: '#94a3b8' }
                }
              >
                100%
              </button>
            </div>

            {/* 分辨率 Dropdown (Hot Window-Follow + Presets + Custom) */}
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setResMenuOpen((v) => !v);
                  setQualityMenuOpen(false);
                  setComboOpen(false);
                }}
                className="whitespace-nowrap rounded-md px-2 py-1 text-[11px] font-medium transition hover:bg-white/10"
                style={{ color: resMenuOpen ? '#ffffff' : '#cbd5e1' }}
              >
                分辨率
              </button>
              {resMenuOpen && (
                <>
                  <div
                    className="fixed inset-0 z-40"
                    onClick={() => {
                      setResMenuOpen(false);
                      setCustomResOpen(false);
                    }}
                  />
                  <div
                    className="jelly-modal-enter absolute right-0 top-full z-50 mt-1.5 w-52 rounded-xl border border-white/15 p-1.5 shadow-2xl"
                    style={{ backgroundColor: '#151c28', color: '#e2e8f0' }}
                  >
                    <div className="px-2.5 py-1 text-[10.5px]" style={{ color: '#94a3b8' }}>
                      自动模式热跟随窗口，固定分辨率将重连
                    </div>
                    {(
                      [
                        ['auto', '自动（跟随窗口）'],
                        ['1280x720', '1280 × 720'],
                        ['1600x900', '1600 × 900'],
                        ['1920x1080', '1920 × 1080'],
                        ['2560x1440', '2560 × 1440'],
                        ['3840x2160', '3840 × 2160'],
                      ] as Array<[string, string]>
                    )
                      .filter(([val]) => {
                        if (val === 'auto' || !localDisplayCaps) return true;
                        const [pw, ph] = val.split('x').map(Number);
                        return pw <= localDisplayCaps.maxWidth && ph <= localDisplayCaps.maxHeight;
                      })
                      .map(([val, label]) => {
                      const selected = activeResPreset === val;
                      return (
                        <button
                          key={val}
                          type="button"
                          onClick={() => handleHotSwitchResolution(val)}
                          className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] transition hover:bg-white/10"
                          style={{ color: selected ? '#ffffff' : '#cbd5e1' }}
                        >
                          <span>{label}</span>
                          {selected && <Check className="h-3.5 w-3.5 text-emerald-400" />}
                        </button>
                      );
                    })}
                    <div className="my-1 h-px bg-white/10" />
                    {!customResOpen ? (
                      <button
                        type="button"
                        onClick={() => {
                          setCustomW(String(desktopSize.width));
                          setCustomH(String(desktopSize.height));
                          setCustomResOpen(true);
                        }}
                        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] transition hover:bg-white/10"
                        style={{ color: '#cbd5e1' }}
                      >
                        <span>自定义...</span>
                      </button>
                    ) : (
                      <div className="flex items-center gap-1 px-1.5 py-1">
                        <input
                          type="number"
                          value={customW}
                          onChange={(e) => setCustomW(e.target.value)}
                          className="w-16 rounded border border-white/15 bg-black/40 px-1.5 py-1 font-mono text-[11px] text-white outline-none"
                          placeholder="宽"
                        />
                        <span className="text-[11px] text-slate-400">×</span>
                        <input
                          type="number"
                          value={customH}
                          onChange={(e) => setCustomH(e.target.value)}
                          className="w-16 rounded border border-white/15 bg-black/40 px-1.5 py-1 font-mono text-[11px] text-white outline-none"
                          placeholder="高"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            const w = Math.max(640, Math.min(3840, Number(customW) || 1920)) & ~1;
                            const h = Math.max(480, Math.min(2160, Number(customH) || 1080)) & ~1;
                            handleHotSwitchResolution(`${w}x${h}`);
                          }}
                          className="rounded bg-emerald-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-emerald-500"
                        >
                          应用
                        </button>
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>

            {/* 全屏 */}
            <button
              type="button"
              onClick={toggleFullscreen}
              className="whitespace-nowrap rounded-md px-2 py-1 text-[11px] font-medium transition hover:bg-white/10"
              style={{ color: isFullscreen ? '#6ee7b7' : '#cbd5e1' }}
            >
              {isFullscreen ? '退出全屏' : '全屏'}
            </button>

            {/* 画质 Dropdown (Motty-exact Color Depth + Scale + 7 Visual Effects) */}
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setQualityMenuOpen((v) => !v);
                  setResMenuOpen(false);
                  setComboOpen(false);
                }}
                className="whitespace-nowrap rounded-md px-2 py-1 text-[11px] font-medium transition hover:bg-white/10"
                style={{ color: qualityMenuOpen ? '#ffffff' : '#cbd5e1' }}
              >
                画质
              </button>
              {qualityMenuOpen && (
                <>
                  <div className="fixed inset-0 z-40" onClick={() => setQualityMenuOpen(false)} />
                  <div
                    className="jelly-modal-enter absolute right-0 top-full z-50 mt-1.5 w-56 rounded-xl border border-white/15 p-1.5 shadow-2xl"
                    style={{ backgroundColor: '#151c28', color: '#e2e8f0' }}
                  >
                    <div className="px-2.5 py-1 text-[10.5px]" style={{ color: '#94a3b8' }}>
                      更改后将重新连接此会话
                    </div>
                    <div className="px-2.5 pt-1 text-[10.5px] font-medium" style={{ color: '#64748b' }}>
                      色深
                    </div>
                    {(
                      [
                        [32, '32 位色（默认）'],
                        [24, '24 位色'],
                        [16, '16 位色'],
                      ] as Array<[16 | 24 | 32, string]>
                    ).map(([depth, label]) => (
                      <button
                        key={depth}
                        type="button"
                        onClick={() => updateQuality({ colorDepth: depth })}
                        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] transition hover:bg-white/10"
                        style={{ color: qualityPrefs.colorDepth === depth ? '#ffffff' : '#cbd5e1' }}
                      >
                        <span>{label}</span>
                        {qualityPrefs.colorDepth === depth && (
                          <Check className="h-3.5 w-3.5 text-emerald-400" />
                        )}
                      </button>
                    ))}

                    <div className="my-1.5 h-px bg-white/10" />
                    <div className="px-2.5 pb-0.5 text-[10.5px] font-medium" style={{ color: '#64748b' }}>
                      远程界面缩放
                    </div>
                    {(
                      [
                        ['100', '100%'],
                        ['auto', '跟随本机显示器（默认）'],
                      ] as Array<['100' | 'auto', string]>
                    ).map(([mode, label]) => (
                      <button
                        key={mode}
                        type="button"
                        onClick={() => updateQuality({ scaleMode: mode })}
                        className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] transition hover:bg-white/10"
                        style={{ color: qualityPrefs.scaleMode === mode ? '#ffffff' : '#cbd5e1' }}
                      >
                        <span>{label}</span>
                        {qualityPrefs.scaleMode === mode && (
                          <Check className="h-3.5 w-3.5 text-emerald-400" />
                        )}
                      </button>
                    ))}

                    <div className="my-1.5 h-px bg-white/10" />
                    <div className="px-2.5 pb-0.5 text-[10.5px] font-medium" style={{ color: '#64748b' }}>
                      画质与带宽
                    </div>
                    {(
                      [
                        ['wallpaper', '桌面背景'],
                        ['fontSmoothing', '字体平滑'],
                        ['composition', '桌面合成'],
                        ['fullWindowDrag', '拖动时显示窗口内容'],
                        ['menuAnimations', '菜单与窗口动画'],
                        ['theming', '视觉样式（主题）'],
                        ['cursorShadow', '指针阴影'],
                      ] as Array<[keyof RdpQualityPrefs, string]>
                    ).map(([key, label]) => {
                      const on = Boolean(qualityPrefs[key]);
                      return (
                        <button
                          key={key}
                          type="button"
                          onClick={() => updateQuality({ [key]: !on })}
                          className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] transition hover:bg-white/10"
                          style={{ color: on ? '#ffffff' : '#cbd5e1' }}
                        >
                          <span>{label}</span>
                          {on && <Check className="h-3.5 w-3.5 text-emerald-400" />}
                        </button>
                      );
                    })}
                  </div>
                </>
              )}
            </div>

            <div className="mx-1 h-3.5 w-px bg-white/15" />

            <button
              type="button"
              onClick={() => {
                setRdpModalError(null);
                setRdpModalDone(null);
                setRdpModalProgress([]);
                setRdpTransferModal('upload');
              }}
              className="rounded-md p-1.5 transition hover:bg-white/10"
              style={{ color: '#34d399' }}
              title="上传文件到远程电脑（支持拖入多选）"
            >
              <Upload className="h-3.5 w-3.5" />
            </button>

            <button
              type="button"
              onClick={() => {
                setRdpModalError(null);
                setRdpModalDone(null);
                setRdpModalProgress([]);
                setRdpTransferModal('download');
              }}
              className="rounded-md p-1.5 transition hover:bg-white/10"
              style={{ color: '#38bdf8' }}
              title="从远程电脑批量下载选中文件"
            >
              <Download className="h-3.5 w-3.5" />
            </button>

            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setDownloadDirDraft(downloadDir);
                  setShowDownloadMenu((v) => !v);
                }}
                className="rounded-md p-1.5 transition hover:bg-white/10"
                style={{ color: showDownloadMenu ? '#38bdf8' : '#94a3b8' }}
                title={`本地下载目录：${downloadDir || '默认 Downloads/ISSH-RDP'}`}
              >
                <FolderDown className="h-3.5 w-3.5" />
              </button>
              {showDownloadMenu && (
                <>
                  <div
                    className="fixed inset-0 z-40"
                    onClick={() => setShowDownloadMenu(false)}
                  />
                  <div className="absolute right-0 top-full z-50 mt-1.5 w-72 rounded-xl border border-white/15 bg-[#121824] p-3 shadow-2xl space-y-2">
                    <div className="text-[11px] font-medium text-slate-200">
                      RDP 本地下载目录
                    </div>
                    <input
                      value={downloadDirDraft}
                      onChange={(e) => setDownloadDirDraft(e.target.value)}
                      placeholder="例如：D:\Downloads\RDP"
                      className="w-full rounded-lg border border-white/15 bg-[#090d14] px-2.5 py-1.5 font-mono text-[11px] text-slate-100 outline-none focus:border-sky-500"
                    />
                    <div className="flex items-center justify-between gap-2 pt-0.5">
                      <span className="text-[10px] text-slate-400">
                        远程下载与远程复制的文件将保存于此（仅本机生效，不随账号同步）
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          const next = downloadDirDraft.trim();
                          setDownloadDir(next);
                          try {
                            if (next) localStorage.setItem('issh.rdp_download_dir.v1', next);
                            else localStorage.removeItem('issh.rdp_download_dir.v1');
                          } catch {
                            // ignore
                          }
                          if (sessionIdRef.current) {
                            void rdpSetDownloadDir(sessionIdRef.current, next);
                          }
                          setShowDownloadMenu(false);
                          showToast(`下载目录已设为：${next || '默认目录'}`);
                        }}
                        className="shrink-0 rounded-md bg-sky-500 px-2.5 py-1 text-[11px] font-medium text-slate-950 hover:bg-sky-400"
                      >
                        保存
                      </button>
                    </div>
                  </div>
                </>
              )}
            </div>

            <button
              type="button"
              onClick={toggleShowFpsOverlay}
              className="rounded-md p-1.5 transition hover:bg-white/10"
              style={{ color: showFpsOverlay ? '#6ee7b7' : '#94a3b8' }}
              title={showFpsOverlay ? '隐藏实时帧率' : '显示实时帧率'}
            >
              <Gauge className="h-3.5 w-3.5" />
            </button>

            <button
              type="button"
              onClick={toggleViewOnly}
              className="rounded-md p-1.5 transition hover:bg-white/10"
              style={{ color: viewOnly ? '#fbbf24' : '#94a3b8' }}
              title={viewOnly ? '观看模式（点击恢复控制）' : '切换观看模式（只读）'}
            >
              <Eye className="h-3.5 w-3.5" />
            </button>

            <button
              type="button"
              onClick={() => setConnectSeq((n) => n + 1)}
              className="rounded-md p-1.5 transition hover:bg-white/10"
              style={{ color: '#94a3b8' }}
              title="重新连接"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </button>

            {onCloseTab && (
              <button
                type="button"
                onClick={onCloseTab}
                className="rounded-md p-1.5 transition hover:bg-rose-500/20"
                style={{ color: '#fb7185' }}
                title="断开连接"
              >
                <Unplug className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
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
        onPointerLeave={handlePointerLeave}
        style={
          touchModeEnv && active && status === 'connected' && hwMouseHovering
            ? { cursor: 'none' }
            : undefined
        }
        onTouchStart={touchModeEnv ? handleTouchStart : undefined}
        onTouchMove={touchModeEnv ? handleTouchMove : undefined}
        onTouchEnd={touchModeEnv ? handleTouchEnd : undefined}
        onTouchCancel={
          touchModeEnv
            ? (e) => {
                clearLongPress();
                stopEdgePan();
                if (
                  touchControlMode === 'direct' &&
                  sessionIdRef.current &&
                  rdpeiSupportedRef.current === true
                ) {
                  for (const t of Array.from(e.changedTouches)) {
                    const pos = clientToDesktop(t.clientX, t.clientY);
                    void rdpSendTouch(sessionIdRef.current, 'cancel', t.identifier, pos.x, pos.y, true);
                  }
                }
              }
            : undefined
        }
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
          fittedSizeRef.current = fitted;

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
                onPointerEnter={handlePointerEnter}
                onPointerMove={handlePointerMove}
                onPointerDown={handlePointerDown}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerUp}
                onWheel={handleWheel}
                onContextMenu={(e) => e.preventDefault()}
                className="block bg-black shadow-2xl"
                style={
                  fitted
                    ? {
                        width: `${fitted.w}px`,
                        height: `${fitted.h}px`,
                        cursor: touchModeEnv && hwMouseHovering ? 'none' : remoteCursorCss,
                      }
                    : fitMode === 'fit'
                      ? {
                          maxWidth: '100%',
                          maxHeight: '100%',
                          width: 'auto',
                          height: 'auto',
                          cursor: touchModeEnv && hwMouseHovering ? 'none' : remoteCursorCss,
                        }
                      : { cursor: touchModeEnv && hwMouseHovering ? 'none' : remoteCursorCss }
                }
              />

              {/* Mobile Virtual / Hardware-Passthrough Remote Cursor (mirrors exact remote Windows cursor shape & hotspot!) */}
              {touchModeEnv &&
                (touchControlMode === 'trackpad' || hwMouseHovering) &&
                status === 'connected' &&
                remoteCursorImg.kind !== 'hidden' && (() => {
                  const ratio = fitted ? fitted.w / Math.max(1, desktopSize.width) : 0.7;
                  const cScale = Math.max(0.55, Math.min(1.25, ratio * 1.15));
                  const cw = Math.max(14, Math.round((remoteCursorImg.width ?? 32) * cScale));
                  const ch = Math.max(14, Math.round((remoteCursorImg.height ?? 32) * cScale));
                  const hx = Math.round((remoteCursorImg.hotX ?? 0) * cScale);
                  const hy = Math.round((remoteCursorImg.hotY ?? 0) * cScale);
                  return (
                    <div
                      ref={virtualCursorElRef}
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
                      {remoteCursorImg.kind === 'custom' && remoteCursorImg.url ? (
                        <img
                          src={remoteCursorImg.url}
                          alt=""
                          draggable={false}
                          style={{
                            width: `${cw}px`,
                            height: `${ch}px`,
                            transform: `translate3d(${-hx}px, ${-hy}px, 0)`,
                            imageRendering: 'pixelated',
                          }}
                          className="block max-w-none drop-shadow-[0_1px_1.5px_rgba(0,0,0,0.65)]"
                        />
                      ) : (
                        <svg
                          width="16"
                          height="16"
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
                      )}
                    </div>
                  );
                })()}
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
          <div
            className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 p-6 text-center backdrop-blur-sm"
            style={{ backgroundColor: 'rgba(8, 12, 20, 0.92)' }}
          >
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-500/20 text-indigo-400">
              <Monitor className={`h-6 w-6 ${status === 'connecting' ? 'animate-pulse' : ''}`} />
            </div>
            <div className="text-sm font-semibold" style={{ color: '#f8fafc' }}>
              {status === 'connecting'
                ? `正在连接 ${host.name}...`
                : status === 'error'
                  ? 'RDP 连接失败'
                  : 'RDP 会话已断开'}
            </div>
            {errorMsg && (
              <p className="max-w-md break-words text-xs" style={{ color: '#fda4af' }}>
                {errorMsg}
              </p>
            )}
            <div className="mt-1 flex items-center gap-2.5">
              {status !== 'connecting' && (
                <button
                  type="button"
                  onClick={() => setConnectSeq((n) => n + 1)}
                  className="jelly-press flex items-center gap-1.5 rounded-lg bg-emerald-500 px-4 py-2 text-xs font-medium hover:bg-emerald-400"
                  style={{ color: '#ffffff' }}
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>重新连接</span>
                </button>
              )}
              {onCloseTab && (
                <button
                  type="button"
                  onClick={onCloseTab}
                  className="jelly-press flex items-center gap-1.5 rounded-lg border px-4 py-2 text-xs font-medium transition hover:brightness-110"
                  style={{
                    color: '#f8fafc',
                    backgroundColor: 'rgba(51, 65, 85, 0.82)',
                    borderColor: 'rgba(148, 163, 184, 0.45)',
                  }}
                >
                  <X className="h-3.5 w-3.5" />
                  <span>{status === 'connecting' ? '取消退出' : '退出'}</span>
                </button>
              )}
            </div>
          </div>
        )}

        {/* Drag-and-Drop File Upload Overlay */}
        {draggingFiles && status === 'connected' && (
          <div className="pointer-events-none absolute inset-3 z-40 flex flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-emerald-400 bg-emerald-500/12 backdrop-blur-[2px]">
            <Upload className="h-8 w-8 text-emerald-300" />
            <div className="text-sm font-semibold" style={{ color: '#a7f3d0' }}>
              松开即可传输到远程桌面
            </div>
          </div>
        )}
      </div>

      {/* File Transfer Progress / Toast */}
      {(transferToast || infoToast) && (
        <div className="pointer-events-none absolute bottom-16 right-4 z-40 flex flex-col items-end gap-2">
          {transferToast && (
            <div
              className="w-72 rounded-xl border p-3 text-xs shadow-2xl backdrop-blur-md"
              style={{
                backgroundColor: 'rgba(15, 23, 42, 0.95)',
                borderColor: 'rgba(52, 211, 153, 0.45)',
                color: '#f8fafc',
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-medium" style={{ color: '#f8fafc' }}>
                  {transferToast.fileName}
                </span>
                <span className="shrink-0 font-mono text-[10.5px]" style={{ color: '#34d399' }}>
                  {transferToast.done
                    ? '完成'
                    : `${Math.round((transferToast.transferred / Math.max(1, transferToast.total)) * 100)}%`}
                </span>
              </div>
              <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-white/15">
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
            <div
              className="rounded-lg border px-3 py-1.5 text-xs shadow-xl backdrop-blur-md"
              style={{
                backgroundColor: 'rgba(15, 23, 42, 0.95)',
                borderColor: 'rgba(255, 255, 255, 0.18)',
                color: '#f8fafc',
              }}
            >
              {infoToast}
            </div>
          )}
        </div>
      )}

      {/* Mobile / Tablet Draggable Floating Control Dock + Keyboard Modifier Bar */}
      {touchModeEnv && (
        <>
          {/* Hidden Direct Native Keyboard Proxy */}
          <input
            ref={imeInputRef}
            type="text"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            onFocus={() => setMobileKeyboardFocused(true)}
            onBlur={() => {
              setMobileKeyboardFocused(false);
              releaseAllStickyMods();
            }}
            onCompositionStart={() => {
              imeComposingRef.current = true;
            }}
            onCompositionEnd={(e) => {
              imeComposingRef.current = false;
              const txt = e.currentTarget.value;
              if (txt) {
                sendMobileText(txt);
              }
              e.currentTarget.value = '';
            }}
            onInput={(e) => {
              if (imeComposingRef.current) return;
              const txt = e.currentTarget.value;
              if (txt) {
                sendMobileText(txt);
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
              } else if (e.key === 'Delete') {
                e.preventDefault();
                tapScancode(0x53, true);
              }
            }}
            className="fixed -left-[9999px] top-0 h-px w-px opacity-0"
            aria-label="远程桌面键盘输入"
          />

          {/* Unified Draggable Floating Dock (follows pillPos in BOTH collapsed & expanded states!) */}
          <div
            ref={dockRef}
            onTouchStart={(e) => {
              e.stopPropagation();
              const t = e.touches[0];
              if (!t) return;
              const rect = e.currentTarget.getBoundingClientRect();
              pillDragRef.current = {
                startX: t.clientX,
                startY: t.clientY,
                origX: rect.left,
                origY: rect.top,
                moved: false,
              };
            }}
            onTouchMove={(e) => {
              e.stopPropagation();
              const drag = pillDragRef.current;
              const t = e.touches[0];
              if (!drag || !t) return;
              const dx = t.clientX - drag.startX;
              const dy = t.clientY - drag.startY;
              if (Math.hypot(dx, dy) > 8) {
                drag.moved = true;
              }
              if (drag.moved) {
                const dw = dockRef.current?.offsetWidth ?? (mobileDockCollapsed ? 96 : 300);
                const dh = dockRef.current?.offsetHeight ?? 44;
                const maxX = Math.max(8, window.innerWidth - dw - 8);
                const maxY = Math.max(8, window.innerHeight - dh - 8);
                setPillPos({
                  x: Math.max(8, Math.min(maxX, Math.round(drag.origX + dx))),
                  y: Math.max(8, Math.min(maxY, Math.round(drag.origY + dy))),
                });
              }
            }}
            onTouchEnd={(e) => {
              e.stopPropagation();
              const drag = pillDragRef.current;
              pillDragRef.current = null;
              if (drag?.moved) {
                e.preventDefault();
                lastDockToggleAtRef.current = Date.now();
              }
            }}
            style={{ left: `${pillPos.x}px`, top: `${pillPos.y}px` }}
            className="fixed z-50 flex h-11 items-center gap-1 rounded-full border border-white/20 bg-[#101622]/90 px-2 text-xs text-slate-100 shadow-2xl backdrop-blur-xl touch-none select-none transition-[max-width] duration-200"
          >
            {/* Fixed Left Slot 1: Expand / Collapse toggle (stays in place like a drawer handle!) */}
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                if (Date.now() - lastDockToggleAtRef.current < 260) return;
                lastDockToggleAtRef.current = Date.now();
                setMobileDockCollapsed((c) => !c);
              }}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-slate-100 active:bg-white/15"
              title={mobileDockCollapsed ? '展开工具栏（拖动可移动）' : '向左收起工具栏'}
            >
              {mobileDockCollapsed ? (
                <MoreHorizontal className="h-5 w-5" />
              ) : (
                <ChevronLeft className="h-5 w-5" />
              )}
            </button>

            <div className="h-4 w-px shrink-0 bg-white/15" />

            {/* Fixed Left Slot 2: Keyboard (always accessible in both collapsed & expanded states!) */}
            <button
              type="button"
              onPointerDown={(e) => e.preventDefault()}
              onClick={(e) => {
                e.stopPropagation();
                if (Date.now() - lastDockToggleAtRef.current < 260) return;
                toggleMobileKeyboard();
              }}
              className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition ${
                mobileKeyboardFocused || androidImeHeight > 0
                  ? 'bg-sky-500/25 text-sky-300'
                  : 'text-slate-100 active:bg-white/15'
              }`}
              title="键盘"
            >
              <Keyboard className="h-5 w-5" />
            </button>

            {/* Rightward Drawer: expands smoothly to the right, retracts to the left */}
            <div
              className={`flex items-center gap-1 overflow-hidden transition-all duration-200 ease-out ${
                mobileDockCollapsed
                  ? 'pointer-events-none max-w-0 opacity-0'
                  : 'max-w-[320px] pl-0.5 opacity-100'
              }`}
            >
              <div className="h-4 w-px shrink-0 bg-white/15" />

              {/* 1. 触控板 / 直触切换 */}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  if (Date.now() - lastDockToggleAtRef.current < 260) return;
                  setTouchControlMode((m) => {
                    const next = m === 'trackpad' ? 'direct' : 'trackpad';
                    writeRdpTouchMode(next);
                    return next;
                  });
                }}
                className="flex h-9 shrink-0 items-center gap-1 rounded-full bg-emerald-500/20 px-3 text-xs font-medium text-emerald-300 active:scale-95"
                title="切换触控板/直触"
              >
                {touchControlMode === 'trackpad' ? (
                  <>
                    <MousePointer2 className="h-4 w-4" />
                    <span>触控</span>
                  </>
                ) : (
                  <>
                    <Hand className="h-4 w-4" />
                    <span>直触</span>
                  </>
                )}
              </button>

              {/* 2. 小眼睛（观看模式） */}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  if (Date.now() - lastDockToggleAtRef.current < 260) return;
                  toggleViewOnly();
                }}
                className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition ${
                  viewOnly ? 'bg-amber-500/25 text-amber-300' : 'text-slate-200 active:bg-white/15'
                }`}
                title={viewOnly ? '退出观看模式' : '观看模式'}
              >
                <Eye className="h-4.5 w-4.5" />
              </button>

              {/* 3. 上传文件 */}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  if (Date.now() - lastDockToggleAtRef.current < 260) return;
                  fileInputRef.current?.click();
                }}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-emerald-400 active:bg-white/15"
                title="上传文件"
              >
                <Upload className="h-4.5 w-4.5" />
              </button>

              {/* 4. 下载文件 */}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  if (Date.now() - lastDockToggleAtRef.current < 260) return;
                  void handleMobileDownload();
                }}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-sky-400 active:bg-white/15"
                title="下载远程选中文件"
              >
                <Download className="h-4.5 w-4.5" />
              </button>

              {/* 5. 断开退出 */}
              {onCloseTab && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    if (Date.now() - lastDockToggleAtRef.current < 260) return;
                    onCloseTab();
                  }}
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-rose-400 active:bg-rose-500/20"
                  title="断开连接"
                >
                  <X className="h-4.5 w-4.5" />
                </button>
              )}
            </div>
          </div>

          {/* Floating Windows Function & Modifier Keybar Directly Above Android Virtual Keyboard */}
          {(mobileKeyboardFocused || androidImeHeight > 0) && status === 'connected' && (
            <div
              onTouchStart={(e) => e.stopPropagation()}
              onTouchMove={(e) => e.stopPropagation()}
              onTouchEnd={(e) => e.stopPropagation()}
              style={{ bottom: `${androidImeHeight}px` }}
              className="fixed inset-x-0 z-50 flex items-center justify-center border-t border-white/15 bg-[#0b111d]/95 px-2 py-1.5 shadow-[0_-8px_24px_rgba(0,0,0,0.55)] backdrop-blur-xl"
            >
              <div className="flex max-w-full items-center gap-1.5 overflow-x-auto no-scrollbar">
                {(
                  [
                    { id: 'win', label: 'Win', sticky: true },
                    { id: 'shift', label: 'Shift', sticky: true },
                    { id: 'ctrl', label: 'Ctrl', sticky: true },
                    { id: 'alt', label: 'Alt', sticky: true },
                    { id: 'altgr', label: 'AltGr', sticky: true },
                    { id: 'del', label: 'Del', sticky: false, sc: 0x53, ext: true },
                    { id: 'esc', label: 'Esc', sticky: false, sc: 0x01, ext: false },
                    { id: 'tab', label: 'Tab', sticky: false, sc: 0x0f, ext: false },
                  ] as const
                ).map((item) => {
                  const isActive = item.sticky ? stickyMods[item.id] : false;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onPointerDown={(e) => {
                        // Prevent stealing focus from hidden IME input so soft keyboard stays open!
                        e.preventDefault();
                        e.stopPropagation();
                        if (item.sticky) {
                          toggleStickyMod(item.id);
                        } else {
                          tapScancode(item.sc, item.ext);
                        }
                      }}
                      className={`relative flex h-9 min-w-[46px] shrink-0 flex-col items-center justify-center rounded-lg border px-2.5 text-[12px] font-medium transition active:scale-95 ${
                        isActive
                          ? 'border-emerald-400/70 bg-emerald-500/20 text-emerald-200 shadow-[0_0_12px_rgba(52,211,153,0.22)]'
                          : 'border-white/12 bg-white/[0.06] text-slate-200 active:bg-white/15'
                      }`}
                    >
                      <span className="leading-none">{item.label}</span>
                      {item.sticky && (
                        <span
                          className={`mt-1 h-1.5 w-1.5 rounded-full transition-all ${
                            isActive
                              ? 'bg-emerald-400 shadow-[0_0_6px_#34d399]'
                              : 'bg-white/15'
                          }`}
                        />
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </>
      )}

      <RemoteTransferModal
        open={rdpTransferModal !== null}
        mode={rdpTransferModal ?? 'upload'}
        defaultPath={rdpTransferModal === 'upload' ? rdpUploadDirInput : downloadDir}
        pathLabel={rdpTransferModal === 'upload' ? '远程目标上传路径（可选）' : '本机下载保存路径'}
        pathPlaceholder={
          rdpTransferModal === 'upload'
            ? '留空将粘贴到远程桌面当前焦点文件夹'
            : '例如 C:\\Users\\你的用户名\\Downloads'
        }
        pathHint={
          rdpTransferModal === 'upload'
            ? 'RDP 协议将通过剪贴板通道把多选文件直接上传到远程当前焦点窗口/桌面'
            : '下载前会自动校验本机路径是否存在'
        }
        busy={rdpModalBusy}
        error={rdpModalError}
        doneMessage={rdpModalDone}
        progressItems={rdpModalProgress}
        onClose={() => {
          if (rdpDlTimeoutRef.current !== null) {
            window.clearTimeout(rdpDlTimeoutRef.current);
            rdpDlTimeoutRef.current = null;
          }
          setRdpTransferModal(null);
        }}
        onChangePath={(v) => {
          if (rdpTransferModal === 'upload') {
            setRdpUploadDirInput(v);
            try {
              localStorage.setItem(`issh.rdp.uploadDir.${host.id}`, v);
            } catch {
              // ignore
            }
          } else {
            setDownloadDir(v);
            try {
              if (v.trim()) localStorage.setItem('issh.rdp_download_dir.v1', v.trim());
            } catch {
              // ignore
            }
          }
        }}
        onStartUpload={async (items: UploadSourceItem[]) => {
          if (!sessionIdRef.current) {
            setRdpModalError('RDP 会话未连接');
            return;
          }
          setRdpModalBusy(true);
          setRdpModalError(null);
          setRdpModalDone(null);
          setRdpModalProgress(
            items.map((it) => ({ name: it.relativePath, pct: 0, status: 'pending' })),
          );
          try {
            // Batch uploads (max 3MB or 5 files per Tauri IPC call) so large folders never freeze IPC
            const MAX_BATCH_BYTES = 3 * 1024 * 1024;
            const MAX_BATCH_FILES = 5;
            let cursor = 0;
            while (cursor < items.length) {
              const batch: RdpUploadFileItem[] = [];
              const batchIndices: number[] = [];
              let batchBytes = 0;

              while (cursor < items.length && batch.length < MAX_BATCH_FILES) {
                const it = items[cursor];
                if (batch.length > 0 && batchBytes + it.size > MAX_BATCH_BYTES) break;
                const idx = cursor;
                cursor++;
                batchIndices.push(idx);
                setRdpModalProgress((prev) =>
                  prev.map((row, rIdx) => (rIdx === idx ? { ...row, pct: 25, status: 'active' } : row)),
                );
                if (it.kind === 'browser') {
                  const buf = new Uint8Array(await it.file.arrayBuffer());
                  let bin = '';
                  for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
                  batch.push({ name: it.relativePath, dataB64: btoa(bin) });
                } else {
                  const dataB64 = await readLocalFileBase64(it.fullPath);
                  batch.push({ name: it.relativePath, dataB64 });
                }
                batchBytes += it.size;
              }

              await rdpUploadFiles(sessionIdRef.current, batch);
              setRdpModalProgress((prev) =>
                prev.map((row, rIdx) =>
                  batchIndices.includes(rIdx) ? { ...row, pct: 100, status: 'done' } : row,
                ),
              );
              await new Promise((r) => setTimeout(r, 120));
            }
          } catch (err) {
            setRdpModalError(err instanceof Error ? err.message : String(err));
          } finally {
            setRdpModalBusy(false);
          }
        }}
        onStartDownload={async (targetPath) => {
          if (!sessionIdRef.current) {
            setRdpModalError('RDP 会话未连接');
            return;
          }
          const trimmed = targetPath.trim();
          if (trimmed) {
            const ok = await checkLocalDirExists(trimmed).catch(() => false);
            if (!ok) {
              setRdpModalError(`本机保存路径不存在：${trimmed}`);
              return;
            }
            void rdpSetDownloadDir(sessionIdRef.current, trimmed);
          }
          setRdpModalBusy(true);
          setRdpModalError(null);
          setRdpModalDone(null);
          setRdpModalProgress([]);
          void rdpDownloadSelectedFiles(sessionIdRef.current, trimmed || undefined);
          if (rdpDlTimeoutRef.current !== null) window.clearTimeout(rdpDlTimeoutRef.current);
          rdpDlTimeoutRef.current = window.setTimeout(() => {
            setRdpModalBusy(false);
            setRdpModalError('未选择文件（请先在远程桌面选中一个或多个文件并按 Ctrl+C 复制）');
          }, 3000);
        }}
      />
    </div>
  );
}
