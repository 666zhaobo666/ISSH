import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { AlertTriangle, ShieldCheck, X } from 'lucide-react';
import { isTauriRuntime } from '../transport/runtime';
import { useI18n } from '../i18n';

export interface HostKeyVerifyRequest {
  kind?: 'ssh' | 'rdp';
  requestId: string;
  host: string;
  port: number;
  keyType?: string;
  subject?: string;
  issuer?: string;
  fingerprint: string;
  changed: boolean;
  previousFingerprint?: string | null;
}

export function HostKeyTrustModal() {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [queue, setQueue] = useState<HostKeyVerifyRequest[]>([]);

  useEffect(() => {
    if (isTauriRuntime()) {
      let active = true;
      const unsubs: Array<() => void> = [];
      void listen<HostKeyVerifyRequest>('ssh-host-key-verify', (event) => {
        if (!active) return;
        setQueue((prev) => [...prev, { ...event.payload, kind: 'ssh' }]);
      }).then((fn) => {
        if (active) unsubs.push(fn);
        else fn();
      });
      void listen<HostKeyVerifyRequest>('rdp-cert-verify', (event) => {
        if (!active) return;
        setQueue((prev) => [...prev, { ...event.payload, kind: 'rdp' }]);
      }).then((fn) => {
        if (active) unsubs.push(fn);
        else fn();
      });
      return () => {
        active = false;
        unsubs.forEach((fn) => fn());
      };
    }

    const onWebVerify = (ev: Event) => {
      const detail = (ev as CustomEvent<HostKeyVerifyRequest>).detail;
      if (!detail) return;
      setQueue((prev) => [...prev, { ...detail, kind: 'ssh' }]);
    };
    window.addEventListener('issh-ws-host-key-verify', onWebVerify);
    return () => {
      window.removeEventListener('issh-ws-host-key-verify', onWebVerify);
    };
  }, []);

  const current = queue[0];
  if (!current) return null;

  const isRdp = current.kind === 'rdp';

  const respond = async (decision: 'reject' | 'once' | 'save') => {
    const req = current;
    setQueue((prev) => prev.slice(1));
    if (isTauriRuntime()) {
      try {
        if (req.kind === 'rdp') {
          await invoke('rdp_respond_cert_verify', { requestId: req.requestId, decision });
        } else {
          await invoke('ssh_respond_host_key', { requestId: req.requestId, decision });
        }
      } catch {
        // ignore
      }
    } else {
      window.dispatchEvent(
        new CustomEvent('issh-ws-host-key-reply', {
          detail: {
            requestId: req.requestId,
            decision,
            hostKey: `${req.host}:${req.port}`,
            keyType: req.keyType ?? 'ssh',
            fingerprint: req.fingerprint,
          },
        })
      );
    }
  };

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
      <div className="jelly-modal-enter w-full max-w-lg overflow-hidden rounded-[var(--issh-radius-modal)] border border-[var(--issh-line)] bg-[var(--issh-workspace)] text-xs text-[var(--issh-text)] shadow-2xl">
        <div className="flex items-start justify-between gap-3 px-5 pt-5 pb-3">
          <div className="flex items-start gap-3">
            <div
              className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
                current.changed
                  ? 'bg-rose-500/18 text-rose-400'
                  : 'bg-emerald-500/15 text-emerald-400'
              }`}
            >
              {current.changed ? (
                <AlertTriangle className="h-5 w-5" />
              ) : (
                <ShieldCheck className="h-5 w-5" />
              )}
            </div>
            <div>
              <h3 className="text-base font-semibold text-[var(--issh-text)]">
                {isRdp
                  ? current.changed
                    ? isEn
                      ? 'RDP Certificate Changed!'
                      : '警告：RDP 服务器证书已变更！'
                    : isEn
                      ? 'Trust Remote Desktop Certificate?'
                      : '信任远程桌面证书？'
                  : current.changed
                    ? isEn
                      ? 'Host Key Changed!'
                      : '警告：主机密钥已变更！'
                    : isEn
                      ? 'Trust This Host?'
                      : '信任此主机？'}
              </h3>
              <p className="mt-1 text-xs leading-relaxed text-[var(--issh-muted)]">
                {isRdp
                  ? current.changed
                    ? isEn
                      ? `${current.host}:${current.port} presented a DIFFERENT TLS certificate than previously trusted. Verify carefully before continuing.`
                      : `${current.host}:${current.port} 返回了与上次保存不同的远程桌面证书，请核对指纹后再继续。`
                    : isEn
                      ? `${current.host}:${current.port} presented a self-signed or untrusted TLS certificate. Trust it to continue.`
                      : `无法验证 ${current.host}:${current.port} 的远程桌面证书身份（常见于 Windows 自签名证书）。核对后可选择信任并连接。`
                  : current.changed
                    ? isEn
                      ? `${current.host}:${current.port} presented a DIFFERENT host key than previously saved. Verify carefully before continuing.`
                      : `${current.host}:${current.port} 返回了与历史记录不同的公钥指纹（可能是重装系统或中间人攻击），请务必核对！`
                    : isEn
                      ? `${current.host}:${current.port} is connecting for the first time. Verify the fingerprint before trusting.`
                      : `${current.host}:${current.port} 是首次连接。信任之前请核对指纹。`}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void respond('reject')}
            className="jelly-press flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--issh-muted)] hover:bg-white/10"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="px-5 py-3">
          <div className="space-y-2.5 rounded-[var(--issh-radius-card)] border border-[var(--issh-line)] bg-[var(--issh-surface)] p-3.5">
            <div className="grid grid-cols-4 items-center gap-2">
              <span className="text-[var(--issh-muted)]">{isEn ? 'Address' : '地址'}</span>
              <span className="col-span-3 font-mono text-[var(--issh-text)]">
                {current.host}:{current.port}
              </span>
            </div>
            {isRdp ? (
              <>
                {current.subject && (
                  <div className="grid grid-cols-4 items-center gap-2">
                    <span className="text-[var(--issh-muted)]">{isEn ? 'Subject' : '证书名称'}</span>
                    <span className="col-span-3 break-all font-mono text-[var(--issh-text)]">
                      {current.subject}
                    </span>
                  </div>
                )}
                {current.issuer && (
                  <div className="grid grid-cols-4 items-center gap-2">
                    <span className="text-[var(--issh-muted)]">{isEn ? 'Issuer' : '颁发者'}</span>
                    <span className="col-span-3 break-all font-mono text-[var(--issh-text)]">
                      {current.issuer}
                    </span>
                  </div>
                )}
              </>
            ) : (
              <div className="grid grid-cols-4 items-center gap-2">
                <span className="text-[var(--issh-muted)]">{isEn ? 'Key Type' : '密钥类型'}</span>
                <span className="col-span-3 font-mono text-[var(--issh-text)]">
                  {current.keyType}
                </span>
              </div>
            )}
            <div className="grid grid-cols-4 items-start gap-2">
              <span className="text-[var(--issh-muted)]">SHA256</span>
              <span className="col-span-3 break-all font-mono text-[11.5px] text-emerald-500 dark:text-emerald-300">
                {current.fingerprint}
              </span>
            </div>
            {current.changed && current.previousFingerprint && (
              <div className="grid grid-cols-4 items-start gap-2 border-t border-[var(--issh-line-subtle)] pt-2">
                <span className="text-rose-400">{isEn ? 'Previous' : '旧指纹'}</span>
                <span className="col-span-3 break-all font-mono text-[11px] text-rose-400">
                  {current.previousFingerprint}
                </span>
              </div>
            )}
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 px-5 pb-5 pt-2">
          <button
            type="button"
            onClick={() => void respond('reject')}
            className="jelly-press rounded-[var(--issh-radius-ctrl)] border border-rose-500/35 bg-rose-500/12 px-3.5 py-2 text-xs font-medium text-rose-400 transition hover:bg-rose-500 hover:text-white"
          >
            {isEn ? 'Reject' : '拒绝'}
          </button>
          <button
            type="button"
            onClick={() => void respond('once')}
            className="jelly-press rounded-[var(--issh-radius-ctrl)] border border-[var(--issh-line)] bg-[var(--issh-surface)] px-3.5 py-2 text-xs font-medium text-[var(--issh-text)] transition hover:bg-[var(--issh-surface-soft)]"
          >
            {isEn ? 'Connect Once' : '仅本次连接'}
          </button>
          <button
            type="button"
            onClick={() => void respond('save')}
            className="jelly-press rounded-[var(--issh-radius-ctrl)] bg-emerald-500 px-4 py-2 text-xs font-medium text-white shadow-sm transition hover:bg-emerald-400"
          >
            {isEn ? 'Trust & Save' : '信任并保存'}
          </button>
        </div>
      </div>
    </div>
  );
}
