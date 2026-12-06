import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ClipboardCopy,
  Gamepad2,
  Loader2,
  Monitor,
  Play,
  RefreshCw,
  Square,
  Upload,
  Volume2,
  VolumeX,
  Zap,
} from 'lucide-react';
import type { ConnectionStatus, HostConfig } from '@issh/core';
import { JellySwitch } from './JellyControls';
import { isTauriRuntime } from '../transport/runtime';
import {
  checkStreamPair,
  ensureStreamClientReady,
  getLocalDisplayCapabilities,
  launchStreamClient,
  listenStreamClientStatus,
  listenStreamPairPin,
  listenStreamSessionEnded,
  readLocalClipboardText,
  startStreamAutoPair,
  stopStreamClient,
  StreamControlSession,
  writeLocalClipboardText,
  type LocalDisplayCapabilities,
  type RemoteHostHandshakeMeta,
} from '../transport/streamClient';

interface StreamPaneProps {
  host: HostConfig;
  active: boolean;
  isMobile?: boolean;
  onStatusChange?: (status: ConnectionStatus, error?: string) => void;
  onCloseTab?: () => void;
}

interface StreamPrefs {
  resolution: string; // 'auto' | '1920x1080' | '2560x1440' | ...
  fps: number; // 0 = auto (local max)
  bitrateMbps: number;
  displayMode: 'borderless' | 'fullscreen' | 'windowed';
  enableAudio: boolean;
  muteHostAudio: boolean;
  enableGamepad: boolean;
  enableClipboard: boolean;
  enableYuv444: boolean;
}

function loadStreamPrefs(hostId: string): StreamPrefs {
  try {
    const raw = localStorage.getItem(`issh.stream.prefs.${hostId}`);
    if (raw) {
      return {
        resolution: 'auto',
        fps: 0,
        bitrateMbps: 80,
        displayMode: 'borderless',
        enableAudio: true,
        muteHostAudio: true,
        enableGamepad: true,
        enableClipboard: true,
        enableYuv444: false,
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
    displayMode: 'borderless',
    enableAudio: true,
    muteHostAudio: true,
    enableGamepad: true,
    enableClipboard: true,
    enableYuv444: false,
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

export function StreamPane({ host, isMobile, onStatusChange }: StreamPaneProps) {
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [stageText, setStageText] = useState<string>('正在检测本机显示能力与连接目标设备...');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [caps, setCaps] = useState<LocalDisplayCapabilities | null>(null);
  const [remoteMeta, setRemoteMeta] = useState<RemoteHostHandshakeMeta | null>(null);
  const [activeHostIp, setActiveHostIp] = useState<string>('');
  const [targetAppName, setTargetAppName] = useState<string>('Virtual Display');
  const [prefs, setPrefs] = useState<StreamPrefs>(() => loadStreamPrefs(host.id));

  // File upload state
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [transferToast, setTransferToast] = useState<string | null>(null);

  const controlRef = useRef<StreamControlSession | null>(null);
  const lastClipRef = useRef<string>('');
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const onStatusChangeRef = useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;

  const updatePrefs = (patch: Partial<StreamPrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      saveStreamPrefs(host.id, next);
      return next;
    });
  };

  // Filtered resolution options: never exceed controller's max physical resolution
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

  // Filtered refresh rate options: never exceed controller's max refresh rate (supports 144/165/240/360Hz+)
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
    async (hostIp: string, appName: string, c: LocalDisplayCapabilities | null) => {
      const p = prefsRef.current;
      const { width, height, fps } = resolveEffectiveDisplay(p, c);
      setStageText(`正在拉起原生高刷窗口 (${width}×${height} @ ${fps}Hz)...`);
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
      });
      setStreaming(true);
      setStatus('connected');
      setStageText(`原生高刷串流运行中 · ${width}×${height} @ ${fps}Hz`);
      onStatusChangeRef.current?.('connected');
    },
    [resolveEffectiveDisplay],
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
      setStageText('移动端请使用 ISSH 伴生高刷串流客户端连接局域网主机');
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
      setStageText('正在检测本机显示器分辨率与最高刷新率...');
      const localCaps = await getLocalDisplayCapabilities();
      setCaps(localCaps);

      const deviceId = host.stream?.deviceId || host.host;
      if (!deviceId) throw new Error('缺少目标设备 ID');

      setStageText('正在连接目标主机控制通道...');
      let hostPairError: string | null = null;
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
            setStageText('安全配对已自动批准，正在进入高刷串流...');
          } else if (err) {
            hostPairError = err;
            setStageText(`被控端自动配对异常：${err}`);
          }
        },
        onFileResult: (_tid, ok, pathOrErr) => {
          setUploadProgress(null);
          setTransferToast(
            ok ? `文件已发送至远程电脑：${pathOrErr}` : `文件发送失败：${pathOrErr}`,
          );
          window.setTimeout(() => setTransferToast(null), 5000);
        },
        onHostDisconnected: () => {
          setTransferToast('目标主机控制通道已断开');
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

      unlistenStatus = await listenStreamClientStatus((msg) => setStageText(msg));
      setStageText('正在准备高刷串流引擎...');
      await ensureStreamClientReady();

      setStageText(`正在检测与 ${targetIp} 的安全配对状态...`);
      let pairCheck = await checkStreamPair(targetIp);
      if (!pairCheck.paired) {
        setStageText('首次连接，正在进行同账号免密自动安全配对...');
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
              ? `自动安全配对失败：${detail}`
              : '自动安全配对未完成，请确认目标电脑被控服务运行正常且防火墙放行局域网端口',
          );
        }
      }

      // Prefer Apollo's built-in "Virtual Display" (auto-matches client resolution & Hz!), fallback to "Desktop"
      const preferredApp =
        pairCheck.apps.find((a) => /virtual\s*display/i.test(a)) ??
        pairCheck.apps.find((a) => /^desktop$/i.test(a)) ??
        pairCheck.apps[0] ??
        'Desktop';
      setTargetAppName(preferredApp);

      await launchNativeWindow(targetIp, preferredApp, localCaps);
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
  }, [host.host, host.stream?.accessCode, host.stream?.deviceId, isMobile, launchNativeWindow]);

  // Initial connect & listen for native window exit
  useEffect(() => {
    void connectAndLaunch();
    let unlistenEnd: (() => void) | null = null;
    void listenStreamSessionEnded(() => {
      setStreaming(false);
      setStatus('disconnected');
      setStageText('原生高刷串流窗口已关闭，可随时点击下方按钮重新拉起');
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
  }, [connectAndLaunch]);

  // Bidirectional clipboard sync while streaming is active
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
    await stopStreamClient();
    setStreaming(false);
    setStatus('disconnected');
    setStageText('已断开串流会话');
    onStatusChangeRef.current?.('disconnected');
  };

  const handleApplyAndRelaunch = async () => {
    if (!activeHostIp) {
      await connectAndLaunch();
      return;
    }
    try {
      setErrorMsg(null);
      await launchNativeWindow(activeHostIp, targetAppName, caps);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length === 0 || !controlRef.current) return;
    for (const f of files) {
      try {
        setUploadProgress(1);
        await controlRef.current.uploadFile(f, (pct) => setUploadProgress(pct));
      } catch (err) {
        setUploadProgress(null);
        setTransferToast(err instanceof Error ? err.message : String(err));
        window.setTimeout(() => setTransferToast(null), 4000);
      }
    }
  };

  const selectCls =
    'rounded-lg border border-white/10 bg-[#0d131f] px-2.5 py-1.5 text-xs text-slate-200 outline-none focus:border-emerald-500/60';

  return (
    <div className="flex h-full flex-col overflow-y-auto bg-[#080c13] p-6 text-slate-200">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-5">
        {/* Header Status Card */}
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
                {activeHostIp && (
                  <p className="mt-1 font-mono text-[11px] text-slate-500">
                    局域网直连 {activeHostIp}
                    {caps ? ` · 本机显示上限 ${caps.maxWidth}×${caps.maxHeight} @ ${caps.maxRefreshRate}Hz` : ''}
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
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-emerald-400 disabled:opacity-50"
                >
                  <Play className="h-3.5 w-3.5" />
                  {status === 'connecting' ? '连接中…' : '启动高刷串流'}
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
                原生无边框高刷窗口已独立运行（按 <kbd className="rounded bg-black/40 px-1.5 py-0.5 font-mono">Ctrl+Alt+Shift+Q</kbd> 可随时退出返回 ISSH）
              </span>
              <button
                type="button"
                onClick={() => void handleApplyAndRelaunch()}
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
              <label className="mb-1.5 block text-[11px] text-slate-400">窗口模式</label>
              <select
                value={prefs.displayMode}
                onChange={(e) =>
                  updatePrefs({
                    displayMode: e.target.value as 'borderless' | 'fullscreen' | 'windowed',
                  })
                }
                className={`w-full ${selectCls}`}
              >
                <option value="borderless">无边框全屏（推荐）</option>
                <option value="fullscreen">独占全屏</option>
                <option value="windowed">独立窗口</option>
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
                <option value={40}>40 Mbps（2K 高刷推荐）</option>
                <option value={80}>80 Mbps（超清无损感）</option>
                <option value={120}>120 Mbps（4K / 极限原画）</option>
              </select>
            </div>
          </div>
        </div>

        {/* Peripherals, Audio, Clipboard & File Transfer */}
        <div className="rounded-2xl border border-white/10 bg-[#0e1420] p-5">
          <div className="mb-3 text-xs font-semibold text-white">外设、声音与跨设备协同</div>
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
                <Monitor className="h-4 w-4 text-violet-400" />
                <div>
                  <div className="text-xs font-medium text-slate-200">文字超清锐利模式（无损色度 4:4:4）</div>
                  <div className="text-[11px] text-slate-500">
                    消除彩色小字边缘发虚，适合代码与文档办公（需双方显卡支持硬解，卡顿时可关闭）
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

            <div className="flex items-center justify-between pt-3">
              <div className="flex items-center gap-2.5">
                <Upload className="h-4 w-4 text-indigo-400" />
                <div>
                  <div className="text-xs font-medium text-slate-200">跨设备文件传输</div>
                  <div className="text-[11px] text-slate-500">
                    快速将本机文件发送到远程电脑桌面（Desktop\ISSH-Transfers）
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(e) => void handleFileSelected(e)}
                />
                <button
                  type="button"
                  disabled={!controlRef.current || uploadProgress !== null}
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:bg-white/10 disabled:opacity-40"
                >
                  <Upload className="h-3.5 w-3.5 text-emerald-400" />
                  {uploadProgress !== null ? `发送中 ${uploadProgress}%` : '发送文件'}
                </button>
              </div>
            </div>
          </div>

          {transferToast && (
            <div className="mt-3 flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
              <Check className="h-3.5 w-3.5 shrink-0" />
              <span>{transferToast}</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
