import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import type { HostConfig } from '@issh/core';
import { HostKeyTrustModal } from './HostKeyTrustModal';
import { RdpPane } from './RdpPane';

const HOSTS_STORAGE_KEY = 'issh.hosts.v1';

function loadRdpHost(hostId: string): HostConfig | null {
  try {
    const launchRaw = localStorage.getItem(`issh.rdp_launch.${hostId}`);
    if (launchRaw) {
      return JSON.parse(launchRaw) as HostConfig;
    }
  } catch {
    // ignore
  }
  try {
    const raw = localStorage.getItem(HOSTS_STORAGE_KEY);
    if (!raw) return null;
    const list = JSON.parse(raw) as HostConfig[];
    return list.find((h) => h.id === hostId) ?? null;
  } catch {
    return null;
  }
}

export function RdpStandaloneWindow() {
  const params = new URLSearchParams(window.location.search);
  const hostId = params.get('hostId') ?? '';
  const windowLabel = params.get('label') ?? '';
  const [host, setHost] = useState<HostConfig | null>(() => loadRdpHost(hostId));

  // Reveal native window after first paint to eliminate white flash
  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      if (windowLabel) {
        void invoke('show_rdp_window', { label: windowLabel });
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [windowLabel]);

  // Keep host config synced if edited in main window
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === HOSTS_STORAGE_KEY || e.key === `issh.rdp_launch.${hostId}`) {
        const updated = loadRdpHost(hostId);
        if (updated) setHost(updated);
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [hostId]);

  const handleCloseWindow = () => {
    void getCurrentWindow().close();
  };

  if (!host) {
    return (
      <div className="flex h-screen w-screen flex-col items-center justify-center gap-3 bg-black text-slate-300">
        <div className="text-sm">未找到对应的 RDP 主机配置</div>
        <button
          type="button"
          onClick={handleCloseWindow}
          className="rounded-lg bg-white/10 px-4 py-1.5 text-xs hover:bg-white/20"
        >
          关闭窗口
        </button>
      </div>
    );
  }

  return (
    <div className="h-screen w-screen overflow-hidden bg-black">
      <RdpPane
        host={host}
        active={true}
        isMobile={false}
        standalone={true}
        onCloseTab={handleCloseWindow}
      />
      <HostKeyTrustModal />
    </div>
  );
}
