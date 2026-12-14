import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Copy, HelpCircle, Terminal, X } from 'lucide-react';

interface CommandBoxProps {
  command: string;
}

function CommandCodeBox({ command }: CommandBoxProps) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard
      ?.writeText(command)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1600);
      })
      .catch(() => {});
  };

  return (
    <div
      data-terminal-surface="true"
      className="mt-1.5 flex h-9 w-full items-center overflow-hidden rounded-lg border border-white/15 bg-[#090d14]"
    >
      <div className="flex min-w-0 flex-1 items-center overflow-x-auto px-2.5 py-1">
        <code className="whitespace-nowrap font-mono text-[11px] text-emerald-300 select-all">
          {command}
        </code>
      </div>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          handleCopy();
        }}
        title={copied ? '已复制' : '复制命令'}
        className="flex h-full shrink-0 items-center gap-1 border-l border-white/10 bg-white/[0.04] px-2.5 text-[11px] font-medium text-slate-300 transition hover:bg-white/10 hover:text-white active:scale-95"
      >
        {copied ? (
          <>
            <Check className="h-3.5 w-3.5 text-emerald-400" />
            <span className="text-emerald-300">已复制</span>
          </>
        ) : (
          <>
            <Copy className="h-3.5 w-3.5" />
            <span>复制</span>
          </>
        )}
      </button>
    </div>
  );
}

const CMD_UNLOCK_60HZ =
  'reg add "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server\\WinStations" /v DWMFRAMEINTERVAL /t REG_DWORD /d 15 /f';
const CMD_REBOOT_NOW = 'shutdown /r /t 0';
const CMD_RESTORE_30HZ =
  'reg delete "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server\\WinStations" /v DWMFRAMEINTERVAL /f';

/**
 * Interactive Tooltip/Popover explaining why Windows RDP defaults to 30Hz
 * and providing beginner-friendly step-by-step instructions with fixed-size,
 * horizontally scrollable copyable command boxes to unlock 60Hz.
 */
export function Rdp60HzGuideTooltip() {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<number | null>(null);
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; width: number }>({
    top: 0,
    left: 0,
    width: 380,
  });

  const clearCloseTimer = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const updatePosition = () => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(400, Math.max(290, vw - 24));
    const estHeight = Math.min(460, vh - 32);

    let left = rect.left - width / 2 + rect.width / 2;
    left = Math.max(12, Math.min(vw - width - 12, left));

    // Prefer opening above if there is enough room, otherwise below
    let top = rect.top - estHeight - 10;
    if (top < 12) {
      top = Math.min(vh - estHeight - 12, rect.bottom + 10);
    }
    top = Math.max(12, top);

    setPos({ top, left, width });
  };

  const openHover = () => {
    clearCloseTimer();
    updatePosition();
    setOpen(true);
  };

  const scheduleClose = () => {
    if (pinned) return;
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      setOpen(false);
    }, 180);
  };

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPinned(false);
        setOpen(false);
      }
    };
    const onDocDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        !triggerRef.current?.contains(target) &&
        !popoverRef.current?.contains(target)
      ) {
        setPinned(false);
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDocDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDocDown);
    };
  }, [open]);

  useEffect(() => () => clearCloseTimer(), []);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onMouseEnter={openHover}
        onMouseLeave={scheduleClose}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          clearCloseTimer();
          if (open && pinned) {
            setPinned(false);
            setOpen(false);
          } else {
            updatePosition();
            setPinned(true);
            setOpen(true);
          }
        }}
        className="inline-flex items-center gap-1 rounded-full border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 text-[10.5px] font-medium text-sky-300 transition hover:bg-sky-500/20"
        title="查看如何解锁目标电脑 RDP 60Hz"
      >
        <HelpCircle className="h-3 w-3" />
        <span>如何解锁 60Hz？</span>
      </button>

      {open &&
        createPortal(
          <div
            ref={popoverRef}
            onMouseEnter={clearCloseTimer}
            onMouseLeave={scheduleClose}
            style={{
              top: `${pos.top}px`,
              left: `${pos.left}px`,
              width: `${pos.width}px`,
              maxHeight: 'calc(100vh - 24px)',
            }}
            className="jelly-modal-enter fixed z-[120] flex flex-col overflow-hidden rounded-2xl border border-[var(--issh-line)] bg-[var(--issh-surface)] text-xs text-[var(--issh-text)] shadow-2xl"
          >
            {/* Header */}
            <div className="flex shrink-0 items-center justify-between border-b border-[var(--issh-line)] bg-[var(--issh-surface-soft)] px-3.5 py-2.5">
              <div className="flex items-center gap-1.5 font-semibold">
                <Terminal className="h-3.5 w-3.5 text-emerald-400" />
                <span>Windows RDP 解锁 60Hz 教程</span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setPinned(false);
                  setOpen(false);
                }}
                className="rounded p-0.5 text-[var(--issh-muted)] hover:bg-white/10 hover:text-[var(--issh-text)]"
                aria-label="关闭提示"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            {/* Scrollable Body */}
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3.5 text-[11.5px] leading-relaxed">
              {/* Explanation */}
              <div className="rounded-xl border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">
                <span className="font-semibold">为什么默认只有 30Hz？</span>
                <br />
                Windows 自带的远程桌面（RDP）为了节省带宽，出厂默认将帧率限制在{' '}
                <span className="font-mono font-semibold">30 FPS (30Hz)</span>。
                只需在<strong>被控制的 Windows 电脑</strong>上改一次系统设置并重启，即可解锁{' '}
                <span className="font-mono font-semibold text-emerald-300">60 FPS (60Hz)</span>{' '}
                流畅画面。
              </div>

              {/* Step 1 */}
              <div>
                <div className="font-semibold text-[var(--issh-text)]">
                  第 1 步：以管理员身份打开命令窗口
                </div>
                <p className="mt-0.5 text-[11px] text-[var(--issh-muted)]">
                  在<strong>被控制的 Windows 电脑</strong>上，右键点击左下角「开始菜单」图标（或按{' '}
                  <kbd className="rounded border border-[var(--issh-line)] bg-[var(--issh-surface-soft)] px-1 py-0.5 font-mono text-[10px]">
                    Win + X
                  </kbd>
                  ），选择「<strong>终端(管理员)</strong>」或「
                  <strong>Windows PowerShell(管理员)</strong>」。如弹出确认框，点「是」。
                </p>
              </div>

              {/* Step 2 */}
              <div>
                <div className="font-semibold text-[var(--issh-text)]">
                  第 2 步：执行解锁 60Hz 命令
                </div>
                <p className="mt-0.5 text-[11px] text-[var(--issh-muted)]">
                  点击右侧「复制」，粘贴到刚才打开的管理员窗口中并按回车（提示“操作成功完成”即可）：
                </p>
                <CommandCodeBox command={CMD_UNLOCK_60HZ} />
              </div>

              {/* Step 3 */}
              <div>
                <div className="font-semibold text-[var(--issh-text)]">
                  第 3 步：重启目标电脑使其生效
                </div>
                <p className="mt-0.5 text-[11px] text-[var(--issh-muted)]">
                  修改后<strong>必须重启一次</strong>被控电脑才会生效。你也可以直接执行下面命令立即重启：
                </p>
                <CommandCodeBox command={CMD_REBOOT_NOW} />
              </div>

              {/* Step 4 (Optional restore) */}
              <div className="border-t border-[var(--issh-line-subtle)] pt-2">
                <div className="text-[11px] font-medium text-[var(--issh-muted)]">
                  如需恢复默认 30Hz（可选）
                </div>
                <p className="mt-0.5 text-[10.5px] text-[var(--issh-faint)]">
                  在管理员窗口执行下方命令并重启即可还原：
                </p>
                <CommandCodeBox command={CMD_RESTORE_30HZ} />
              </div>
            </div>
          </div>,
          document.body
        )}
    </>
  );
}
