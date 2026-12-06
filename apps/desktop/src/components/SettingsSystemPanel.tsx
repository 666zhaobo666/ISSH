import { useEffect, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { JellySwitch, SettingCard, SettingRow } from './JellyControls';
import {
  getStreamHostInfo,
  listenStreamHostStatus,
  readStreamHostPrefs,
  startStreamHost,
  stopStreamHost,
  writeStreamHostPrefs,
  type StreamHostInfo,
} from '../transport/streamClient';
import {
  getAutostart,
  readCloseToTray,
  setAutostart,
  writeCloseToTray,
} from '../utils/shellPrefs';

/** Settings → 系统与串流: tray / autostart (desktop) and "allow this PC to be remotely streamed". */
export function SettingsSystemPanel() {
  const [info, setInfo] = useState<StreamHostInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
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

  const statusText = info?.connected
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
            description="登录 Windows 后自动在托盘启动 ISSH（静默启动，不弹出主窗口）。配合下方「允许被串流控制」即可实现开机自动上线。"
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
        <SettingCard>
          <SettingRow
            title="允许本机被串流控制"
            description={`本机作为被控端，同账号设备可在「主机」中看到本机在线并 P2P 直连。当前状态：${statusText}`}
          >
            <JellySwitch
              checked={Boolean(info.running)}
              onChange={(v) => void toggleHost(v)}
              disabled={busy}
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
            description="在其他设备的主机列表中显示的名称（修改后重新开启生效）"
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

          {(error || info.lastError) && (
            <div className="px-4 pb-3 text-xs" style={{ color: '#fb7185' }}>
              {error || info.lastError}
            </div>
          )}
        </SettingCard>
      )}

      {!info?.supported && (
        <div className="rounded-xl border border-[var(--issh-line)] px-4 py-3 text-xs text-[var(--issh-muted)]">
          当前设备仅支持作为串流主控端连接其他电脑；被控端目前仅支持 Windows 桌面版。
        </div>
      )}
      {error && info?.supported === false && (
        <div className="text-xs" style={{ color: '#fb7185' }}>
          {error}
        </div>
      )}
    </div>
  );
}
