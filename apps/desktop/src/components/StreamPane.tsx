import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ClipboardCopy,
  Download,
  Eye,
  EyeOff,
  Gamepad2,
  Gauge,
  Loader2,
  Maximize2,
  Minimize2,
  Monitor,
  Play,
  RefreshCw,
  Square,
  Unplug,
  Upload,
  Volume2,
  VolumeX,
  Zap,
} from 'lucide-react';
import type { ConnectionStatus, HostConfig } from '@issh/core';
import { JellySwitch } from './JellyControls';
import {
  RemoteTransferModal,
  type TransferProgressItem,
  type UploadSourceItem,
} from './RemoteTransferModal';
import { isTauriRuntime } from '../transport/runtime';
import {
  checkLocalDirExists,
  checkStreamPair,
  ensureStreamClientReady,
  focusStreamClient,
  getLocalDisplayCapabilities,
  getStreamDefaultDownloadDir,
  launchStreamClient,
  listenStreamClientStatus,
  listenStreamEmbeddedReady,
  listenStreamPairPin,
  listenStreamSessionEnded,
  listenStreamShowToolbar,
  readLocalClipboardText,
  readLocalFileBase64,
  saveLocalDownloadedFile,
  setStreamClientBounds,
  startStreamAutoPair,
  stopStreamClient,
  StreamControlSession,
  writeLocalClipboardText,
  type LocalDisplayCapabilities,
  type RemoteHostHandshakeMeta,
  type StreamEmbedBounds,
} from '../transport/streamClient';

interface StreamPaneProps {
  host: HostConfig;
  active: boolean;
  isMobile?: boolean;
  onStatusChange?: (status: ConnectionStatus, error?: string) => void;
  onCloseTab?: () => void;
}

interface StreamPrefs {
  resolution: string;
  fps: number;
  bitrateMbps: number;
  displayMode: 'embedded' | 'borderless' | 'fullscreen' | 'windowed';
  enableAudio: boolean;
  muteHostAudio: boolean;
  enableGamepad: boolean;
  enableClipboard: boolean;
  enableYuv444: boolean;
  showPerfOverlay: boolean;
  videoCodec: 'auto' | 'H.264' | 'HEVC' | 'AV1';
  hidePhysicalDisplay: boolean;
}

function loadStreamPrefs(hostId: string): StreamPrefs {
  try {
    const raw = localStorage.getItem(`issh.stream.prefs.${hostId}`);
    if (raw) {
      return {
        resolution: 'auto',
        fps: 0,
        bitrateMbps: 80,
        displayMode: 'embedded',
        enableAudio: true,
        muteHostAudio: true,
        enableGamepad: true,
        enableClipboard: true,
        enableYuv444: false,
        showPerfOverlay: false,
        videoCodec: 'auto',
        hidePhysicalDisplay: true,
        ...(JSON.parse(raw) as Partial<StreamPrefs>),
      };
    }
  } catch {
    // ignore
  }
  return {
    resolution: 'auto',
    fps: 0,
    bitrateMbps: 80,
    displayMode: 'embedded',
    enableAudio: true,
    muteHostAudio: true,
    enableGamepad: true,
    enableClipboard: true,
    enableYuv444: false,
    showPerfOverlay: false,
    videoCodec: 'auto',
    hidePhysicalDisplay: true,
  };
}

function saveStreamPrefs(hostId: string, prefs: StreamPrefs) {
  try {
    localStorage.setItem(`issh.stream.prefs.${hostId}`, JSON.stringify(prefs));
  } catch {
    // ignore
  }
}

const STANDARD_RES_PRESETS: Array<[number, number]> = [
  [1280, 720],
  [1600, 900],
  [1920, 1080],
  [2560, 1080],
  [2560, 1440],
  [2560, 1600],
  [3440, 1440],
  [3840, 2160],
];

export function StreamPane({ host, active, isMobile, onStatusChange }: StreamPaneProps) {
  const [status, setStatus] = useState<ConnectionStatus>('disconnected');
  const [stageText, setStageText] = useState<string>('请确认以下串流参数后，点击「开始串流连接」');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [toolbarHidden, setToolbarHidden] = useState(false);
  const [caps, setCaps] = useState<LocalDisplayCapabilities | null>(null);
  const [remoteMeta, setRemoteMeta] = useState<RemoteHostHandshakeMeta | null>(null);
  const [activeHostIp, setActiveHostIp] = useState<string>('');
  const [targetAppName, setTargetAppName] = useState<string>('Virtual Display');
  const [activeDimsLabel, setActiveDimsLabel] = useState<string>('');
  const [prefs, setPrefs] = useState<StreamPrefs>(() => loadStreamPrefs(host.id));

  // Upload / Download modal state
  const [transferModal, setTransferModal] = useState<'upload' | 'download' | null>(null);
  const [uploadDir, setUploadDir] = useState<string>(() => {
    try {
      return localStorage.getItem(`issh.stream.uploadDir.${host.id}`) ?? '';
    } catch {
      return '';
    }
  });
  const [downloadDir, setDownloadDir] = useState<string>(() => {
    try {
      return localStorage.getItem('issh.stream.downloadDir.v1') ?? '';
    } catch {
      return '';
    }
  });
  const [transferBusy, setTransferBusy] = useState(false);
  const [transferError, setTransferError] = useState<string | null>(null);
  const [transferDone, setTransferDone] = useState<string | null>(null);
  const [progressItems, setProgressItems] = useState<TransferProgressItem[]>([]);
  const [toolbarBadge, setToolbarBadge] = useState<string | null>(null);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const controlRef = useRef<StreamControlSession | null>(null);
  const lastClipRef = useRef<string>('');
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const downloadDirRef = useRef(downloadDir);
  downloadDirRef.current = downloadDir;
  const onStatusChangeRef = useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;

  // Download reassembly buffers (per filename)
  const dlBuffersRef = useRef<Map<string, { chunks: string[]; size: number }>>(new Map());
  const dlSavedCountRef = useRef<number>(0);

  const updatePrefs = (patch: Partial<StreamPrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      saveStreamPrefs(host.id, next);
      return next;
    });
  };

  useEffect(() => {
    void getLocalDisplayCapabilities()
      .then((localCaps) => setCaps(localCaps))
      .catch(() => {});
    if (!downloadDir) {
      void getStreamDefaultDownloadDir()
        .then((dir) => {
          if (dir) setDownloadDir(dir);
        })
        .catch(() => {});
    }
  }, [downloadDir]);

  // Listen for browser fullscreenchange so ESC exits cleanly and recalculates bounds
  useEffect(() => {
    const onFsChange = () => {
      const fs = Boolean(document.fullscreenElement);
      setIsFullscreen(fs);
      if (fs) setToolbarHidden(true);
      else setToolbarHidden(false);
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const resolutionOptions = useMemo(() => {
    const curW = caps?.currentWidth ?? 1920;
    const curH = caps?.currentHeight ?? 1080;
    const maxW = caps?.maxWidth ?? curW;
    const maxH = caps?.maxHeight ?? curH;

    const opts: Array<{ value: string; label: string }> = [
      { value: 'auto', label: `自适应本机 (${curW} × ${curH})` },
    ];
    const seen = new Set<string>();
    const addRes = (w: number, h: number) => {
      if (w > maxW || h > maxH) return;
      const key = `${w}x${h}`;
      if (seen.has(key)) return;
      seen.add(key);
      opts.push({ value: key, label: `${w} × ${h}` });
    };
    addRes(maxW, maxH);
    addRes(curW, curH);
    for (const [w, h] of STANDARD_RES_PRESETS) {
      addRes(w, h);
    }
    return opts;
  }, [caps]);

  const refreshRateOptions = useMemo(() => {
    const maxHz = caps?.maxRefreshRate ?? 60;
    const set = new Set<number>([30, 60, 90, 120, 144, 165, 180, 240, 360, 480]);
    if (caps) {
      for (const hz of caps.supportedRefreshRates) {
        if (hz >= 30 && hz <= maxHz) set.add(hz);
      }
      set.add(maxHz);
    }
    const filtered = Array.from(set)
      .filter((hz) => hz <= maxHz)
      .sort((a, b) => a - b);
    return [
      { value: 0, label: `自动（本机最高 ${maxHz}Hz）` },
      ...filtered.map((hz) => ({ value: hz, label: `${hz} Hz` })),
    ];
  }, [caps]);

  const computeViewportBounds = useCallback(
    (visible: boolean, showPill = false): StreamEmbedBounds => {
      const el = viewportRef.current;
      const dpr = window.devicePixelRatio || 1;
      if (!el) {
        return {
          x: 0,
          y: 80,
          width: Math.round(window.innerWidth * dpr),
          height: Math.round((window.innerHeight - 80) * dpr),
          visible,
          showPill,
        };
      }
      const rect = el.getBoundingClientRect();
      return {
        x: Math.round(rect.left * dpr),
        y: Math.round(rect.top * dpr),
        width: Math.max(0, Math.round(rect.width * dpr)),
        height: Math.max(0, Math.round(rect.height * dpr)),
        visible,
        showPill,
      };
    },
    [],
  );

  // Hide embedded Win32 child window whenever a modal is open so HTML modals are never occluded!
  const shouldShowEmbedded = active && transferModal === null;

  const syncBounds = useCallback(
    (visibleOverride?: boolean) => {
      if (!streaming || prefsRef.current.displayMode !== 'embedded') return;
      const vis = visibleOverride ?? shouldShowEmbedded;
      void setStreamClientBounds(computeViewportBounds(vis, vis && toolbarHidden)).catch(() => {});
    },
    [computeViewportBounds, shouldShowEmbedded, streaming, toolbarHidden],
  );

  useEffect(() => {
    if (!streaming || prefs.displayMode !== 'embedded') return;
    syncBounds(shouldShowEmbedded);
    const raf = window.requestAnimationFrame(() => syncBounds(shouldShowEmbedded));

    const onResize = () => syncBounds(shouldShowEmbedded);
    window.addEventListener('resize', onResize);

    let ro: ResizeObserver | null = null;
    if (viewportRef.current && typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => syncBounds(shouldShowEmbedded));
      ro.observe(viewportRef.current);
    }

    let unlistenReady: (() => void) | null = null;
    void listenStreamEmbeddedReady(() => {
      syncBounds(shouldShowEmbedded);
      if (shouldShowEmbedded) void focusStreamClient();
    }).then((fn) => {
      unlistenReady = fn;
    });

    let unlistenPill: (() => void) | null = null;
    void listenStreamShowToolbar(() => {
      setToolbarHidden(false);
    }).then((fn) => {
      unlistenPill = fn;
    });

    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('resize', onResize);
      ro?.disconnect();
      unlistenReady?.();
      unlistenPill?.();
    };
  }, [streaming, prefs.displayMode, shouldShowEmbedded, toolbarHidden, isFullscreen, syncBounds]);

  const resolveEffectiveDisplay = useCallback(
    (p: StreamPrefs, c: LocalDisplayCapabilities | null) => {
      const curW = c?.currentWidth ?? 1920;
      const curH = c?.currentHeight ?? 1080;
      const maxW = c?.maxWidth ?? curW;
      const maxH = c?.maxHeight ?? curH;
      const maxHz = c?.maxRefreshRate ?? 60;

      let width = curW;
      let height = curH;
      if (p.resolution !== 'auto' && p.resolution.includes('x')) {
        const [w, h] = p.resolution.split('x').map(Number);
        if (w > 0 && h > 0) {
          width = Math.min(w, maxW);
          height = Math.min(h, maxH);
        }
      }
      const fps = p.fps > 0 ? Math.min(p.fps, maxHz) : maxHz;
      return { width, height, fps };
    },
    [],
  );

  const launchNativeWindow = useCallback(
    async (
      hostIp: string,
      appName: string,
      c: LocalDisplayCapabilities | null,
      overridePrefs?: Partial<StreamPrefs>,
    ) => {
      const p = { ...prefsRef.current, ...(overridePrefs ?? {}) };
      const { width, height, fps } = resolveEffectiveDisplay(p, c);
      setActiveDimsLabel(`${width}×${height} @ ${fps}Hz`);
      setStageText(`正在启动高刷串流 (${width}×${height} @ ${fps}Hz)...`);

      setStreaming(true);
      await new Promise((r) =>
        window.requestAnimationFrame(() => window.requestAnimationFrame(r)),
      );

      const embedBounds =
        p.displayMode === 'embedded' ? computeViewportBounds(true) : undefined;

      await launchStreamClient({
        hostIp,
        appName,
        width,
        height,
        fps,
        bitrateKbps: p.bitrateMbps * 1000,
        displayMode: p.displayMode,
        enableAudio: p.enableAudio,
        muteHostAudio: p.muteHostAudio,
        enableGamepad: p.enableGamepad,
        enableYuv444: p.enableYuv444,
        showPerfOverlay: p.showPerfOverlay,
        videoCodec: p.videoCodec,
        embedBounds,
      });
      setStatus('connected');
      setStageText(`高刷串流运行中 · ${width}×${height} @ ${fps}Hz`);
      onStatusChangeRef.current?.('connected');
    },
    [computeViewportBounds, resolveEffectiveDisplay],
  );

  const connectAndLaunch = useCallback(async () => {
    if (!isTauriRuntime()) {
      setStatus('error');
      setErrorMsg('高刷串流请在 ISSH 桌面客户端中使用');
      onStatusChangeRef.current?.('error', '仅桌面端支持');
      return;
    }

    if (isMobile) {
      setStatus('disconnected');
      setStageText('移动端高刷串流即将支持，当前可使用 RDP 远程桌面');
      return;
    }

    controlRef.current?.close();
    controlRef.current = null;
    setStatus('connecting');
    setErrorMsg(null);
    setStreaming(false);
    onStatusChangeRef.current?.('connecting');

    let unlistenStatus: (() => void) | null = null;
    let unlistenPin: (() => void) | null = null;

    try {
      const localCaps = caps ?? (await getLocalDisplayCapabilities());
      setCaps(localCaps);

      const deviceId = host.stream?.deviceId || host.host;
      if (!deviceId) throw new Error('缺少目标设备 ID');

      setStageText('正在连接目标主机控制通道...');
      let hostPairError: string | null = null;
      let resolvePrivacy: (() => void) | null = null;
      const ctrl = new StreamControlSession(deviceId, host.stream?.accessCode, {
        onClipboardFromHost: (text) => {
          if (!prefsRef.current.enableClipboard) return;
          if (text && text !== lastClipRef.current) {
            lastClipRef.current = text;
            void writeLocalClipboardText(text);
          }
        },
        onPairResult: (ok, err) => {
          if (ok) {
            setStageText('安全认证已自动通过，正在建立画面...');
          } else if (err) {
            hostPairError = err;
            setStageText(`被控端自动认证异常：${err}`);
          }
        },
        onPrivacyApplied: () => {
          resolvePrivacy?.();
          resolvePrivacy = null;
        },
        onFileResult: (_tid, ok, pathOrErr) => {
          if (!ok) {
            setTransferError(pathOrErr);
          }
        },
        onDownloadEvent: (ev) => {
          if (ev.kind === 'download_err') {
            setTransferBusy(false);
            setTransferError(ev.error || '下载失败');
            setToolbarBadge(null);
          } else if (ev.kind === 'dl_file_start' && ev.name) {
            dlBuffersRef.current.set(ev.name, { chunks: [], size: ev.size ?? 0 });
            setProgressItems((prev) => [
              ...prev,
              { name: ev.name!, pct: 5, status: 'active' },
            ]);
            setToolbarBadge(`下载中 ${ev.index ?? 1}/${ev.total ?? 1}`);
          } else if (ev.kind === 'dl_file_chunk' && ev.name && ev.data) {
            const entry = dlBuffersRef.current.get(ev.name);
            if (entry) {
              entry.chunks.push(ev.data);
              const receivedBytes = entry.chunks.length * 48 * 1024;
              const pct =
                entry.size > 0
                  ? Math.min(95, Math.round((receivedBytes / entry.size) * 100))
                  : 50;
              setProgressItems((prev) =>
                prev.map((it) => (it.name === ev.name ? { ...it, pct } : it)),
              );
            }
          } else if (ev.kind === 'dl_file_end' && ev.name) {
            const entry = dlBuffersRef.current.get(ev.name);
            dlBuffersRef.current.delete(ev.name);
            if (entry) {
              // Concatenate binary chunks and re-encode cleanly to base64
              let bin = '';
              for (const b64 of entry.chunks) {
                bin += atob(b64);
              }
              const fullB64 = btoa(bin);
              const saveDir = downloadDirRef.current.trim();
              void saveLocalDownloadedFile(saveDir, ev.name, fullB64)
                .then(() => {
                  dlSavedCountRef.current += 1;
                  setProgressItems((prev) =>
                    prev.map((it) =>
                      it.name === ev.name ? { ...it, pct: 100, status: 'done' } : it,
                    ),
                  );
                })
                .catch((err) => {
                  setProgressItems((prev) =>
                    prev.map((it) =>
                      it.name === ev.name
                        ? {
                            ...it,
                            status: 'error',
                            detail: err instanceof Error ? err.message : String(err),
                          }
                        : it,
                    ),
                  );
                });
            }
          } else if (ev.kind === 'dl_all_done') {
            window.setTimeout(() => {
              setTransferBusy(false);
              setToolbarBadge(null);
              const savedTo = downloadDirRef.current.trim();
              setTransferDone(`下载完成！文件已保存至：${savedTo}`);
            }, 300);
          }
        },
        onHostDisconnected: () => {
          setToolbarBadge('主机通道断开');
        },
      });
      controlRef.current = ctrl;

      const meta = await ctrl.connect();
      setRemoteMeta(meta);

      if (!meta.serviceInstalled || !meta.serviceRunning) {
        throw new Error(
          '目标电脑尚未安装或启动高刷串流被控服务，请在目标电脑打开 ISSH「设置 → 系统与串流」点击「一键安装被控服务」',
        );
      }

      const targetIp = meta.localIps?.[0];
      if (!targetIp) {
        throw new Error('未获取到目标电脑的局域网 IP 地址，请确认两台电脑处于同一局域网或虚拟局域网');
      }
      setActiveHostIp(targetIp);

      const { fps: effectiveFps } = resolveEffectiveDisplay(prefsRef.current, localCaps);
      await new Promise<void>((resolve) => {
        const timer = window.setTimeout(() => {
          resolvePrivacy = null;
          resolve();
        }, 4500);
        resolvePrivacy = () => {
          window.clearTimeout(timer);
          resolve();
        };
        ctrl.sendDisplayPrivacy(prefsRef.current.hidePhysicalDisplay, effectiveFps);
      });

      unlistenStatus = await listenStreamClientStatus((msg) => setStageText(msg));
      setStageText('正在准备高刷串流引擎...');
      await ensureStreamClientReady();

      setStageText(`正在建立与 ${targetIp} 的安全连接...`);
      let pairCheck = await checkStreamPair(targetIp);
      if (!pairCheck.paired) {
        setStageText('首次连接，正在后台静默完成同账号安全认证...');
        let pairErr: string | null = null;
        unlistenPin = await listenStreamPairPin(({ pin }) => {
          setStageText('正在自动完成双向安全授权...');
          ctrl.sendPairPin(pin, 'ISSH-Desktop');
        });
        try {
          await startStreamAutoPair(targetIp);
        } catch (err) {
          pairErr = err instanceof Error ? err.message : String(err);
        }
        unlistenPin?.();
        unlistenPin = null;

        pairCheck = await checkStreamPair(targetIp);
        if (!pairCheck.paired) {
          const detail = hostPairError || pairErr;
          throw new Error(
            detail
              ? `自动安全认证失败：${detail}`
              : '自动安全认证未完成，请确认目标电脑被控服务运行正常且防火墙放行局域网端口',
          );
        }
      }

      const preferredApp =
        pairCheck.apps.find((a) => /virtual\s*display/i.test(a)) ??
        pairCheck.apps.find((a) => /^desktop$/i.test(a)) ??
        pairCheck.apps[0] ??
        'Desktop';
      setTargetAppName(preferredApp);

      await launchNativeWindow(targetIp, preferredApp, localCaps);
      if (prefsRef.current.hidePhysicalDisplay) {
        ctrl.sendEnforcePrivacyDisplay();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setStatus('error');
      setErrorMsg(msg);
      setStreaming(false);
      onStatusChangeRef.current?.('error', msg);
    } finally {
      unlistenStatus?.();
      unlistenPin?.();
    }
  }, [caps, host.host, host.stream?.accessCode, host.stream?.deviceId, isMobile, launchNativeWindow]);

  useEffect(() => {
    let unlistenEnd: (() => void) | null = null;
    void listenStreamSessionEnded(() => {
      setStreaming(false);
      setStatus('disconnected');
      setStageText('串流已断开，可调整下方参数后重新连接');
      onStatusChangeRef.current?.('disconnected');
    }).then((fn) => {
      unlistenEnd = fn;
    });

    return () => {
      unlistenEnd?.();
      controlRef.current?.close();
      controlRef.current = null;
      void stopStreamClient();
    };
  }, []);

  useEffect(() => {
    if (!streaming || !prefs.enableClipboard) return;
    let cancelled = false;
    const timer = window.setInterval(async () => {
      if (cancelled || !controlRef.current) return;
      const txt = await readLocalClipboardText();
      if (txt && txt !== lastClipRef.current) {
        lastClipRef.current = txt;
        controlRef.current.sendClipboard(txt);
      }
    }, 700);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [streaming, prefs.enableClipboard]);

  const handleDisconnect = async () => {
    if (document.fullscreenElement) {
      try {
        await document.exitFullscreen();
      } catch {
        // ignore
      }
    }
    await stopStreamClient();
    setStreaming(false);
    setStatus('disconnected');
    setStageText('串流已断开，可调整参数后随时重新连接');
    onStatusChangeRef.current?.('disconnected');
  };

  const handleToggleFullscreen = () => {
    const el = containerRef.current;
    if (!el) return;
    if (!document.fullscreenElement) {
      void el.requestFullscreen?.().catch(() => {});
    } else {
      void document.exitFullscreen?.().catch(() => {});
    }
  };

  const handleTogglePerfOverlay = async () => {
    const next = !prefs.showPerfOverlay;
    updatePrefs({ showPerfOverlay: next });
    if (streaming && activeHostIp) {
      await launchNativeWindow(activeHostIp, targetAppName, caps, { showPerfOverlay: next });
    }
  };

  const openTransferModal = (mode: 'upload' | 'download') => {
    setTransferError(null);
    setTransferDone(null);
    setProgressItems([]);
    setTransferModal(mode);
  };

  const closeTransferModal = () => {
    setTransferModal(null);
    window.setTimeout(() => void focusStreamClient(), 120);
  };

  const handleModalUpload = async (items: UploadSourceItem[], targetPath: string) => {
    const ctrl = controlRef.current;
    if (!ctrl) {
      setTransferError('控制通道未连接，请先连接主机');
      return;
    }
    setTransferBusy(true);
    setTransferError(null);
    setTransferDone(null);

    try {
      const trimmed = targetPath.trim();
      const check = await ctrl.checkRemoteDir(trimmed);
      if (!check.exists) {
        setTransferError(`目标上传路径不存在：${trimmed}`);
        setTransferBusy(false);
        return;
      }
      try {
        localStorage.setItem(`issh.stream.uploadDir.${host.id}`, trimmed);
      } catch {
        // ignore
      }

      const progressList: TransferProgressItem[] = items.map((it) => ({
        name: it.relativePath,
        pct: 0,
        status: 'pending',
      }));
      setProgressItems(progressList);

      let successCount = 0;
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        setToolbarBadge(`上传中 ${i + 1}/${items.length}`);
        setProgressItems((prev) =>
          prev.map((row, idx) => (idx === i ? { ...row, status: 'active', pct: 2 } : row)),
        );
        try {
          const onProg = (pct: number) => {
            setProgressItems((prev) =>
              prev.map((row, idx) => (idx === i ? { ...row, pct } : row)),
            );
          };
          if (it.kind === 'browser') {
            await ctrl.uploadFile(it.file, onProg, trimmed, it.relativePath);
          } else {
            const b64 = await readLocalFileBase64(it.fullPath);
            await ctrl.uploadRawBase64(it.relativePath, b64, onProg, trimmed);
          }
          successCount++;
          setProgressItems((prev) =>
            prev.map((row, idx) => (idx === i ? { ...row, pct: 100, status: 'done' } : row)),
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          setProgressItems((prev) =>
            prev.map((row, idx) => (idx === i ? { ...row, status: 'error', detail: msg } : row)),
          );
        }
      }
      setToolbarBadge(null);
      if (successCount === items.length) {
        setTransferDone(
          `全部 ${successCount} 个文件上传完成！（已保存至 ${check.path || trimmed || 'Desktop\\ISSH-Transfers'}）`,
        );
      } else {
        setTransferError(`上传完成：成功 ${successCount}/${items.length} 个文件`);
      }
    } catch (err) {
      setTransferError(err instanceof Error ? err.message : String(err));
    } finally {
      setTransferBusy(false);
      setToolbarBadge(null);
    }
  };

  const handleModalDownload = async (targetPath: string) => {
    const ctrl = controlRef.current;
    if (!ctrl) {
      setTransferError('控制通道未连接，请先连接主机');
      return;
    }
    const trimmed = targetPath.trim();
    if (!trimmed) {
      setTransferError('请先设置本机保存路径');
      return;
    }
    const exists = await checkLocalDirExists(trimmed).catch(() => false);
    if (!exists) {
      setTransferError(`本机保存路径不存在：${trimmed}`);
      return;
    }
    try {
      localStorage.setItem('issh.stream.downloadDir.v1', trimmed);
    } catch {
      // ignore
    }

    dlBuffersRef.current.clear();
    dlSavedCountRef.current = 0;
    setTransferBusy(true);
    setTransferError(null);
    setTransferDone(null);
    setProgressItems([]);
    ctrl.requestDownloadSelected();
  };

  const selectCls =
    'rounded-lg border border-white/10 bg-[#0d131f] px-2.5 py-1.5 text-xs text-slate-200 outline-none focus:border-emerald-500/60';

  // In-Tab Embedded Streaming View
  if (streaming && prefs.displayMode === 'embedded') {
    return (
      <div ref={containerRef} className="relative flex h-full flex-col bg-black text-slate-200">
        {/* Top Toolbar: completely removed when hidden/fullscreen (tiny 46x18px native floating pill floats over top-center) */}
        {!toolbarHidden && (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-white/10 bg-[#0c121c] px-3 py-1.5 text-xs">
            <div className="flex items-center gap-2">
              <span className="h-2 w-2 rounded-full bg-emerald-400" />
              <span className="font-semibold text-white">{host.name}</span>
              {activeDimsLabel && (
                <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10.5px] text-emerald-300">
                  {activeDimsLabel}
                </span>
              )}
              {activeHostIp && (
                <span className="hidden font-mono text-[10.5px] text-slate-500 sm:inline">
                  LAN {activeHostIp}
                </span>
              )}
              {toolbarBadge && (
                <span className="rounded bg-sky-500/15 px-2 py-0.5 text-[10.5px] text-sky-300">
                  {toolbarBadge}
                </span>
              )}
            </div>

            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => openTransferModal('upload')}
                className="rounded-md p-1.5 text-emerald-400 transition hover:bg-white/10"
                title="上传文件到远程电脑"
              >
                <Upload className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => openTransferModal('download')}
                className="rounded-md p-1.5 text-sky-400 transition hover:bg-white/10"
                title="从远程电脑下载选中文件"
              >
                <Download className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => void handleTogglePerfOverlay()}
                className={`rounded-md p-1.5 transition hover:bg-white/10 ${
                  prefs.showPerfOverlay ? 'bg-emerald-500/20 text-emerald-300' : 'text-slate-300'
                }`}
                title={prefs.showPerfOverlay ? '隐藏实时帧率与延迟' : '显示实时帧率与延迟'}
              >
                <Gauge className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setToolbarHidden(true)}
                className="rounded-md p-1.5 text-slate-300 transition hover:bg-white/10"
                title="隐藏工具栏（仅保留顶部极小控件）"
              >
                <Eye className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={handleToggleFullscreen}
                className={`rounded-md p-1.5 transition hover:bg-white/10 ${
                  isFullscreen ? 'text-emerald-300' : 'text-slate-300'
                }`}
                title={isFullscreen ? '退出全屏' : '全屏'}
              >
                {isFullscreen ? (
                  <Minimize2 className="h-3.5 w-3.5" />
                ) : (
                  <Maximize2 className="h-3.5 w-3.5" />
                )}
              </button>
              <button
                type="button"
                onClick={() => void connectAndLaunch()}
                className="rounded-md p-1.5 text-slate-300 transition hover:bg-white/10"
                title="重新连接"
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => void handleDisconnect()}
                className="rounded-md p-1.5 text-rose-400 transition hover:bg-rose-500/20"
                title="断开连接"
              >
                <Unplug className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* Exact viewport host region where the native GPU-rendered child window is embedded */}
        <div
          ref={viewportRef}
          onMouseDown={() => void focusStreamClient()}
          className="relative flex-1 bg-black"
        />

        <RemoteTransferModal
          open={transferModal !== null}
          mode={transferModal ?? 'upload'}
          defaultPath={transferModal === 'upload' ? uploadDir : downloadDir}
          pathLabel={transferModal === 'upload' ? '远程目标上传路径' : '本机下载保存路径'}
          pathPlaceholder={
            transferModal === 'upload'
              ? '留空默认保存到远程桌面 ISSH-Transfers 目录，或填写如 D:\\Downloads'
              : '例如 C:\\Users\\你的用户名\\Downloads'
          }
          pathHint={
            transferModal === 'upload'
              ? '若填写自定义路径，上传前会自动校验远程路径是否存在'
              : '下载前会自动校验本机路径是否存在'
          }
          busy={transferBusy}
          error={transferError}
          doneMessage={transferDone}
          progressItems={progressItems}
          onClose={closeTransferModal}
          onChangePath={(v) => {
            if (transferModal === 'upload') {
              setUploadDir(v);
              try {
                localStorage.setItem(`issh.stream.uploadDir.${host.id}`, v);
              } catch {
                // ignore
              }
            } else {
              setDownloadDir(v);
              try {
                localStorage.setItem('issh.stream.downloadDir.v1', v);
              } catch {
                // ignore
              }
            }
          }}
          onStartUpload={(items, p) => void handleModalUpload(items, p)}
          onStartDownload={(p) => void handleModalDownload(p)}
        />
      </div>
    );
  }

  // Pre-connect Configuration Panel
  return (
    <div className="flex h-full flex-col overflow-y-auto bg-[#080c13] p-6 text-slate-200">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-5">
        <div className="rounded-2xl border border-white/10 bg-[#0e1420] p-5 shadow-xl">
          <div className="flex items-start justify-between gap-4">
            <div className="flex items-center gap-3">
              <div
                className={`flex h-11 w-11 items-center justify-center rounded-xl ${
                  streaming
                    ? 'bg-emerald-500/20 text-emerald-400 ring-1 ring-emerald-500/40'
                    : status === 'error'
                      ? 'bg-rose-500/15 text-rose-400 ring-1 ring-rose-500/30'
                      : 'bg-sky-500/15 text-sky-400 ring-1 ring-sky-500/30'
                }`}
              >
                {status === 'connecting' ? (
                  <Loader2 className="h-5 w-5 animate-spin" />
                ) : (
                  <Zap className="h-5 w-5" />
                )}
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="text-base font-semibold text-white">{host.name}</h2>
                  <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-300 ring-1 ring-emerald-500/30">
                    ISSH 极速高刷串流
                  </span>
                </div>
                <p className="mt-0.5 text-xs text-slate-400">{stageText}</p>
                {caps && (
                  <p className="mt-1 font-mono text-[11px] text-slate-500">
                    本机显示上限 {caps.maxWidth}×{caps.maxHeight} @ {caps.maxRefreshRate}Hz
                    {activeHostIp ? ` · 局域网 ${activeHostIp}` : ''}
                  </p>
                )}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              {streaming ? (
                <button
                  type="button"
                  onClick={() => void handleDisconnect()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-1.5 text-xs font-medium text-rose-300 transition hover:bg-rose-500 hover:text-white"
                >
                  <Square className="h-3.5 w-3.5" />
                  断开串流
                </button>
              ) : (
                <button
                  type="button"
                  disabled={status === 'connecting'}
                  onClick={() => void connectAndLaunch()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-4 py-2 text-xs font-semibold text-white shadow-lg shadow-emerald-500/20 transition hover:bg-emerald-400 disabled:opacity-50"
                >
                  <Play className="h-3.5 w-3.5" />
                  {status === 'connecting' ? '连接中…' : '开始串流连接'}
                </button>
              )}
            </div>
          </div>

          {errorMsg && (
            <div className="mt-4 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-300">
              {errorMsg}
            </div>
          )}

          {streaming && (
            <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/20 bg-emerald-500/5 px-3.5 py-2.5 text-[11px] text-emerald-300">
              <span>
                独立串流窗口运行中（按{' '}
                <kbd className="rounded bg-black/40 px-1.5 py-0.5 font-mono">Ctrl+Alt+Shift+Q</kbd>{' '}
                可随时退出返回 ISSH）
              </span>
              <button
                type="button"
                onClick={() => void launchNativeWindow(activeHostIp, targetAppName, caps)}
                className="inline-flex items-center gap-1 rounded-md bg-emerald-500/20 px-2 py-1 text-[11px] text-emerald-200 hover:bg-emerald-500/30"
              >
                <RefreshCw className="h-3 w-3" />
                应用参数并重连
              </button>
            </div>
          )}
        </div>

        {/* Display & Quality Settings */}
        <div className="rounded-2xl border border-white/10 bg-[#0e1420] p-5">
          <div className="mb-4 flex items-center justify-between">
            <div className="flex items-center gap-2 text-xs font-semibold text-white">
              <Monitor className="h-4 w-4 text-emerald-400" />
              <span>显示与性能参数</span>
            </div>
            {remoteMeta && (
              <span className="text-[11px] text-slate-500">
                已启用自适应虚拟屏 · 自动匹配以下分辨率与刷新率
              </span>
            )}
          </div>

          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            <div>
              <label className="mb-1.5 block text-[11px] text-slate-400">显示模式</label>
              <select
                value={prefs.displayMode}
                onChange={(e) =>
                  updatePrefs({
                    displayMode: e.target.value as
                      | 'embedded'
                      | 'borderless'
                      | 'fullscreen'
                      | 'windowed',
                  })
                }
                className={`w-full ${selectCls}`}
              >
                <option value="embedded">ISSH 标签页内嵌（推荐）</option>
                <option value="borderless">独立无边框全屏</option>
                <option value="fullscreen">独立独占全屏</option>
                <option value="windowed">独立窗口</option>
              </select>
            </div>

            <div>
              <label className="mb-1.5 block text-[11px] text-slate-400">显示分辨率</label>
              <select
                value={prefs.resolution}
                onChange={(e) => updatePrefs({ resolution: e.target.value })}
                className={`w-full ${selectCls}`}
              >
                {resolutionOptions.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1.5 block text-[11px] text-slate-400">目标刷新率</label>
              <select
                value={prefs.fps}
                onChange={(e) => updatePrefs({ fps: Number(e.target.value) })}
                className={`w-full ${selectCls}`}
              >
                {refreshRateOptions.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1.5 block text-[11px] text-slate-400">视频码率上限</label>
              <select
                value={prefs.bitrateMbps}
                onChange={(e) => updatePrefs({ bitrateMbps: Number(e.target.value) })}
                className={`w-full ${selectCls}`}
              >
                <option value={20}>20 Mbps（高清均衡）</option>
                <option value={40}>40 Mbps（2K 高刷）</option>
                <option value={80}>80 Mbps（超清无损感 · 推荐）</option>
                <option value={120}>120 Mbps（4K / 极限原画）</option>
              </select>
            </div>

            <div className="sm:col-span-2">
              <label className="mb-1.5 block text-[11px] text-slate-400">视频编码格式</label>
              <select
                value={prefs.videoCodec}
                onChange={(e) =>
                  updatePrefs({
                    videoCodec: e.target.value as 'auto' | 'H.264' | 'HEVC' | 'AV1',
                  })
                }
                className={`w-full ${selectCls}`}
              >
                <option value="auto">自动协商（推荐，支持 H.265 / H.264）</option>
                <option value="HEVC">HEVC / H.265（画质更锐利，支持 4:4:4）</option>
                <option value="H.264">H.264（兼容性最好，极低延迟）</option>
                <option value="AV1">AV1（需双方新世代显卡支持）</option>
              </select>
            </div>
          </div>
        </div>

        {/* Peripherals, Audio, Clipboard & Privacy */}
        <div className="rounded-2xl border border-white/10 bg-[#0e1420] p-5">
          <div className="mb-3 text-xs font-semibold text-white">画质增强、外设与跨设备协同</div>
          <div className="divide-y divide-white/5">
            <div className="flex items-center justify-between py-2.5">
              <div className="flex items-center gap-2.5">
                {prefs.enableAudio ? (
                  <Volume2 className="h-4 w-4 text-emerald-400" />
                ) : (
                  <VolumeX className="h-4 w-4 text-slate-500" />
                )}
                <div>
                  <div className="text-xs font-medium text-slate-200">远程声音传输</div>
                  <div className="text-[11px] text-slate-500">将远程电脑音频低延迟回传至本机</div>
                </div>
              </div>
              <JellySwitch
                checked={prefs.enableAudio}
                onChange={(v) => updatePrefs({ enableAudio: v })}
              />
            </div>

            <div className="flex items-center justify-between py-2.5">
              <div className="flex items-center gap-2.5">
                <EyeOff className="h-4 w-4 text-emerald-400" />
                <div>
                  <div className="text-xs font-medium text-slate-200">
                    串流时关闭被控端原屏幕（防窥模式）
                  </div>
                  <div className="text-[11px] text-slate-500">
                    开启后连接时自动息屏防窥且 1:1 匹配本机高分辨率，断开自动恢复；关闭则保留原屏幕同步亮屏
                  </div>
                </div>
              </div>
              <JellySwitch
                checked={prefs.hidePhysicalDisplay}
                onChange={(v) => updatePrefs({ hidePhysicalDisplay: v })}
              />
            </div>

            <div className="flex items-center justify-between py-2.5">
              <div className="flex items-center gap-2.5">
                <Gauge className="h-4 w-4 text-cyan-400" />
                <div>
                  <div className="text-xs font-medium text-slate-200">显示实时帧率与延迟统计</div>
                  <div className="text-[11px] text-slate-500">
                    在画面左上角叠加显示实时 FPS、网络延迟与解码耗时
                  </div>
                </div>
              </div>
              <JellySwitch
                checked={prefs.showPerfOverlay}
                onChange={(v) => updatePrefs({ showPerfOverlay: v })}
              />
            </div>

            <div className="flex items-center justify-between py-2.5">
              <div className="flex items-center gap-2.5">
                <Monitor className="h-4 w-4 text-violet-400" />
                <div>
                  <div className="text-xs font-medium text-slate-200">
                    文字超清锐利模式（无损色度 4:4:4）
                  </div>
                  <div className="text-[11px] text-slate-500">
                    消除彩色小字边缘发虚，适合代码与文档办公（需双方显卡支持 HEVC 4:4:4）
                  </div>
                </div>
              </div>
              <JellySwitch
                checked={prefs.enableYuv444}
                onChange={(v) => updatePrefs({ enableYuv444: v })}
              />
            </div>

            <div className="flex items-center justify-between py-2.5">
              <div className="flex items-center gap-2.5">
                <Gamepad2 className="h-4 w-4 text-sky-400" />
                <div>
                  <div className="text-xs font-medium text-slate-200">游戏手柄透传（多手柄支持）</div>
                  <div className="text-[11px] text-slate-500">
                    原生支持 Xbox / PlayStation / Switch Pro 手柄与震动反馈
                  </div>
                </div>
              </div>
              <JellySwitch
                checked={prefs.enableGamepad}
                onChange={(v) => updatePrefs({ enableGamepad: v })}
              />
            </div>

            <div className="flex items-center justify-between py-2.5">
              <div className="flex items-center gap-2.5">
                <ClipboardCopy className="h-4 w-4 text-amber-400" />
                <div>
                  <div className="text-xs font-medium text-slate-200">跨设备双向剪贴板同步</div>
                  <div className="text-[11px] text-slate-500">
                    串流期间自动在主控与被控电脑间同步复制的文本内容
                  </div>
                </div>
              </div>
              <JellySwitch
                checked={prefs.enableClipboard}
                onChange={(v) => updatePrefs({ enableClipboard: v })}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
