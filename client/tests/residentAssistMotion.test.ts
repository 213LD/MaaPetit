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

vi.mock('@/hooks/useIsMobile', () => ({
  useIsMobile: () => false,
}));

vi.mock('@/components/ui/Modal', () => ({
  useModalFocusTrap: () => {},
}));

vi.mock('@/components/shell/ShellContext', () => ({
  useShell: () => ({
    navigateRootPage: vi.fn(),
    mobileDrawerOpen: false,
    setMobileDrawerOpen: vi.fn(),
  }),
}));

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
import { DesktopSidebar } from '@/components/shell/DesktopSidebar';
import { useAppStore } from '@/stores/appStore';
import { useExplorationStore } from '@/services/explorationService';
import {
  getSelectionIndicatorTransforms,
  playInterfaceEntry,
  playSelectionIndicator,
} from '@/utils/interfaceMotion';

const initialAppState = useAppStore.getState();

type MasterPoseInput = {
  containerWidth: number;
  containerHeight: number;
  anchorX: number;
  anchorY: number;
  controlWidth: number;
  controlHeight: number;
  enabled: boolean;
};

afterEach(() => {
  useAppStore.setState(initialAppState, true);
  useExplorationStore.setState({ enabled: false, status: 'off', error: '' });
  vi.unstubAllGlobals();
});

describe('resident assist lightweight motion', () => {
  it('computes a centered enlarged off pose and the original header on pose', () => {
    const compute = (
      ResidentAssistModule as unknown as {
        getResidentAssistMasterPose?: (
          input: MasterPoseInput,
        ) => { x: number; y: number; scale: number };
      }
    ).getResidentAssistMasterPose;

    expect(typeof compute).toBe('function');
    const input: MasterPoseInput = {
      containerWidth: 800,
      containerHeight: 600,
      anchorX: 650,
      anchorY: 20,
      controlWidth: 100,
      controlHeight: 28,
      enabled: false,
    };
    expect(compute?.(input)).toEqual({ x: 332.5, y: 281.1, scale: 1.35 });
    expect(compute?.({ ...input, enabled: true })).toEqual({ x: 650, y: 20, scale: 1 });
  });

  it('makes the blurred options inert without trapping a zero-selection state', () => {
    const explorationSettings = Object.fromEntries(
      Object.keys(useAppStore.getState().explorationSettings).map((key) => [key, false]),
    );
    useAppStore.setState({ explorationSettings } as Parameters<typeof useAppStore.setState>[0]);
    const html = renderToStaticMarkup(
      createElement(ResidentAssistModule.ResidentAssistModal, {
        open: true,
        onClose: vi.fn(),
        hotkeyLabel: 'F9',
        variant: 'page',
      }),
    );

    expect(html).toContain('inert=""');
    const masterInput = html.match(/<input[^>]*data-testid="resident-assist-master-input"[^>]*>/)?.[0];
    expect(masterInput).toBeDefined();
    expect(masterInput).not.toContain('disabled=""');
  });

  it('keeps the indicator preference in the off-state card and removes it when enabled', () => {
    const renderPage = () => renderToStaticMarkup(
      createElement(ResidentAssistModule.ResidentAssistModal, {
        open: true,
        onClose: vi.fn(),
        hotkeyLabel: 'F9',
        variant: 'page',
      }),
    );

    const html = renderPage();
    expect(html).toContain('data-assist-enabled="false"');
    expect(html).toContain('data-master-placement="center"');
    expect(html).toContain('mp-assist-disabled-scrim');
    expect(html.match(/data-testid="resident-assist-master-switch"/g)).toHaveLength(1);
    expect(html).toMatch(/data-testid="assist-disabled-indicator-switch"[^>]*aria-checked="true"/);

    useAppStore.setState({ showAssistDisabledIndicator: false } as Parameters<
      typeof useAppStore.setState
    >[0]);
    expect(renderPage()).toMatch(/data-testid="assist-disabled-indicator-switch"[^>]*aria-checked="false"/);

    useExplorationStore.setState({ enabled: true, status: 'running', error: '' });
    const enabledHtml = renderPage();
    expect(enabledHtml).toContain('data-master-placement="header"');
    expect(enabledHtml).not.toContain('data-testid="assist-disabled-indicator-switch"');
  });
});

describe('resident assist disabled navigation indicator', () => {
  it('shows only while assist is off and the preference is enabled', () => {
    useAppStore.setState({ showAssistDisabledIndicator: true } as Parameters<
      typeof useAppStore.setState
    >[0]);
    const offHtml = renderToStaticMarkup(createElement(DesktopSidebar));
    expect(offHtml).toContain('data-testid="assist-disabled-dot"');

    useExplorationStore.setState({ enabled: true, status: 'running', error: '' });
    expect(renderToStaticMarkup(createElement(DesktopSidebar))).not.toContain(
      'data-testid="assist-disabled-dot"',
    );

    useExplorationStore.setState({ enabled: false, status: 'off', error: '' });
    useAppStore.setState({ showAssistDisabledIndicator: false } as Parameters<
      typeof useAppStore.setState
    >[0]);
    expect(renderToStaticMarkup(createElement(DesktopSidebar))).not.toContain(
      'data-testid="assist-disabled-dot"',
    );
  });
});

describe('interface motion preferences', () => {
  it('defaults both preferences on and updates them through store actions', () => {
    const state = useAppStore.getState();
    expect(state.interfaceMotionEnabled).toBe(true);
    expect(state.showAssistDisabledIndicator).toBe(true);

    state.setInterfaceMotionEnabled(false);
    state.setShowAssistDisabledIndicator(false);
    expect(useAppStore.getState().interfaceMotionEnabled).toBe(false);
    expect(useAppStore.getState().showAssistDisabledIndicator).toBe(false);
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
