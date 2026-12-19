import { useEffect, useState } from 'react';
import { JellySwitch, SettingCard, SettingRow } from './JellyControls';
import {
  getAutostart,
  readCloseToTray,
  setAutostart,
  writeCloseToTray,
} from '../utils/shellPrefs';
import { useI18n } from '../i18n';

/** Settings → 系统与托盘: close-to-tray & launch-at-login preferences. */
export function SettingsSystemPanel() {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [closeToTray, setCloseToTray] = useState(() => readCloseToTray());
  const [autostart, setAutostartState] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void getAutostart().then(setAutostartState);
  }, []);

  return (
    <div className="space-y-5">
      <SettingCard>
        <SettingRow
          title={isEn ? 'Minimize to Tray on Close' : '关闭按钮最小化到托盘'}
          description={
            isEn
              ? 'Keep ISSH running in the system tray when clicking ✕ (SSH & RDP sessions stay alive). Right-click the tray icon to quit.'
              : '点击窗口 ✕ 后不退出，ISSH 隐藏到系统托盘继续运行（SSH 与 RDP 会话保持在线）；托盘图标右键可退出。'
          }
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
            title={isEn ? 'Launch at Startup' : '开机自启动'}
            description={
              isEn
                ? 'Start ISSH silently in the system tray when signing in to Windows.'
                : '登录 Windows 后自动在托盘启动 ISSH（静默启动，不弹出主窗口）。'
            }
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

      {error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
          {error}
        </div>
      )}
    </div>
  );
}
