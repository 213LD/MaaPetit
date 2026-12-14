import React from 'react';
import ReactDOM from 'react-dom/client';
import { AppTooltipProvider } from './components/ui/Tooltip';
import '@fontsource-variable/noto-sans-sc';
import App from './App';
import { FishingOverlayApp } from './components/FishingOverlayApp';
import MinimapOverlay from './windows/MinimapOverlay';
import { DebugOverlayApp } from './components/DebugOverlayApp';
import { installAutoTruncateTitle } from './utils/autoTruncateTitle';
import './i18n';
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
        <App />
      </AppTooltipProvider>
    )}
  </React.StrictMode>,
);
