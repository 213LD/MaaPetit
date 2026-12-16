import React, { useEffect, useState } from 'react';
import { isTauri } from './utils/paths';
import ReactDOM from 'react-dom/client';
import { AppTooltipProvider } from './components/ui/Tooltip';
import '@fontsource-variable/noto-sans-sc';
import App from './App';
import { FishingOverlayApp } from './components/FishingOverlayApp';
import MinimapOverlay from './windows/MinimapOverlay';
import { DebugOverlayApp } from './components/DebugOverlayApp';
import { installAutoTruncateTitle } from './utils/autoTruncateTitle';
import { installTabBarWheelScroll } from './utils/tabBarWheelScroll';
import './i18n';
import { useTranslation } from 'react-i18next';
import './index.css';
import './maapetit.css';

const windowParam = new URLSearchParams(window.location.search).get('window');
const isFishingOverlay = windowParam === 'fishing-overlay';
const isMinimapWindow = windowParam === 'minimap';
const isDebugOverlay = windowParam === 'debug-overlay';

class MinimapErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('[minimap] overlay render crashed:', error, info);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="w-screen h-screen flex flex-col items-center justify-center gap-2 bg-slate-950/90 text-slate-100 p-4 text-xs rounded-xl border border-red-500/40">
          <div className="font-semibold text-red-300">小地图渲染异常</div>
          <div className="text-slate-300 text-center break-all max-w-full">
            {this.state.error.message}
          </div>
          <button
            type="button"
            onClick={() => this.setState({ error: null })}
            className="px-3 py-1 rounded bg-sky-600 hover:bg-sky-500 text-white"
          >
            重试渲染
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

if (isFishingOverlay) {
  document.documentElement.classList.add('maapetit-overlay-window');
  document.body.classList.add('maapetit-overlay-window');
} else if (isMinimapWindow) {
  document.documentElement.classList.add('minimap-transparent');
} else if (!isDebugOverlay) {
  installAutoTruncateTitle();
  installTabBarWheelScroll();
}

function BrowserSession() {
  const { t } = useTranslation();
  const [status, setStatus] = useState<'checking' | 'login' | 'ready' | 'error'>('checking');
  const [error, setError] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let disposed = false;
    let checking = false;
    const check = async () => {
      if (checking) return;
      checking = true;
      try {
        const response = await fetch('/api/heartbeat', { cache: 'no-store', signal: AbortSignal.timeout(10000) });
        if (disposed) return;
        if (response.status === 401) setStatus('login');
        else if (response.ok && response.headers.get('content-type')?.includes('json')) setStatus('ready');
        else setStatus(previous => previous === 'ready' ? previous : 'error');
      } catch { if (!disposed) setStatus(previous => previous === 'ready' ? previous : 'error'); }
      finally { checking = false; }
    };
    void check();
    const timer = window.setInterval(check, 30000);
    window.addEventListener('online', check);
    return () => { disposed = true; window.clearInterval(timer); window.removeEventListener('online', check); };
  }, [retry]);
  if (status === 'ready') return <App />;
  if (status === 'checking') return <main className="grid min-h-screen place-items-center bg-bg-primary text-text-secondary">{t('common.loading')}</main>;
  return (
    <main className="grid min-h-screen place-items-center bg-bg-primary p-4 text-text-primary">
      <div className="mp-card w-full max-w-sm space-y-4 p-6">
        <h1 className="text-xl font-bold">MaaPetit Web</h1>
        {status === 'error' ? <>
          <p role="alert">{t('webserver.unavailable')}</p>
          <button type="button" className="mp-btn mp-btn-primary" onClick={() => { setStatus('checking'); setRetry(n => n + 1); }}>
            {t('webserver.retry')}
          </button>
        </> : (
          <form className="space-y-3" onSubmit={async event => {
            event.preventDefault();
            if (connecting) return;
            setConnecting(true);
            setError('');
            const code = new FormData(event.currentTarget).get('code');
            try {
              const response = await fetch('/api/session/pair', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(String(code).trim()), signal: AbortSignal.timeout(15000),
              });
              if (response.status === 204) window.location.reload();
              else if (response.status === 401) setError(t('webserver.invalidCode'));
              else if (response.status === 500) setError(t('webserver.saveError'));
              else setError(t('webserver.unavailable'));
            } catch {
              setError(t('webserver.unavailable'));
            } finally {
              setConnecting(false);
            }
          }}>
            <label className="block text-sm font-medium" htmlFor="code">{t('webserver.pairPrompt')}</label>
            <input className="mp-input w-full" id="code" name="code" required type="password" autoComplete="one-time-code" />
            <p className="text-xs text-text-secondary">{t('webserver.trustHint')}</p>
            {error && <p role="alert" className="text-sm text-error">{error}</p>}
            <button disabled={connecting} className="mp-btn mp-btn-primary w-full">
              {t(connecting ? 'common.loading' : 'webserver.connect')}
            </button>
          </form>
        )}
      </div>
    </main>
  );
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {isFishingOverlay ? (
      <FishingOverlayApp />
    ) : isMinimapWindow ? (
      <MinimapErrorBoundary>
        <MinimapOverlay />
      </MinimapErrorBoundary>
    ) : isDebugOverlay ? (
      <DebugOverlayApp />
    ) : (
      <AppTooltipProvider delayDuration={300}>
        {isTauri() ? <App /> : <BrowserSession />}
      </AppTooltipProvider>
    )}
  </React.StrictMode>,
);
