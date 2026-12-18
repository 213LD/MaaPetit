import { beforeEach, describe, expect, it } from 'vitest';

import { normalizeWindowPinSettings, useAppStore } from '@/stores/appStore';
import { defaultWindowPinSettings, pinnedOpacity } from '@/types/config';

describe('window pin settings', () => {
  beforeEach(() => {
    useAppStore.setState({ windowPin: { ...defaultWindowPinSettings } });
  });

  it('starts unpinned, opaque and interactive', () => {
    expect(defaultWindowPinSettings.enabled).toBe(false);
    expect(pinnedOpacity(defaultWindowPinSettings)).toBe(100);
    expect(defaultWindowPinSettings.clickThrough).toBe(false);
  });

  it('clamps opacity into 40-100', () => {
    expect(normalizeWindowPinSettings({ opacity: 5 }).opacity).toBe(40);
    expect(normalizeWindowPinSettings({ opacity: 400 }).opacity).toBe(100);
  });

  it('ignores non-finite opacity', () => {
    expect(normalizeWindowPinSettings({ opacity: Number.NaN }).opacity).toBeUndefined();
    expect(normalizeWindowPinSettings({ opacity: Number.POSITIVE_INFINITY }).opacity).toBeUndefined();
  });

  it('rounds opacity to integers', () => {
    expect(normalizeWindowPinSettings({ opacity: 83.6 }).opacity).toBe(84);
  });

  it('keeps the persisted click-through preference', () => {
    expect(normalizeWindowPinSettings({ clickThrough: false }).clickThrough).toBe(false);
    expect(normalizeWindowPinSettings({ clickThrough: true }).clickThrough).toBe(true);
    expect(normalizeWindowPinSettings({}).clickThrough).toBe(false);
  });

  it('returns defaults for missing or invalid input', () => {
    expect(normalizeWindowPinSettings(undefined)).toEqual(defaultWindowPinSettings);
    expect(normalizeWindowPinSettings(null)).toEqual(defaultWindowPinSettings);
  });

  it('derives automatic opacity without storing a manual preference', () => {
    const { setWindowPin } = useAppStore.getState();
    setWindowPin({ enabled: true, clickThrough: true });
    expect(pinnedOpacity(useAppStore.getState().windowPin)).toBe(80);
    expect(useAppStore.getState().windowPin.opacity).toBeUndefined();
    setWindowPin({ clickThrough: false });
    expect(pinnedOpacity(useAppStore.getState().windowPin)).toBe(100);
  });

  it.each([60, 80, 100])('keeps an explicit %i%% across pin and click-through changes', (opacity) => {
    const { setWindowPin } = useAppStore.getState();
    setWindowPin({ enabled: true, opacity });
    setWindowPin({ enabled: false });
    setWindowPin({ enabled: true, clickThrough: true });
    expect(pinnedOpacity(useAppStore.getState().windowPin)).toBe(opacity);
    setWindowPin({ clickThrough: false });
    expect(pinnedOpacity(useAppStore.getState().windowPin)).toBe(opacity);
  });
});
