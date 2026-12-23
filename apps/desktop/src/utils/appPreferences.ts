export type AppearanceMode = 'system' | 'dark' | 'light';
export type CornerStyle = 'rounded' | 'sharp';
export type CursorStyle = 'block' | 'bar' | 'underline';
export type AutoReconnectMode = 'off' | '3' | 'always';
export type PathBarStyle = 'breadcrumb' | 'input';

export interface AppPreferences {
  // General
  jellyMotion: boolean;
  confirmCloseActiveTab: boolean;

  // Appearance
  appearanceMode: AppearanceMode;
  cornerStyle: CornerStyle;
  uiFontSize: number; // 12..16 px
  uiFontFamily: string; // '' = default stack
  terminalOpacity: number; // 0..40 (%)

  // Terminal
  terminalFontSize: number; // 10..22
  terminalLineHeight: number; // 1.0..1.6
  terminalFontFamily: string;
  terminalLigatures: boolean;
  cursorStyle: CursorStyle;
  cursorBlink: boolean;
  scrollback: number; // 1000 | 3000 | 5000 | 10000
  copyOnSelect: boolean;
  rightClickPaste: boolean;

  // Connection
  connectTimeoutSec: 5 | 10 | 30;
  keepAliveSec: 0 | 30 | 60;
  autoReconnect: AutoReconnectMode;
  reuseExistingTab: boolean;

  // Files
  followTerminalCwd: boolean;
  showHiddenFiles: boolean;
  pathBarStyle: PathBarStyle;
  confirmFileDelete: boolean;
}

export const APP_PREFS_KEY = 'issh.app_preferences.v1';
export const APP_PREFS_CHANGED_EVENT = 'issh-app-preferences-changed';

export const UI_FONT_OPTIONS: Array<{ id: string; label: string; value: string }> = [
  {
    id: 'default',
    label: '系统默认 (Default)',
    value: '',
  },
  {
    id: 'inter-cjk',
    label: 'Inter + PingFang / YaHei',
    value: '"Inter", "PingFang SC", "Microsoft YaHei UI", "Segoe UI", system-ui, sans-serif',
  },
  {
    id: 'misans',
    label: 'MiSans (小米兰亭)',
    value: '"MiSans", "PingFang SC", "Microsoft YaHei UI", system-ui, sans-serif',
  },
  {
    id: 'harmony',
    label: 'HarmonyOS Sans',
    value: '"HarmonyOS Sans SC", "HarmonyOS Sans", "PingFang SC", "Microsoft YaHei UI", sans-serif',
  },
  {
    id: 'noto',
    label: 'Noto Sans SC',
    value: '"Noto Sans SC", "Inter", system-ui, sans-serif',
  },
];

export const TERMINAL_FONT_PRESETS: Array<{ id: string; label: string; value: string }> = [
  {
    id: 'default',
    label: 'JetBrains Mono / Cascadia (默认)',
    value: '"JetBrains Mono", "Cascadia Code", "Fira Code", Consolas, "Microsoft YaHei UI", monospace',
  },
  {
    id: 'cascadia',
    label: 'Cascadia Code NF',
    value: '"Cascadia Code NF", "Cascadia Code", "Cascadia Mono", Consolas, monospace',
  },
  {
    id: 'fira',
    label: 'Fira Code',
    value: '"Fira Code", "JetBrains Mono", Consolas, monospace',
  },
  {
    id: 'maple',
    label: 'Maple Mono NF CN',
    value: '"Maple Mono NF CN", "Maple Mono", "JetBrains Mono", monospace',
  },
  {
    id: 'consolas',
    label: 'Consolas / Menlo',
    value: 'Consolas, Menlo, Monaco, "Courier New", monospace',
  },
];

export const DEFAULT_APP_PREFERENCES: AppPreferences = {
  jellyMotion: true,
  confirmCloseActiveTab: false,

  appearanceMode: 'system',
  cornerStyle: 'rounded',
  uiFontSize: 14,
  uiFontFamily: '',
  terminalOpacity: 0,

  terminalFontSize: 13.5,
  terminalLineHeight: 1.25,
  terminalFontFamily: TERMINAL_FONT_PRESETS[0].value,
  terminalLigatures: true,
  cursorStyle: 'block',
  cursorBlink: true,
  scrollback: 5000,
  copyOnSelect: false,
  rightClickPaste: false,

  connectTimeoutSec: 10,
  keepAliveSec: 30,
  autoReconnect: 'off',
  reuseExistingTab: true,

  followTerminalCwd: true,
  showHiddenFiles: true,
  pathBarStyle: 'breadcrumb',
  confirmFileDelete: true,
};

export function readAppPreferences(): AppPreferences {
  try {
    const raw = localStorage.getItem(APP_PREFS_KEY);
    if (!raw) {
      // Respect legacy ui_mode & terminal_font_size if present
      const legacyUi = localStorage.getItem('issh.ui_mode.v1');
      const legacyFont = Number(localStorage.getItem('issh.terminal_font_size.v1'));
      return {
        ...DEFAULT_APP_PREFERENCES,
        appearanceMode:
          legacyUi === 'light' || legacyUi === 'dark'
            ? legacyUi
            : DEFAULT_APP_PREFERENCES.appearanceMode,
        terminalFontSize:
          Number.isFinite(legacyFont) && legacyFont >= 9 && legacyFont <= 22
            ? legacyFont
            : DEFAULT_APP_PREFERENCES.terminalFontSize,
      };
    }
    const parsed = JSON.parse(raw) as Partial<AppPreferences>;
    return {
      ...DEFAULT_APP_PREFERENCES,
      ...parsed,
    };
  } catch {
    return { ...DEFAULT_APP_PREFERENCES };
  }
}

export function writeAppPreferences(next: AppPreferences) {
  try {
    localStorage.setItem(APP_PREFS_KEY, JSON.stringify(next));
    localStorage.setItem('issh.terminal_font_size.v1', String(next.terminalFontSize));
  } catch {
    // ignore
  }
  applyAppPreferencesToDom(next);
  window.dispatchEvent(new CustomEvent<AppPreferences>(APP_PREFS_CHANGED_EVENT, { detail: next }));
}

export function resolveEffectiveTheme(mode: AppearanceMode): 'dark' | 'light' {
  if (mode === 'dark' || mode === 'light') return mode;
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: light)').matches) {
    return 'light';
  }
  return 'dark';
}

export function applyAppPreferencesToDom(prefs: AppPreferences) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;

  // Jelly spring motion is always enabled as our signature feel
  root.classList.add('issh-jelly');
  root.classList.remove('issh-no-motion');

  // Corner style
  root.classList.toggle('issh-corners-sharp', prefs.cornerStyle === 'sharp');

  // UI Font Size (scaled around 14px baseline)
  const clampedSize = Math.max(12, Math.min(16, prefs.uiFontSize || 14));
  root.style.setProperty('--issh-ui-font-size', `${clampedSize}px`);

  // UI Font Family
  if (prefs.uiFontFamily && prefs.uiFontFamily.trim()) {
    root.style.setProperty('--issh-ui-font-family', prefs.uiFontFamily);
  } else {
    root.style.removeProperty('--issh-ui-font-family');
  }

  // Terminal opacity
  const opacity = Math.max(0, Math.min(40, prefs.terminalOpacity || 0));
  root.style.setProperty('--issh-term-alpha', String(1 - opacity / 100));
}
