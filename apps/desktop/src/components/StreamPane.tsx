import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  ChevronDown,
  Clipboard,
  Hand,
  Keyboard,
  Maximize2,
  Minimize2,
  Monitor,
  MousePointer2,
  RefreshCw,
  SlidersHorizontal,
  Unplug,
  Volume2,
  VolumeX,
  Wifi,
  Zap,
} from 'lucide-react';
import type { ConnectionStatus, HostConfig } from '@issh/core';
import { isTauriRuntime } from '../transport/runtime';
import {
  StreamViewerSession,
  type StreamHostDiag,
  type StreamStats,
} from '../transport/streamClient';
import { RdpAudioPlayer } from '../utils/rdpAudioPlayer';
import { isTouchDevice } from '../utils/touchEnv';

interface StreamPaneProps {
  host: HostConfig;
  active: boolean;
  isMobile?: boolean;
  onStatusChange?: (status: ConnectionStatus, error?: string) => void;
  onCloseTab?: () => void;
}

const FPS_OPTIONS = [30, 60, 120, 144, 240] as const;
const BITRATE_OPTIONS = [8, 15, 30, 50] as const;

export function StreamPane({
  host,
  active,
  isMobile = false,
  onStatusChange,
  onCloseTab,
}: StreamPaneProps) {
  const isTouch = isMobile || isTouchDevice();
  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const sessionRef = useRef<StreamViewerSession | null>(null);
  const audioPlayerRef = useRef<RdpAudioPlayer | null>(null);
  const mobileInputRef = useRef<HTMLInputElement>(null);
  const lastRemoteClipRef = useRef<string>('');

  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [stats, setStats] = useState<StreamStats>({
    fps: 0,
    rttMs: 0,
    bitrateMbps: 0,
    routeType: 'unknown',
    width: 0,
    height: 0,
  });

  const [fitMode, setFitMode] = useState<'fit' | 'actual'>('fit');
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [targetFps, setTargetFps] = useState<number>(host.stream?.targetFps ?? 60);
  const [bitrateMbps, setBitrateMbps] = useState<number>(host.stream?.maxBitrateMbps ?? 15);
  const [audioEnabled, setAudioEnabled] = useState<boolean>(host.stream?.audio !== false);
  const [clipboardSync, setClipboardSync] = useState<boolean>(host.stream?.clipboard !== false);
  const [monitorCount, setMonitorCount] = useState<number>(1);
  const [activeMonitor, setActiveMonitor] = useState<number>(0);
  const [hostDiag, setHostDiag] = useState<StreamHostDiag | null>(null);
  const audioEnabledRef = useRef(audioEnabled);
  const clipboardSyncRef = useRef(clipboardSync);
  audioEnabledRef.current = audioEnabled;
  clipboardSyncRef.current = clipboardSync;
  const [showQualityMenu, setShowQualityMenu] = useState(false);
  const [showComboMenu, setShowComboMenu] = useState(false);
  const [toolbarOpen, setToolbarOpen] = useState(false);
  const [reconnectSeq, setReconnectSeq] = useState(0);

  // Android / Touch state
  const [touchMode, setTouchMode] = useState<'trackpad' | 'direct'>('trackpad');
  const [mobileBarOpen, setMobileBarOpen] = useState(false);
  const cursorPosRef = useRef<{ x: number; y: number }>({ x: 0.5, y: 0.5 });
  const touchStateRef = useRef<{
    active: boolean;
    fingers: number;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    moved: boolean;
    startTime: number;
  }>({
    active: false,
    fingers: 0,
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    moved: false,
    startTime: 0,
  });

  const useFloatingToolButton = isFullscreen || (host.stream?.hideToolbar ?? true);
  const showFullToolbar = !useFloatingToolButton || toolbarOpen;

  const updateStatus = useCallback(
    (next: ConnectionStatus, err?: string) => {
      setStatus(next);
      setErrorMsg(err ?? null);
      onStatusChange?.(next, err);
    },
    [onStatusChange],
  );

  // Connect WebRTC session
  useEffect(() => {
    if (!isTauriRuntime()) {
      updateStatus('error', '串流协议需要在桌面端或安卓客户端中使用');
      return;
    }
    const deviceId = host.stream?.deviceId?.trim() || host.host?.trim();
    if (!deviceId) {
      updateStatus('error', '未配置目标串流设备 ID');
      return;
    }

    let cancelled = false;
    updateStatus('connecting');
    const audioPlayer = new RdpAudioPlayer();
    audioPlayerRef.current = audioPlayer;

    const session = new StreamViewerSession(
      {
        deviceId,
        accessCode: host.stream?.accessCode,
        targetFps,
        maxBitrateMbps: bitrateMbps,
        codec: host.stream?.codec ?? 'h264',
      },
      {
        onStream: (stream) => {
          if (cancelled) return;
          if (videoRef.current) {
            videoRef.current.srcObject = stream;
            void videoRef.current.play().catch(() => {});
          }
        },
        onStateChange: (st, err) => {
          if (cancelled) return;
          updateStatus(st, err);
        },
        onStats: (nextStats) => {
          if (!cancelled) setStats(nextStats);
        },
        onAudioChunk: (chunk) => {
          if (!cancelled && audioEnabledRef.current) {
            audioPlayer.feedBinaryChunk(chunk);
          }
        },
        onHostMeta: (meta) => {
          if (!cancelled && meta.monitorCount > 0) {
            setMonitorCount(meta.monitorCount);
          }
        },
        onHostDiag: (diag) => {
          if (!cancelled) setHostDiag(diag);
        },
        onClipboardUpdate: (text) => {
          if (cancelled || !clipboardSyncRef.current || !text) return;
          lastRemoteClipRef.current = text;
          void navigator.clipboard?.writeText(text).catch(() => {});
        },
      },
    );
    sessionRef.current = session;

    session.connect().catch((err) => {
      if (!cancelled) {
        updateStatus('error', err instanceof Error ? err.message : String(err));
      }
    });

    return () => {
      cancelled = true;
      session.close(true);
      sessionRef.current = null;
      audioPlayer.dispose();
      audioPlayerRef.current = null;
      if (videoRef.current) {
        videoRef.current.srcObject = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host.id, host.stream?.deviceId, host.stream?.accessCode, reconnectSeq]);

  // Fullscreen listener
  useEffect(() => {
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  // Compute normalized (0..1) coordinates inside the actual video content box (letterbox aware)
  const getNormalizedCoords = useCallback((clientX: number, clientY: number): { x: number; y: number } | null => {
    const video = videoRef.current;
    if (!video) return null;
    const rect = video.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;

    const vw = video.videoWidth || stats.width || 1920;
    const vh = video.videoHeight || stats.height || 1080;
    let contentLeft = rect.left;
    let contentTop = rect.top;
    let contentWidth = rect.width;
    let contentHeight = rect.height;

    if (fitMode === 'fit') {
      const videoAspect = vw / vh;
      const boxAspect = rect.width / rect.height;
      if (boxAspect > videoAspect) {
        contentWidth = rect.height * videoAspect;
        contentLeft = rect.left + (rect.width - contentWidth) / 2;
      } else {
        contentHeight = rect.width / videoAspect;
        contentTop = rect.top + (rect.height - contentHeight) / 2;
      }
    }

    const x = Math.max(0, Math.min(1, (clientX - contentLeft) / contentWidth));
    const y = Math.max(0, Math.min(1, (clientY - contentTop) / contentHeight));
    return { x, y };
  }, [fitMode, stats.width, stats.height]);

  // PC Keyboard capture when active & connected
  useEffect(() => {
    if (!active || status !== 'connected' || isTouch) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
      audioPlayerRef.current?.resume();
      // Sync local clipboard to remote host just before Ctrl+V
      if ((e.ctrlKey || e.metaKey) && e.code === 'KeyV' && clipboardSyncRef.current) {
        void navigator.clipboard
          ?.readText()
          .then((txt) => {
            if (txt && txt !== lastRemoteClipRef.current) {
              lastRemoteClipRef.current = txt;
              sessionRef.current?.sendClipboard(txt);
            }
          })
          .catch(() => {});
      }
      e.preventDefault();
      sessionRef.current?.sendKey(e.code, true);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
      e.preventDefault();
      sessionRef.current?.sendKey(e.code, false);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [active, status, isTouch]);

  // PC Mouse handlers
  const lastMoveSentRef = useRef(0);
  const handleMouseMove = (e: React.MouseEvent) => {
    if (status !== 'connected' || isTouch) return;
    const now = performance.now();
    if (now - lastMoveSentRef.current < 4) return; // ~250Hz low-latency polling
    lastMoveSentRef.current = now;
    const pt = getNormalizedCoords(e.clientX, e.clientY);
    if (pt) {
      cursorPosRef.current = pt;
      sessionRef.current?.sendMouseMove(pt.x, pt.y);
    }
  };

  const handleMouseDown = (e: React.MouseEvent) => {
    if (status !== 'connected' || isTouch) return;
    e.preventDefault();
    audioPlayerRef.current?.resume();
    setShowQualityMenu(false);
    setShowComboMenu(false);
    if (useFloatingToolButton && toolbarOpen) setToolbarOpen(false);
    const pt = getNormalizedCoords(e.clientX, e.clientY);
    if (pt) {
      cursorPosRef.current = pt;
      sessionRef.current?.sendMouseButton(e.button, true, pt.x, pt.y);
    }
  };

  const handleMouseUp = (e: React.MouseEvent) => {
    if (status !== 'connected' || isTouch) return;
    e.preventDefault();
    const pt = getNormalizedCoords(e.clientX, e.clientY);
    if (pt) {
      sessionRef.current?.sendMouseButton(e.button, false, pt.x, pt.y);
    }
  };

  const handleWheel = (e: React.WheelEvent) => {
    if (status !== 'connected') return;
    e.preventDefault();
    const dy = Math.round(-e.deltaY * 1.2);
    const dx = Math.round(e.deltaX * 1.2);
    sessionRef.current?.sendMouseWheel(dx, dy);
  };

  // Android / Touch handlers
  const handleTouchStart = (e: React.TouchEvent) => {
    if (status !== 'connected') return;
    audioPlayerRef.current?.resume();
    const t0 = e.touches[0];
    if (!t0) return;
    touchStateRef.current = {
      active: true,
      fingers: e.touches.length,
      startX: t0.clientX,
      startY: t0.clientY,
      lastX: t0.clientX,
      lastY: t0.clientY,
      moved: false,
      startTime: Date.now(),
    };
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    if (status !== 'connected' || !touchStateRef.current.active) return;
    const t0 = e.touches[0];
    if (!t0) return;
    const dx = t0.clientX - touchStateRef.current.lastX;
    const dy = t0.clientY - touchStateRef.current.lastY;
    if (
      Math.abs(t0.clientX - touchStateRef.current.startX) > 6 ||
      Math.abs(t0.clientY - touchStateRef.current.startY) > 6
    ) {
      touchStateRef.current.moved = true;
    }
    touchStateRef.current.lastX = t0.clientX;
    touchStateRef.current.lastY = t0.clientY;

    if (e.touches.length === 2) {
      // 2-finger scroll
      sessionRef.current?.sendMouseWheel(0, Math.round(dy * 3));
      return;
    }

    if (touchMode === 'trackpad') {
      const rect = containerRef.current?.getBoundingClientRect();
      const w = rect?.width || 800;
      const h = rect?.height || 450;
      const nextX = Math.max(0, Math.min(1, cursorPosRef.current.x + (dx / w) * 1.35));
      const nextY = Math.max(0, Math.min(1, cursorPosRef.current.y + (dy / h) * 1.35));
      cursorPosRef.current = { x: nextX, y: nextY };
      sessionRef.current?.sendMouseMove(nextX, nextY);
    } else {
      const pt = getNormalizedCoords(t0.clientX, t0.clientY);
      if (pt) {
        cursorPosRef.current = pt;
        sessionRef.current?.sendMouseMove(pt.x, pt.y);
      }
    }
  };

  const handleTouchEnd = (e: React.TouchEvent) => {
    if (status !== 'connected' || !touchStateRef.current.active) return;
    const st = touchStateRef.current;
    if (e.touches.length === 0) {
      st.active = false;
      const elapsed = Date.now() - st.startTime;
      if (!st.moved && elapsed < 320) {
        if (st.fingers >= 2) {
          // 2-finger tap = right click
          const { x, y } = cursorPosRef.current;
          sessionRef.current?.sendMouseButton(2, true, x, y);
          sessionRef.current?.sendMouseButton(2, false, x, y);
        } else {
          // 1-finger tap = left click
          const pt =
            touchMode === 'direct'
              ? getNormalizedCoords(st.startX, st.startY) ?? cursorPosRef.current
              : cursorPosRef.current;
          cursorPosRef.current = pt;
          sessionRef.current?.sendMouseButton(0, true, pt.x, pt.y);
          sessionRef.current?.sendMouseButton(0, false, pt.x, pt.y);
        }
      }
    }
  };

  const applyQuality = (fps: number, br: number) => {
    setTargetFps(fps);
    setBitrateMbps(br);
    sessionRef.current?.setQuality(fps, br);
  };

  const toggleFullscreen = () => {
    if (!containerRef.current) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen();
    } else {
      void containerRef.current.requestFullscreen();
    }
  };

  const routeBadge =
    stats.routeType === 'lan'
      ? { text: 'LAN 直连', cls: 'text-emerald-400 bg-emerald-500/15 border-emerald-500/30' }
      : stats.routeType === 'p2p'
        ? { text: 'P2P 打洞', cls: 'text-sky-400 bg-sky-500/15 border-sky-500/30' }
        : stats.routeType === 'relay'
          ? { text: '中继', cls: 'text-amber-400 bg-amber-500/15 border-amber-500/30' }
          : { text: 'WebRTC', cls: 'text-slate-300 bg-white/10 border-white/15' };

  return (
    <div
      ref={containerRef}
      className="relative flex h-full w-full flex-col overflow-hidden bg-black select-none"
      onContextMenu={(e) => e.preventDefault()}
    >
      {/* Compact floating tool button in fullscreen / pure mode (never blocks top desktop UI) */}
      {!isTouch && useFloatingToolButton && !toolbarOpen && (
        <button
          type="button"
          onClick={() => setToolbarOpen(true)}
          className="absolute right-3 top-2.5 z-30 flex items-center gap-1.5 rounded-full border border-white/15 bg-[#0d1117]/75 px-2.5 py-1 text-[11px] text-slate-200 opacity-50 shadow-lg backdrop-blur-md transition hover:opacity-100"
          title="展开串流工具栏"
        >
          <SlidersHorizontal className="h-3 w-3 text-emerald-400" />
          <span>工具</span>
          {status === 'connected' && stats.fps > 0 && (
            <span className="text-[10px] text-slate-400">
              {stats.fps}fps · {stats.rttMs}ms
            </span>
          )}
        </button>
      )}

      {/* Control bar (expanded on click when in fullscreen/pure mode, or pinned when toolbar visible) */}
      {!isTouch && showFullToolbar && (
        <div
          className="absolute top-0 left-0 right-0 z-30 flex h-9 items-center justify-between border-b border-white/10 bg-[#0d1117]/92 px-3 text-xs text-slate-200 backdrop-blur-md"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${
                status === 'connected'
                  ? 'bg-emerald-400'
                  : status === 'connecting'
                    ? 'animate-pulse bg-amber-400'
                    : 'bg-rose-400'
              }`}
            />
            <span className="truncate font-medium text-white">{host.name}</span>
            {status === 'connected' && (
              <>
                <span className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${routeBadge.cls}`}>
                  {routeBadge.text}
                </span>
                <span className="text-[11px] text-slate-400">
                  {stats.width > 0 ? `${stats.width}×${stats.height}` : ''} · {stats.fps} FPS · {stats.rttMs} ms ·{' '}
                  {stats.bitrateMbps} Mbps
                </span>
              </>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            {/* Shortcut combos */}
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setShowComboMenu((v) => !v);
                  setShowQualityMenu(false);
                }}
                className="flex items-center gap-1 rounded px-2 py-1 text-slate-200 hover:bg-white/10"
              >
                <span>快捷键</span>
                <ChevronDown className="h-3 w-3 opacity-70" />
              </button>
              {showComboMenu && (
                <div className="absolute right-0 top-8 z-40 w-36 rounded-lg border border-white/15 bg-[#161b22] p-1 shadow-xl">
                  {[
                    { id: 'ctrl_alt_del', label: '任务管理器' },
                    { id: 'win', label: 'Win 开始菜单' },
                    { id: 'alt_tab', label: 'Alt + Tab' },
                    { id: 'win_d', label: '显示桌面 (Win+D)' },
                    { id: 'win_l', label: '锁定电脑 (Win+L)' },
                  ].map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        sessionRef.current?.sendCombo(item.id);
                        setShowComboMenu(false);
                      }}
                      className="block w-full rounded px-2.5 py-1.5 text-left text-xs text-slate-200 hover:bg-white/10"
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Fit / 100% */}
            <div className="flex items-center rounded bg-white/5 p-0.5">
              <button
                type="button"
                onClick={() => setFitMode('fit')}
                className={`rounded px-2 py-0.5 text-[11px] ${
                  fitMode === 'fit' ? 'bg-white/20 text-white' : 'text-slate-400 hover:text-white'
                }`}
              >
                适应
              </button>
              <button
                type="button"
                onClick={() => setFitMode('actual')}
                className={`rounded px-2 py-0.5 text-[11px] ${
                  fitMode === 'actual' ? 'bg-white/20 text-white' : 'text-slate-400 hover:text-white'
                }`}
              >
                100%
              </button>
            </div>

            {/* Quality & FPS */}
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setShowQualityMenu((v) => !v);
                  setShowComboMenu(false);
                }}
                className="flex items-center gap-1 rounded px-2 py-1 text-slate-200 hover:bg-white/10"
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                <span>{targetFps}Hz</span>
              </button>
              {showQualityMenu && (
                <div className="absolute right-0 top-8 z-40 w-56 rounded-lg border border-white/15 bg-[#161b22] p-3 shadow-xl space-y-3">
                  <div>
                    <div className="mb-1.5 text-[11px] text-slate-400">目标帧率</div>
                    <div className="grid grid-cols-5 gap-1">
                      {FPS_OPTIONS.map((f) => (
                        <button
                          key={f}
                          type="button"
                          onClick={() => applyQuality(f, bitrateMbps)}
                          className={`rounded py-1 text-[11px] ${
                            targetFps === f
                              ? 'bg-emerald-500 text-slate-950 font-semibold'
                              : 'bg-white/5 text-slate-300 hover:bg-white/15'
                          }`}
                        >
                          {f}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div>
                    <div className="mb-1.5 text-[11px] text-slate-400">码率上限 (Mbps)</div>
                    <div className="grid grid-cols-4 gap-1">
                      {BITRATE_OPTIONS.map((b) => (
                        <button
                          key={b}
                          type="button"
                          onClick={() => applyQuality(targetFps, b)}
                          className={`rounded py-1 text-[11px] ${
                            bitrateMbps === b
                              ? 'bg-emerald-500 text-slate-950 font-semibold'
                              : 'bg-white/5 text-slate-300 hover:bg-white/15'
                          }`}
                        >
                          {b}M
                        </button>
                      ))}
                    </div>
                  </div>
                  <div>
                    <div className="mb-1.5 text-[11px] text-slate-400">
                      远程分辨率（2K/4K 需目标屏或虚拟显示器支持）
                    </div>
                    <div className="grid grid-cols-2 gap-1">
                      {[
                        {
                          label: '跟随本机屏',
                          w: Math.round(window.screen.width * (window.devicePixelRatio || 1)),
                          h: Math.round(window.screen.height * (window.devicePixelRatio || 1)),
                        },
                        { label: '1920×1080', w: 1920, h: 1080 },
                        { label: '2560×1440 (2K)', w: 2560, h: 1440 },
                        { label: '3840×2160 (4K)', w: 3840, h: 2160 },
                      ].map((res) => (
                        <button
                          key={res.label}
                          type="button"
                          onClick={() => {
                            sessionRef.current?.setResolution(res.w, res.h, targetFps);
                            setShowQualityMenu(false);
                          }}
                          className="rounded bg-white/5 px-2 py-1 text-[11px] text-slate-200 hover:bg-white/15"
                        >
                          {res.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={() => {
                const next = !audioEnabled;
                setAudioEnabled(next);
                if (next) audioPlayerRef.current?.resume();
                sessionRef.current?.setAudioEnabled(next);
              }}
              className={`rounded p-1 hover:bg-white/10 ${
                audioEnabled ? 'text-emerald-400' : 'text-slate-500'
              }`}
              title={audioEnabled ? '远程音频已开启（点击静音）' : '远程音频已静音（点击开启）'}
            >
              {audioEnabled ? <Volume2 className="h-3.5 w-3.5" /> : <VolumeX className="h-3.5 w-3.5" />}
            </button>

            {monitorCount > 1 && (
              <button
                type="button"
                onClick={() => {
                  const next = (activeMonitor + 1) % monitorCount;
                  setActiveMonitor(next);
                  sessionRef.current?.switchMonitor(next);
                }}
                className="flex items-center gap-1 rounded px-2 py-1 text-slate-200 hover:bg-white/10"
                title="切换远程显示器"
              >
                <Monitor className="h-3.5 w-3.5" />
                <span>屏 {activeMonitor + 1}/{monitorCount}</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setClipboardSync((v) => !v)}
              className={`rounded p-1 hover:bg-white/10 ${
                clipboardSync ? 'text-sky-400' : 'text-slate-500'
              }`}
              title={clipboardSync ? '双向剪贴板同步：开' : '双向剪贴板同步：关'}
            >
              <Clipboard className="h-3.5 w-3.5" />
            </button>

            <button
              type="button"
              onClick={() => sessionRef.current?.requestKeyframe()}
              className="rounded p-1 text-slate-300 hover:bg-white/10 hover:text-amber-300"
              title="强制刷新关键帧 (IDR)"
            >
              <Zap className="h-3.5 w-3.5" />
            </button>

            <button
              type="button"
              onClick={toggleFullscreen}
              className="rounded p-1 text-slate-300 hover:bg-white/10 hover:text-white"
              title={isFullscreen ? '退出全屏' : '全屏'}
            >
              {isFullscreen ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
            </button>

            <button
              type="button"
              onClick={() => setReconnectSeq((n) => n + 1)}
              className="rounded p-1 text-slate-300 hover:bg-white/10 hover:text-white"
              title="重新连接"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </button>

            {useFloatingToolButton && (
              <button
                type="button"
                onClick={() => {
                  setToolbarOpen(false);
                  setShowQualityMenu(false);
                  setShowComboMenu(false);
                }}
                className="rounded bg-white/10 px-2 py-1 text-[11px] text-slate-200 hover:bg-white/20"
                title="收起工具栏"
              >
                收起
              </button>
            )}

            {onCloseTab && (
              <button
                type="button"
                onClick={onCloseTab}
                className="rounded p-1 text-rose-400 hover:bg-rose-500/20"
                title="断开连接"
              >
                <Unplug className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Video canvas area */}
      <div
        className="relative flex flex-1 items-center justify-center overflow-auto bg-black"
        onMouseMove={handleMouseMove}
        onMouseDown={handleMouseDown}
        onMouseUp={handleMouseUp}
        onWheel={handleWheel}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        style={{ touchAction: 'none' }}
      >
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted={host.stream?.audio === false}
          className={
            fitMode === 'fit'
              ? 'h-full w-full object-contain'
              : 'max-h-none max-w-none'
          }
        />

        {/* Host diagnostic overlay when connected with error or 0 FPS */}
        {status === 'connected' && (hostDiag?.error || (stats.fps === 0 && hostDiag)) && (
          <div className="pointer-events-none absolute bottom-4 left-4 z-20 max-w-lg rounded-lg border border-white/15 bg-[#0d1117]/90 px-3 py-2 text-[11px] text-slate-300 backdrop-blur">
            {hostDiag?.error ? (
              <span style={{ color: '#fda4af' }}>被控端提示：{hostDiag.error}</span>
            ) : hostDiag ? (
              <span>
                被控端抓屏模式：{hostDiag.captureMode.toUpperCase()} · {hostDiag.width}×{hostDiag.height} · 已发帧 {hostDiag.framesSent}
              </span>
            ) : null}
          </div>
        )}

        {/* Connecting / Error overlay */}
        {status !== 'connected' && (
          <div className="absolute inset-0 z-10 flex flex-col items-center justify-center bg-[#0b0f17]/90 px-6 text-center">
            <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-white/5 border border-white/10">
              {status === 'connecting' ? (
                <Wifi className="h-6 w-6 animate-pulse text-emerald-400" />
              ) : (
                <Monitor className="h-6 w-6 text-rose-400" />
              )}
            </div>
            <div className="text-sm font-medium" style={{ color: '#f1f5f9' }}>
              {status === 'connecting'
                ? `正在通过 P2P 打洞连接 ${host.name}...`
                : status === 'disconnected'
                  ? '串流会话已断开'
                  : '串流连接失败'}
            </div>
            {errorMsg && (
              <div className="mt-1.5 max-w-md text-xs" style={{ color: '#fda4af' }}>
                {errorMsg}
              </div>
            )}
            {status !== 'connecting' && isTauriRuntime() && (
              <button
                type="button"
                onClick={() => setReconnectSeq((n) => n + 1)}
                className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-4 py-2 text-xs font-medium text-slate-950 hover:bg-emerald-400"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                重新连接
              </button>
            )}
          </div>
        )}
      </div>

      {/* Android / Touch floating action pill & hidden keyboard bridge */}
      {isTouch && status === 'connected' && (
        <>
          <input
            ref={mobileInputRef}
            type="text"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            className="pointer-events-none fixed -top-20 left-0 h-1 w-1 opacity-0"
            onInput={(e) => {
              const el = e.currentTarget;
              if (el.value) {
                sessionRef.current?.sendUnicode(el.value);
                el.value = '';
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Backspace') {
                sessionRef.current?.sendKey('Backspace', true);
                sessionRef.current?.sendKey('Backspace', false);
              } else if (e.key === 'Enter') {
                sessionRef.current?.sendKey('Enter', true);
                sessionRef.current?.sendKey('Enter', false);
              }
            }}
          />

          <div className="fixed bottom-4 right-4 z-30 flex flex-col items-end gap-2">
            {mobileBarOpen && (
              <div className="flex flex-wrap items-center justify-end gap-1.5 rounded-2xl border border-white/15 bg-[#0d1117]/95 p-2 shadow-2xl backdrop-blur-md">
                <span className={`rounded border px-1.5 py-0.5 text-[10px] ${routeBadge.cls}`}>
                  {routeBadge.text} · {stats.fps}fps · {stats.rttMs}ms
                </span>
                <button
                  type="button"
                  onClick={() => setTouchMode((m) => (m === 'trackpad' ? 'direct' : 'trackpad'))}
                  className="flex items-center gap-1 rounded-lg bg-white/10 px-2.5 py-1.5 text-xs text-white"
                >
                  {touchMode === 'trackpad' ? (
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
                <button
                  type="button"
                  onClick={() => mobileInputRef.current?.focus()}
                  className="flex items-center gap-1 rounded-lg bg-white/10 px-2.5 py-1.5 text-xs text-white"
                >
                  <Keyboard className="h-3.5 w-3.5" />
                  <span>键盘</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const next = !audioEnabled;
                    setAudioEnabled(next);
                    if (next) audioPlayerRef.current?.resume();
                    sessionRef.current?.setAudioEnabled(next);
                  }}
                  className="flex items-center gap-1 rounded-lg bg-white/10 px-2.5 py-1.5 text-xs text-white"
                >
                  {audioEnabled ? <Volume2 className="h-3.5 w-3.5 text-emerald-400" /> : <VolumeX className="h-3.5 w-3.5 text-slate-400" />}
                  <span>音频</span>
                </button>
                {monitorCount > 1 && (
                  <button
                    type="button"
                    onClick={() => {
                      const next = (activeMonitor + 1) % monitorCount;
                      setActiveMonitor(next);
                      sessionRef.current?.switchMonitor(next);
                    }}
                    className="rounded-lg bg-white/10 px-2.5 py-1.5 text-xs text-white"
                  >
                    屏 {activeMonitor + 1}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => sessionRef.current?.requestKeyframe()}
                  className="rounded-lg bg-white/10 px-2 py-1.5 text-xs text-amber-300"
                >
                  刷新帧
                </button>
                <button
                  type="button"
                  onClick={() => sessionRef.current?.sendCombo('win')}
                  className="rounded-lg bg-white/10 px-2 py-1.5 text-xs text-white"
                >
                  Win
                </button>
                <button
                  type="button"
                  onClick={() => {
                    sessionRef.current?.sendKey('Escape', true);
                    sessionRef.current?.sendKey('Escape', false);
                  }}
                  className="rounded-lg bg-white/10 px-2 py-1.5 text-xs text-white"
                >
                  Esc
                </button>
                <button
                  type="button"
                  onClick={() => sessionRef.current?.sendCombo('alt_tab')}
                  className="rounded-lg bg-white/10 px-2 py-1.5 text-xs text-white"
                >
                  Alt+Tab
                </button>
                {useFloatingToolButton && (
              <button
                type="button"
                onClick={() => {
                  setToolbarOpen(false);
                  setShowQualityMenu(false);
                  setShowComboMenu(false);
                }}
                className="rounded bg-white/10 px-2 py-1 text-[11px] text-slate-200 hover:bg-white/20"
                title="收起工具栏"
              >
                收起
              </button>
            )}

            {onCloseTab && (
                  <button
                    type="button"
                    onClick={onCloseTab}
                    className="rounded-lg bg-rose-500/20 px-2.5 py-1.5 text-xs text-rose-300"
                  >
                    断开
                  </button>
                )}
              </div>
            )}

            <button
              type="button"
              onClick={() => setMobileBarOpen((v) => !v)}
              className="flex h-10 w-10 items-center justify-center rounded-full border border-white/20 bg-[#0d1117]/90 text-emerald-400 shadow-lg backdrop-blur-md"
              title="串流控制菜单"
            >
              <Activity className="h-4 w-4" />
            </button>
          </div>
        </>
      )}
    </div>
  );
}
