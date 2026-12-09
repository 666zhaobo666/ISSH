import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { AiStandaloneWindow } from './components/AiStandaloneWindow';
import { RdpStandaloneWindow } from './components/RdpStandaloneWindow';
import { DialogProvider } from './components/DialogProvider';
import { I18nProvider } from './i18n';
import { applyAppPreferencesToDom, readAppPreferences } from './utils/appPreferences';
import './index.css';

// Polyfill crypto.randomUUID for non-HTTPS LAN access (e.g. http://192.168.x.x:1420 on mobile browsers)
if (
  typeof globalThis.crypto !== 'undefined' &&
  typeof globalThis.crypto.randomUUID !== 'function'
) {
  Object.defineProperty(globalThis.crypto, 'randomUUID', {
    configurable: true,
    value: () => {
      const bytes = new Uint8Array(16);
      if (typeof globalThis.crypto.getRandomValues === 'function') {
        globalThis.crypto.getRandomValues(bytes);
      } else {
        for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
      }
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    },
  });
}

// Apply saved UI preferences (fonts, corners, jelly motion) before first paint
applyAppPreferencesToDom(readAppPreferences());

const windowMode = new URLSearchParams(window.location.search).get('window');

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <I18nProvider>
      <DialogProvider>
        {windowMode === 'ai' ? (
          <AiStandaloneWindow />
        ) : windowMode === 'rdp' ? (
          <RdpStandaloneWindow />
        ) : (
          <App />
        )}
      </DialogProvider>
    </I18nProvider>
  </StrictMode>
);
