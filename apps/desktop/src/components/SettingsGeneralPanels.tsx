import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { RotateCcw, ShieldCheck, Trash2 } from 'lucide-react';
import { TERMINAL_THEMES } from '../themes/terminalThemes';
import { isTauriRuntime } from '../transport/runtime';
import {
  listWebKnownHosts,
  removeWebKnownHost,
  WEB_KNOWN_HOSTS_UPDATED_EVENT,
} from '../utils/webKnownHosts';
import { useI18n, type Locale } from '../i18n';
import {
  getAndroidKeepAliveStatus,
  isAndroidKeepAliveAvailable,
  openAndroidOemBackgroundSettings,
  requestAndroidBatteryExemption,
  requestAndroidNotificationPermission,
  type AndroidKeepAliveStatus,
} from '../utils/keepAlive';
import type { FeatureFlags } from '../utils/featureFlags';
import {
  DEFAULT_APP_PREFERENCES,
  TERMINAL_FONT_PRESETS,
  UI_FONT_OPTIONS,
  type AppPreferences,
  type AppearanceMode,
  type AutoReconnectMode,
  type CornerStyle,
  type CursorStyle,
  type PathBarStyle,
} from '../utils/appPreferences';
import {
  JellySegmented,
  JellyStepper,
  JellySwitch,
  SettingCard,
  SettingRow,
} from './JellyControls';
import { CustomSelect } from './CustomSelect';

interface SettingsGeneralPanelsProps {
  tab: 'general' | 'appearance' | 'terminal' | 'connection' | 'files' | 'shortcuts';
  prefs: AppPreferences;
  terminalThemeId: string;
  features?: FeatureFlags;
  onChangePrefs: (next: AppPreferences) => void;
  onChangeTerminalTheme: (id: string) => void;
  onChangeFeatures?: (next: FeatureFlags) => void;
}

export function SettingsGeneralPanels({
  tab,
  prefs,
  terminalThemeId,
  features: _features,
  onChangePrefs,
  onChangeTerminalTheme,
  onChangeFeatures: _onChangeFeatures,
}: SettingsGeneralPanelsProps) {
  const { locale, setLocale, t } = useI18n();
  const [knownHosts, setKnownHosts] = useState<
    Array<{ hostKey: string; keyType: string; fingerprint: string; trustedAt: number }>
  >([]);
  const [androidKeepAlive, setAndroidKeepAlive] = useState<AndroidKeepAliveStatus | null>(null);
  const hasAndroidKeepAlive = isAndroidKeepAliveAvailable();

  useEffect(() => {
    if (tab !== 'connection' || !hasAndroidKeepAlive) return;
    const syncStatus = () => setAndroidKeepAlive(getAndroidKeepAliveStatus());
    syncStatus();
    window.addEventListener('focus', syncStatus);
    document.addEventListener('visibilitychange', syncStatus);
    return () => {
      window.removeEventListener('focus', syncStatus);
      document.removeEventListener('visibilitychange', syncStatus);
    };
  }, [tab, hasAndroidKeepAlive]);

  useEffect(() => {
    if (tab !== 'connection') return;
    if (isTauriRuntime()) {
      void invoke<Array<{ hostKey: string; keyType: string; fingerprint: string; trustedAt: number }>>(
        'ssh_list_known_hosts'
      )
        .then(setKnownHosts)
        .catch(() => {});
      return;
    }
    setKnownHosts(listWebKnownHosts());
    const onUpdated = () => setKnownHosts(listWebKnownHosts());
    window.addEventListener(WEB_KNOWN_HOSTS_UPDATED_EVENT, onUpdated);
    return () => window.removeEventListener(WEB_KNOWN_HOSTS_UPDATED_EVENT, onUpdated);
  }, [tab]);

  const patch = (partial: Partial<AppPreferences>) => {
    onChangePrefs({ ...prefs, ...partial });
  };

  const resetCurrentTab = () => {
    if (tab === 'general') {
      patch({
        confirmCloseActiveTab: DEFAULT_APP_PREFERENCES.confirmCloseActiveTab,
      });
    } else if (tab === 'appearance') {
      patch({
        appearanceMode: DEFAULT_APP_PREFERENCES.appearanceMode,
        cornerStyle: DEFAULT_APP_PREFERENCES.cornerStyle,
        uiFontSize: DEFAULT_APP_PREFERENCES.uiFontSize,
        uiFontFamily: DEFAULT_APP_PREFERENCES.uiFontFamily,
        terminalOpacity: DEFAULT_APP_PREFERENCES.terminalOpacity,
      });
      onChangeTerminalTheme('motty-graphite');
    } else if (tab === 'terminal') {
      patch({
        terminalFontSize: DEFAULT_APP_PREFERENCES.terminalFontSize,
        terminalLineHeight: DEFAULT_APP_PREFERENCES.terminalLineHeight,
        terminalFontFamily: DEFAULT_APP_PREFERENCES.terminalFontFamily,
        terminalLigatures: DEFAULT_APP_PREFERENCES.terminalLigatures,
        cursorStyle: DEFAULT_APP_PREFERENCES.cursorStyle,
        cursorBlink: DEFAULT_APP_PREFERENCES.cursorBlink,
        scrollback: DEFAULT_APP_PREFERENCES.scrollback,
        copyOnSelect: DEFAULT_APP_PREFERENCES.copyOnSelect,
        rightClickPaste: DEFAULT_APP_PREFERENCES.rightClickPaste,
      });
    } else if (tab === 'connection') {
      patch({
        connectTimeoutSec: DEFAULT_APP_PREFERENCES.connectTimeoutSec,
        keepAliveSec: DEFAULT_APP_PREFERENCES.keepAliveSec,
        autoReconnect: DEFAULT_APP_PREFERENCES.autoReconnect,
        reuseExistingTab: DEFAULT_APP_PREFERENCES.reuseExistingTab,
      });
    } else if (tab === 'files') {
      patch({
        followTerminalCwd: DEFAULT_APP_PREFERENCES.followTerminalCwd,
        showHiddenFiles: DEFAULT_APP_PREFERENCES.showHiddenFiles,
        pathBarStyle: DEFAULT_APP_PREFERENCES.pathBarStyle,
        confirmFileDelete: DEFAULT_APP_PREFERENCES.confirmFileDelete,
      });
    }
  };

  const renderResetBtn = () => (
    <div className="mb-3 flex justify-end">
      <button
        type="button"
        onClick={resetCurrentTab}
        className="jelly-press inline-flex items-center gap-1.5 rounded-[var(--issh-radius-ctrl)] border border-[var(--issh-line)] bg-[var(--issh-surface)] px-3 py-1.5 text-xs font-medium text-[var(--issh-muted)] hover:bg-[var(--issh-surface-soft)] hover:text-[var(--issh-text)]"
      >
        <RotateCcw className="h-3.5 w-3.5" />
        {t('common.resetDefault')}
      </button>
    </div>
  );

  if (tab === 'general') {
    return (
      <div className="space-y-5">
        {renderResetBtn()}
        <SettingCard>
          <SettingRow
            title={t('settings.general.language')}
            description={t('settings.general.languageDesc')}
          >
            <JellySegmented<Locale>
              value={locale}
              onChange={setLocale}
              options={[
                { value: 'zh-CN', label: '简体中文' },
                { value: 'en', label: 'English' },
              ]}
            />
          </SettingRow>

          <SettingRow
            title={t('settings.general.confirmCloseTab')}
            description={t('settings.general.confirmCloseTabDesc')}
          >
            <JellySwitch
              checked={prefs.confirmCloseActiveTab}
              onChange={(v) => patch({ confirmCloseActiveTab: v })}
              ariaLabel={t('settings.general.confirmCloseTab')}
            />
          </SettingRow>
        </SettingCard>
      </div>
    );
  }

  if (tab === 'appearance') {
    return (
      <div className="space-y-5">
        {renderResetBtn()}
        <SettingCard>
          <SettingRow
            title={t('settings.appearance.themeMode')}
            description={t('settings.appearance.themeModeDesc')}
          >
            <JellySegmented<AppearanceMode>
              value={prefs.appearanceMode}
              onChange={(v) => patch({ appearanceMode: v })}
              options={[
                { value: 'system', label: t('settings.appearance.modeSystem') },
                { value: 'dark', label: t('settings.appearance.modeDark') },
                { value: 'light', label: t('settings.appearance.modeLight') },
              ]}
            />
          </SettingRow>

          <SettingRow
            title={t('settings.appearance.corners')}
            description={t('settings.appearance.cornersDesc')}
          >
            <JellySegmented<CornerStyle>
              value={prefs.cornerStyle}
              onChange={(v) => patch({ cornerStyle: v })}
              options={[
                { value: 'rounded', label: t('settings.appearance.cornersRounded') },
                { value: 'sharp', label: t('settings.appearance.cornersSharp') },
              ]}
            />
          </SettingRow>

          <SettingRow
            title={t('settings.appearance.uiFontSize')}
            description={t('settings.appearance.uiFontSizeDesc')}
          >
            <JellyStepper
              value={prefs.uiFontSize}
              min={12}
              max={16}
              step={1}
              unit="px"
              onChange={(v) => patch({ uiFontSize: v })}
            />
          </SettingRow>

          <SettingRow
            title={t('settings.appearance.uiFontFamily')}
            description={t('settings.appearance.uiFontFamilyDesc')}
          >
            <CustomSelect
              value={prefs.uiFontFamily}
              onChange={(v) => patch({ uiFontFamily: v })}
              options={UI_FONT_OPTIONS.map((opt) => ({
                value: opt.value,
                label: opt.label,
              }))}
            />
          </SettingRow>

          <SettingRow
            title={t('settings.appearance.terminalOpacity')}
            description={t('settings.appearance.terminalOpacityDesc')}
          >
            <div className="flex items-center gap-3">
              <input
                type="range"
                min={0}
                max={40}
                step={5}
                value={prefs.terminalOpacity}
                onChange={(e) => patch({ terminalOpacity: Number(e.target.value) })}
                className="h-1.5 w-28 cursor-pointer accent-emerald-500"
              />
              <span className="w-9 text-right font-mono text-xs text-[var(--issh-muted)]">
                {prefs.terminalOpacity}%
              </span>
            </div>
          </SettingRow>
        </SettingCard>

        <SettingCard title={t('settings.appearance.terminalTheme')}>
          <div className="p-3.5">
            <div className="mb-3 text-[11.5px] text-[var(--issh-muted)]">
              {t('settings.appearance.terminalThemeDesc')}
            </div>
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
              {TERMINAL_THEMES.map((item) => {
                const active = terminalThemeId === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onChangeTerminalTheme(item.id)}
                    className={`jelly-press flex items-center justify-between gap-2 rounded-[var(--issh-radius-ctrl)] border px-3 py-2.5 text-left text-xs transition ${
                      active
                        ? 'border-[#7B87F5]/70 bg-[#5B6AF0]/16 text-[var(--issh-text)] shadow-[0_0_0_1px_rgba(123,135,245,0.28)]'
                        : 'border-[var(--issh-line)] bg-[var(--issh-workspace)] text-[var(--issh-muted)] hover:bg-[var(--issh-surface-soft)] hover:text-[var(--issh-text)]'
                    }`}
                  >
                    <span className="truncate font-medium">{item.name}</span>
                    <span className="flex shrink-0 items-center gap-1">
                      <span
                        className="h-3.5 w-3.5 rounded-full border border-white/20"
                        style={{ backgroundColor: item.theme.background }}
                      />
                      <span
                        className="h-2.5 w-2.5 rounded-full"
                        style={{ backgroundColor: item.theme.green ?? '#62ce88' }}
                      />
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </SettingCard>
      </div>
    );
  }

  if (tab === 'terminal') {
    const matchedPreset = TERMINAL_FONT_PRESETS.some((f) => f.value === prefs.terminalFontFamily);
    return (
      <div className="space-y-5">
        {renderResetBtn()}
        <SettingCard title={t('settings.terminal.fontSection')}>
          <SettingRow
            title={t('settings.terminal.fontSize')}
            description={t('settings.terminal.fontSizeDesc')}
          >
            <JellyStepper
              value={prefs.terminalFontSize}
              min={9}
              max={22}
              step={0.5}
              unit="pt"
              onChange={(v) => patch({ terminalFontSize: v })}
            />
          </SettingRow>

          <SettingRow
            title={t('settings.terminal.lineHeight')}
            description={t('settings.terminal.lineHeightDesc')}
          >
            <div className="flex items-center gap-3">
              <input
                type="range"
                min={1.0}
                max={1.6}
                step={0.05}
                value={prefs.terminalLineHeight}
                onChange={(e) => patch({ terminalLineHeight: Number(e.target.value) })}
                className="h-1.5 w-28 cursor-pointer accent-emerald-500"
              />
              <span className="w-11 text-right font-mono text-xs text-[var(--issh-muted)]">
                {Math.round(prefs.terminalLineHeight * 100)}%
              </span>
            </div>
          </SettingRow>

          <SettingRow
            title={t('settings.terminal.fontFamily')}
            description={t('settings.terminal.fontFamilyDesc')}
          >
            <CustomSelect
              value={matchedPreset ? prefs.terminalFontFamily : '__custom__'}
              onChange={(v) => {
                if (v !== '__custom__') {
                  patch({ terminalFontFamily: v });
                }
              }}
              options={[
                ...TERMINAL_FONT_PRESETS.map((opt) => ({
                  value: opt.value,
                  label: opt.label,
                })),
                ...(!matchedPreset ? [{ value: '__custom__', label: 'Custom' }] : []),
              ]}
            />
          </SettingRow>

          <SettingRow
            title={t('settings.terminal.ligatures')}
            description={t('settings.terminal.ligaturesDesc')}
          >
            <JellySwitch
              checked={prefs.terminalLigatures}
              onChange={(v) => patch({ terminalLigatures: v })}
            />
          </SettingRow>
        </SettingCard>

        <SettingCard title={t('settings.terminal.behaviorSection')}>
          <SettingRow
            title={t('settings.terminal.cursorStyle')}
            description={t('settings.terminal.cursorStyleDesc')}
          >
            <JellySegmented<CursorStyle>
              value={prefs.cursorStyle}
              onChange={(v) => patch({ cursorStyle: v })}
              options={[
                { value: 'block', label: t('settings.terminal.cursorBlock') },
                { value: 'bar', label: t('settings.terminal.cursorBar') },
                { value: 'underline', label: t('settings.terminal.cursorUnderline') },
              ]}
            />
          </SettingRow>

          <SettingRow
            title={t('settings.terminal.cursorBlink')}
            description={t('settings.terminal.cursorBlinkDesc')}
          >
            <JellySwitch
              checked={prefs.cursorBlink}
              onChange={(v) => patch({ cursorBlink: v })}
            />
          </SettingRow>

          <SettingRow
            title={t('settings.terminal.scrollback')}
            description={t('settings.terminal.scrollbackDesc')}
          >
            <JellySegmented<string>
              size="sm"
              value={String(prefs.scrollback)}
              onChange={(v) => patch({ scrollback: Number(v) })}
              options={[
                { value: '1000', label: '1k' },
                { value: '3000', label: '3k' },
                { value: '5000', label: '5k' },
                { value: '10000', label: '10k' },
              ]}
            />
          </SettingRow>

          <SettingRow
            title={t('settings.terminal.copyOnSelect')}
            description={t('settings.terminal.copyOnSelectDesc')}
          >
            <JellySwitch
              checked={prefs.copyOnSelect}
              onChange={(v) => patch({ copyOnSelect: v })}
            />
          </SettingRow>

          <SettingRow
            title={t('settings.terminal.rightClickPaste')}
            description={t('settings.terminal.rightClickPasteDesc')}
          >
            <JellySwitch
              checked={prefs.rightClickPaste}
              onChange={(v) => patch({ rightClickPaste: v })}
            />
          </SettingRow>
        </SettingCard>
      </div>
    );
  }

  if (tab === 'connection') {
    return (
      <div className="space-y-5">
        {renderResetBtn()}
        <SettingCard>
          <SettingRow
            title={t('settings.conn.timeout')}
            description={t('settings.conn.timeoutDesc')}
          >
            <JellySegmented<string>
              value={String(prefs.connectTimeoutSec)}
              onChange={(v) => patch({ connectTimeoutSec: Number(v) as 5 | 10 | 30 })}
              options={[
                { value: '5', label: '5 s' },
                { value: '10', label: '10 s' },
                { value: '30', label: '30 s' },
              ]}
            />
          </SettingRow>

          <SettingRow
            title={t('settings.conn.keepAlive')}
            description={t('settings.conn.keepAliveDesc')}
          >
            <JellySegmented<string>
              value={String(prefs.keepAliveSec)}
              onChange={(v) => patch({ keepAliveSec: Number(v) as 0 | 30 | 60 })}
              options={[
                { value: '0', label: t('settings.conn.off') },
                { value: '30', label: '30 s' },
                { value: '60', label: '60 s' },
              ]}
            />
          </SettingRow>

          <SettingRow
            title={t('settings.conn.autoReconnect')}
            description={t('settings.conn.autoReconnectDesc')}
          >
            <JellySegmented<AutoReconnectMode>
              value={prefs.autoReconnect}
              onChange={(v) => patch({ autoReconnect: v })}
              options={[
                { value: 'off', label: t('settings.conn.off') },
                { value: '3', label: t('settings.conn.retry3') },
                { value: 'always', label: t('settings.conn.retryAlways') },
              ]}
            />
          </SettingRow>

          <SettingRow
            title={t('settings.conn.reuseTab')}
            description={t('settings.conn.reuseTabDesc')}
          >
            <JellySwitch
              checked={prefs.reuseExistingTab}
              onChange={(v) => patch({ reuseExistingTab: v })}
            />
          </SettingRow>
        </SettingCard>

        {hasAndroidKeepAlive && (
          <SettingCard
            title={
              locale === 'en'
                ? 'Android Background Keep-Alive'
                : 'Android 后台保活（防断连 / AI 后台运行）'
            }
          >
            <SettingRow
              title={locale === 'en' ? 'Notification Permission' : '常驻保活通知权限'}
              description={
                locale === 'en'
                  ? 'Required on Android 13–17 so the foreground service stays active in background.'
                  : 'Android 13~17（含 ColorOS）必须开启通知权限，前台保活服务才不会被系统降级冻结。'
              }
            >
              {androidKeepAlive?.notificationsEnabled ? (
                <span className="inline-flex items-center rounded-full border border-emerald-500/35 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-semibold text-emerald-400">
                  {locale === 'en' ? 'Enabled' : '已开启'}
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => requestAndroidNotificationPermission()}
                  className="jelly-press rounded-lg bg-sky-500 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-400"
                >
                  {locale === 'en' ? 'Enable' : '一键开启'}
                </button>
              )}
            </SettingRow>

            <SettingRow
              title={locale === 'en' ? 'Battery Optimization Exemption' : '忽略电池优化（推荐）'}
              description={
                locale === 'en'
                  ? 'Prevents OS freezer (ColorOS Hans / HyperOS / OneUI) from suspending SSH sockets & AI tasks.'
                  : '放行后可防止 ColorOS 墓碑机制 / HyperOS / 鸿蒙等在切后台时冻结 SSH 连接与 AI 任务。'
              }
            >
              {androidKeepAlive?.ignoringBatteryOptimizations ? (
                <span className="inline-flex items-center rounded-full border border-emerald-500/35 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-semibold text-emerald-400">
                  {locale === 'en' ? 'Allowed' : '已放行'}
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => requestAndroidBatteryExemption()}
                  className="jelly-press rounded-lg bg-sky-500 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-400"
                >
                  {locale === 'en' ? 'Allow Background' : '允许后台运行'}
                </button>
              )}
            </SettingRow>

            <SettingRow
              title={locale === 'en' ? 'System Background Manager' : '系统耗电与后台管理'}
              description={
                locale === 'en'
                  ? 'Open OEM power settings (ColorOS: enable "Allow background activity" and lock card in Recents).'
                  : 'ColorOS / 国产机型建议在此打开「允许完全后台行为」并在多任务页面锁定 ISSH。'
              }
            >
              <button
                type="button"
                onClick={() => openAndroidOemBackgroundSettings()}
                className="jelly-press rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-medium text-[var(--issh-text)] hover:bg-white/10"
              >
                {locale === 'en' ? 'Open Settings' : '打开系统设置'}
              </button>
            </SettingRow>
          </SettingCard>
        )}

        <SettingCard
          title={locale === 'en' ? 'Known Hosts (Trusted Fingerprints)' : '已知主机指纹 (Known Hosts)'}
        >
          {knownHosts.length === 0 ? (
            <div className="px-4 py-5 text-center text-xs text-[var(--issh-faint)]">
              {locale === 'en'
                ? 'No trusted host fingerprints saved yet.'
                : '暂无已保存的受信任主机指纹（首次连接确认后会自动记录）。'}
            </div>
          ) : (
            knownHosts.map((kh) => (
              <div
                key={kh.hostKey}
                className="flex items-center justify-between gap-3 px-4 py-3"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                    <span className="min-w-0 break-all font-mono text-xs font-medium text-[var(--issh-text)]">
                      {kh.hostKey}
                    </span>
                    <span className="shrink-0 rounded bg-[var(--issh-workspace)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--issh-muted)]">
                      {kh.keyType}
                    </span>
                  </div>
                  <div className="mt-1 truncate font-mono text-[10.5px] text-[var(--issh-muted)]">
                    {kh.fingerprint}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    if (isTauriRuntime()) {
                      void invoke('ssh_remove_known_host', { hostKey: kh.hostKey }).then(() => {
                        setKnownHosts((prev) => prev.filter((item) => item.hostKey !== kh.hostKey));
                      });
                    } else {
                      removeWebKnownHost(kh.hostKey);
                      setKnownHosts((prev) => prev.filter((item) => item.hostKey !== kh.hostKey));
                    }
                  }}
                  className="jelly-press shrink-0 rounded-md p-1.5 text-rose-400 hover:bg-rose-500/15"
                  title={locale === 'en' ? 'Remove trusted fingerprint' : '移除信任指纹'}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))
          )}
        </SettingCard>
      </div>
    );
  }

  if (tab === 'files') {
    return (
      <div className="space-y-5">
        {renderResetBtn()}
        <SettingCard>
          <SettingRow
            title={t('settings.files.followCwd')}
            description={t('settings.files.followCwdDesc')}
          >
            <JellySwitch
              checked={prefs.followTerminalCwd}
              onChange={(v) => patch({ followTerminalCwd: v })}
            />
          </SettingRow>

          <SettingRow
            title={t('settings.files.showHidden')}
            description={t('settings.files.showHiddenDesc')}
          >
            <JellySwitch
              checked={prefs.showHiddenFiles}
              onChange={(v) => patch({ showHiddenFiles: v })}
            />
          </SettingRow>

          <SettingRow
            title={t('settings.files.pathBarStyle')}
            description={t('settings.files.pathBarStyleDesc')}
          >
            <JellySegmented<PathBarStyle>
              value={prefs.pathBarStyle}
              onChange={(v) => patch({ pathBarStyle: v })}
              options={[
                { value: 'breadcrumb', label: t('settings.files.breadcrumb') },
                { value: 'input', label: t('settings.files.inputBox') },
              ]}
            />
          </SettingRow>

          <SettingRow
            title={t('settings.files.confirmDelete')}
            description={t('settings.files.confirmDeleteDesc')}
          >
            <JellySwitch
              checked={prefs.confirmFileDelete}
              onChange={(v) => patch({ confirmFileDelete: v })}
            />
          </SettingRow>
        </SettingCard>
      </div>
    );
  }

  // tab === 'shortcuts'
  const shortcuts: Array<{ label: string; keys: string }> = [
    { label: t('settings.shortcuts.findTerminal'), keys: 'Ctrl + Shift + F' },
    { label: t('settings.shortcuts.copy'), keys: 'Ctrl + Shift + C' },
    { label: t('settings.shortcuts.paste'), keys: 'Ctrl + Shift + V' },
    { label: t('settings.shortcuts.zoomIn'), keys: 'Ctrl + =' },
    { label: t('settings.shortcuts.zoomOut'), keys: 'Ctrl + -' },
    { label: t('settings.shortcuts.zoomReset'), keys: 'Ctrl + 0' },
    { label: t('settings.shortcuts.saveEditor'), keys: 'Ctrl + S' },
    { label: t('settings.shortcuts.openSettings'), keys: 'Ctrl + ,' },
    { label: t('settings.shortcuts.newHost'), keys: 'Ctrl + N' },
    { label: t('settings.shortcuts.toggleAi'), keys: 'Ctrl + I' },
  ];

  return (
    <div className="space-y-4">
      <div className="px-1 text-xs text-[var(--issh-muted)]">
        {t('settings.shortcuts.note')}
      </div>
      <SettingCard>
        {shortcuts.map((item) => (
          <div
            key={item.keys}
            className="flex items-center justify-between gap-4 px-4 py-3"
          >
            <span className="min-w-0 flex-1 break-words text-[13px] text-[var(--issh-text)]">{item.label}</span>
            <kbd className="shrink-0 rounded-[var(--issh-radius-ctrl)] border border-[var(--issh-line)] bg-[var(--issh-workspace)] px-2.5 py-1 font-mono text-[11.5px] font-medium text-[var(--issh-text)] shadow-xs">
              {item.keys}
            </kbd>
          </div>
        ))}
      </SettingCard>
    </div>
  );
}
