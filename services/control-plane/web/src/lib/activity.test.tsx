import { act, renderHook } from '@testing-library/react';
import { expect, test } from 'vitest';
import { forgetFailures, readSettled, readStarted, useActivity } from './activity.ts';

/** Settles one read of `key` (started first, as the client does), then lets the notice update. */
const settle = async (outcome: Parameters<typeof readSettled>[0], key: string) => {
  readStarted();
  readSettled(outcome, key);
  await act(() => Promise.resolve());
};

test('a read’s failure lasts until that read answers, whatever settles after it', async () => {
  const { result } = renderHook(() => useActivity());
  await settle('ok', '/a');
  await settle('server', '/a');
  // Another read answering says nothing about /a.
  await settle('ok', '/b');
  expect(result.current.failing).toBe('server');
  // /a last answered, so the page shows data from then.
  expect(result.current.dataFrom).toBeTypeOf('number');
  await settle('ok', '/a');
  expect(result.current.failing).toBeUndefined();
});

test('no data age when a failing read never answered, and any answer ends "offline"', async () => {
  const { result } = renderHook(() => useActivity());
  await settle('offline', '/never');
  expect(result.current.failing).toBe('offline');
  expect(result.current.dataFrom).toBeUndefined();
  await settle('ok', '/other');
  expect(result.current.failing).toBeUndefined();
});

test('another page forgets the last one’s failures', async () => {
  const { result } = renderHook(() => useActivity());
  await settle('server', '/gone');
  expect(result.current.failing).toBe('server');
  forgetFailures();
  await act(() => Promise.resolve());
  expect(result.current.failing).toBeUndefined();
});
