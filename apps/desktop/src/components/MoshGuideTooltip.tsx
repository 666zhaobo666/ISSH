import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Copy, HelpCircle, Terminal, Wifi, X } from 'lucide-react';
import { useI18n } from '../i18n';

interface CommandBoxProps {
  label?: string;
  command: string;
}

function CommandCodeBox({ label, command }: CommandBoxProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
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
    <div className="mt-1.5">
      {label && (
        <div className="mb-1 text-[10.5px] font-medium text-[var(--issh-muted)]">
          {label}
        </div>
      )}
      <div
        data-terminal-surface="true"
        className="flex h-9 w-full items-center overflow-hidden rounded-lg border border-white/15 bg-[#090d14]"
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
          title={copied ? (isEn ? 'Copied' : '已复制') : isEn ? 'Copy command' : '复制命令'}
          className="flex h-full shrink-0 items-center gap-1 border-l border-white/10 bg-white/[0.04] px-2.5 text-[11px] font-medium text-slate-300 transition hover:bg-white/10 hover:text-white active:scale-95"
        >
          {copied ? (
            <>
              <Check className="h-3.5 w-3.5 text-emerald-400" />
              <span className="text-emerald-300">{isEn ? 'Copied' : '已复制'}</span>
            </>
          ) : (
            <>
              <Copy className="h-3.5 w-3.5" />
              <span>{isEn ? 'Copy' : '复制'}</span>
            </>
          )}
        </button>
      </div>
    </div>
  );
}

const CMD_INSTALL_DEBIAN = 'sudo apt update && sudo apt install -y mosh';
const CMD_INSTALL_RHEL = 'sudo dnf install -y epel-release && sudo dnf install -y mosh';
const CMD_INSTALL_ALPINE = 'apk add mosh-server';
const CMD_INSTALL_ARCH = 'sudo pacman -S --noconfirm mosh';
const CMD_UFW_ALLOW = 'sudo ufw allow 60000:61000/udp';
const CMD_FIREWALLD_ALLOW =
  'sudo firewall-cmd --permanent --add-port=60000-61000/udp && sudo firewall-cmd --reload';
const CMD_VERIFY_MOSH = 'which mosh-server && mosh-server --version';

/**
 * Click-to-open interactive modal explaining what Mosh is, how to install
 * `mosh-server` on the target host, and which UDP ports must be opened.
 */
export function MoshGuideTooltip() {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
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

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10.5px] font-medium text-emerald-300 transition hover:bg-emerald-500/20"
        title={isEn ? 'Learn what Mosh is and how to set it up' : '点击查看什么是 Mosh 及服务端配置教程'}
      >
        <HelpCircle className="h-3 w-3" />
        <span>{isEn ? 'What is Mosh / Setup?' : '什么是 Mosh / 如何安装？'}</span>
      </button>

      {open &&
        createPortal(
          <div
            onClick={() => setOpen(false)}
            className="fixed inset-0 z-[120] flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
          >
            <div
              ref={popoverRef}
              onClick={(e) => e.stopPropagation()}
              className="jelly-modal-enter flex max-h-[84dvh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-[var(--issh-line)] bg-[var(--issh-surface)] text-xs text-[var(--issh-text)] shadow-2xl"
            >
              {/* Header */}
              <div className="flex shrink-0 items-center justify-between border-b border-[var(--issh-line)] bg-[var(--issh-surface-soft)] px-4 py-2.5">
                <div className="flex items-center gap-1.5 font-semibold">
                  <Wifi className="h-3.5 w-3.5 text-emerald-400" />
                  <span>{isEn ? 'Mosh (Mobile Shell) Guide' : 'Mosh 弱网加速与安装配置教程'}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setOpen(false)}
                  className="rounded p-1 text-[var(--issh-muted)] hover:bg-white/10 hover:text-[var(--issh-text)]"
                  aria-label={isEn ? 'Close guide' : '关闭提示'}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>

              {/* Scrollable Body */}
              <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto p-4 pb-5 text-[11.5px] leading-relaxed">
                {/* What is Mosh */}
                <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-2.5 text-[11px] text-[var(--issh-text)]">
                  <div className="flex items-center gap-1.5 font-semibold text-emerald-400">
                    <Terminal className="h-3.5 w-3.5" />
                    <span>{isEn ? 'What is Mosh?' : '什么是 Mosh？'}</span>
                  </div>
                  <p className="mt-1">
                    {isEn ? (
                      <>
                        <strong>Mosh (Mobile Shell)</strong> authenticates over your existing SSH
                        connection, then upgrades terminal I/O to encrypted <strong>UDP</strong>{' '}
                        state synchronization. It survives Wi-Fi/5G handoffs, sleep/wake, and packet
                        loss without dropping your session. SFTP file manager and system monitor
                        continue using SSH seamlessly, and if{' '}
                        <code className="font-mono text-emerald-300">mosh-server</code> is not
                        installed, ISSH automatically falls back to standard SSH.
                      </>
                    ) : (
                      <>
                        <strong>Mosh（Mobile Shell）</strong>先通过现有 SSH 完成认证握手，随后将终端交互升级为加密{' '}
                        <strong>UDP 状态同步</strong>。在 Wi-Fi / 5G 切换、笔记本合盖休眠、跨国高延迟与高丢包网络下不易断连且不卡死。SFTP 文件管理与实时监控仍无缝复用 SSH 通道；若目标主机未安装{' '}
                        <code className="font-mono text-emerald-300">mosh-server</code>
                        ，ISSH 会自动平滑回退为普通 SSH 连接。
                      </>
                    )}
                  </p>
                </div>

                {/* Step 1: Install mosh-server */}
                <div>
                  <div className="font-semibold text-[var(--issh-text)]">
                    {isEn
                      ? 'Step 1: Install mosh-server on the target Linux host'
                      : '第 1 步：在目标 Linux 主机安装 mosh-server'}
                  </div>
                  <p className="mt-0.5 text-[11px] text-[var(--issh-muted)]">
                    {isEn
                      ? 'Run the command matching your server distribution:'
                      : '根据目标服务器系统选择对应命令执行安装：'}
                  </p>
                  <CommandCodeBox label="Ubuntu / Debian" command={CMD_INSTALL_DEBIAN} />
                  <CommandCodeBox label="CentOS / Rocky / Alma / RHEL" command={CMD_INSTALL_RHEL} />
                  <CommandCodeBox label="Alpine Linux" command={CMD_INSTALL_ALPINE} />
                  <CommandCodeBox label="Arch Linux" command={CMD_INSTALL_ARCH} />
                </div>

                {/* Step 2: Open UDP Firewall / Security Group */}
                <div>
                  <div className="font-semibold text-[var(--issh-text)]">
                    {isEn
                      ? 'Step 2: Open UDP ports 60000–61000 in firewall & cloud security group'
                      : '第 2 步：放行防火墙与云服务器安全组 UDP 端口（60000–61000）'}
                  </div>
                  <p className="mt-0.5 text-[11px] text-[var(--issh-muted)]">
                    {isEn
                      ? 'Mosh uses UDP ports 60000–61000 by default (or the custom port range you configure). Open them both in the server firewall and in your cloud provider Security Group (Aliyun / Tencent / AWS / etc.):'
                      : 'Mosh 默认使用 UDP 60000–61000 端口（或下方自定义的端口范围）。除系统防火墙外，如使用阿里云 / 腾讯云 / AWS 等云服务器，还必须在控制台「安全组」入方向放行对应 UDP 端口：'}
                  </p>
                  <CommandCodeBox label="UFW (Ubuntu / Debian)" command={CMD_UFW_ALLOW} />
                  <CommandCodeBox label="firewalld (CentOS / Rocky / RHEL)" command={CMD_FIREWALLD_ALLOW} />
                </div>

                {/* Step 3: Verify */}
                <div className="border-t border-[var(--issh-line-subtle)] pt-2.5">
                  <div className="font-semibold text-[var(--issh-text)]">
                    {isEn ? 'Step 3: Verify installation (optional)' : '第 3 步：验证是否安装成功（可选）'}
                  </div>
                  <p className="mt-0.5 text-[11px] text-[var(--issh-muted)]">
                    {isEn
                      ? 'Confirm mosh-server is available in PATH and UTF-8 locale is enabled on the server:'
                      : '确认 mosh-server 已在 PATH 中可用（若安装在自定义路径，可在主机配置中指定路径）：'}
                  </p>
                  <CommandCodeBox command={CMD_VERIFY_MOSH} />
                </div>
              </div>
            </div>
          </div>,
          document.body
        )}
    </>
  );
}
