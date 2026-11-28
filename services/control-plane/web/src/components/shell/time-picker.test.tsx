import { screen, waitFor } from '@testing-library/react';
import { createAgent } from '@ui-sdk/react/agent';
import { expect, test } from 'vitest';
import { renderConsole } from '../../test/render.tsx';

const agent = createAgent();

test('a custom range typed into the time picker becomes the page’s window', async () => {
  const { router } = await renderConsole('/apps/atlas/metrics', /./);
  const opened = await agent.act({ steps: [{ ref: 'Time range: Last 24 hours', action: 'press' }] });
  expect(opened.ok, opened.error?.message).toBe(true);
  await screen.findByRole('group', { name: 'From' });
  const applied = await agent.act({
    steps: [
      { ref: 'From', action: 'setValue', args: ['2026-11-20T08:00'] },
      { ref: 'To', action: 'setValue', args: ['2026-11-21T09:30'] },
      { ref: 'Apply range', action: 'press' },
    ],
  });
  expect(applied.ok, applied.error?.message).toBe(true);
  // Typed in the browser's time zone, since times aren't shown in UTC.
  await waitFor(() =>
    expect(router.state.location.search).toMatchObject({
      from: Date.parse('2026-11-20T08:00'),
      to: Date.parse('2026-11-21T09:30'),
    }),
  );
});

test('the range ends must be in order to apply', async () => {
  await renderConsole('/apps/atlas/metrics', /./);
  await agent.act({ steps: [{ ref: 'Time range: Last 24 hours', action: 'press' }] });
  await screen.findByRole('group', { name: 'From' });
  const typed = await agent.act({
    steps: [
      { ref: 'From', action: 'setValue', args: ['2026-11-21T09:30'] },
      { ref: 'To', action: 'setValue', args: ['2026-11-20T08:00'] },
    ],
  });
  expect(typed.ok, typed.error?.message).toBe(true);
  expect(screen.getByRole('button', { name: 'Apply range' }).hasAttribute('disabled')).toBe(true);
});

test('on Retention the picker offers spans the cohorts need, and checks the one it reads', async () => {
  const { router } = await renderConsole('/apps/atlas/events?tab=retention', /./);
  const opened = await agent.act({ steps: [{ ref: 'Time range: Last 8 weeks', action: 'press' }] });
  expect(opened.ok, opened.error?.message).toBe(true);
  const list = await screen.findByRole('listbox', { name: 'Time range' });
  expect(list.getAttribute('aria-describedby')).toBeTruthy();
  expect(screen.getByText('Retention reads at least 8 weeks.')).toBeTruthy();
  const options = screen.getAllByRole('option');
  // Each reads its span and its short form: "Last 8 weeks", "8w".
  expect(options.map((o) => o.textContent)).toEqual(['Last 8 weeks8w', 'Last 12 weeks12w']);
  expect(options[0]?.getAttribute('aria-selected')).toBe('true');
  const picked = await agent.act({ steps: [{ ref: 'Time range', action: 'setValue', args: ['84d'] }] });
  expect(picked.ok, picked.error?.message).toBe(true);
  await waitFor(() => expect(router.state.location.search).toMatchObject({ range: '84d' }));
});
