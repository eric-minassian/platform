import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { useNow } from './hooks.ts';
import { IDLE_AFTER_MS, isAway, onReturn } from './presence.ts';

beforeEach(() => {
  vi.useFakeTimers();
  window.dispatchEvent(new Event('pointerdown'));
});
afterEach(() => {
  vi.useRealTimers();
});

test('a page nobody touched for ten minutes is away until the next input', () => {
  const back = vi.fn();
  const off = onReturn(back);
  expect(isAway()).toBe(false);
  vi.advanceTimersByTime(IDLE_AFTER_MS - 1000);
  window.dispatchEvent(new Event('pointermove'));
  // Input keeps it present; only the return from idle calls back.
  vi.advanceTimersByTime(IDLE_AFTER_MS - 1000);
  expect(isAway()).toBe(false);
  expect(back).not.toHaveBeenCalled();
  vi.advanceTimersByTime(2000);
  expect(isAway()).toBe(true);
  window.dispatchEvent(new Event('keydown'));
  expect(isAway()).toBe(false);
  expect(back).toHaveBeenCalledTimes(1);
  off();
});

test('a window that moves with now stops while away and catches up on return', async () => {
  const { result } = renderHook(() => useNow(30_000));
  const start = result.current;
  await act(async () => {
    vi.advanceTimersByTime(30_000);
  });
  expect(result.current).toBeGreaterThan(start);
  await act(async () => {
    vi.advanceTimersByTime(IDLE_AFTER_MS + 60_000);
  });
  const idle = result.current;
  await act(async () => {
    vi.advanceTimersByTime(120_000);
  });
  expect(result.current).toBe(idle);
  await act(async () => {
    window.dispatchEvent(new Event('wheel'));
  });
  expect(result.current).toBe(Date.now());
});
