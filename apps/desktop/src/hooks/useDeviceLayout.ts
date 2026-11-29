import { useEffect, useState } from 'react';

export type DeviceMode = 'desktop' | 'tablet' | 'phone';

function detectDeviceMode(): { mode: DeviceMode; isTouch: boolean; isAndroidApp: boolean } {
  if (typeof window === 'undefined') {
    return { mode: 'desktop', isTouch: false, isAndroidApp: false };
  }
  const ua = navigator.userAgent || '';
  const isAndroidUA = /Android/i.test(ua);
  const isIOSUA = /iPhone|iPad|iPod/i.test(ua);
  const isIPadOS = /Macintosh/i.test(ua) && navigator.maxTouchPoints > 1;
  const isMobileOS = isAndroidUA || isIOSUA || isIPadOS;
  const isTouch = isMobileOS || window.matchMedia('(pointer: coarse)').matches;
  const w = window.innerWidth;

  if (w < 768) {
    return { mode: 'phone', isTouch, isAndroidApp: isAndroidUA };
  }
  // Only true mobile/tablet OSes (Android Pad / iPad) use the Touch Tablet UI.
  // Windows / macOS / Linux PCs (even with touchscreens) always use the full Desktop UI.
  if (isMobileOS) {
    return { mode: 'tablet', isTouch: true, isAndroidApp: isAndroidUA };
  }
  return { mode: 'desktop', isTouch: false, isAndroidApp: false };
}

export function useDeviceLayout() {
  const [info, setInfo] = useState(detectDeviceMode);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [viewportHeight, setViewportHeight] = useState<number>(() =>
    typeof window !== 'undefined'
      ? Math.round(window.visualViewport?.height ?? window.innerHeight)
      : 0
  );
  const [viewportOffsetTop, setViewportOffsetTop] = useState<number>(() =>
    typeof window !== 'undefined'
      ? Math.round(window.visualViewport?.offsetTop ?? 0)
      : 0
  );

  useEffect(() => {
    const vv = window.visualViewport;
    let baseHeight = window.innerHeight;

    const syncViewport = () => {
      setInfo(detectDeviceMode());
      const h = Math.round(vv?.height ?? window.innerHeight);
      const top = Math.round(vv?.offsetTop ?? 0);
      if (h > baseHeight) baseHeight = h;
      setKeyboardOpen(baseHeight - h > 140);
      setViewportHeight(h);
      setViewportOffsetTop(top);
    };

    syncViewport();
    window.addEventListener('resize', syncViewport);
    vv?.addEventListener('resize', syncViewport);
    vv?.addEventListener('scroll', syncViewport);

    return () => {
      window.removeEventListener('resize', syncViewport);
      vv?.removeEventListener('resize', syncViewport);
      vv?.removeEventListener('scroll', syncViewport);
    };
  }, []);

  return {
    ...info,
    isMobileOrTablet: info.mode === 'phone' || info.mode === 'tablet',
    keyboardOpen,
    viewportHeight,
    viewportOffsetTop,
  };
}
