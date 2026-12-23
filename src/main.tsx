import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { initWasmEngine } from './core/wasmBridge';
import './index.css';

// Precargar motor Rust/WASM al arrancar la app para render 3D y cortes nativos
initWasmEngine().catch(() => {});

if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
  const isCapacitor = Boolean((window as unknown as { Capacitor?: unknown }).Capacitor);
  const isSecureContextForSW =
    window.location.protocol === 'https:' ||
    window.location.hostname === 'localhost' ||
    window.location.hostname === '127.0.0.1';

  if (!isCapacitor && isSecureContextForSW) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {
        // Ignorar si el navegador bloquea el service worker
      });
    });
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
