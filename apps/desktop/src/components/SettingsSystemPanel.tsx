import { useEffect, useState } from 'react';
import { Check, Copy, Download, ShieldCheck, Trash2 } from 'lucide-react';
import { JellySwitch, SettingCard, SettingRow } from './JellyControls';
import {
  getStreamHostInfo,
  getStreamSystemInfra,
  installStreamService,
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

/** Settings → 系统与串流: tray / autostart / unified ISSH high-refresh host service. */
export function SettingsSystemPanel() {
  const [info, setInfo] = useState<StreamHostInfo | null>(null);
  const [infra, setInfra] = useState<StreamSystemInfraStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [serviceBusy, setServiceBusy] = useState(false);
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
            ? 'ISSH 高刷串流被控服务已安装并启动，支持锁屏界面、UAC 弹窗及自适应分辨率高刷串流'
            : '被控服务已安装，正在后台启动中...',
        );
        // Auto-enable presence agent so this PC immediately appears online in the Stream group
        const prefs = readStreamHostPrefs();
        if (!info?.running) {
          const started = await startStreamHost({
            name: deviceName || prefs.name,
            accessCode: accessCode || prefs.accessCode,
          }).catch(() => null);
          if (started) {
            setInfo(started);
            writeStreamHostPrefs({ ...prefs, enabled: true, name: deviceName, accessCode });
          }
        }
      } else {
        setNotice('已发起安装请求，请在管理员授权弹窗中点击确认');
      }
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
      setNotice('ISSH 高刷串流被控服务已卸载');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setServiceBusy(false);
    }
  };

  const statusText = infra?.presenceServiceRunning
    ? '系统守护在线（支持开机未解锁直连）'
    : info?.connected
      ? info.activeSessions > 0
        ? `在线 · ${info.activeSessions} 路连接中`
        : '在线待连'
      : info?.running
        ? '连接云端中…'
        : '未开启';

  const inputCls =
    'w-48 rounded-[var(--issh-radius-ctrl)] border border-[var(--issh-line)] bg-[var(--issh-workspace)] px-2.5 py-1.5 text-xs text-[var(--issh-text)] outline-none focus:border-emerald-500/60';

  return (
    <div className="space-y-5">
      <SettingCard>
        <SettingRow
          title="关闭按钮最小化到托盘"
          description="点击窗口 ✕ 后不退出，ISSH 隐藏到系统托盘继续运行（RDP 会话与串流在线状态保持活跃）；托盘图标右键可退出。"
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
              description={`开启后本机将自动出现在同账号设备的「主机 → 串流」分组中。当前状态：${statusText}`}
            >
              <JellySwitch
                checked={Boolean(info.running || infra?.presenceServiceRunning)}
                disabled={busy || Boolean(infra?.presenceServiceRunning)}
                onChange={(v) => void toggleHost(v)}
              />
            </SettingRow>

            <SettingRow
              title="设备 ID"
              description={`${info.gpuName || 'GPU'} · ${info.width}×${info.height} @ ${info.refreshRate}Hz`}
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
              description="在其他设备「串流」分组中显示的电脑名称（修改后重新开启开关生效）"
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
              description="同一账号下的设备免密自动配对直连；留空则仅允许本账号设备连接。"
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
                title="ISSH 高刷串流被控服务"
                description={
                  infra.serviceInstalled
                    ? infra.serviceRunning
                      ? '被控服务已安装并正在后台运行：支持原生超低延迟硬编、锁屏/UAC 远程操作、多手柄透传及自适应分辨率虚拟屏。'
                      : '被控服务已安装（当前未运行），可点击重新同步或卸载。'
                    : '一键安装 ISSH 高刷串流系统级被控服务（含自适应分辨率虚拟显示引擎与后台守护），安装完成后即可被其他设备毫秒级高刷直连。'
                }
              >
                <div className="flex items-center gap-2">
                  {infra.serviceInstalled ? (
                    <>
                      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-1 text-[11px] font-medium text-emerald-400 ring-1 ring-emerald-500/30">
                        <ShieldCheck className="h-3.5 w-3.5" />
                        已安装
                      </span>
                      <button
                        type="button"
                        disabled={serviceBusy}
                        onClick={() => void handleUninstallService()}
                        className="inline-flex items-center gap-1 rounded-md border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-xs font-medium text-rose-300 transition hover:bg-rose-500/20 disabled:opacity-50"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        {serviceBusy ? '卸载中…' : '卸载'}
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      disabled={serviceBusy}
                      onClick={() => void handleInstallService()}
                      className="inline-flex items-center gap-1.5 rounded-md bg-emerald-500 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-emerald-600 disabled:opacity-50"
                    >
                      <Download className="h-3.5 w-3.5" />
                      {serviceBusy ? '正在下载并安装…' : '一键安装被控服务'}
                    </button>
                  )}
                </div>
              </SettingRow>
            </SettingCard>
          )}

          {notice && (
            <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
              {notice}
            </div>
          )}

          {(error || info.lastError) && (
            <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
              {error || info.lastError}
            </div>
          )}
        </>
      )}
    </div>
  );
}
