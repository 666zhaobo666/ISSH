/**
 * Extensible background keep-alive lease coordinator & Android/OEM bridge.
 *
 * Designed so SSH sessions, current AI runs, and any future refactored AI Agent
 * runtime, GitHub deployer plugin, or long-running SFTP/Docker job can all
 * independently acquire/release keep-alive leases without coupling to App.tsx
 * or native Kotlin code.
 */

export interface AndroidKeepAliveStatus {
  ignoringBatteryOptimizations: boolean;
  notificationsEnabled: boolean;
  manufacturer: string;
  model: string;
  sdkInt: number;
}

interface AndroidKeepAliveBridgeApi {
  setActiveSessions?: (count: number) => void;
  setKeepAliveState?: (sshCount: number, taskCount: number, statusText: string) => void;
  getKeepAliveStatus?: () => string;
  requestNotificationsPermission?: () => void;
  requestBatteryExemption?: () => void;
  openOemBackgroundSettings?: () => void;
  notifyTaskEvent?: (title: string, body: string) => void;
}

function getBridge(): AndroidKeepAliveBridgeApi | null {
  if (typeof window === 'undefined') return null;
  const win = window as Window & { ISSHAndroidKeepAlive?: AndroidKeepAliveBridgeApi };
  return win.ISSHAndroidKeepAlive ?? null;
}

let activeSshCount = 0;
const activeTaskLeases = new Map<string, string>();

function syncNativeKeepAlive() {
  const bridge = getBridge();
  if (!bridge) return;

  const taskCount = activeTaskLeases.size;
  const parts: string[] = [];
  if (activeSshCount > 0) parts.push(`${activeSshCount} 个 SSH 会话`);
  if (taskCount > 0) {
    const firstLabel = activeTaskLeases.values().next().value;
    parts.push(
      taskCount === 1 && firstLabel ? firstLabel : `${taskCount} 个后台任务运行中`
    );
  }
  const statusText = parts.join(' · ');

  if (typeof bridge.setKeepAliveState === 'function') {
    bridge.setKeepAliveState(activeSshCount, taskCount, statusText);
  } else if (typeof bridge.setActiveSessions === 'function') {
    bridge.setActiveSessions(activeSshCount + taskCount);
  }
}

/** Called by session manager whenever connected/connecting SSH tab count changes. */
export function setActiveSshSessionCount(count: number): void {
  activeSshCount = Math.max(0, Math.floor(count));
  syncNativeKeepAlive();
}

/**
 * Acquire a named background keep-alive lease (e.g. "ai-agent", "github-deploy").
 * Safe to call repeatedly with the same id; returns an idempotent release callback.
 */
export function acquireKeepAliveLease(id: string, label: string): () => void {
  activeTaskLeases.set(id, label);
  syncNativeKeepAlive();
  return () => releaseKeepAliveLease(id);
}

/** Release a previously acquired keep-alive lease. */
export function releaseKeepAliveLease(id: string): void {
  if (activeTaskLeases.delete(id)) {
    syncNativeKeepAlive();
  }
}

export function isAndroidKeepAliveAvailable(): boolean {
  return getBridge() !== null;
}

export function getAndroidKeepAliveStatus(): AndroidKeepAliveStatus | null {
  const bridge = getBridge();
  if (!bridge || typeof bridge.getKeepAliveStatus !== 'function') return null;
  try {
    const raw = bridge.getKeepAliveStatus();
    const parsed = JSON.parse(raw) as Partial<AndroidKeepAliveStatus>;
    return {
      ignoringBatteryOptimizations: Boolean(parsed.ignoringBatteryOptimizations),
      notificationsEnabled: Boolean(parsed.notificationsEnabled),
      manufacturer: String(parsed.manufacturer ?? ''),
      model: String(parsed.model ?? ''),
      sdkInt: Number(parsed.sdkInt ?? 0),
    };
  } catch {
    return null;
  }
}

export function requestAndroidNotificationPermission(): void {
  getBridge()?.requestNotificationsPermission?.();
}

export function requestAndroidBatteryExemption(): void {
  getBridge()?.requestBatteryExemption?.();
}

export function openAndroidOemBackgroundSettings(): void {
  getBridge()?.openOemBackgroundSettings?.();
}

/**
 * Sends a native system notification (Android) or Web Notification (if granted)
 * when a background task finishes or needs user attention while the app is hidden.
 */
export function notifyBackgroundTaskEvent(title: string, body: string): void {
  if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
    return;
  }
  const bridge = getBridge();
  if (bridge?.notifyTaskEvent) {
    bridge.notifyTaskEvent(title, body);
    return;
  }
  if (
    typeof Notification !== 'undefined' &&
    Notification.permission === 'granted'
  ) {
    try {
      new Notification(title, { body });
    } catch {
      // ignore
    }
  }
}
