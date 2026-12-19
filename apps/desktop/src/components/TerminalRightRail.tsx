import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Activity,
  ArrowLeftRight,
  Check,
  CircleDot,
  Columns2,
  Copy,
  Download,
  FileText,
  Globe,
  LayoutGrid,
  Maximize2,
  Minimize2,
  PanelBottomClose,
  PanelBottomOpen,
  Plus,
  Rows2,
  Settings,
  Square,
  TerminalSquare,
  Trash2,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n';
import { isTauriRuntime } from '../transport/runtime';
import {
  startSshLocalForward,
  startSshReverseForward,
  stopSshLocalForward,
  stopSshReverseForward,
} from '../transport/localShell';
import type { TerminalEncoding } from './TerminalPane';
import { CustomSelect } from './CustomSelect';

const ENCODING_OPTIONS: Array<{ value: TerminalEncoding; label: string; enLabel?: string }> = [
  { value: 'utf-8', label: 'UTF-8（默认）', enLabel: 'UTF-8 (Default)' },
  { value: 'gb18030', label: 'GB18030' },
  { value: 'gbk', label: 'GBK' },
  { value: 'gb2312', label: 'GB2312' },
  { value: 'big5', label: 'Big5' },
  { value: 'shift_jis', label: 'Shift_JIS' },
  { value: 'euc-jp', label: 'EUC-JP' },
  { value: 'euc-kr', label: 'EUC-KR' },
  { value: 'iso-8859-1', label: 'ISO-8859-1' },
  { value: 'iso-8859-15', label: 'ISO-8859-15' },
  { value: 'windows-1252', label: 'Windows-1252' },
  { value: 'koi8-r', label: 'KOI8-R' },
];

interface ForwardRule {
  id: string;
  direction: 'local' | 'remote';
  bindPort: number;
  targetHost: string;
  targetPort: number;
}

interface TerminalRightRailProps {
  sessionId?: string | null;
  isLocalSession?: boolean;
  hostLabel?: string;
  // Dynamic workspace toggles
  metricsOn: boolean;
  onToggleMetrics: () => void;
  bottomVisible: boolean;
  onToggleBottom: () => void;
  commandInputOn: boolean;
  onToggleCommandInput: () => void;
  isFullscreen: boolean;
  onToggleFullscreen: () => void;
  onEditHost: () => void;
  // Split & Workspace
  splitLayout?: 'single' | 'cols-2' | 'cols-3' | 'rows-2' | 'main-right' | 'main-bottom';
  isSplitActive?: boolean;
  onSplitRight?: () => void;
  onSplitDown?: () => void;
  onOpenWorkspace?: () => void;
  // Motty-style terminal utilities
  recording: boolean;
  hasRecording: boolean;
  onToggleRecording: () => void;
  onExportRecording: () => void;
  onSaveOutputText: () => void;
  encoding: TerminalEncoding;
  onChangeEncoding: (enc: TerminalEncoding) => void;
  onSendProxyCommand?: (cmd: string) => void;
}

export function TerminalRightRail({
  sessionId,
  isLocalSession = false,
  hostLabel,
  metricsOn,
  onToggleMetrics,
  bottomVisible,
  onToggleBottom,
  commandInputOn,
  onToggleCommandInput,
  isFullscreen,
  onToggleFullscreen,
  onEditHost,
  splitLayout = 'single',
  isSplitActive = false,
  onSplitRight,
  onSplitDown,
  onOpenWorkspace,
  recording,
  hasRecording,
  onToggleRecording,
  onExportRecording,
  onSaveOutputText,
  encoding,
  onChangeEncoding,
  onSendProxyCommand,
}: TerminalRightRailProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const canTunnel = Boolean(sessionId && !isLocalSession && isTauriRuntime());

  const [encOpen, setEncOpen] = useState(false);
  const [proxyOpen, setProxyOpen] = useState(false);
  const [proxyPort, setProxyPort] = useState('10808');
  const [proxyActivePort, setProxyActivePort] = useState<number | null>(null);
  const [proxyBusy, setProxyBusy] = useState(false);
  const [proxyErr, setProxyErr] = useState<string | null>(null);
  const [proxyCopied, setProxyCopied] = useState<string | null>(null);

  const [forwardOpen, setForwardOpen] = useState(false);
  const [forwardRules, setForwardRules] = useState<ForwardRule[]>([]);
  const [fwdDir, setFwdDir] = useState<'local' | 'remote'>('local');
  const [fwdBindPort, setFwdBindPort] = useState('8080');
  const [fwdTargetHost, setFwdTargetHost] = useState('127.0.0.1');
  const [fwdTargetPort, setFwdTargetPort] = useState('80');
  const [fwdErr, setFwdErr] = useState<string | null>(null);
  const [fwdBusy, setFwdBusy] = useState(false);

  const encBtnRef = useRef<HTMLButtonElement>(null);
  const encPopoverRef = useRef<HTMLDivElement>(null);
  const [encPos, setEncPos] = useState<{ top: number; right: number }>({ top: 100, right: 48 });

  useEffect(() => {
    setProxyActivePort(null);
    setForwardRules([]);
  }, [sessionId]);

  useEffect(() => {
    if (!encOpen) return;
    const updatePos = () => {
      const btn = encBtnRef.current;
      if (!btn) return;
      const rect = btn.getBoundingClientRect();
      const menuHeight = 368;
      const margin = 12;
      const top = Math.max(
        margin,
        Math.min(rect.top, window.innerHeight - menuHeight - margin)
      );
      const right = Math.max(margin, window.innerWidth - rect.left + 8);
      setEncPos({ top, right });
    };
    updatePos();
    const onDocClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        encBtnRef.current?.contains(target) ||
        encPopoverRef.current?.contains(target)
      ) {
        return;
      }
      setEncOpen(false);
    };
    window.addEventListener('mousedown', onDocClick);
    window.addEventListener('resize', updatePos);
    return () => {
      window.removeEventListener('mousedown', onDocClick);
      window.removeEventListener('resize', updatePos);
    };
  }, [encOpen]);

  const railBtn = (active = false, danger = false) =>
    `jelly-press relative flex h-8 w-8 items-center justify-center rounded-lg transition ${
      danger
        ? 'bg-rose-500/20 text-rose-400 hover:bg-rose-500/30'
        : active
          ? 'bg-emerald-500/18 text-emerald-400 hover:bg-emerald-500/25'
          : 'text-slate-400 hover:bg-white/10 hover:text-slate-100'
    }`;

  const cleanPortNum = Math.max(1, Math.min(65535, Number(proxyPort.replace(/[^\d]/g, '')) || 10808));
  const exportCmd = `export http_proxy="http://127.0.0.1:${cleanPortNum}" https_proxy="http://127.0.0.1:${cleanPortNum}" all_proxy="http://127.0.0.1:${cleanPortNum}"`;
  const unsetCmd = 'unset http_proxy https_proxy all_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY';

  const copyText = (txt: string, tag: string) => {
    void navigator.clipboard.writeText(txt);
    setProxyCopied(tag);
    window.setTimeout(() => setProxyCopied(null), 1600);
  };

  const handleEnableReverseProxy = async () => {
    setProxyErr(null);
    if (canTunnel && sessionId) {
      setProxyBusy(true);
      try {
        if (proxyActivePort && proxyActivePort !== cleanPortNum) {
          await stopSshReverseForward(sessionId, proxyActivePort).catch(() => {});
        }
        await startSshReverseForward(sessionId, cleanPortNum, '127.0.0.1', cleanPortNum);
        setProxyActivePort(cleanPortNum);
      } catch (e) {
        setProxyErr(e instanceof Error ? e.message : String(e));
        setProxyBusy(false);
        return;
      } finally {
        setProxyBusy(false);
      }
    }
    copyText(exportCmd, 'export');
    onSendProxyCommand?.(`${exportCmd}\n`);
  };

  const handleDisableReverseProxy = async () => {
    setProxyErr(null);
    if (canTunnel && sessionId && proxyActivePort) {
      setProxyBusy(true);
      try {
        await stopSshReverseForward(sessionId, proxyActivePort);
      } catch (e) {
        setProxyErr(e instanceof Error ? e.message : String(e));
      } finally {
        setProxyBusy(false);
      }
    }
    setProxyActivePort(null);
    onSendProxyCommand?.(`${unsetCmd}\n`);
  };

  const handleAddForward = async () => {
    if (!canTunnel || !sessionId) return;
    setFwdErr(null);
    const bindP = Number(fwdBindPort);
    const targetP = Number(fwdTargetPort);
    if (!Number.isInteger(bindP) || bindP < 1 || bindP > 65535) {
      setFwdErr(isEn ? 'Invalid bind port' : '监听端口无效');
      return;
    }
    if (!Number.isInteger(targetP) || targetP < 1 || targetP > 65535) {
      setFwdErr(isEn ? 'Invalid target port' : '目标端口无效');
      return;
    }
    setFwdBusy(true);
    try {
      if (fwdDir === 'local') {
        await startSshLocalForward(sessionId, bindP, fwdTargetHost.trim() || '127.0.0.1', targetP);
      } else {
        await startSshReverseForward(sessionId, bindP, fwdTargetHost.trim() || '127.0.0.1', targetP);
      }
      setForwardRules((prev) => [
        ...prev.filter((r) => !(r.direction === fwdDir && r.bindPort === bindP)),
        {
          id: `${fwdDir}-${bindP}`,
          direction: fwdDir,
          bindPort: bindP,
          targetHost: fwdTargetHost.trim() || '127.0.0.1',
          targetPort: targetP,
        },
      ]);
    } catch (e) {
      setFwdErr(e instanceof Error ? e.message : String(e));
    } finally {
      setFwdBusy(false);
    }
  };

  const handleRemoveForward = async (rule: ForwardRule) => {
    if (!sessionId) return;
    try {
      if (rule.direction === 'local') {
        await stopSshLocalForward(sessionId, rule.bindPort);
      } else {
        await stopSshReverseForward(sessionId, rule.bindPort);
      }
    } catch {
      // ignore
    }
    setForwardRules((prev) => prev.filter((r) => r.id !== rule.id));
  };

  return (
    <>
      <aside
        aria-label={isEn ? 'Terminal Toolbar' : '终端工具栏'}
        className="relative z-20 flex w-10 shrink-0 flex-col items-center justify-between border-l border-[var(--issh-line)] bg-[var(--issh-shell)] py-2 select-none"
      >
        <div className="flex flex-col items-center gap-1.5">
          {/* Dynamic Workspace Controls */}
          {!isFullscreen && !isLocalSession && (
            <button
              type="button"
              onClick={onToggleMetrics}
              className={railBtn(metricsOn)}
              title={
                isEn
                  ? metricsOn
                    ? 'Hide Performance Monitor'
                    : 'Show Performance Monitor'
                  : metricsOn
                    ? '关闭左侧性能监控'
                    : '开启左侧性能监控'
              }
            >
              <Activity className="h-4 w-4" />
            </button>
          )}

          <button
            type="button"
            onClick={onToggleCommandInput}
            className={railBtn(commandInputOn)}
            title={
              isEn
                ? commandInputOn
                  ? 'Hide Smart Command Input'
                  : 'Show Smart Command Input'
                : commandInputOn
                  ? '隐藏智能命令输入框'
                  : '显示智能命令输入框'
            }
          >
            <TerminalSquare className="h-4 w-4" />
          </button>

          {!isFullscreen && !isLocalSession && (
            <button
              type="button"
              onClick={onToggleBottom}
              className={railBtn(bottomVisible)}
              title={
                isEn
                  ? bottomVisible
                    ? 'Hide Bottom Bar'
                    : 'Show Bottom Bar'
                  : bottomVisible
                    ? '底栏开关：隐藏底栏'
                    : '底栏开关：显示底栏'
              }
            >
              {bottomVisible ? (
                <PanelBottomClose className="h-4 w-4" />
              ) : (
                <PanelBottomOpen className="h-4 w-4" />
              )}
            </button>
          )}

          {!isLocalSession && (
            <button
              type="button"
              onClick={onEditHost}
              className={railBtn(false)}
              title={isEn ? 'Edit Current Host Settings' : '设置当前主机'}
            >
              <Settings className="h-4 w-4" />
            </button>
          )}

          <button
            type="button"
            onClick={onToggleFullscreen}
            className={railBtn(isFullscreen)}
            title={
              isEn
                ? isFullscreen
                  ? 'Exit Fullscreen (Esc)'
                  : 'Fullscreen Terminal'
                : isFullscreen
                  ? '退出全屏 (Esc)'
                  : '终端全屏'
            }
          >
            {isFullscreen ? (
              <Minimize2 className="h-4 w-4" />
            ) : (
              <Maximize2 className="h-4 w-4" />
            )}
          </button>

          {/* Split Panes & Workspace */}
          {(onSplitRight || onSplitDown || onOpenWorkspace) && (
            <>
              <div className="my-0.5 h-px w-5 bg-[var(--issh-line)]" />
              {onSplitRight && (
                <button
                  type="button"
                  onClick={onSplitRight}
                  className={railBtn(isSplitActive && splitLayout === 'cols-2')}
                  title={
                    isSplitActive && splitLayout === 'cols-2'
                      ? isEn
                        ? 'Close Right Split'
                        : '关闭左右分屏'
                      : isEn
                        ? 'Split Left / Right'
                        : '左右双分屏'
                  }
                >
                  <Columns2 className="h-4 w-4" />
                </button>
              )}
              {onSplitDown && (
                <button
                  type="button"
                  onClick={onSplitDown}
                  className={railBtn(isSplitActive && splitLayout === 'rows-2')}
                  title={
                    isSplitActive && splitLayout === 'rows-2'
                      ? isEn
                        ? 'Close Bottom Split'
                        : '关闭上下分屏'
                      : isEn
                        ? 'Split Top / Bottom'
                        : '上下双分屏'
                  }
                >
                  <Rows2 className="h-4 w-4" />
                </button>
              )}
              {onOpenWorkspace && (
                <button
                  type="button"
                  onClick={onOpenWorkspace}
                  className={railBtn(isSplitActive)}
                  title={isEn ? 'Workspace Layouts' : '多终端工作区布局'}
                >
                  <LayoutGrid className="h-4 w-4" />
                </button>
              )}
            </>
          )}

          <div className="my-0.5 h-px w-5 bg-[var(--issh-line)]" />

          {/* Motty-style Terminal Utility Tools */}
          <button
            type="button"
            onClick={onToggleRecording}
            className={railBtn(false, recording)}
            title={
              recording
                ? isEn
                  ? 'Stop Recording (MP4)'
                  : '停止录制终端视频 (MP4)'
                : isEn
                  ? 'Record Terminal Screen (MP4)'
                  : '录制终端画面 (MP4)'
            }
          >
            {recording ? (
              <>
                <Square className="h-3.5 w-3.5 fill-current" />
                <span className="absolute right-1 top-1 h-1.5 w-1.5 animate-ping rounded-full bg-rose-400" />
              </>
            ) : (
              <CircleDot className="h-4 w-4" />
            )}
          </button>

          <button
            type="button"
            onClick={onExportRecording}
            disabled={!hasRecording && !recording}
            className={`${railBtn(hasRecording && !recording)} disabled:cursor-not-allowed disabled:opacity-35`}
            title={
              isEn
                ? 'Export Recorded Video (.mp4)'
                : hasRecording || recording
                  ? '导出录屏视频 (.mp4)'
                  : '导出录屏（请先录制终端画面）'
            }
          >
            <Download className="h-4 w-4" />
          </button>

          <button
            type="button"
            onClick={onSaveOutputText}
            className={railBtn(false)}
            title={isEn ? 'Save Terminal Output as Text (.txt)' : '将终端输出保存为文本 (.txt)'}
          >
            <FileText className="h-4 w-4" />
          </button>

          {/* Terminal Encoding Picker (Portal so it never clips) */}
          <button
            ref={encBtnRef}
            type="button"
            onClick={() => setEncOpen((v) => !v)}
            className={railBtn(encOpen || encoding !== 'utf-8')}
            title={
              isEn
                ? `Terminal Encoding (${encoding.toUpperCase()})`
                : `终端编码选择 (${encoding.toUpperCase()})`
            }
          >
            <span className="font-mono text-[9.5px] font-bold leading-none">
              {encoding === 'utf-8' ? 'UTF' : encoding.toUpperCase().slice(0, 3)}
            </span>
          </button>

          {/* Real SSH Port Forwarding & Reverse Local Proxy */}
          {!isLocalSession && (
            <>
              <button
                type="button"
                onClick={() => setForwardOpen(true)}
                className={railBtn(forwardOpen || forwardRules.length > 0)}
                title={isEn ? 'SSH Port Forwarding (-L / -R)' : 'SSH 端口转发 (-L / -R)'}
              >
                <ArrowLeftRight className="h-4 w-4" />
                {forwardRules.length > 0 && (
                  <span className="absolute -right-0.5 -top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-emerald-500 px-0.5 text-[9px] font-bold text-white">
                    {forwardRules.length}
                  </span>
                )}
              </button>

              <button
                type="button"
                onClick={() => setProxyOpen(true)}
                className={railBtn(proxyOpen || proxyActivePort !== null)}
                title={
                  proxyActivePort
                    ? isEn
                      ? `Local Proxy Tunnel Active (:${proxyActivePort})`
                      : `本机代理隧道已开启 (:${proxyActivePort})`
                    : isEn
                      ? 'Use Local HTTP Proxy (-R Tunnel)'
                      : '通过本机代理 (-R 隧道)'
                }
              >
                <Globe className="h-4 w-4" />
                {proxyActivePort !== null && (
                  <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-emerald-400" />
                )}
              </button>
            </>
          )}
        </div>
      </aside>

      {/* Portal Encoding Popover (never clipped by overflow-hidden) */}
      {encOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={encPopoverRef}
            style={{ top: encPos.top, right: encPos.right }}
            className="jelly-modal-enter fixed z-[9999] w-44 max-h-[calc(100vh-24px)] overflow-y-auto rounded-[var(--issh-radius-card)] border border-[var(--issh-line)] bg-[var(--issh-surface)] p-1 shadow-2xl"
          >
            {ENCODING_OPTIONS.map((opt) => {
              const active = encoding === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => {
                    onChangeEncoding(opt.value);
                    setEncOpen(false);
                  }}
                  className={`jelly-press flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left text-xs transition ${
                    active
                      ? 'bg-[var(--issh-surface-hot)] font-medium text-[var(--issh-text)]'
                      : 'text-[var(--issh-text)] hover:bg-[var(--issh-surface-soft)]'
                  }`}
                >
                  <span>{isEn && opt.enLabel ? opt.enLabel : opt.label}</span>
                  {active && <Check className="h-3.5 w-3.5 text-emerald-400" />}
                </button>
              );
            })}
          </div>,
          document.body
        )}

      {/* Real SSH Reverse Local Proxy Modal (Motty-style) */}
      {proxyOpen && (
        <div
          onClick={() => setProxyOpen(false)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="jelly-modal-enter w-full max-w-md overflow-hidden rounded-[var(--issh-radius-modal)] border border-[var(--issh-line)] bg-[var(--issh-workspace)] text-xs text-[var(--issh-text)] shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-[var(--issh-line)] px-4 py-3">
              <div>
                <div className="flex items-center gap-2 text-sm font-semibold">
                  <span>{isEn ? 'Use Local HTTP Proxy' : '通过本机代理'}</span>
                  {proxyActivePort !== null && (
                    <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-400">
                      {isEn ? `Tunnel :${proxyActivePort} ON` : `隧道 :${proxyActivePort} 已开启`}
                    </span>
                  )}
                </div>
                {hostLabel && (
                  <div className="mt-0.5 font-mono text-[11px] text-[var(--issh-muted)]">
                    {isEn ? 'Current server: ' : '当前服务器：'}
                    {hostLabel}
                  </div>
                )}
              </div>
              <button
                type="button"
                onClick={() => setProxyOpen(false)}
                className="jelly-press flex h-7 w-7 items-center justify-center rounded-lg text-[var(--issh-muted)] hover:bg-white/10 hover:text-[var(--issh-text)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-4 p-4">
              <div>
                <label className="mb-1.5 block text-xs font-medium text-[var(--issh-text)]">
                  {isEn ? 'Local HTTP Proxy Port (127.0.0.1)' : '本机 HTTP 代理端口 (127.0.0.1)'}
                </label>
                <input
                  type="text"
                  value={proxyPort}
                  onChange={(e) => setProxyPort(e.target.value)}
                  className="w-full rounded-[var(--issh-radius-ctrl)] border border-[var(--issh-line)] bg-[var(--issh-surface)] px-3 py-2 font-mono text-xs text-[var(--issh-text)] outline-none focus:border-emerald-500/60"
                />
                <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--issh-muted)]">
                  {canTunnel
                    ? isEn
                      ? 'ISSH will automatically open a real SSH -R reverse tunnel from remote 127.0.0.1 to your local proxy port, and apply the export command in this terminal.'
                      : 'ISSH 将自动通过当前 SSH 连接建立真实 -R 反向代理隧道（远程 127.0.0.1 → 本机代理端口），并将配置命令发送到当前终端。'
                    : isEn
                      ? 'Run the export command below after configuring an SSH reverse tunnel (-R) on your gateway.'
                      : 'Web 端可配合 SSH -R 反向转发后执行下方命令；桌面端支持自动一键建立真实隧道。'}
                </p>
              </div>

              {proxyErr && (
                <div className="rounded-lg border border-rose-500/35 bg-rose-500/12 px-3 py-2 text-[11px] text-rose-300">
                  {proxyErr}
                </div>
              )}

              <div className="rounded-[var(--issh-radius-ctrl)] border border-[var(--issh-line)] bg-[var(--issh-terminal)] p-2.5 font-mono text-[11px] text-emerald-300 break-all">
                {exportCmd}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                {proxyActivePort !== null ? (
                  <button
                    type="button"
                    disabled={proxyBusy}
                    onClick={() => void handleDisableReverseProxy()}
                    className="jelly-press rounded-[var(--issh-radius-ctrl)] border border-rose-500/40 bg-rose-500/15 px-3 py-1.5 text-xs font-medium text-rose-300 hover:bg-rose-500 hover:text-white disabled:opacity-40"
                  >
                    {isEn ? 'Stop Tunnel & Unset' : '关闭隧道并撤销'}
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => copyText(unsetCmd, 'unset')}
                    className="jelly-press inline-flex items-center gap-1.5 rounded-[var(--issh-radius-ctrl)] border border-[var(--issh-line)] bg-[var(--issh-surface)] px-3 py-1.5 text-xs text-[var(--issh-muted)] hover:bg-[var(--issh-surface-soft)] hover:text-[var(--issh-text)]"
                  >
                    <Copy className="h-3.5 w-3.5" />
                    {proxyCopied === 'unset'
                      ? isEn
                        ? 'Copied!'
                        : '已复制撤销命令'
                      : isEn
                        ? 'Copy Unset'
                        : '复制撤销命令'}
                  </button>
                )}

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => copyText(exportCmd, 'export')}
                    className="jelly-press inline-flex items-center gap-1.5 rounded-[var(--issh-radius-ctrl)] border border-[var(--issh-line)] bg-[var(--issh-surface)] px-3 py-1.5 text-xs text-[var(--issh-text)] hover:bg-[var(--issh-surface-soft)]"
                  >
                    <Copy className="h-3.5 w-3.5" />
                    {proxyCopied === 'export'
                      ? isEn
                        ? 'Copied!'
                        : '已复制'
                      : isEn
                        ? 'Copy'
                        : '复制命令'}
                  </button>
                  <button
                    type="button"
                    disabled={proxyBusy}
                    onClick={() => void handleEnableReverseProxy()}
                    className="jelly-press rounded-[var(--issh-radius-ctrl)] bg-emerald-500 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-emerald-400 disabled:opacity-40"
                  >
                    {proxyBusy
                      ? isEn
                        ? 'Starting...'
                        : '建立隧道中...'
                      : canTunnel
                        ? isEn
                          ? 'Start Tunnel & Apply'
                          : '开启隧道并应用'
                        : isEn
                          ? 'Apply to Terminal'
                          : '发送到终端'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* SSH Port Forwarding (-L / -R) Modal */}
      {forwardOpen && (
        <div
          onClick={() => setForwardOpen(false)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="jelly-modal-enter w-full max-w-lg overflow-hidden rounded-[var(--issh-radius-modal)] border border-[var(--issh-line)] bg-[var(--issh-workspace)] text-xs text-[var(--issh-text)] shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-[var(--issh-line)] px-4 py-3">
              <div>
                <div className="text-sm font-semibold">
                  {isEn ? 'SSH Port Forwarding' : 'SSH 端口转发'}
                </div>
                <div className="mt-0.5 text-[11px] text-[var(--issh-muted)]">
                  {isEn
                    ? 'Forward local (-L) or remote (-R) TCP ports over this active SSH session.'
                    : '复用当前 SSH 连接建立本地转发 (-L) 或远程反向转发 (-R)，关闭标签页自动停止。'}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setForwardOpen(false)}
                className="jelly-press flex h-7 w-7 items-center justify-center rounded-lg text-[var(--issh-muted)] hover:bg-white/10"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-4 p-4">
              {!canTunnel ? (
                <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-amber-300">
                  {isEn
                    ? 'Native TCP port forwarding is available in the Tauri desktop app.'
                    : '原生 TCP 端口转发仅在桌面端客户端中可用。'}
                </div>
              ) : (
                <>
                  <div className="grid grid-cols-12 gap-2">
                    <div className="col-span-3">
                      <CustomSelect
                        align="left"
                        className="w-full"
                        value={fwdDir}
                        onChange={(v) => setFwdDir(v as 'local' | 'remote')}
                        options={[
                          { value: 'local', label: isEn ? 'Local (-L)' : '本地 (-L)' },
                          { value: 'remote', label: isEn ? 'Remote (-R)' : '远程 (-R)' },
                        ]}
                      />
                    </div>
                    <input
                      value={fwdBindPort}
                      onChange={(e) => setFwdBindPort(e.target.value)}
                      placeholder={isEn ? 'Bind port' : '监听端口'}
                      className="col-span-2 rounded-[var(--issh-radius-ctrl)] border border-[var(--issh-line)] bg-[var(--issh-surface)] px-2 py-1.5 font-mono text-xs outline-none"
                    />
                    <input
                      value={fwdTargetHost}
                      onChange={(e) => setFwdTargetHost(e.target.value)}
                      placeholder="127.0.0.1"
                      className="col-span-3 rounded-[var(--issh-radius-ctrl)] border border-[var(--issh-line)] bg-[var(--issh-surface)] px-2 py-1.5 font-mono text-xs outline-none"
                    />
                    <input
                      value={fwdTargetPort}
                      onChange={(e) => setFwdTargetPort(e.target.value)}
                      placeholder={isEn ? 'Target port' : '目标端口'}
                      className="col-span-2 rounded-[var(--issh-radius-ctrl)] border border-[var(--issh-line)] bg-[var(--issh-surface)] px-2 py-1.5 font-mono text-xs outline-none"
                    />
                    <button
                      type="button"
                      disabled={fwdBusy}
                      onClick={() => void handleAddForward()}
                      className="jelly-press col-span-2 flex items-center justify-center gap-1 rounded-[var(--issh-radius-ctrl)] bg-emerald-500 font-medium text-white hover:bg-emerald-400 disabled:opacity-40"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      {isEn ? 'Add' : '添加'}
                    </button>
                  </div>

                  {fwdErr && (
                    <div className="rounded-lg border border-rose-500/35 bg-rose-500/12 px-3 py-2 text-[11px] text-rose-300">
                      {fwdErr}
                    </div>
                  )}

                  <div className="divide-y divide-[var(--issh-line-subtle)] overflow-hidden rounded-[var(--issh-radius-card)] border border-[var(--issh-line)] bg-[var(--issh-surface)]">
                    {forwardRules.length === 0 ? (
                      <div className="py-6 text-center text-[11px] text-[var(--issh-faint)]">
                        {isEn ? 'No active forwarding rules' : '暂无运行中的转发规则'}
                      </div>
                    ) : (
                      forwardRules.map((r) => (
                        <div
                          key={r.id}
                          className="flex items-center justify-between px-3.5 py-2.5"
                        >
                          <div className="flex items-center gap-2.5 font-mono text-xs">
                            <span
                              className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                                r.direction === 'local'
                                  ? 'bg-emerald-500/15 text-emerald-400'
                                  : 'bg-violet-500/15 text-violet-300'
                              }`}
                            >
                              {r.direction === 'local' ? '-L' : '-R'}
                            </span>
                            <span>127.0.0.1:{r.bindPort}</span>
                            <span className="text-[var(--issh-faint)]">→</span>
                            <span>
                              {r.targetHost}:{r.targetPort}
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={() => void handleRemoveForward(r)}
                            className="jelly-press rounded p-1 text-rose-400 hover:bg-rose-500/15"
                            title={isEn ? 'Stop rule' : '停止转发'}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ))
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
