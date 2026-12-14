import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { ClawbotLab } from '@/components/settings/notification/weixin/ClawbotLab';
import { advance, blocked, initial, replies, type Event } from '@/components/settings/notification/weixin/labState';
import cases from '../../tests/fixtures/clawbot/delivery.json';

const scan = advance(initial, 'start');
const pin = advance(scan, 'scaned');
const context = advance(pin, 'confirmed');
const ready = advance(context, 'ownerFixture');

it('requires acknowledgement and never asks for a PIN or token', () => {
  const markup = renderToStaticMarkup(createElement(ClawbotLab, {
    preview: { title: 'sample', content: 'sample' }, onClose: () => {},
  }));
  expect(markup).toContain('仅离线模拟');
  expect(markup).toMatch(/disabled=""[^>]*>开始模拟绑定/);
  expect(markup).not.toMatch(/<img|type="password"|type="text"/);
});

it('only explicit synthetic proof activates a confirmed session', () => {
  expect([initial, scan, pin, context, ready].map(s => s.stage))
    .toEqual(['unbound', 'scan', 'pin', 'context', 'ready']);
  for (const state of [initial, scan, pin]) expect(advance(state, 'ownerFixture')).toBe(state);
  for (const event of ['group', 'stranger', 'unverified'] as const) {
    expect(advance(context, event).stage).toBe('context');
    expect(advance(context, event).note).toContain('拦截');
  }
  expect(advance(ready, 'expiredContext').stage).toBe('context');
});

it.each(Object.keys(blocked))('stops on %s and ignores late confirmation', event => {
  for (const state of [scan, pin]) {
    const stopped = advance(state, event as Event);
    expect(stopped.stage).toBe('stopped');
    expect(advance(stopped, 'confirmed')).toBe(stopped);
    expect(advance(stopped, 'start')).toEqual(scan);
  }
});

it('reset never keeps an active binding', () => {
  for (const state of [scan, pin, context, ready]) {
    expect(advance(state, 'cancel')).toBe(initial);
    expect(advance(initial, 'confirmed')).toBe(initial);
  }
});

it('offers every frozen delivery case plus an expired context', () => {
  expect(Object.keys(replies).sort()).toEqual([...cases.map(c => c.id), 'no_context'].sort());
});
