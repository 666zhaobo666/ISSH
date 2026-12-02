import { useMemo, useState } from 'react';
import { ArrowDown, ArrowRight, Globe, Play, Plus, Server, Trash2, X } from 'lucide-react';
import type { HostConfig } from '@issh/core';
import { CustomSelect } from './CustomSelect';
import { useI18n } from '../i18n';

interface JumpRoutesPaneProps {
  hosts: HostConfig[];
  onSetJumpHost: (targetHostId: string, jumpHostId: string | undefined) => void;
  onConnectHost: (host: HostConfig) => void;
  onNewHost: () => void;
}

export function JumpRoutesPane({
  hosts,
  onSetJumpHost,
  onConnectHost,
  onNewHost,
}: JumpRoutesPaneProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [modalOpen, setModalOpen] = useState(false);
  const [targetId, setTargetId] = useState('');
  const [jumpId, setJumpId] = useState('');

  const sshHosts = useMemo(
    () => hosts.filter((h) => (h.protocol ?? 'ssh') === 'ssh'),
    [hosts]
  );

  const hostMap = useMemo(() => {
    const m = new Map<string, HostConfig>();
    for (const h of hosts) m.set(h.id, h);
    return m;
  }, [hosts]);

  const routes = useMemo(
    () =>
      sshHosts
        .filter((h) => h.jumpHostId && hostMap.has(h.jumpHostId))
        .map((target) => ({
          target,
          jump: hostMap.get(target.jumpHostId!)!,
        })),
    [sshHosts, hostMap]
  );

  const openAddModal = () => {
    const firstTarget = sshHosts.find((h) => !h.jumpHostId) ?? sshHosts[0];
    setTargetId(firstTarget?.id ?? '');
    const firstJump = sshHosts.find((h) => h.id !== firstTarget?.id);
    setJumpId(firstJump?.id ?? '');
    setModalOpen(true);
  };

  const handleSaveRoute = () => {
    if (!targetId || !jumpId || targetId === jumpId) return;
    onSetJumpHost(targetId, jumpId);
    setModalOpen(false);
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--issh-workspace)] p-4 sm:p-6 text-xs text-[var(--issh-text)]">
      {/* Header */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-400">
            <Globe className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <h1 className="text-base font-semibold text-[var(--issh-text)]">
              {isEn ? 'Jump Routes' : '跳板路由'}
            </h1>
            <p className="text-[11.5px] text-[var(--issh-muted)]">
              {isEn
                ? 'Chain saved SSH hosts; each hop verifies host keys and authenticates independently.'
                : '串联已保存的主机；每一跳都会独立校验主机密钥并认证。'}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={openAddModal}
          className="jelly-press flex shrink-0 items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-1.5 font-medium text-white shadow-sm transition hover:bg-emerald-400"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>{isEn ? 'Add Route' : '添加路由'}</span>
        </button>
      </div>

      {/* Content */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {routes.length === 0 ? (
          <div className="flex h-full min-h-[240px] flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-[var(--issh-line)] bg-[var(--issh-surface)] p-6 text-center">
            <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-[var(--issh-surface-soft)] text-[var(--issh-muted)]">
              <Globe className="h-5 w-5" />
            </div>
            <div>
              <div className="text-sm font-semibold text-[var(--issh-text)]">
                {isEn ? 'No Jump Routes Yet' : '尚未配置跳板路由'}
              </div>
              <p className="mt-1 text-xs text-[var(--issh-muted)]">
                {isEn
                  ? 'Select a bastion host to tunnel connections into private network servers.'
                  : '选择一台跳板机，通过 ProxyJump 隧道安全直连内网目标主机。'}
              </p>
            </div>
            <button
              type="button"
              onClick={openAddModal}
              className="jelly-press mt-1 flex items-center gap-1.5 rounded-lg border border-[var(--issh-line)] bg-[var(--issh-surface-soft)] px-3.5 py-1.5 font-medium text-[var(--issh-text)] hover:bg-[var(--issh-surface-hot)]"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{isEn ? 'Add Route' : '添加路由'}</span>
            </button>
          </div>
        ) : (
          <div className="grid auto-rows-max content-start grid-cols-1 gap-3 lg:grid-cols-2">
            {routes.map(({ target, jump }) => (
              <div
                key={target.id}
                className="flex flex-col justify-between gap-3 rounded-xl border border-[var(--issh-line)] bg-[var(--issh-surface)] p-3.5 shadow-sm transition hover:border-emerald-500/45"
              >
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                  {/* Jump Host Pill */}
                  <div className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-sky-500/30 bg-sky-500/10 px-2.5 py-2">
                    <Server className="h-3.5 w-3.5 shrink-0 text-sky-400" />
                    <div className="min-w-0">
                      <div className="truncate font-semibold text-sky-300">{jump.name}</div>
                      <div className="truncate font-mono text-[10.5px] text-[var(--issh-muted)]">
                        {jump.username}@{jump.host}:{jump.port}
                      </div>
                    </div>
                  </div>

                  <div className="flex justify-center text-[var(--issh-muted)]">
                    <ArrowDown className="h-3.5 w-3.5 sm:hidden" />
                    <ArrowRight className="hidden h-4 w-4 shrink-0 sm:block" />
                  </div>

                  {/* Target Host Pill */}
                  <div className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2">
                    <Server className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                    <div className="min-w-0">
                      <div className="truncate font-semibold text-emerald-300">{target.name}</div>
                      <div className="truncate font-mono text-[10.5px] text-[var(--issh-muted)]">
                        {target.username}@{target.host}:{target.port}
                      </div>
                    </div>
                  </div>
                </div>

                <div className="flex items-center justify-end gap-2 border-t border-[var(--issh-line-subtle)] pt-2.5">
                  <button
                    type="button"
                    onClick={() => onSetJumpHost(target.id, undefined)}
                    className="jelly-press flex items-center gap-1 rounded-md border border-[var(--issh-line)] bg-[var(--issh-surface-soft)] px-2.5 py-1.5 text-[11px] font-medium text-rose-400 hover:bg-rose-500/15"
                  >
                    <Trash2 className="h-3 w-3" />
                    <span>{isEn ? 'Remove' : '移除路由'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => onConnectHost(target)}
                    className="jelly-press flex items-center gap-1 rounded-md bg-emerald-500 px-3 py-1.5 text-[11px] font-medium text-white hover:bg-emerald-400"
                  >
                    <Play className="h-3 w-3" />
                    <span>{isEn ? 'Connect' : '连接'}</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Footer count */}
      <div className="mt-3 border-t border-[var(--issh-line)] pt-2 text-[11px] text-[var(--issh-muted)]">
        {isEn ? `${routes.length} jump route(s)` : `${routes.length} 条跳板路由`}
      </div>

      {/* Add Jump Route Modal */}
      {modalOpen && (
        <div
          onClick={() => setModalOpen(false)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-sm"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="jelly-modal-enter w-full max-w-md rounded-2xl border border-[var(--issh-line)] bg-[var(--issh-surface)] p-5 text-[var(--issh-text)] shadow-2xl"
          >
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-[var(--issh-text)]">
                {isEn ? 'New Jump Route' : '新建跳板路由'}
              </h2>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="rounded-md p-1 text-[var(--issh-muted)] hover:bg-[var(--issh-surface-soft)] hover:text-[var(--issh-text)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {sshHosts.length < 2 ? (
              <div className="space-y-3 py-2 text-center text-[var(--issh-muted)]">
                <p>
                  {isEn
                    ? 'At least 2 saved SSH hosts are required to create a jump route.'
                    : '至少需要保存 2 台 SSH 主机才能配置跳板路由。'}
                </p>
                <button
                  type="button"
                  onClick={() => {
                    setModalOpen(false);
                    onNewHost();
                  }}
                  className="jelly-press inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-1.5 font-medium text-white hover:bg-emerald-400"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>{isEn ? 'New Host' : '新建主机'}</span>
                </button>
              </div>
            ) : (
              <div className="space-y-4">
                <div>
                  <label className="mb-1.5 block text-xs font-medium text-[var(--issh-text)]">
                    {isEn ? 'Target Host' : '目标主机'}
                  </label>
                  <div className="flex items-center gap-2">
                    <div className="min-w-0 flex-1">
                      <CustomSelect
                        value={targetId}
                        onChange={(v) => {
                          setTargetId(v);
                          if (v === jumpId) {
                            const alt = sshHosts.find((h) => h.id !== v);
                            setJumpId(alt?.id ?? '');
                          }
                        }}
                        options={sshHosts.map((h) => ({
                          value: h.id,
                          label: `${h.name} (${h.host})`,
                        }))}
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setModalOpen(false);
                        onNewHost();
                      }}
                      className="shrink-0 rounded-lg border border-[var(--issh-line)] bg-[var(--issh-surface-soft)] px-2.5 py-2 text-xs font-medium text-[var(--issh-text)] hover:bg-[var(--issh-surface-hot)]"
                    >
                      {isEn ? 'New' : '新建'}
                    </button>
                  </div>
                </div>

                <div>
                  <label className="mb-1.5 block text-xs font-medium text-[var(--issh-text)]">
                    {isEn ? 'Jump Host (Bastion)' : '跳板主机'}
                  </label>
                  <div className="flex items-center gap-2">
                    <div className="min-w-0 flex-1">
                      <CustomSelect
                        value={jumpId}
                        onChange={setJumpId}
                        options={sshHosts
                          .filter((h) => h.id !== targetId)
                          .map((h) => ({
                            value: h.id,
                            label: `${h.name} (${h.host})`,
                          }))}
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setModalOpen(false);
                        onNewHost();
                      }}
                      className="shrink-0 rounded-lg border border-[var(--issh-line)] bg-[var(--issh-surface-soft)] px-2.5 py-2 text-xs font-medium text-[var(--issh-text)] hover:bg-[var(--issh-surface-hot)]"
                    >
                      {isEn ? 'New' : '新建'}
                    </button>
                  </div>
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
                    disabled={!targetId || !jumpId || targetId === jumpId}
                    onClick={handleSaveRoute}
                    className="jelly-press rounded-lg bg-emerald-500 px-4 py-1.5 font-medium text-white hover:bg-emerald-400 disabled:opacity-40"
                  >
                    {isEn ? 'Add Route' : '添加路由'}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
