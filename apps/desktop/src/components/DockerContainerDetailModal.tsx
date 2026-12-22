import { useEffect, useState } from 'react';
import {
  ArrowLeftRight,
  Braces,
  ChevronDown,
  ChevronRight,
  Cpu,
  HardDrive,
  Info,
  Loader2,
  Network,
  Play,
  Plus,
  Save,
  Settings,
  SlidersHorizontal,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import type { AppSshTransport } from '../transport';
import {
  buildSafeRebuildCommand,
  inspectContainer,
  type DockerContainerDetail,
  type DockerContainerInfo,
} from '../docker/dockerClient';
import { useI18n } from '../i18n';

interface DockerContainerDetailModalProps {
  open: boolean;
  container: DockerContainerInfo | null;
  sessionId: string;
  cmdPrefix: string;
  transport: AppSshTransport;
  availableNetworks?: string[];
  powerBusy?: boolean;
  onClose: () => void;
  onTogglePower: (c: DockerContainerInfo) => void;
  onRunCommand: (title: string, command: string) => void;
}

type DetailTab = 'overview' | 'monitor' | 'settings';
type SettingSection = 'basic' | 'ports' | 'mounts' | 'env' | 'capabilities';

export function DockerContainerDetailModal({
  open,
  container,
  sessionId,
  cmdPrefix,
  transport,
  availableNetworks = [],
  powerBusy = false,
  onClose,
  onTogglePower,
  onRunCommand,
}: DockerContainerDetailModalProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [tab, setTab] = useState<DetailTab>('settings');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [detail, setDetail] = useState<DockerContainerDetail | null>(null);
  const [draft, setDraft] = useState<DockerContainerDetail | null>(null);
  const [customNetworkSelected, setCustomNetworkSelected] = useState(false);
  const [openSections, setOpenSections] = useState<Record<SettingSection, boolean>>({
    basic: true,
    ports: false,
    mounts: false,
    env: false,
    capabilities: false,
  });

  const containerId = container?.id ?? null;

  useEffect(() => {
    if (!open || !containerId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    void inspectContainer(transport, sessionId, cmdPrefix, containerId)
      .then((d) => {
        if (cancelled) return;
        setDetail(d);
        setDraft(JSON.parse(JSON.stringify(d)) as DockerContainerDetail);
        setCustomNetworkSelected(false);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, containerId, sessionId, cmdPrefix, transport]);

  if (!open || !container) return null;

  const isRunning = container.state === 'running';
  const toggleSection = (key: SettingSection) =>
    setOpenSections((prev) => ({ ...prev, [key]: !prev[key] }));

  const handleSaveAndRebuild = () => {
    if (!detail || !draft) return;
    const cmd = buildSafeRebuildCommand(cmdPrefix, detail.name, draft);
    onClose();
    onRunCommand(
      isEn ? `Rebuild Container: ${draft.name}` : `应用设置并重建容器: ${draft.name}`,
      cmd
    );
  };

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-[125] flex items-end justify-center bg-black/60 p-0 backdrop-blur-sm sm:items-center sm:p-4"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="jelly-modal-enter flex max-h-[88dvh] w-full flex-col overflow-hidden rounded-t-2xl border-t border-white/15 bg-[#111827] pb-[env(safe-area-inset-bottom)] text-xs text-slate-200 shadow-2xl sm:max-h-[85vh] sm:max-w-2xl sm:rounded-2xl sm:border sm:pb-0"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-white/10 px-4 py-3 sm:px-5 sm:py-3.5">
          <span className="text-sm font-semibold text-white">
            {isEn ? 'Container Details' : '详情'}
          </span>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Container Banner Card */}
        <div className="shrink-0 px-4 pt-3.5 sm:px-5 sm:pt-4">
          <div className="flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-white/[0.03] px-3.5 py-3 sm:px-4">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span
                  className={`h-2.5 w-2.5 shrink-0 rounded-full ${
                    isRunning ? 'bg-emerald-400' : 'bg-slate-500'
                  }`}
                />
                <span className="break-all text-sm font-semibold text-white sm:truncate">
                  {container.name}
                </span>
              </div>
              <div className="mt-0.5 break-all text-[11px] text-slate-400 sm:truncate">
                {container.status || container.state} · {container.image}
              </div>
            </div>
            <button
              type="button"
              disabled={powerBusy}
              onClick={() => onTogglePower(container)}
              className={`jelly-press flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border transition disabled:opacity-50 ${
                isRunning
                  ? 'border-rose-500/35 bg-rose-500/15 text-rose-300 hover:bg-rose-500/25'
                  : 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25'
              }`}
              title={isRunning ? (isEn ? 'Stop' : '停止') : isEn ? 'Start' : '启动'}
            >
              {powerBusy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : isRunning ? (
                <Square className="h-3.5 w-3.5" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
            </button>
          </div>

          {/* Sub Tabs */}
          <div className="mt-3 flex items-center gap-5 border-b border-white/10">
            {(
              [
                { id: 'overview', zh: '信息概览', en: 'Overview', icon: Info },
                { id: 'monitor', zh: '信息监控', en: 'Monitor', icon: Cpu },
                { id: 'settings', zh: '设置', en: 'Settings', icon: Settings },
              ] as const
            ).map((item) => {
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setTab(item.id)}
                  className={`relative pb-2.5 text-xs font-medium transition ${
                    active ? 'text-sky-400' : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {isEn ? item.en : item.zh}
                  {active && (
                    <span className="absolute inset-x-0 bottom-0 h-0.5 rounded-full bg-sky-400" />
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-12 text-slate-400">
              <Loader2 className="h-4 w-4 animate-spin text-sky-400" />
              <span>{isEn ? 'Loading container inspect...' : '正在读取容器配置...'}</span>
            </div>
          ) : error ? (
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-rose-300">
              {error}
            </div>
          ) : !draft ? null : tab === 'overview' ? (
            <div className="space-y-2.5 text-xs">
              {[
                { k: isEn ? 'Container ID' : '容器 ID', v: draft.id.slice(0, 24) },
                { k: isEn ? 'Name' : '容器名称', v: draft.name },
                { k: isEn ? 'Image' : '镜像', v: draft.image },
                { k: isEn ? 'State' : '运行状态', v: `${container.state} (${container.status})` },
                { k: isEn ? 'Network' : '网络模式', v: draft.networkMode },
                { k: isEn ? 'Restart Policy' : '重启策略', v: draft.restartPolicy },
                { k: isEn ? 'Working Dir' : '工作目录', v: draft.workingDir || '-' },
                { k: isEn ? 'Command' : '启动命令', v: draft.cmd.join(' ') || '-' },
                { k: isEn ? 'Created' : '创建时间', v: draft.created || container.createdAt },
              ].map((row) => (
                <div
                  key={row.k}
                  className="flex items-start justify-between gap-4 rounded-lg border border-white/8 bg-white/[0.02] px-3 py-2"
                >
                  <span className="shrink-0 text-slate-400">{row.k}</span>
                  <span className="break-all text-right font-mono text-slate-200">{row.v}</span>
                </div>
              ))}
            </div>
          ) : tab === 'monitor' ? (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="rounded-xl border border-white/10 bg-white/[0.03] p-4">
                <div className="text-[11px] text-slate-400">CPU</div>
                <div className="mt-1 font-mono text-2xl font-bold text-sky-300">
                  {container.cpuPercent.toFixed(2)}%
                </div>
              </div>
              <div className="rounded-xl border border-white/10 bg-white/[0.03] p-4">
                <div className="text-[11px] text-slate-400">{isEn ? 'Memory' : '内存'}</div>
                <div className="mt-1 font-mono text-2xl font-bold text-emerald-300">
                  {container.memUsage || '--'}
                </div>
                <div className="mt-0.5 text-[11px] text-slate-500">
                  {container.memPercent.toFixed(1)}%
                </div>
              </div>
              <div className="rounded-xl border border-white/10 bg-white/[0.03] p-4">
                <div className="text-[11px] text-slate-400">{isEn ? 'Network I/O' : '网络流量'}</div>
                <div className="mt-1 font-mono text-sm font-semibold text-violet-300">
                  {container.netIo || '--'}
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-2.5">
              {/* Section 1: Basic */}
              <div className="overflow-hidden rounded-xl border border-white/10 bg-white/[0.03]">
                <button
                  type="button"
                  onClick={() => toggleSection('basic')}
                  className="flex w-full items-center gap-2 px-3.5 py-2.5 text-left font-medium text-slate-100 hover:bg-white/[0.04]"
                >
                  {openSections.basic ? (
                    <ChevronDown className="h-4 w-4 text-slate-400" />
                  ) : (
                    <ChevronRight className="h-4 w-4 text-slate-400" />
                  )}
                  <SlidersHorizontal className="h-3.5 w-3.5 text-sky-400" />
                  <span>{isEn ? 'Basic Settings' : '基本设置'}</span>
                </button>
                {openSections.basic && (
                  <div className="grid grid-cols-1 gap-3 border-t border-white/8 p-3.5 sm:grid-cols-2">
                    <div>
                      <label className="mb-1 block text-[11px] text-slate-400">
                        {isEn ? 'Container Name' : '容器名称'}
                      </label>
                      <input
                        value={draft.name}
                        onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                        className="w-full rounded-lg border border-white/10 bg-black/25 px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-sky-500"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-[11px] text-slate-400">
                        {isEn ? 'Image' : '镜像名称'}
                      </label>
                      <input
                        value={draft.image}
                        onChange={(e) => setDraft({ ...draft, image: e.target.value })}
                        className="w-full rounded-lg border border-white/10 bg-black/25 px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-sky-500"
                      />
                    </div>
                  </div>
                )}
              </div>

              {/* Section 2: Ports */}
              <div className="overflow-hidden rounded-xl border border-white/10 bg-white/[0.03]">
                <button
                  type="button"
                  onClick={() => toggleSection('ports')}
                  className="flex w-full items-center justify-between px-3.5 py-2.5 text-left font-medium text-slate-100 hover:bg-white/[0.04]"
                >
                  <span className="flex items-center gap-2">
                    {openSections.ports ? (
                      <ChevronDown className="h-4 w-4 text-slate-400" />
                    ) : (
                      <ChevronRight className="h-4 w-4 text-slate-400" />
                    )}
                    <ArrowLeftRight className="h-3.5 w-3.5 text-emerald-400" />
                    <span>{isEn ? 'Port Settings' : '端口设置'}</span>
                  </span>
                  <span className="text-[11px] text-slate-400">{draft.ports.length}</span>
                </button>
                {openSections.ports && (
                  <div className="space-y-2.5 border-t border-white/8 p-3 sm:p-3.5">
                    {draft.ports.map((p, idx) => (
                      <div
                        key={idx}
                        className="space-y-2 rounded-xl border border-white/10 bg-[#0b1019] p-2.5 sm:grid sm:grid-cols-12 sm:items-center sm:gap-1.5 sm:space-y-0 sm:rounded-none sm:border-0 sm:bg-transparent sm:p-0"
                      >
                        <div className="grid grid-cols-2 gap-2 sm:contents">
                          <div className="sm:col-span-4">
                            <label className="mb-1 block text-[10px] text-slate-500 sm:hidden">
                              {isEn ? 'Host Port' : '宿主机端口'}
                            </label>
                            <input
                              value={p.hostPort}
                              onChange={(e) => {
                                const next = [...draft.ports];
                                next[idx] = { ...p, hostPort: e.target.value };
                                setDraft({ ...draft, ports: next });
                              }}
                              placeholder={isEn ? 'Host port' : '本地端口'}
                              className="w-full rounded-lg border border-white/10 bg-black/25 px-2.5 py-1.5 font-mono text-xs outline-none focus:border-sky-500 sm:px-2"
                            />
                          </div>
                          <div className="sm:col-span-4">
                            <label className="mb-1 block text-[10px] text-slate-500 sm:hidden">
                              {isEn ? 'Container Port' : '容器端口'}
                            </label>
                            <input
                              value={p.containerPort}
                              onChange={(e) => {
                                const next = [...draft.ports];
                                next[idx] = { ...p, containerPort: e.target.value };
                                setDraft({ ...draft, ports: next });
                              }}
                              placeholder={isEn ? 'Container port' : '容器端口'}
                              className="w-full rounded-lg border border-white/10 bg-black/25 px-2.5 py-1.5 font-mono text-xs outline-none focus:border-sky-500 sm:px-2"
                            />
                          </div>
                        </div>
                        <div className="flex items-center justify-between gap-2 sm:contents">
                          <select
                            value={p.protocol}
                            onChange={(e) => {
                              const next = [...draft.ports];
                              next[idx] = { ...p, protocol: e.target.value as 'tcp' | 'udp' };
                              setDraft({ ...draft, ports: next });
                            }}
                            className="rounded-lg border border-white/10 bg-[#0d121c] px-2.5 py-1.5 font-mono text-xs outline-none sm:col-span-3 sm:px-2"
                          >
                            <option value="tcp">TCP</option>
                            <option value="udp">UDP</option>
                          </select>
                          <button
                            type="button"
                            onClick={() =>
                              setDraft({
                                ...draft,
                                ports: draft.ports.filter((_, i) => i !== idx),
                              })
                            }
                            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-slate-400 hover:bg-rose-500/10 hover:text-rose-400 sm:col-span-1 sm:justify-center sm:p-0"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            <span className="sm:hidden">{isEn ? 'Remove' : '删除'}</span>
                          </button>
                        </div>
                      </div>
                    ))}
                    <button
                      type="button"
                      onClick={() =>
                        setDraft({
                          ...draft,
                          ports: [
                            ...draft.ports,
                            { hostIp: '', hostPort: '', containerPort: '', protocol: 'tcp' },
                          ],
                        })
                      }
                      className="inline-flex items-center gap-1 rounded-lg border border-dashed border-white/20 px-2.5 py-1 text-[11px] text-sky-300 hover:bg-white/5"
                    >
                      <Plus className="h-3 w-3" /> {isEn ? 'Add Port' : '添加端口映射'}
                    </button>
                  </div>
                )}
              </div>

              {/* Section 3: Mounts */}
              <div className="overflow-hidden rounded-xl border border-white/10 bg-white/[0.03]">
                <button
                  type="button"
                  onClick={() => toggleSection('mounts')}
                  className="flex w-full items-center justify-between px-3.5 py-2.5 text-left font-medium text-slate-100 hover:bg-white/[0.04]"
                >
                  <span className="flex items-center gap-2">
                    {openSections.mounts ? (
                      <ChevronDown className="h-4 w-4 text-slate-400" />
                    ) : (
                      <ChevronRight className="h-4 w-4 text-slate-400" />
                    )}
                    <HardDrive className="h-3.5 w-3.5 text-amber-400" />
                    <span>{isEn ? 'Storage Volumes' : '存储位置'}</span>
                  </span>
                  <span className="text-[11px] text-slate-400">{draft.mounts.length}</span>
                </button>
                {openSections.mounts && (
                  <div className="space-y-2.5 border-t border-white/8 p-3 sm:p-3.5">
                    {draft.mounts.map((m, idx) => (
                      <div
                        key={idx}
                        className="space-y-2 rounded-xl border border-white/10 bg-[#0b1019] p-3 sm:grid sm:grid-cols-12 sm:items-center sm:gap-1.5 sm:space-y-0 sm:rounded-none sm:border-0 sm:bg-transparent sm:p-0"
                      >
                        <div className="sm:col-span-5">
                          <label className="mb-1 block text-[10px] text-slate-500 sm:hidden">
                            {isEn ? 'Host Path' : '宿主机路径'}
                          </label>
                          <input
                            value={m.source}
                            onChange={(e) => {
                              const next = [...draft.mounts];
                              next[idx] = { ...m, source: e.target.value };
                              setDraft({ ...draft, mounts: next });
                            }}
                            placeholder={isEn ? 'Host path' : '宿主机路径'}
                            className="w-full rounded-lg border border-white/10 bg-black/25 px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-sky-500 sm:px-2"
                          />
                        </div>
                        <div className="sm:col-span-5">
                          <label className="mb-1 block text-[10px] text-slate-500 sm:hidden">
                            {isEn ? 'Container Path' : '容器内路径'}
                          </label>
                          <input
                            value={m.destination}
                            onChange={(e) => {
                              const next = [...draft.mounts];
                              next[idx] = { ...m, destination: e.target.value };
                              setDraft({ ...draft, mounts: next });
                            }}
                            placeholder={isEn ? 'Container path' : '容器内路径'}
                            className="w-full rounded-lg border border-white/10 bg-black/25 px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-sky-500 sm:px-2"
                          />
                        </div>
                        <div className="flex items-center justify-between pt-0.5 sm:contents">
                          <label
                            className="flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-400 sm:col-span-1 sm:justify-center sm:gap-1 sm:text-[10px]"
                            title="Read-only"
                          >
                            <input
                              type="checkbox"
                              checked={m.readOnly}
                              onChange={(e) => {
                                const next = [...draft.mounts];
                                next[idx] = { ...m, readOnly: e.target.checked };
                                setDraft({ ...draft, mounts: next });
                              }}
                              className="accent-sky-500"
                            />
                            <span className="sm:hidden">{isEn ? 'Read-only (RO)' : '只读挂载 (RO)'}</span>
                            <span className="hidden sm:inline">RO</span>
                          </label>
                          <button
                            type="button"
                            onClick={() =>
                              setDraft({
                                ...draft,
                                mounts: draft.mounts.filter((_, i) => i !== idx),
                              })
                            }
                            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-slate-400 hover:bg-rose-500/10 hover:text-rose-400 sm:col-span-1 sm:justify-center sm:p-0"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            <span className="sm:hidden">{isEn ? 'Remove' : '删除'}</span>
                          </button>
                        </div>
                      </div>
                    ))}
                    <button
                      type="button"
                      onClick={() =>
                        setDraft({
                          ...draft,
                          mounts: [
                            ...draft.mounts,
                            { source: '', destination: '', readOnly: false },
                          ],
                        })
                      }
                      className="inline-flex items-center gap-1 rounded-lg border border-dashed border-white/20 px-2.5 py-1 text-[11px] text-sky-300 hover:bg-white/5"
                    >
                      <Plus className="h-3 w-3" /> {isEn ? 'Add Volume' : '添加挂载路径'}
                    </button>
                  </div>
                )}
              </div>

              {/* Section 4: Environment Variables */}
              <div className="overflow-hidden rounded-xl border border-white/10 bg-white/[0.03]">
                <button
                  type="button"
                  onClick={() => toggleSection('env')}
                  className="flex w-full items-center justify-between px-3.5 py-2.5 text-left font-medium text-slate-100 hover:bg-white/[0.04]"
                >
                  <span className="flex items-center gap-2">
                    {openSections.env ? (
                      <ChevronDown className="h-4 w-4 text-slate-400" />
                    ) : (
                      <ChevronRight className="h-4 w-4 text-slate-400" />
                    )}
                    <Braces className="h-3.5 w-3.5 text-violet-400" />
                    <span>{isEn ? 'Environment Variables' : '环境变量'}</span>
                  </span>
                  <span className="text-[11px] text-slate-400">{draft.env.length}</span>
                </button>
                {openSections.env && (
                  <div className="space-y-2.5 border-t border-white/8 p-3 sm:p-3.5">
                    {draft.env.map((ev, idx) => (
                      <div
                        key={idx}
                        className="space-y-2 rounded-xl border border-white/10 bg-[#0b1019] p-3 sm:grid sm:grid-cols-12 sm:items-center sm:gap-1.5 sm:space-y-0 sm:rounded-none sm:border-0 sm:bg-transparent sm:p-0"
                      >
                        <div className="sm:col-span-5">
                          <label className="mb-1 block text-[10px] text-slate-500 sm:hidden">
                            KEY
                          </label>
                          <input
                            value={ev.key}
                            onChange={(e) => {
                              const next = [...draft.env];
                              next[idx] = { ...ev, key: e.target.value };
                              setDraft({ ...draft, env: next });
                            }}
                            placeholder="KEY"
                            className="w-full rounded-lg border border-white/10 bg-black/25 px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-sky-500 sm:px-2"
                          />
                        </div>
                        <div className="sm:col-span-6">
                          <label className="mb-1 block text-[10px] text-slate-500 sm:hidden">
                            VALUE
                          </label>
                          <input
                            value={ev.value}
                            onChange={(e) => {
                              const next = [...draft.env];
                              next[idx] = { ...ev, value: e.target.value };
                              setDraft({ ...draft, env: next });
                            }}
                            placeholder="VALUE"
                            className="w-full rounded-lg border border-white/10 bg-black/25 px-2.5 py-1.5 font-mono text-xs text-slate-100 outline-none focus:border-sky-500 sm:px-2"
                          />
                        </div>
                        <div className="flex justify-end sm:contents">
                          <button
                            type="button"
                            onClick={() =>
                              setDraft({
                                ...draft,
                                env: draft.env.filter((_, i) => i !== idx),
                              })
                            }
                            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-slate-400 hover:bg-rose-500/10 hover:text-rose-400 sm:col-span-1 sm:justify-center sm:p-0"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            <span className="sm:hidden">{isEn ? 'Remove' : '删除'}</span>
                          </button>
                        </div>
                      </div>
                    ))}
                    <button
                      type="button"
                      onClick={() =>
                        setDraft({ ...draft, env: [...draft.env, { key: '', value: '' }] })
                      }
                      className="inline-flex items-center gap-1 rounded-lg border border-dashed border-white/20 px-2.5 py-1 text-[11px] text-sky-300 hover:bg-white/5"
                    >
                      <Plus className="h-3 w-3" /> {isEn ? 'Add Env Var' : '添加环境变量'}
                    </button>
                  </div>
                )}
              </div>

              {/* Section 5: Network / Restart / Capabilities */}
              <div className="overflow-hidden rounded-xl border border-white/10 bg-white/[0.03]">
                <button
                  type="button"
                  onClick={() => toggleSection('capabilities')}
                  className="flex w-full items-center gap-2 px-3.5 py-2.5 text-left font-medium text-slate-100 hover:bg-white/[0.04]"
                >
                  {openSections.capabilities ? (
                    <ChevronDown className="h-4 w-4 text-slate-400" />
                  ) : (
                    <ChevronRight className="h-4 w-4 text-slate-400" />
                  )}
                  <Network className="h-3.5 w-3.5 text-cyan-400" />
                  <span>{isEn ? 'Network & Runtime' : '网络与运行'}</span>
                </button>
                {openSections.capabilities && (() => {
                  const restartOptions: Array<{ value: string; label: string }> = [
                    { value: 'no', label: 'no' },
                    { value: 'always', label: 'always' },
                    { value: 'unless-stopped', label: 'unless-stopped' },
                    { value: 'on-failure', label: 'on-failure' },
                  ];
                  const builtinNetworks = ['bridge', 'host', 'none'];
                  const customHostNetworks = Array.from(
                    new Set(
                      availableNetworks
                        .map((n) => n.trim())
                        .filter((n) => n && !builtinNetworks.includes(n) && n !== 'default')
                    )
                  );
                  const networkOptions = [...builtinNetworks, ...customHostNetworks];
                  const normalizedMode =
                    !draft.networkMode || draft.networkMode === 'default'
                      ? 'bridge'
                      : draft.networkMode;
                  const isCustomMode =
                    customNetworkSelected || !networkOptions.includes(normalizedMode);

                  return (
                    <div className="space-y-4 border-t border-white/8 p-3.5">
                      <div>
                        <label className="mb-2 block text-[11px] text-slate-400">
                          {isEn ? 'Restart Policy' : '重启策略'}
                        </label>
                        <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={isEn ? 'Restart Policy' : '重启策略'}>
                          {restartOptions.map((opt) => {
                            const selected = (draft.restartPolicy || 'no') === opt.value;
                            return (
                              <button
                                key={opt.value}
                                type="button"
                                role="radio"
                                aria-checked={selected}
                                onClick={() => setDraft({ ...draft, restartPolicy: opt.value })}
                                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 font-mono text-xs transition ${
                                  selected
                                    ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-300'
                                    : 'border-white/10 bg-black/20 text-slate-300 hover:bg-white/[0.06]'
                                }`}
                              >
                                <span
                                  className={`flex h-3 w-3 shrink-0 items-center justify-center rounded-full border ${
                                    selected ? 'border-emerald-400' : 'border-slate-500'
                                  }`}
                                >
                                  {selected && (
                                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                                  )}
                                </span>
                                <span>{opt.label}</span>
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      <div>
                        <label className="mb-2 block text-[11px] text-slate-400">
                          {isEn ? 'Network Mode' : '网络模式'}
                        </label>
                        <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={isEn ? 'Network Mode' : '网络模式'}>
                          {networkOptions.map((net) => {
                            const selected = !isCustomMode && normalizedMode === net;
                            return (
                              <button
                                key={net}
                                type="button"
                                role="radio"
                                aria-checked={selected}
                                onClick={() => {
                                  setCustomNetworkSelected(false);
                                  setDraft({ ...draft, networkMode: net });
                                }}
                                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 font-mono text-xs transition ${
                                  selected
                                    ? 'border-sky-500/60 bg-sky-500/15 text-sky-300'
                                    : 'border-white/10 bg-black/20 text-slate-300 hover:bg-white/[0.06]'
                                }`}
                              >
                                <span
                                  className={`flex h-3 w-3 shrink-0 items-center justify-center rounded-full border ${
                                    selected ? 'border-sky-400' : 'border-slate-500'
                                  }`}
                                >
                                  {selected && (
                                    <span className="h-1.5 w-1.5 rounded-full bg-sky-400" />
                                  )}
                                </span>
                                <span>{net}</span>
                              </button>
                            );
                          })}
                          <button
                            type="button"
                            role="radio"
                            aria-checked={isCustomMode}
                            onClick={() => {
                              setCustomNetworkSelected(true);
                              if (networkOptions.includes(normalizedMode)) {
                                setDraft({ ...draft, networkMode: '' });
                              }
                            }}
                            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs transition ${
                              isCustomMode
                                ? 'border-sky-500/60 bg-sky-500/15 text-sky-300'
                                : 'border-white/10 bg-black/20 text-slate-300 hover:bg-white/[0.06]'
                            }`}
                          >
                            <span
                              className={`flex h-3 w-3 shrink-0 items-center justify-center rounded-full border ${
                                isCustomMode ? 'border-sky-400' : 'border-slate-500'
                              }`}
                            >
                              {isCustomMode && (
                                <span className="h-1.5 w-1.5 rounded-full bg-sky-400" />
                              )}
                            </span>
                            <span>{isEn ? 'Custom' : '自定义'}</span>
                          </button>
                        </div>
                        {isCustomMode && (
                          <input
                            value={draft.networkMode}
                            onChange={(e) => setDraft({ ...draft, networkMode: e.target.value })}
                            placeholder={isEn ? 'e.g. container:name or custom network' : '例如 container:容器名 或自定义网络名'}
                            className="mt-2 w-full rounded-lg border border-white/10 bg-black/25 px-2.5 py-1.5 font-mono text-xs outline-none focus:border-sky-500/60"
                          />
                        )}
                      </div>

                      <label className="flex cursor-pointer items-center gap-2 pt-0.5">
                        <input
                          type="checkbox"
                          checked={draft.privileged}
                          onChange={(e) => setDraft({ ...draft, privileged: e.target.checked })}
                          className="h-3.5 w-3.5 accent-emerald-500"
                        />
                        <span className="text-slate-200">
                          {isEn ? 'Privileged Mode (--privileged)' : '使用高权限执行容器 (--privileged)'}
                        </span>
                      </label>
                    </div>
                  );
                })()}
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-end border-t border-white/10 bg-[#0e1420] px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-5 sm:pb-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="shrink-0 whitespace-nowrap rounded-lg border border-white/10 px-4 py-1.5 text-xs text-slate-300 hover:bg-white/5"
            >
              {isEn ? 'Close' : '关闭'}
            </button>
            {tab === 'settings' && draft && (
              <button
                type="button"
                onClick={handleSaveAndRebuild}
                className="jelly-press inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg bg-sky-500 px-4 py-1.5 text-xs font-medium text-white hover:bg-sky-400"
              >
                <Save className="h-3.5 w-3.5 shrink-0" />
                <span>{isEn ? 'Save & Rebuild' : '保存并重建容器'}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
