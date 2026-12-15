import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/utils/logger', () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return {
    createLogger: () => logger,
    loggers: new Proxy({}, { get: () => logger }),
  };
});

vi.mock('@/utils/paths', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/paths')>()),
  isTauri: () => true,
}));

vi.mock('@/stores/appStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/stores/appStore')>();
  const useStore = (selector?: (state: ReturnType<typeof actual.useAppStore.getState>) => unknown) =>
    selector ? selector(actual.useAppStore.getState()) : actual.useAppStore.getState();
  Object.assign(useStore, actual.useAppStore);
  return { ...actual, useAppStore: useStore };
});

vi.mock('@/services/explorationService', async () => {
  const { create } = await import('zustand');
  const store = create<{ enabled: boolean; status: string; error: string }>(() => ({
    enabled: false,
    status: 'off',
    error: '',
  }));
  const useStore = (selector?: (state: { enabled: boolean; status: string; error: string }) => unknown) =>
    selector ? selector(store.getState()) : store.getState();
  Object.assign(useStore, { setState: store.setState });
  return {
    useExplorationStore: useStore,
    getExplorationStatusLabel: (status: string) => status,
    setExplorationEnabled: vi.fn((enabled: boolean) => store.setState({ enabled })),
  };
});

import * as ResidentAssistModule from '@/components/ResidentAssistModal';
import { useAppStore } from '@/stores/appStore';
import { useExplorationStore } from '@/services/explorationService';
import {
  getSelectionIndicatorTransforms,
  playInterfaceEntry,
  playSelectionIndicator,
} from '@/utils/interfaceMotion';

const initialAppState = useAppStore.getState();

afterEach(() => {
  useAppStore.setState(initialAppState, true);
  useExplorationStore.setState({ enabled: false, status: 'off', error: '' });
  vi.unstubAllGlobals();
});

describe('resident assist master switch layout', () => {
  it('keeps the master switch in the page header without an off-state overlay', () => {
    const renderPage = () => renderToStaticMarkup(
      createElement(ResidentAssistModule.ResidentAssistModal, {
        open: true,
        onClose: vi.fn(),
        hotkeyLabel: 'F9',
        variant: 'page',
      }),
    );

    const explorationSettings = Object.fromEntries(
      Object.keys(useAppStore.getState().explorationSettings).map((key) => [key, false]),
    );
    useAppStore.setState({ explorationSettings } as Parameters<typeof useAppStore.setState>[0]);

    const offHtml = renderPage();
    expect(offHtml).toContain('data-testid="resident-assist-master-input"');
    expect(offHtml).toMatch(
      /mp-page-header-right[\s\S]*mp-kbd[\s\S]*resident-assist-master-input/,
    );
    expect(offHtml).not.toContain('inert=""');
    expect(offHtml).not.toContain('mp-assist-disabled-scrim');
    expect(offHtml).not.toContain('data-master-placement');

    const masterInput = offHtml.match(/<input[^>]*data-testid="resident-assist-master-input"[^>]*>/)?.[0];
    expect(masterInput).toBeDefined();
    expect(masterInput).not.toContain('disabled=""');

    useExplorationStore.setState({ enabled: true, status: 'running', error: '' });
    const onHtml = renderPage();
    expect(onHtml).toContain('data-testid="resident-assist-master-input"');
    expect(onHtml).not.toContain('data-master-placement');
  });
});

describe('interface motion preferences', () => {
  it('defaults interface motion on and updates it through the store action', () => {
    const state = useAppStore.getState();
    expect(state.interfaceMotionEnabled).toBe(true);

    state.setInterfaceMotionEnabled(false);
    expect(useAppStore.getState().interfaceMotionEnabled).toBe(false);
  });
});

describe('interface entry motion', () => {
  it('uses one short opacity/transform entry and cancels the previous entry', () => {
    const first = { cancel: vi.fn() };
    const second = { cancel: vi.fn() };
    const animate = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
    const element = { animate } as unknown as HTMLElement;
    vi.stubGlobal('window', { matchMedia: vi.fn(() => ({ matches: false })) });

    expect(playInterfaceEntry(element, true)).toBe(first);
    expect(animate).toHaveBeenLastCalledWith([
      { opacity: 0.96, transform: 'translate3d(0, 4px, 0)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0)' },
    ], {
      duration: 200,
      easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
    });

    expect(playInterfaceEntry(element, true)).toBe(second);
    expect(first.cancel).toHaveBeenCalledOnce();
  });

  it('skips entry motion when disabled or reduced motion is requested', () => {
    const animate = vi.fn(() => ({ cancel: vi.fn() }));
    const element = { animate } as unknown as HTMLElement;
    vi.stubGlobal('window', { matchMedia: vi.fn(() => ({ matches: true })) });

    expect(playInterfaceEntry(element, false)).toBeNull();
    expect(playInterfaceEntry(element, true)).toBeNull();
    expect(playInterfaceEntry(null, true)).toBeNull();
    expect(animate).not.toHaveBeenCalled();
  });

  it('moves the selection box between option geometries without layout animation', () => {
    const previous = { x: 4, y: 8, width: 100, height: 32 };
    const next = { x: 12, y: 48, width: 120, height: 40 };
    const transforms = getSelectionIndicatorTransforms(previous, next);
    expect(transforms).toEqual({
      from: 'translate3d(4px, 8px, 0) scale(0.833333, 0.8)',
      to: 'translate3d(12px, 48px, 0) scale(1, 1)',
    });

    const first = { cancel: vi.fn() };
    const second = { cancel: vi.fn() };
    const animate = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
    const element = { animate } as unknown as HTMLElement;
    vi.stubGlobal('window', { matchMedia: vi.fn(() => ({ matches: false })) });

    expect(playSelectionIndicator(element, previous, next, true)).toBe(first);
    expect(animate).toHaveBeenLastCalledWith([
      { transform: transforms.from },
      { transform: transforms.to },
    ], {
      duration: 220,
      easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
    });
    expect(playSelectionIndicator(element, next, previous, true)).toBe(second);
    expect(first.cancel).toHaveBeenCalledOnce();
  });
});
