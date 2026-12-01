import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';

export type Locale = 'zh-CN' | 'en';

const LOCALE_STORAGE_KEY = 'issh.locale.v1';

function detectInitialLocale(): Locale {
  try {
    const saved = localStorage.getItem(LOCALE_STORAGE_KEY);
    if (saved === 'zh-CN' || saved === 'en') return saved;
  } catch {
    // ignore
  }
  if (typeof navigator !== 'undefined' && navigator.language?.toLowerCase().startsWith('en')) {
    return 'en';
  }
  return 'zh-CN';
}

const zhCN = {
  // Common
  'common.save': '保存',
  'common.cancel': '取消',
  'common.confirm': '确认',
  'common.delete': '删除',
  'common.close': '关闭',
  'common.resetDefault': '恢复默认',
  'common.search': '搜索',
  'common.connect': '连接',
  'common.disconnect': '断开',
  'common.reconnect': '重连',
  'common.connecting': '连接中...',
  'common.connected': '已连接',
  'common.disconnected': '已断开',
  'common.error': '错误',
  'common.default': '默认',
  'common.enabled': '已开启',
  'common.disabled': '已关闭',

  // Topbar / App
  'app.hosts': '主机管理',
  'app.newConnection': '新建连接',
  'app.settings': '设置',
  'app.aiAssistant': 'AI 助手',
  'app.files': '文件',
  'app.metrics': '监控',
  'app.commands': '快捷命令',
  'app.processes': '进程',
  'app.emptyTitle': '尚未打开终端会话',
  'app.emptyHint': '点击上方「新建连接」或从左侧主机列表选择服务器开始连接',
  'app.disconnectSession': '断开当前连接',
  'app.reconnectSession': '重新连接',
  'app.closeTab': '关闭标签页',
  'app.themeToggle': '切换深浅色主题',
  'app.langToggle': '切换语言 (中/EN)',

  // Hosts Manager
  'hosts.title': '主机列表',
  'hosts.searchPlaceholder': '搜索主机名、IP、分组...',
  'hosts.addHost': '新建主机',
  'hosts.empty': '暂无已保存的主机',
  'hosts.connect': '连接',
  'hosts.disconnect': '断开',
  'hosts.edit': '编辑',
  'hosts.delete': '删除',
  'hosts.allGroups': '全部分组',
  'hosts.ungrouped': '未分组',

  // Connect Modal
  'connect.titleNew': '新建 SSH 连接',
  'connect.titleEdit': '编辑主机配置',
  'connect.saveAndConnect': '保存并连接',
  'connect.saveChanges': '保存修改',

  // Settings Navigation
  'settings.title': '设置',
  'settings.searchPlaceholder': '搜索设置...',
  'settings.noResults': '未找到匹配的设置项',
  'settings.tab.general': '通用',
  'settings.tab.generalDesc': '语言、动效与基础行为',
  'settings.tab.appearance': '外观',
  'settings.tab.appearanceDesc': '色调、边角、字体与终端配色',
  'settings.tab.terminal': '终端',
  'settings.tab.terminalDesc': '字号、行高、光标与交互行为',
  'settings.tab.connection': '连接',
  'settings.tab.connectionDesc': '超时、保活探测与自动重连',
  'settings.tab.files': '文件',
  'settings.tab.filesDesc': 'SFTP 面板、路径跟随与路径栏',
  'settings.tab.providers': 'AI 服务商',
  'settings.tab.providersDesc': '模型接口、API Key 与测速',
  'settings.tab.skills': '自定义 Skills',
  'settings.tab.skillsDesc': '运维规范与 Prompt 管理',
  'settings.tab.permissions': '安全与权限',
  'settings.tab.permissionsDesc': '危险命令分级审批策略',
  'settings.tab.keys': 'SSH 密钥链',
  'settings.tab.keysDesc': '生成、导入与受管私钥',
  'settings.tab.sync': '备份与同步',
  'settings.tab.syncDesc': '云端同步与 JSON 导入导出',
  'settings.tab.shortcuts': '键盘快捷键',
  'settings.tab.shortcutsDesc': '终端与工作台常用快捷键',
  'settings.tab.about': '关于与更新',
  'settings.tab.aboutWeb': '关于 ISSH',

  // Settings -> General
  'settings.general.language': '界面语言',
  'settings.general.languageDesc': '切换整个应用界面的显示语言（即时生效）',
  'settings.general.jellyMotion': '果冻弹性动效',
  'settings.general.jellyMotionDesc': '为切换开关、分段控件、弹窗与图标启用柔和的物理弹簧回弹手感',
  'settings.general.confirmCloseTab': '关闭活跃会话前确认',
  'settings.general.confirmCloseTabDesc': '防止误触关闭正在运行中的 SSH 连接标签页',
  'settings.general.workbenchSection': '工作台功能模块',
  'settings.general.commandInput': '智能命令输入框',
  'settings.general.commandInputDesc': '在终端底部显示支持多行解析（含 \\ 续行）与语法高亮的命令输入框',
  'settings.general.metrics': '实时性能监控',
  'settings.general.metricsDesc': '连接后定时采集 CPU、内存、网络、磁盘与进程（关闭可节省服务器资源）',
  'settings.general.fileManager': 'SFTP 文件管理',
  'settings.general.fileManagerDesc': '显示远程文件目录浏览、上传下载与在线编辑面板',

  // Settings -> Appearance
  'settings.appearance.themeMode': '外观主题',
  'settings.appearance.themeModeDesc': '选择深色、浅色或跟随操作系统外观自动切换',
  'settings.appearance.modeSystem': '跟随系统',
  'settings.appearance.modeDark': '深色',
  'settings.appearance.modeLight': '浅色',
  'settings.appearance.corners': '界面边角风格',
  'settings.appearance.cornersDesc': '控制弹窗、卡片、输入框与按钮的圆角幅度',
  'settings.appearance.cornersRounded': '圆角',
  'settings.appearance.cornersSharp': '紧凑直角',
  'settings.appearance.uiFontSize': '界面文字大小',
  'settings.appearance.uiFontSizeDesc': '调整侧边栏、设置页、弹窗与文件列表的全局字号（不影响终端）',
  'settings.appearance.uiFontFamily': '界面字体',
  'settings.appearance.uiFontFamilyDesc': '选择中英文混排更舒适的界面字体（需本机已安装对应字体）',
  'settings.appearance.terminalOpacity': '终端背景透明度',
  'settings.appearance.terminalOpacityDesc': '微调终端画布与窗口背景的层次通透感（0% 为纯实色）',
  'settings.appearance.terminalTheme': '终端配色方案',
  'settings.appearance.terminalThemeDesc': '应用于所有 SSH 终端标签页的 ANSI 配色方案',

  // Settings -> Terminal
  'settings.terminal.fontSection': '字体与排版',
  'settings.terminal.fontSize': '终端字号',
  'settings.terminal.fontSizeDesc': '终端内字符大小（也可在终端中用 Ctrl + 滚轮缩放）',
  'settings.terminal.lineHeight': '终端行高',
  'settings.terminal.lineHeightDesc': '调整每行终端输出之间的垂直间距，更宽松更护眼',
  'settings.terminal.fontFamily': '终端等宽字体',
  'settings.terminal.fontFamilyDesc': '支持输入本机任意等宽 / Nerd Font 字体栈',
  'settings.terminal.ligatures': '字体连字 (Ligatures)',
  'settings.terminal.ligaturesDesc': '支持 JetBrains Mono / Fira Code 等字体的 =>、!= 连字渲染',
  'settings.terminal.behaviorSection': '光标与交互',
  'settings.terminal.cursorStyle': '光标形状',
  'settings.terminal.cursorStyleDesc': '终端输入光标的显示样式',
  'settings.terminal.cursorBlock': '方块',
  'settings.terminal.cursorBar': '竖线',
  'settings.terminal.cursorUnderline': '下划线',
  'settings.terminal.cursorBlink': '光标闪烁',
  'settings.terminal.cursorBlinkDesc': '让终端光标以柔和频率闪烁',
  'settings.terminal.scrollback': '回滚缓冲区行数',
  'settings.terminal.scrollbackDesc': '终端保留的历史输出最大行数（越大占用内存略高）',
  'settings.terminal.copyOnSelect': '选中文本自动复制',
  'settings.terminal.copyOnSelectDesc': '鼠标拖选终端文字后自动写入系统剪贴板',
  'settings.terminal.rightClickPaste': '右键直接粘贴',
  'settings.terminal.rightClickPasteDesc': '关闭时右键弹出上下文菜单；开启时无选区直接粘贴剪贴板',

  // Settings -> Connection
  'settings.conn.timeout': '连接超时时间',
  'settings.conn.timeoutDesc': 'SSH 握手与认证前 TCP 连接的等待上限',
  'settings.conn.keepAlive': 'SSH 存活探测 (KeepAlive)',
  'settings.conn.keepAliveDesc': '定时发送心跳包，防止 NAT 或防火墙长时间无操作断开连接',
  'settings.conn.off': '关闭',
  'settings.conn.autoReconnect': '意外断开自动重连',
  'settings.conn.autoReconnectDesc': '仅对已建立连接后因网络波动意外中断的会话尝试重连',
  'settings.conn.retry3': '重试 3 次',
  'settings.conn.retryAlways': '持续重试',
  'settings.conn.reuseTab': '已连接主机直接切换',
  'settings.conn.reuseTabDesc': '点击已打开会话的主机时直接切到现有标签页，而非重复连接',

  // Settings -> Files
  'settings.files.followCwd': '跟随终端当前目录 (OSC 7)',
  'settings.files.followCwdDesc': '在终端执行 cd 切换目录时，SFTP 文件面板自动同步跳转',
  'settings.files.showHidden': '默认显示隐藏文件',
  'settings.files.showHiddenDesc': '在 SFTP 文件列表中显示以 . 开头的配置文件与目录',
  'settings.files.pathBarStyle': '路径栏显示方式',
  'settings.files.pathBarStyleDesc': '选择面包屑分段点击导航或直接路径输入框',
  'settings.files.breadcrumb': '面包屑',
  'settings.files.inputBox': '输入框',
  'settings.files.confirmDelete': '删除远程文件前二次确认',
  'settings.files.confirmDeleteDesc': '避免误删服务器上的重要文件或目录',

  // Settings -> Shortcuts
  'settings.shortcuts.note': '以下快捷键在终端与工作台界面默认生效（macOS 下 Ctrl 对应 Cmd）。',
  'settings.shortcuts.findTerminal': '在终端历史中查找',
  'settings.shortcuts.zoomIn': '放大终端字号',
  'settings.shortcuts.zoomOut': '缩小终端字号',
  'settings.shortcuts.zoomReset': '重置终端字号',
  'settings.shortcuts.copy': '复制选中文本',
  'settings.shortcuts.paste': '粘贴到终端',
  'settings.shortcuts.openSettings': '打开设置面板',
  'settings.shortcuts.newHost': '新建主机连接',
  'settings.shortcuts.toggleAi': '打开 / 收起 AI 助手',
  'settings.shortcuts.saveEditor': '保存远程文件编辑器内容',
} as const;

export type I18nKey = keyof typeof zhCN;

const en: Record<I18nKey, string> = {
  // Common
  'common.save': 'Save',
  'common.cancel': 'Cancel',
  'common.confirm': 'Confirm',
  'common.delete': 'Delete',
  'common.close': 'Close',
  'common.resetDefault': 'Reset Defaults',
  'common.search': 'Search',
  'common.connect': 'Connect',
  'common.disconnect': 'Disconnect',
  'common.reconnect': 'Reconnect',
  'common.connecting': 'Connecting...',
  'common.connected': 'Connected',
  'common.disconnected': 'Disconnected',
  'common.error': 'Error',
  'common.default': 'Default',
  'common.enabled': 'Enabled',
  'common.disabled': 'Disabled',

  // Topbar / App
  'app.hosts': 'Hosts',
  'app.newConnection': 'New Connection',
  'app.settings': 'Settings',
  'app.aiAssistant': 'AI Assistant',
  'app.files': 'Files',
  'app.metrics': 'Monitor',
  'app.commands': 'Snippets',
  'app.processes': 'Processes',
  'app.emptyTitle': 'No Active Terminal Session',
  'app.emptyHint': 'Click "New Connection" above or pick a host from the sidebar to connect',
  'app.disconnectSession': 'Disconnect Session',
  'app.reconnectSession': 'Reconnect',
  'app.closeTab': 'Close Tab',
  'app.themeToggle': 'Toggle Dark / Light Theme',
  'app.langToggle': 'Switch Language (EN / 中文)',

  // Hosts Manager
  'hosts.title': 'Hosts',
  'hosts.searchPlaceholder': 'Search hostname, IP, group...',
  'hosts.addHost': 'New Host',
  'hosts.empty': 'No saved hosts yet',
  'hosts.connect': 'Connect',
  'hosts.disconnect': 'Disconnect',
  'hosts.edit': 'Edit',
  'hosts.delete': 'Delete',
  'hosts.allGroups': 'All Groups',
  'hosts.ungrouped': 'Ungrouped',

  // Connect Modal
  'connect.titleNew': 'New SSH Connection',
  'connect.titleEdit': 'Edit Host',
  'connect.saveAndConnect': 'Save & Connect',
  'connect.saveChanges': 'Save Changes',

  // Settings Navigation
  'settings.title': 'Settings',
  'settings.searchPlaceholder': 'Search settings...',
  'settings.noResults': 'No matching settings found',
  'settings.tab.general': 'General',
  'settings.tab.generalDesc': 'Language, motion & workspace modules',
  'settings.tab.appearance': 'Appearance',
  'settings.tab.appearanceDesc': 'Theme, corners, fonts & terminal palette',
  'settings.tab.terminal': 'Terminal',
  'settings.tab.terminalDesc': 'Font size, line height, cursor & input',
  'settings.tab.connection': 'Connection',
  'settings.tab.connectionDesc': 'Timeout, keepalive & auto-reconnect',
  'settings.tab.files': 'Files',
  'settings.tab.filesDesc': 'SFTP panel, OSC 7 follow & path bar',
  'settings.tab.providers': 'AI Providers',
  'settings.tab.providersDesc': 'Endpoints, API keys & latency test',
  'settings.tab.skills': 'Custom Skills',
  'settings.tab.skillsDesc': 'Ops playbooks & custom prompts',
  'settings.tab.permissions': 'Safety & Permissions',
  'settings.tab.permissionsDesc': 'Risk-based command approval policies',
  'settings.tab.keys': 'SSH Keychain',
  'settings.tab.keysDesc': 'Generate, import & manage private keys',
  'settings.tab.sync': 'Backup & Sync',
  'settings.tab.syncDesc': 'Cloud sync & JSON import / export',
  'settings.tab.shortcuts': 'Keyboard Shortcuts',
  'settings.tab.shortcutsDesc': 'Terminal and workspace keybindings',
  'settings.tab.about': 'About & Updates',
  'settings.tab.aboutWeb': 'About ISSH',

  // Settings -> General
  'settings.general.language': 'Interface Language',
  'settings.general.languageDesc': 'Switch display language across the application immediately',
  'settings.general.jellyMotion': 'Jelly Spring Motion',
  'settings.general.jellyMotionDesc': 'Enable tactile spring physics on switches, segmented controls, dialogs, and icons',
  'settings.general.confirmCloseTab': 'Confirm Before Closing Active Tab',
  'settings.general.confirmCloseTabDesc': 'Prevent accidentally closing a live SSH session tab',
  'settings.general.workbenchSection': 'Workbench Modules',
  'settings.general.commandInput': 'Smart Command Input Bar',
  'settings.general.commandInputDesc': 'Show multi-line command composer with syntax highlighting below the terminal',
  'settings.general.metrics': 'Live Performance Monitor',
  'settings.general.metricsDesc': 'Periodically sample CPU, memory, network, disk & processes over SSH exec',
  'settings.general.fileManager': 'SFTP File Manager',
  'settings.general.fileManagerDesc': 'Enable remote directory browser, drag-and-drop transfer, and online editor',

  // Settings -> Appearance
  'settings.appearance.themeMode': 'Appearance Theme',
  'settings.appearance.themeModeDesc': 'Choose Dark, Light, or follow your operating system setting',
  'settings.appearance.modeSystem': 'System',
  'settings.appearance.modeDark': 'Dark',
  'settings.appearance.modeLight': 'Light',
  'settings.appearance.corners': 'Corner Style',
  'settings.appearance.cornersDesc': 'Adjust corner roundness for dialogs, cards, inputs, and buttons',
  'settings.appearance.cornersRounded': 'Rounded',
  'settings.appearance.cornersSharp': 'Compact Sharp',
  'settings.appearance.uiFontSize': 'Interface Font Size',
  'settings.appearance.uiFontSizeDesc': 'Scale text size in sidebars, settings, dialogs, and file lists (terminal unaffected)',
  'settings.appearance.uiFontFamily': 'Interface Font',
  'settings.appearance.uiFontFamilyDesc': 'Pick a clean font family for UI labels and CJK/Latin balance',
  'settings.appearance.terminalOpacity': 'Terminal Background Transparency',
  'settings.appearance.terminalOpacityDesc': 'Subtle translucency for the terminal surface (0% = solid background)',
  'settings.appearance.terminalTheme': 'Terminal Color Scheme',
  'settings.appearance.terminalThemeDesc': 'ANSI color palette applied to all SSH terminal sessions',

  // Settings -> Terminal
  'settings.terminal.fontSection': 'Typography',
  'settings.terminal.fontSize': 'Terminal Font Size',
  'settings.terminal.fontSizeDesc': 'Character size inside the terminal (also supports Ctrl + Wheel zoom)',
  'settings.terminal.lineHeight': 'Terminal Line Height',
  'settings.terminal.lineHeightDesc': 'Vertical breathing room between terminal output lines',
  'settings.terminal.fontFamily': 'Terminal Monospace Font',
  'settings.terminal.fontFamilyDesc': 'Specify any locally installed monospace or Nerd Font stack',
  'settings.terminal.ligatures': 'Font Ligatures',
  'settings.terminal.ligaturesDesc': 'Render programming ligatures like => and != when supported by the font',
  'settings.terminal.behaviorSection': 'Cursor & Interaction',
  'settings.terminal.cursorStyle': 'Cursor Shape',
  'settings.terminal.cursorStyleDesc': 'Visual style of the active terminal cursor',
  'settings.terminal.cursorBlock': 'Block',
  'settings.terminal.cursorBar': 'Bar',
  'settings.terminal.cursorUnderline': 'Underline',
  'settings.terminal.cursorBlink': 'Cursor Blink',
  'settings.terminal.cursorBlinkDesc': 'Gently blink the terminal cursor when focused',
  'settings.terminal.scrollback': 'Scrollback Buffer Lines',
  'settings.terminal.scrollbackDesc': 'Maximum lines kept in terminal scroll history',
  'settings.terminal.copyOnSelect': 'Copy on Select',
  'settings.terminal.copyOnSelectDesc': 'Automatically copy highlighted terminal text to clipboard',
  'settings.terminal.rightClickPaste': 'Right-Click to Paste',
  'settings.terminal.rightClickPasteDesc': 'Paste immediately on right-click when no text is selected (off = context menu)',

  // Settings -> Connection
  'settings.conn.timeout': 'Connection Timeout',
  'settings.conn.timeoutDesc': 'Maximum wait time for TCP connection before SSH authentication',
  'settings.conn.keepAlive': 'SSH KeepAlive Interval',
  'settings.conn.keepAliveDesc': 'Send periodic heartbeat packets to prevent idle NAT/firewall drops',
  'settings.conn.off': 'Off',
  'settings.conn.autoReconnect': 'Auto Reconnect',
  'settings.conn.autoReconnectDesc': 'Automatically retry sessions that dropped unexpectedly after connecting',
  'settings.conn.retry3': 'Retry 3x',
  'settings.conn.retryAlways': 'Always',
  'settings.conn.reuseTab': 'Focus Existing Session',
  'settings.conn.reuseTabDesc': 'Clicking an already connected host switches to its tab instead of opening a duplicate',

  // Settings -> Files
  'settings.files.followCwd': 'Follow Terminal Directory (OSC 7)',
  'settings.files.followCwdDesc': 'Automatically sync the SFTP file browser when you run cd in the terminal',
  'settings.files.showHidden': 'Show Hidden Files by Default',
  'settings.files.showHiddenDesc': 'Display dotfiles and hidden directories in the SFTP file manager',
  'settings.files.pathBarStyle': 'Path Bar Style',
  'settings.files.pathBarStyleDesc': 'Choose clickable breadcrumb segments or a direct path input box',
  'settings.files.breadcrumb': 'Breadcrumbs',
  'settings.files.inputBox': 'Input Box',
  'settings.files.confirmDelete': 'Confirm Before Deleting Remote Files',
  'settings.files.confirmDeleteDesc': 'Require confirmation before deleting files or folders on the server',

  // Settings -> Shortcuts
  'settings.shortcuts.note': 'Default shortcuts active in the terminal and workbench (Cmd replaces Ctrl on macOS).',
  'settings.shortcuts.findTerminal': 'Search Terminal History',
  'settings.shortcuts.zoomIn': 'Increase Terminal Font Size',
  'settings.shortcuts.zoomOut': 'Decrease Terminal Font Size',
  'settings.shortcuts.zoomReset': 'Reset Terminal Font Size',
  'settings.shortcuts.copy': 'Copy Selected Text',
  'settings.shortcuts.paste': 'Paste into Terminal',
  'settings.shortcuts.openSettings': 'Open Settings',
  'settings.shortcuts.newHost': 'New Host Connection',
  'settings.shortcuts.toggleAi': 'Toggle AI Assistant',
  'settings.shortcuts.saveEditor': 'Save Remote File in Editor',
};

const DICTIONARIES: Record<Locale, Record<I18nKey, string>> = {
  'zh-CN': zhCN,
  en,
};

interface I18nContextValue {
  locale: Locale;
  setLocale: (next: Locale) => void;
  t: (key: I18nKey) => string;
}

const I18nContext = createContext<I18nContextValue>({
  locale: 'zh-CN',
  setLocale: () => {},
  t: (key) => zhCN[key],
});

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(detectInitialLocale);

  const setLocale = (next: Locale) => {
    setLocaleState(next);
    try {
      localStorage.setItem(LOCALE_STORAGE_KEY, next);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const t = (key: I18nKey): string => DICTIONARIES[locale][key] ?? zhCN[key] ?? key;

  return (
    <I18nContext.Provider value={{ locale, setLocale, t }}>
      {children}
    </I18nContext.Provider>
  );
}

export function useI18n() {
  return useContext(I18nContext);
}
