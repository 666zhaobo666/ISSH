import { useEffect, useState } from 'react';
import { Globe, Loader2, Plus, Save, Server, Trash2, X } from 'lucide-react';
import type { AppSshTransport } from '../transport';
import {
  readDaemonMirrors,
  readDockerProxy,
  writeDaemonMirrors,
  writeDockerProxy,
  type DockerElevationAuth,
  type DockerProxyConfig,
} from '../docker/dockerClient';
import { useI18n } from '../i18n';

interface DockerRegistrySettingsModalProps {
  open: boolean;
  mode: 'mirrors' | 'proxy';
  sessionId: string;
  transport: AppSshTransport;
  sudoPassword?: DockerElevationAuth | string;
  onClose: () => void;
  onSaved?: () => void;
}

const PRESET_MIRRORS = [
  'https://docker.1ms.run',
  'https://docker.xuanyuan.me',
  'https://docker.m.daocloud.io',
];

export function DockerRegistrySettingsModal({
  open,
  mode,
  sessionId,
  transport,
  sudoPassword,
  onClose,
  onSaved,
}: DockerRegistrySettingsModalProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const [mirrors, setMirrors] = useState<string[]>([]);
  const [newMirror, setNewMirror] = useState('');
  const [restartAfterSave, setRestartAfterSave] = useState(true);

  const [proxy, setProxy] = useState<DockerProxyConfig>({
    enabled: false,
    httpProxy: '',
    httpsProxy: '',
    noProxy: 'localhost,127.0.0.1',
  });

  useEffect(() => {
    if (!open || !sessionId) return;
    let cancelled = false;
    setLoading(true);
    setMessage(null);
    if (mode === 'mirrors') {
      void readDaemonMirrors(transport, sessionId, sudoPassword)
        .then((list) => {
          if (!cancelled) setMirrors(list);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    } else {
      void readDockerProxy(transport, sessionId, sudoPassword)
        .then((cfg) => {
          if (!cancelled) setProxy(cfg);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }
    return () => {
      cancelled = true;
    };
  }, [open, mode, sessionId, transport, sudoPassword]);

  if (!open) return null;

  const handleSave = async () => {
    setSaving(true);
    setMessage(null);
    try {
      const res =
        mode === 'mirrors'
          ? await writeDaemonMirrors(transport, sessionId, mirrors, restartAfterSave, sudoPassword)
          : await writeDockerProxy(transport, sessionId, proxy, sudoPassword);
      if (res.ok) {
        setMessage({
          kind: 'ok',
          text: isEn ? 'Saved and applied successfully.' : '配置已保存并生效。',
        });
        onSaved?.();
      } else {
        setMessage({
          kind: 'err',
          text: res.output || (isEn ? 'Failed to write configuration (root/sudo required).' : '写入失败（请确认当前用户具备 root 或免密 sudo 权限）。'),
        });
      }
    } catch (err) {
      setMessage({
        kind: 'err',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-[125] flex items-end justify-center bg-black/60 p-0 backdrop-blur-sm sm:items-center sm:p-4"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="jelly-modal-enter max-h-[88dvh] w-full overflow-y-auto rounded-t-2xl border-t border-white/15 bg-[#111827] pb-[env(safe-area-inset-bottom)] text-xs text-slate-200 shadow-2xl sm:max-w-md sm:rounded-2xl sm:border sm:pb-0"
      >
        <div className="flex items-center justify-between border-b border-white/10 px-4 py-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-white">
            {mode === 'mirrors' ? (
              <Server className="h-4 w-4 text-sky-400" />
            ) : (
              <Globe className="h-4 w-4 text-emerald-400" />
            )}
            <span>
              {mode === 'mirrors'
                ? isEn
                  ? 'Registry Mirrors (daemon.json)'
                  : '加速源设置 (daemon.json)'
                : isEn
                  ? 'Docker Daemon Proxy'
                  : 'Docker 代理设置'}
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3 p-4">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-8 text-slate-400">
              <Loader2 className="h-4 w-4 animate-spin text-sky-400" />
              <span>{isEn ? 'Reading server config...' : '正在读取主机配置...'}</span>
            </div>
          ) : mode === 'mirrors' ? (
            <>
              <p className="text-[11px] text-slate-400">
                {isEn
                  ? 'Edits registry-mirrors in /etc/docker/daemon.json (original file is automatically backed up).'
                  : '配置目标主机 /etc/docker/daemon.json 中的 registry-mirrors（写入前自动备份原文件）。'}
              </p>
              <div className="space-y-1.5">
                {mirrors.map((m, idx) => (
                  <div
                    key={`${m}-${idx}`}
                    className="flex items-center justify-between gap-2 rounded-lg border border-white/10 bg-black/20 px-2.5 py-1.5 font-mono text-[11px]"
                  >
                    <span className="truncate text-slate-200">{m}</span>
                    <button
                      type="button"
                      onClick={() => setMirrors(mirrors.filter((_, i) => i !== idx))}
                      className="text-slate-400 hover:text-rose-400"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
                {mirrors.length === 0 && (
                  <div className="rounded-lg border border-dashed border-white/10 py-3 text-center text-[11px] text-slate-500">
                    {isEn ? 'No registry mirrors configured' : '尚未配置镜像加速源'}
                  </div>
                )}
              </div>
              <div className="flex gap-1.5">
                <input
                  value={newMirror}
                  onChange={(e) => setNewMirror(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && newMirror.trim()) {
                      e.preventDefault();
                      setMirrors((prev) =>
                        prev.includes(newMirror.trim()) ? prev : [...prev, newMirror.trim()]
                      );
                      setNewMirror('');
                    }
                  }}
                  placeholder="https://mirror.example.com"
                  className="min-w-0 flex-1 rounded-lg border border-white/10 bg-black/25 px-2.5 py-1.5 font-mono text-xs outline-none focus:border-sky-500"
                />
                <button
                  type="button"
                  onClick={() => {
                    if (!newMirror.trim()) return;
                    setMirrors((prev) =>
                      prev.includes(newMirror.trim()) ? prev : [...prev, newMirror.trim()]
                    );
                    setNewMirror('');
                  }}
                  className="inline-flex items-center gap-1 rounded-lg bg-white/10 px-3 py-1.5 text-xs text-slate-100 hover:bg-white/15"
                >
                  <Plus className="h-3.5 w-3.5" /> {isEn ? 'Add' : '添加'}
                </button>
              </div>
              <div className="flex flex-wrap gap-1.5 pt-1">
                {PRESET_MIRRORS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() =>
                      setMirrors((prev) => (prev.includes(preset) ? prev : [...prev, preset]))
                    }
                    className="rounded-md border border-white/10 bg-white/[0.04] px-2 py-0.5 font-mono text-[10px] text-slate-400 hover:border-sky-500/40 hover:text-sky-300"
                  >
                    + {preset.replace('https://', '')}
                  </button>
                ))}
              </div>
              <label className="flex cursor-pointer items-center gap-2 pt-1 text-slate-300">
                <input
                  type="checkbox"
                  checked={restartAfterSave}
                  onChange={(e) => setRestartAfterSave(e.target.checked)}
                  className="h-3.5 w-3.5 accent-emerald-500"
                />
                <span>{isEn ? 'Restart Docker daemon after saving' : '保存后自动重启 Docker 服务生效'}</span>
              </label>
            </>
          ) : (
            <>
              <p className="text-[11px] text-slate-400">
                {isEn
                  ? 'Configures /etc/systemd/system/docker.service.d/http-proxy.conf and reloads Docker.'
                  : '配置 /etc/systemd/system/docker.service.d/http-proxy.conf 并重载重启 Docker 生效。'}
              </p>
              <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-slate-200">
                <input
                  type="checkbox"
                  checked={proxy.enabled}
                  onChange={(e) => setProxy({ ...proxy, enabled: e.target.checked })}
                  className="h-3.5 w-3.5 accent-emerald-500"
                />
                <span>{isEn ? 'Enable HTTP/HTTPS Proxy for Docker' : '启用 Docker 代理'}</span>
              </label>
              <div>
                <label className="mb-1 block text-[11px] text-slate-400">HTTP_PROXY</label>
                <input
                  disabled={!proxy.enabled}
                  value={proxy.httpProxy}
                  onChange={(e) => setProxy({ ...proxy, httpProxy: e.target.value })}
                  placeholder="http://127.0.0.1:7890"
                  className="w-full rounded-lg border border-white/10 bg-black/25 px-2.5 py-1.5 font-mono text-xs outline-none focus:border-sky-500 disabled:opacity-45"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-slate-400">HTTPS_PROXY</label>
                <input
                  disabled={!proxy.enabled}
                  value={proxy.httpsProxy}
                  onChange={(e) => setProxy({ ...proxy, httpsProxy: e.target.value })}
                  placeholder="http://127.0.0.1:7890"
                  className="w-full rounded-lg border border-white/10 bg-black/25 px-2.5 py-1.5 font-mono text-xs outline-none focus:border-sky-500 disabled:opacity-45"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-slate-400">NO_PROXY</label>
                <input
                  disabled={!proxy.enabled}
                  value={proxy.noProxy}
                  onChange={(e) => setProxy({ ...proxy, noProxy: e.target.value })}
                  placeholder="localhost,127.0.0.1,.local"
                  className="w-full rounded-lg border border-white/10 bg-black/25 px-2.5 py-1.5 font-mono text-xs outline-none focus:border-sky-500 disabled:opacity-45"
                />
              </div>
            </>
          )}

          {message && (
            <div
              className={`rounded-lg border px-3 py-2 text-[11px] break-all ${
                message.kind === 'ok'
                  ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-300'
                  : 'border-rose-500/35 bg-rose-500/12 text-rose-300'
              }`}
            >
              {message.text}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-white/10 bg-[#0e1420] px-4 py-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-white/10 px-3.5 py-1.5 text-xs text-slate-300 hover:bg-white/5"
          >
            {isEn ? 'Close' : '关闭'}
          </button>
          <button
            type="button"
            disabled={loading || saving}
            onClick={() => void handleSave()}
            className="jelly-press inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-4 py-1.5 text-xs font-medium text-white hover:bg-emerald-400 disabled:opacity-50"
          >
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
            <span>{isEn ? 'Save & Apply' : '保存并应用'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
