import { useEffect, useState } from 'react';
import { Download, Share, Smartphone, X } from 'lucide-react';

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

const DISMISS_KEY = 'planocorte-install-banner-dismissed';
const APK_RELEASE_URL = 'https://github.com/LuciferEwah/planocorte-3d/releases/latest';

export function InstallBanner() {
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [dismissed, setDismissed] = useState(() => {
    try {
      return window.sessionStorage.getItem(DISMISS_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [isStandalone, setIsStandalone] = useState(false);
  const [isIOS, setIsIOS] = useState(false);

  useEffect(() => {
    const isCapacitor = Boolean((window as unknown as { Capacitor?: unknown }).Capacitor);
    const standaloneQuery = window.matchMedia?.('(display-mode: standalone)').matches;
    const iosStandalone = (window.navigator as unknown as { standalone?: boolean }).standalone === true;
    setIsStandalone(Boolean(isCapacitor || standaloneQuery || iosStandalone));

    const ua = window.navigator.userAgent || '';
    setIsIOS(/iPad|iPhone|iPod/.test(ua));

    const onBeforeInstall = (e: Event) => {
      e.preventDefault();
      setDeferredPrompt(e as BeforeInstallPromptEvent);
    };

    window.addEventListener('beforeinstallprompt', onBeforeInstall);
    return () => window.removeEventListener('beforeinstallprompt', onBeforeInstall);
  }, []);

  if (isStandalone || dismissed) return null;

  const handleInstallPWA = async () => {
    if (!deferredPrompt) return;
    await deferredPrompt.prompt();
    const { outcome } = await deferredPrompt.userChoice;
    if (outcome === 'accepted') {
      setDeferredPrompt(null);
    }
  };

  const handleDismiss = () => {
    setDismissed(true);
    try {
      window.sessionStorage.setItem(DISMISS_KEY, '1');
    } catch {
      // Ignorar
    }
  };

  return (
    <div className="install-banner no-print" role="region" aria-label="Instalar aplicación">
      <div className="install-banner-text">
        <Smartphone size={16} className="accent-sky" />
        {isIOS ? (
          <span>
            iPhone: toca <Share size={12} style={{ verticalAlign: 'middle' }} />{' '}
            <strong>Compartir → Agregar a pantalla de inicio</strong>
          </span>
        ) : (
          <span>Instala PlanoCorte 3D en tu celular (funciona offline)</span>
        )}
      </div>

      <div className="install-banner-actions">
        {deferredPrompt && (
          <button type="button" className="banner-btn primary" onClick={handleInstallPWA}>
            <Download size={13} /> Instalar App
          </button>
        )}
        <a
          className="banner-btn"
          href={APK_RELEASE_URL}
          target="_blank"
          rel="noopener noreferrer"
        >
          <Download size={13} /> APK Android
        </a>
        <button
          type="button"
          className="banner-close"
          onClick={handleDismiss}
          aria-label="Cerrar aviso"
        >
          <X size={14} />
        </button>
      </div>
    </div>
  );
}
