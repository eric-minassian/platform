import { screen, waitFor, within } from '@testing-library/react';
import { createAgent } from '@ui-sdk/react/agent';
import { expect, test } from 'vitest';
import { renderConsole } from '../../test/render.tsx';

const agent = createAgent();

test("an app's sidebar names every page it has, and only those", async () => {
  await renderConsole('/apps/atlas/settings', 'Settings');
  const nav = await screen.findByRole('navigation', { name: 'atlas pages' });
  const pages = [
    'Overview',
    'Deployments',
    'Logs',
    'Traces',
    'Metrics',
    'Errors',
    'Vitals',
    'Alerts, 1 firing',
    'Analytics',
    'Events',
    'Sessions',
    'Flags',
    'Jobs',
    'Database',
    'Storage',
    'Secrets',
    'Cost',
    'Settings',
  ];
  // Pages that depend on the live deployment join the list with its manifest; the alert badge with the rules.
  await waitFor(
    () => {
      expect(within(nav).getAllByRole('link')).toHaveLength(pages.length);
      for (const name of pages) expect(within(nav).getByRole('link', { name })).toBeTruthy();
    },
    { timeout: 10_000 },
  );
  // atlas declares no email or realtime; it has analytics and flags.
  expect(screen.getByRole('link', { name: 'Settings', current: 'page' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Overview' }).getAttribute('aria-current')).toBeNull();
});

test('Find… opens the search, which jumps to a page', async () => {
  const { router } = await renderConsole('/apps/atlas/settings', 'Settings');
  const opened = await agent.act({ steps: [{ ref: 'Find…', action: 'press' }] });
  expect(opened.ok, opened.error?.message).toBe(true);
  const search = await screen.findByRole('combobox', { name: 'Search pages, apps, traces and sessions' });
  expect(search).toBeTruthy();
  const ran = await agent.act({
    steps: [{ ref: 'Search pages, apps, traces and sessions', action: 'run', args: ['Logs'] }],
  });
  expect(ran.ok, ran.error?.message).toBe(true);
  await waitFor(() => expect(router.state.location.pathname).toBe('/apps/atlas/logs'));
});

test('Find… opens a page’s view, such as Events’ Retention, found by what it’s about', async () => {
  const { router } = await renderConsole('/apps/atlas/settings', 'Settings');
  await agent.act({ steps: [{ ref: 'Find…', action: 'press' }] });
  await screen.findByRole('combobox', { name: 'Search pages, apps, traces and sessions' });
  await screen.findByRole('option', { name: /Retention/ });
  const ran = await agent.act({
    steps: [{ ref: 'Search pages, apps, traces and sessions', action: 'run', args: ['Retention'] }],
  });
  expect(ran.ok, ran.error?.message).toBe(true);
  await waitFor(() => expect(router.state.location.pathname).toBe('/apps/atlas/events'));
  expect(router.state.location.search).toMatchObject({ tab: 'retention' });
});

test('the account menu switches the color scheme', async () => {
  await renderConsole('/', 'Apps');
  const result = await agent.act({ steps: [{ ref: 'Account: demo', action: 'press', args: ['Dark'] }] });
  expect(result.ok, result.error?.message).toBe(true);
  await waitFor(() => expect(document.documentElement.dataset.colorScheme).toBe('dark'));
});
