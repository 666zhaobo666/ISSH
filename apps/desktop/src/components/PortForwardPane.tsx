import { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeftRight,
  Play,
  Plus,
  Server,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import type { HostConfig } from '@issh/core';
import { CustomSelect } from './CustomSelect';
import { useI18n } from '../i18n';
import { PROFILE_LOCAL_CHANGED_EVENT } from '../cloud/syncEngine';
import { isTauriRuntime } from '../transport/runtime';
import {
  startSshLocalForward,
  startSshReverseForward,
  startSshSocks5Proxy,
  stopSshLocalForward,
  stopSshReverseForward,
  stopSshSocks5Proxy,
} from '../transport/localShell';

export interface SavedPortForwardRule {
  id: string;
  name: string;
  hostId: string;
  direction: 'local' | 'remote' | 'socks5';
  bindPort: number;
  targetHost: string;
  targetPort: number;
  updatedAt?: number;
}

export const PORT_FORWARDS_STORAGE_KEY = 'issh.port_forwards.v1';
export const PORT_FORWARDS_UPDATED_EVENT = 'issh-port-forwards-updated';

function loadRules(): SavedPortForwardRule[] {
  try {
    const raw = localStorage.getItem(PORT_FORWARDS_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as SavedPortForwardRule[]) : [];
  } catch {
    return [];
  }
}

interface PortForwardPaneProps {
  hosts: HostConfig[];
  /** Map of hostId -> active connected SSH sessionId */
  connectedSessionByHostId: Record<string, string>;
  onConnectHost: (host: HostConfig) => void;
}

export function PortForwardPane({
  hosts,
  connectedSessionByHostId,
  onConnectHost,
}: PortForwardPaneProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [rules, setRules] = useState<SavedPortForwardRule[]>(loadRules);
  const [runningIds, setRunningIds] = useState<Record<string, boolean>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [modalOpen, setModalOpen] = useState(false);
  const [name, setName] = useState('');
  const [hostId, setHostId] = useState('');
  const [direction, setDirection] = useState<'local' | 'remote' | 'socks5'>('local');
  const [bindPort, setBindPort] = useState('8080');
  const [targetHost, setTargetHost] = useState('127.0.0.1');
  const [targetPort, setTargetPort] = useState('80');

  const sshHosts = useMemo(
    () => hosts.filter((h) => (h.protocol ?? 'ssh') === 'ssh'),
    [hosts]
  );

  const hostMap = useMemo(() => {
    const m = new Map<string, HostConfig>();
    for (const h of hosts) m.set(h.id, h);
    return m;
  }, [hosts]);

  useEffect(() => {
    const reload = () => setRules(loadRules());
    window.addEventListener(PORT_FORWARDS_UPDATED_EVENT, reload);
    return () => window.removeEventListener(PORT_FORWARDS_UPDATED_EVENT, reload);
  }, []);

  const persist = (next: SavedPortForwardRule[]) => {
    setRules(next);
    try {
      localStorage.setItem(PORT_FORWARDS_STORAGE_KEY, JSON.stringify(next));
      window.dispatchEvent(new CustomEvent(PROFILE_LOCAL_CHANGED_EVENT));
    } catch {
      // ignore
    }
  };

  const openModal = () => {
    setName('');
    setHostId(sshHosts[0]?.id ?? '');
    setDirection('local');
    setBindPort('8080');
    setTargetHost('127.0.0.1');
    setTargetPort('80');
    setErrorMsg(null);
    setModalOpen(true);
  };

  const handleAddRule = () => {
    const bp = Number(bindPort);
    const tp = direction === 'socks5' ? 0 : Number(targetPort);
    if (
      !hostId ||
      !Number.isInteger(bp) ||
      bp < 1 ||
      bp > 65535 ||
      (direction !== 'socks5' && (!Number.isInteger(tp) || tp < 1 || tp > 65535))
    ) {
      setErrorMsg(
        isEn
          ? 'Please select a host and enter valid port numbers (1-65535).'
          : '请选择主机并填写有效端口号（1-65535）。'
      );
      return;
    }
    const rule: SavedPortForwardRule = {
      id: `pf-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name:
        name.trim() ||
        (direction === 'socks5'
          ? `SOCKS5 :${bp}`
          : `${direction === 'local' ? 'Local' : 'Remote'} :${bp} → ${targetHost.trim() || '127.0.0.1'}:${tp}`),
      hostId,
      direction,
      bindPort: bp,
      targetHost: direction === 'socks5' ? '' : targetHost.trim() || '127.0.0.1',
      targetPort: tp,
      updatedAt: Date.now(),
    };
    persist([rule, ...rules]);
    setModalOpen(false);
  };

  const handleToggleRule = async (rule: SavedPortForwardRule) => {
    setErrorMsg(null);
    if (!isTauriRuntime()) {
      setErrorMsg(
        isEn
          ? 'SSH port forwarding tunnels require the native desktop or Android app.'
          : '真实 SSH 端口转发隧道需要在桌面客户端或安卓原生 App 中使用。'
      );
      return;
    }
    const sessionId = connectedSessionByHostId[rule.hostId];
    if (!sessionId) {
      setErrorMsg(
        isEn
          ? 'Please connect to the host first before starting this tunnel.'
          : '请先连接该主机，再启动端口转发隧道。'
      );
      return;
    }

    const isRunning = !!runningIds[rule.id];
    setBusyId(rule.id);
    try {
      if (isRunning) {
        if (rule.direction === 'local') {
          await stopSshLocalForward(sessionId, rule.bindPort);
        } else if (rule.direction === 'socks5') {
          await stopSshSocks5Proxy(sessionId, rule.bindPort);
        } else {
          await stopSshReverseForward(sessionId, rule.bindPort);
        }
        setRunningIds((prev) => ({ ...prev, [rule.id]: false }));
      } else {
        if (rule.direction === 'local') {
          await startSshLocalForward(sessionId, rule.bindPort, rule.targetHost, rule.targetPort);
        } else if (rule.direction === 'socks5') {
          await startSshSocks5Proxy(sessionId, rule.bindPort);
        } else {
          await startSshReverseForward(sessionId, rule.bindPort, rule.targetHost, rule.targetPort);
        }
        setRunningIds((prev) => ({ ...prev, [rule.id]: true }));
      }
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteRule = async (rule: SavedPortForwardRule) => {
    if (runningIds[rule.id] && isTauriRuntime()) {
      const sessionId = connectedSessionByHostId[rule.hostId];
      if (sessionId) {
        await (rule.direction === 'local'
          ? stopSshLocalForward(sessionId, rule.bindPort)
          : rule.direction === 'socks5'
            ? stopSshSocks5Proxy(sessionId, rule.bindPort)
            : stopSshReverseForward(sessionId, rule.bindPort)
        ).catch(() => {});
      }
    }
    setRunningIds((prev) => {
      const next = { ...prev };
      delete next[rule.id];
      return next;
    });
    persist(rules.filter((r) => r.id !== rule.id));
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--issh-workspace)] p-4 sm:p-6 text-xs text-[var(--issh-text)]">
      {/* Header */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-400">
            <ArrowLeftRight className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <h1 className="text-base font-semibold text-[var(--issh-text)]">
              {isEn ? 'Port Forwarding' : '端口转发'}
            </h1>
            <p className="text-[11.5px] text-[var(--issh-muted)]">
              {isEn
                ? 'Create local (-L), remote (-R), or SOCKS5 dynamic (-D) SSH tunnels. Listeners only start when manually activated.'
                : '通过 SSH 建立本地 (-L)、远程 (-R) 或 SOCKS5 动态代理 (-D) 隧道。只有手动启动后才会监听。'}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={openModal}
          className="jelly-press flex shrink-0 items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-1.5 font-medium text-white shadow-sm transition hover:bg-emerald-400"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>{isEn ? 'New Forward' : '新建转发'}</span>
        </button>
      </div>

      {errorMsg && (
        <div className="mb-3 flex items-center justify-between rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-rose-400">
          <span>{errorMsg}</span>
          <button type="button" onClick={() => setErrorMsg(null)} className="ml-2 text-rose-400 hover:opacity-80">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* List */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {rules.length === 0 ? (
          <div className="flex h-full min-h-[240px] flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-[var(--issh-line)] bg-[var(--issh-surface)] p-6 text-center">
            <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-[var(--issh-surface-soft)] text-[var(--issh-muted)]">
              <ArrowLeftRight className="h-5 w-5" />
            </div>
            <div>
              <div className="text-sm font-semibold text-[var(--issh-text)]">
                {isEn ? 'No Port Forwards Yet' : '尚未添加端口转发'}
              </div>
              <p className="mt-1 text-xs text-[var(--issh-muted)]">
                {isEn
                  ? 'Add local (-L) or remote (-R) forwarding rules through your saved SSH hosts.'
                  : '通过已保存的 SSH 主机添加本地转发 (-L) 或远程转发 (-R) 规则。'}
              </p>
            </div>
            <button
              type="button"
              onClick={openModal}
              className="jelly-press mt-1 flex items-center gap-1.5 rounded-lg border border-[var(--issh-line)] bg-[var(--issh-surface-soft)] px-3.5 py-1.5 font-medium text-[var(--issh-text)] hover:bg-[var(--issh-surface-hot)]"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{isEn ? 'New Forward' : '新建转发'}</span>
            </button>
          </div>
        ) : (
          <div className="grid auto-rows-max content-start grid-cols-1 gap-3 lg:grid-cols-2">
            {rules.map((rule) => {
              const host = hostMap.get(rule.hostId);
              const sessionId = connectedSessionByHostId[rule.hostId];
              const isRunning = !!runningIds[rule.id] && !!sessionId;
              const isBusy = busyId === rule.id;

              return (
                <div
                  key={rule.id}
                  className="flex flex-col justify-between gap-3 rounded-xl border border-[var(--issh-line)] bg-[var(--issh-surface)] p-3.5 shadow-sm transition hover:border-emerald-500/45"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span
                          className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                            rule.direction === 'local'
                              ? 'bg-sky-500/15 text-sky-400'
                              : rule.direction === 'socks5'
                                ? 'bg-amber-500/15 text-amber-400'
                                : 'bg-violet-500/15 text-violet-400'
                          }`}
                        >
                          {rule.direction === 'local'
                            ? '-L 本地'
                            : rule.direction === 'socks5'
                              ? '-D SOCKS5'
                              : '-R 远程'}
                        </span>
                        <span className="truncate font-semibold text-[var(--issh-text)]">{rule.name}</span>
                      </div>
                      <div className="mt-1.5 truncate font-mono text-[11px] text-[var(--issh-muted)]">
                        {rule.direction === 'socks5'
                          ? `socks5://127.0.0.1:${rule.bindPort}`
                          : `127.0.0.1:${rule.bindPort} → ${rule.targetHost}:${rule.targetPort}`}
                      </div>
                      <div className="mt-1 flex items-center gap-1.5 text-[11px] text-[var(--issh-muted)]">
                        <Server className="h-3 w-3 shrink-0 text-[var(--issh-faint)]" />
                        <span className="truncate">
                          {host ? `${host.name} (${host.host})` : isEn ? 'Deleted Host' : '主机已删除'}
                        </span>
                        <span
                          className={`ml-1 inline-block h-1.5 w-1.5 shrink-0 rounded-full ${
                            sessionId ? 'bg-emerald-400' : 'bg-slate-500/50'
                          }`}
                        />
                      </div>
                    </div>

                    <span
                      className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                        isRunning
                          ? 'bg-emerald-500/15 text-emerald-400'
                          : 'bg-[var(--issh-surface-soft)] text-[var(--issh-muted)]'
                      }`}
                    >
                      {isRunning ? (isEn ? 'Running' : '运行中') : isEn ? 'Stopped' : '已停止'}
                    </span>
                  </div>

                  <div className="flex items-center justify-end gap-2 border-t border-[var(--issh-line-subtle)] pt-2.5">
                    <button
                      type="button"
                      onClick={() => void handleDeleteRule(rule)}
                      className="jelly-press flex items-center gap-1 rounded-md border border-[var(--issh-line)] bg-[var(--issh-surface-soft)] px-2.5 py-1.5 text-[11px] font-medium text-rose-400 hover:bg-rose-500/15"
                    >
                      <Trash2 className="h-3 w-3" />
                      <span>{isEn ? 'Delete' : '删除'}</span>
                    </button>

                    {!sessionId && host ? (
                      <button
                        type="button"
                        onClick={() => onConnectHost(host)}
                        className="jelly-press flex items-center gap-1 rounded-md border border-sky-500/35 bg-sky-500/15 px-3 py-1.5 text-[11px] font-medium text-sky-400 hover:bg-sky-500/25"
                      >
                        <Play className="h-3 w-3" />
                        <span>{isEn ? 'Connect Host' : '先连接主机'}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={isBusy || !sessionId}
                        onClick={() => void handleToggleRule(rule)}
                        className={`jelly-press flex items-center gap-1 rounded-md px-3 py-1.5 text-[11px] font-medium transition disabled:opacity-40 ${
                          isRunning
                            ? 'bg-rose-500 text-white hover:bg-rose-400'
                            : 'bg-emerald-500 text-white hover:bg-emerald-400'
                        }`}
                      >
                        {isRunning ? (
                          <>
                            <Square className="h-3 w-3" />
                            <span>{isEn ? 'Stop' : '停止'}</span>
                          </>
                        ) : (
                          <>
                            <Play className="h-3 w-3" />
                            <span>{isEn ? 'Start' : '启动'}</span>
                          </>
                        )}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Footer count */}
      <div className="mt-3 border-t border-[var(--issh-line)] pt-2 text-[11px] text-[var(--issh-muted)]">
        {isEn ? `${rules.length} forwarding rule(s)` : `${rules.length} 个转发规则`}
      </div>

      {/* Add Forward Modal */}
      {modalOpen && (
        <div
          onClick={() => setModalOpen(false)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-sm"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="jelly-modal-enter max-h-[90vh] w-full max-w-md overflow-y-auto rounded-2xl border border-[var(--issh-line)] bg-[var(--issh-surface)] p-5 text-[var(--issh-text)] shadow-2xl"
          >
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-[var(--issh-text)]">
                {isEn ? 'New Port Forward' : '新建端口转发'}
              </h2>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="rounded-md p-1 text-[var(--issh-muted)] hover:bg-[var(--issh-surface-soft)] hover:text-[var(--issh-text)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-3.5">
              <div>
                <label className="mb-1 block text-xs font-medium text-[var(--issh-text)]">
                  {isEn ? 'Rule Name (optional)' : '规则名称（可选）'}
                </label>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={isEn ? 'e.g. MySQL Tunnel' : '如：访问内网 MySQL'}
                  className="w-full rounded-lg border border-[var(--issh-line)] bg-[var(--issh-surface-soft)] px-3 py-2 text-xs text-[var(--issh-text)] outline-none placeholder:text-[var(--issh-faint)] focus:border-emerald-500"
                />
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-xs font-medium text-[var(--issh-text)]">
                    {isEn ? 'SSH Host' : 'SSH 主机'}
                  </label>
                  <CustomSelect
                    value={hostId}
                    onChange={setHostId}
                    options={sshHosts.map((h) => ({
                      value: h.id,
                      label: `${h.name} (${h.host})`,
                    }))}
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-medium text-[var(--issh-text)]">
                    {isEn ? 'Direction' : '转发类型'}
                  </label>
                  <CustomSelect
                    value={direction}
                    onChange={(v) => {
                      const next = v as 'local' | 'remote' | 'socks5';
                      setDirection(next);
                      if (next === 'socks5' && bindPort === '8080') {
                        setBindPort('1080');
                      }
                    }}
                    options={[
                      { value: 'local', label: isEn ? 'Local (-L)' : '本地转发 (-L)' },
                      { value: 'remote', label: isEn ? 'Remote (-R)' : '远程转发 (-R)' },
                      { value: 'socks5', label: isEn ? 'SOCKS5 Proxy (-D)' : 'SOCKS5 动态代理 (-D)' },
                    ]}
                  />
                </div>
              </div>

              <div className={`grid grid-cols-1 gap-2.5 ${direction === 'socks5' ? '' : 'sm:grid-cols-3'}`}>
                <div>
                  <label className="mb-1 block text-xs font-medium text-[var(--issh-text)]">
                    {direction === 'socks5'
                      ? isEn
                        ? 'Local SOCKS5 Listen Port (127.0.0.1)'
                        : '本地 SOCKS5 监听端口 (127.0.0.1)'
                      : isEn
                        ? 'Listen Port'
                        : '监听端口'}
                  </label>
                  <input
                    value={bindPort}
                    onChange={(e) => setBindPort(e.target.value)}
                    placeholder={direction === 'socks5' ? '1080' : '8080'}
                    className="w-full rounded-lg border border-[var(--issh-line)] bg-[var(--issh-surface-soft)] px-2.5 py-2 font-mono text-xs text-[var(--issh-text)] outline-none placeholder:text-[var(--issh-faint)] focus:border-emerald-500"
                  />
                </div>
                {direction !== 'socks5' && (
                  <>
                    <div>
                      <label className="mb-1 block text-xs font-medium text-[var(--issh-text)]">
                        {isEn ? 'Target Host' : '目标地址'}
                      </label>
                      <input
                        value={targetHost}
                        onChange={(e) => setTargetHost(e.target.value)}
                        placeholder="127.0.0.1"
                        className="w-full rounded-lg border border-[var(--issh-line)] bg-[var(--issh-surface-soft)] px-2.5 py-2 font-mono text-xs text-[var(--issh-text)] outline-none placeholder:text-[var(--issh-faint)] focus:border-emerald-500"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-xs font-medium text-[var(--issh-text)]">
                        {isEn ? 'Target Port' : '目标端口'}
                      </label>
                      <input
                        value={targetPort}
                        onChange={(e) => setTargetPort(e.target.value)}
                        placeholder="80"
                        className="w-full rounded-lg border border-[var(--issh-line)] bg-[var(--issh-surface-soft)] px-2.5 py-2 font-mono text-xs text-[var(--issh-text)] outline-none placeholder:text-[var(--issh-faint)] focus:border-emerald-500"
                      />
                    </div>
                  </>
                )}
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="rounded-lg border border-[var(--issh-line)] bg-[var(--issh-surface-soft)] px-3.5 py-1.5 font-medium text-[var(--issh-text)] hover:bg-[var(--issh-surface-hot)]"
                >
                  {isEn ? 'Cancel' : '取消'}
                </button>
                <button
                  type="button"
                  onClick={handleAddRule}
                  className="jelly-press rounded-lg bg-emerald-500 px-4 py-1.5 font-medium text-white hover:bg-emerald-400"
                >
                  {isEn ? 'Save' : '保存'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
