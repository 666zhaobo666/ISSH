import { useEffect, useState } from 'react';
import { Check, Copy, Download, Monitor, ShieldCheck, Trash2 } from 'lucide-react';
import { JellySwitch, SettingCard, SettingRow } from './JellyControls';
import {
  getStreamHostInfo,
  getStreamSystemInfra,
  installStreamService,
  installStreamVdd,
  listenStreamHostStatus,
  readStreamHostPrefs,
  startStreamHost,
  stopStreamHost,
  uninstallStreamService,
  writeStreamHostPrefs,
  type StreamHostInfo,
  type StreamSystemInfraStatus,
} from '../transport/streamClient';
import {
  getAutostart,
  readCloseToTray,
  setAutostart,
  writeCloseToTray,
} from '../utils/shellPrefs';

/** Settings → 系统与串流: tray / autostart / SYSTEM service / Virtual Display / stream host. */
export function SettingsSystemPanel() {
  const [info, setInfo] = useState<StreamHostInfo | null>(null);
  const [infra, setInfra] = useState<StreamSystemInfraStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [serviceBusy, setServiceBusy] = useState(false);
  const [vddBusy, setVddBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [deviceName, setDeviceName] = useState(() => readStreamHostPrefs().name ?? '');
  const [accessCode, setAccessCode] = useState(() => readStreamHostPrefs().accessCode ?? '');
  const [closeToTray, setCloseToTray] = useState(() => readCloseToTray());
  const [autostart, setAutostartState] = useState<boolean | null>(null);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    void getStreamHostInfo()
      .then((i) => setInfo(i))
      .catch(() => {});
    void getStreamSystemInfra()
      .then((s) => setInfra(s))
      .catch(() => {});
    void listenStreamHostStatus((i) => {
      if (i.supported) setInfo(i);
    }).then((fn) => {
      unlisten = fn;
    });
    void getAutostart().then(setAutostartState);
    return () => unlisten?.();
  }, []);

  const savePrefs = (patch: { name?: string; accessCode?: string }) => {
    const cur = readStreamHostPrefs();
    writeStreamHostPrefs({ ...cur, ...patch });
  };

  const toggleHost = async (next: boolean) => {
    if (!info?.supported || busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const prefs = readStreamHostPrefs();
      if (next) {
        const started = await startStreamHost({
          name: deviceName || prefs.name,
          accessCode: accessCode || prefs.accessCode,
        });
        setInfo(started);
        writeStreamHostPrefs({ ...prefs, enabled: true, name: deviceName, accessCode });
      } else {
        setInfo(await stopStreamHost());
        writeStreamHostPrefs({ ...prefs, enabled: false });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleInstallService = async () => {
    if (serviceBusy) return;
    setServiceBusy(true);
    setError(null);
    setNotice(null);
    try {
      const st = await installStreamService({ name: deviceName, accessCode });
      setInfra(st);
      if (st.serviceInstalled) {
        setNotice(
          st.serviceRunning
            ? 'SYSTEM 系统服务已安装并启动，支持锁屏界面、UAC 弹窗及开机后台被控'
            : '系统服务已安装，正在启动中...',
        );
      } else {
        setNotice('已发起安装请求，请在管理员权限弹窗中确认');
      }
      const nextInfo = await getStreamHostInfo().catch(() => null);
      if (nextInfo) setInfo(nextInfo);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setServiceBusy(false);
    }
  };

  const handleUninstallService = async () => {
    if (serviceBusy) return;
    setServiceBusy(true);
    setError(null);
    setNotice(null);
    try {
      const st = await uninstallStreamService();
      setInfra(st);
      setNotice('SYSTEM 系统服务已卸载');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setServiceBusy(false);
    }
  };

  const handleInstallVdd = async () => {
    if (vddBusy) return;
    setVddBusy(true);
    setError(null);
    setNotice(null);
    try {
      const st = await installStreamVdd();
      setInfra(st);
      if (st.vddInstalled) {
        setNotice(`虚拟显示器驱动已安装：${st.vddName}`);
      } else {
        setNotice('驱动安装命令已执行，若刚确认 UAC 授权请稍候几秒刷新或重启生效');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setVddBusy(false);
    }
  };

  const statusText = infra?.serviceRunning
    ? 'SYSTEM 系统服务后台运行中'
    : info?.connected
      ? info.activeSessions > 0
        ? `在线 · ${info.activeSessions} 路控制中`
        : '在线待连'
      : info?.running
        ? '连接信令中…'
        : '未开启';

  const inputCls =
    'w-48 rounded-[var(--issh-radius-ctrl)] border border-[var(--issh-line)] bg-[var(--issh-workspace)] px-2.5 py-1.5 text-xs text-[var(--issh-text)] outline-none focus:border-emerald-500/60';

  return (
    <div className="space-y-5">
      <SettingCard>
        <SettingRow
          title="关闭按钮最小化到托盘"
          description="点击窗口 ✕ 后不退出，ISSH 隐藏到系统托盘继续运行（RDP 会话与串流被控端保持在线）；托盘图标右键可退出。"
        >
          <JellySwitch
            checked={closeToTray}
            onChange={(v) => {
              setCloseToTray(v);
              writeCloseToTray(v);
            }}
          />
        </SettingRow>
        {autostart !== null && (
          <SettingRow
            title="开机自启动"
            description="登录 Windows 后自动在托盘启动 ISSH（静默启动，不弹出主窗口）。"
          >
            <JellySwitch
              checked={autostart}
              onChange={(v) => {
                setAutostartState(v);
                void setAutostart(v)
                  .then(setAutostartState)
                  .catch((e) => {
                    setAutostartState(!v);
                    setError(e instanceof Error ? e.message : String(e));
                  });
              }}
            />
          </SettingRow>
        )}
      </SettingCard>

      {info?.supported && (
        <>
          <SettingCard>
            <SettingRow
              title="允许本机被串流控制"
              description={`本机作为被控端，同账号设备可在「主机」中看到本机在线并 P2P 直连。当前状态：${statusText}`}
            >
              <JellySwitch
                checked={Boolean(info.running || infra?.serviceRunning)}
                disabled={busy || Boolean(infra?.serviceRunning)}
                onChange={(v) => void toggleHost(v)}
              />
            </SettingRow>

            <SettingRow
              title="设备 ID"
              description={`${info.gpuName || 'GPU'} · ${info.width}×${info.height} @ ${info.refreshRate}Hz · ${info.monitorCount} 个显示器`}
            >
              <div className="flex items-center gap-2">
                <span className="font-mono text-xs text-[var(--issh-text)]">{info.deviceId}</span>
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard?.writeText(info.deviceId);
                    setCopied(true);
                    window.setTimeout(() => setCopied(false), 1500);
                  }}
                  className="inline-flex items-center gap-1 text-xs text-sky-400 hover:underline"
                >
                  {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                  {copied ? '已复制' : '复制'}
                </button>
              </div>
            </SettingRow>

            <SettingRow
              title="设备名称"
              description="在其他设备的主机列表中显示的名称（修改后重新开启或更新服务生效）"
            >
              <input
                value={deviceName}
                placeholder={info.name}
                onChange={(e) => {
                  setDeviceName(e.target.value);
                  savePrefs({ name: e.target.value });
                }}
                className={inputCls}
              />
            </SettingRow>

            <SettingRow
              title="访问密码"
              description="其他账号连接本机时需要输入；同一账号的设备免密直连。留空则只允许同账号。"
            >
              <input
                type="password"
                value={accessCode}
                placeholder="可选"
                onChange={(e) => {
                  setAccessCode(e.target.value);
                  savePrefs({ accessCode: e.target.value });
                }}
                className={inputCls}
              />
            </SettingRow>
          </SettingCard>

          {infra?.supported && (
            <SettingCard>
              <SettingRow
                title="SYSTEM 权限系统服务"
                description={
                  infra.serviceInstalled
                    ? infra.serviceRunning
                      ? '系统服务已安装并正在运行：支持开机未登录前、锁屏界面、UAC 弹窗及断过 RDP 后继续远控。'
                      : '系统服务已安装（当前未运行），点击右侧按钮可启动或更新配置。'
                    : '安装为 LocalSystem 系统服务后，无需登录桌面即可在锁屏界面、UAC 弹窗及无界面状态接受串流控制。'
                }
              >
                <div className="flex items-center gap-2">
                  {infra.serviceInstalled ? (
                    <>
                      <span
                        className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium"
                        style={{
                          backgroundColor: infra.serviceRunning
                            ? 'rgba(16,185,129,0.16)'
                            : 'rgba(245,158,11,0.16)',
                          color: infra.serviceRunning ? '#34d399' : '#fbbf24',
                        }}
                      >
                        <ShieldCheck className="h-3.5 w-3.5" />
                        {infra.serviceRunning ? '系统服务已安装' : '已安装（未运行）'}
                      </span>
                      <button
                        type="button"
                        disabled={serviceBusy}
                        onClick={() => void handleInstallService()}
                        className="rounded-lg border border-white/15 bg-white/5 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-white/10 disabled:opacity-50"
                      >
                        {serviceBusy ? '处理中...' : '同步配置并重启'}
                      </button>
                      <button
                        type="button"
                        disabled={serviceBusy}
                        onClick={() => void handleUninstallService()}
                        className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-1.5 text-rose-300 hover:bg-rose-500/20 disabled:opacity-50"
                        title="卸载系统服务"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      disabled={serviceBusy}
                      onClick={() => void handleInstallService()}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-medium text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
                    >
                      <ShieldCheck className="h-3.5 w-3.5" />
                      {serviceBusy ? '安装中...' : '一键安装系统服务'}
                    </button>
                  )}
                </div>
              </SettingRow>

              <SettingRow
                title="虚拟显示器驱动 (VDD)"
                description={
                  infra.vddInstalled
                    ? `已检测到虚拟显示器驱动：${infra.vddName || 'Virtual Display Driver'}（无外接显示器或合盖时仍可正常抓屏）。`
                    : '当被控电脑未接显示器、笔记本合盖或断过 RDP 时，安装开源虚拟显示器驱动即可提供稳定的虚拟屏幕输出。'
                }
              >
                {infra.vddInstalled ? (
                  <span
                    className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium"
                    style={{
                      backgroundColor: 'rgba(16,185,129,0.16)',
                      color: '#34d399',
                    }}
                  >
                    <Monitor className="h-3.5 w-3.5" />
                    虚拟显示器已安装
                  </span>
                ) : (
                  <button
                    type="button"
                    disabled={vddBusy}
                    onClick={() => void handleInstallVdd()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-medium text-sky-300 hover:bg-sky-500/25 disabled:opacity-50"
                  >
                    <Download className="h-3.5 w-3.5" />
                    {vddBusy ? '下载安装中...' : '一键安装虚拟显示器'}
                  </button>
                )}
              </SettingRow>
            </SettingCard>
          )}
        </>
      )}

      {!info?.supported && (
        <div className="rounded-xl border border-[var(--issh-line)] px-4 py-3 text-xs text-[var(--issh-muted)]">
          当前设备仅支持作为串流主控端连接其他电脑；被控端与系统服务目前仅支持 Windows 桌面版。
        </div>
      )}

      {notice && (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
          {notice}
        </div>
      )}
      {(error || info?.lastError) && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs" style={{ color: '#fda4af' }}>
          {error || info?.lastError}
        </div>
      )}
    </div>
  );
}
