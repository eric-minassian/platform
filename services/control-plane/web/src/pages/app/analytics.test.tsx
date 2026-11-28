import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createAgent } from '@ui-sdk/react/agent';
import { expect, test } from 'vitest';
import { expectNamed } from '../../test/agent.ts';
import { renderConsole } from '../../test/render.tsx';

const agent = createAgent();

test('analytics: five figures against the previous period, a chart, the live count and four breakdowns', async () => {
  await renderConsole('/apps/atlas/analytics', 'Analytics');
  expect(await screen.findByText(/visitors? online$/)).toBeTruthy();
  for (const label of ['Visitors', 'Page views', 'Sessions', 'Bounce rate', 'Time per session'])
    expect(screen.getAllByText(label).length).toBeGreaterThan(0);
  for (const card of ['Pages', 'Sources', 'Countries', 'Devices'])
    expect(screen.getByRole('region', { name: card })).toBeTruthy();
  expect(await screen.findByRole('list', { name: 'Page by views' })).toBeTruthy();
  const labels = expectNamed(agent);
  for (const label of ['Chart', 'Pages', 'Sources', 'Devices']) expect(labels).toContain(label);
});

test('analytics: clicking a row filters the whole page, read from Logs Insights, and the chip takes it off', async () => {
  const { router } = await renderConsole('/apps/atlas/analytics', 'Analytics');
  const countries = await screen.findByRole('list', { name: 'Country by visitors' });
  const [first] = within(countries).getAllByRole('button');
  await userEvent.click(first!);
  await waitFor(() => expect(router.state.location.search).toHaveProperty('f.0.dim', 'country'));
  expect(await screen.findByText('From Logs Insights')).toBeTruthy();
  const filters = screen.getByRole('list', { name: 'Filters' });
  await userEvent.click(within(filters).getByRole('button', { name: /^Remove filter Country / }));
  await waitFor(() => expect(router.state.location.search).not.toHaveProperty('f'));
});

test('analytics: the chart and each card keep their choice in the URL', async () => {
  const { router } = await renderConsole('/apps/atlas/analytics', 'Analytics');
  await screen.findByRole('list', { name: 'Page by views' });
  const chart = await agent.act({ steps: [{ ref: 'Chart', action: 'setValue', args: ['Page views'] }] });
  expect(chart.ok, chart.error?.message).toBe(true);
  await userEvent.click(screen.getByRole('tab', { name: 'UTM' }));
  await waitFor(() =>
    expect(router.state.location.search).toMatchObject({ chart: 'views', sources: 'utm_source' }),
  );
  const tag = await agent.act({ steps: [{ ref: 'UTM tag', action: 'setValue', args: ['Campaign'] }] });
  expect(tag.ok, tag.error?.message).toBe(true);
  await waitFor(() => expect(router.state.location.search).toMatchObject({ sources: 'utm_campaign' }));
});

test('vitals: each vital rated with its split; choosing one charts it and lists pages and elements', async () => {
  const { router } = await renderConsole('/apps/atlas/vitals', 'Vitals');
  const vitals = await screen.findByRole('group', { name: 'Vitals' });
  await waitFor(() => expect(within(vitals).getByRole('button', { name: /^LCP: \d/ })).toBeTruthy());
  for (const v of ['INP', 'CLS', 'FCP', 'TTFB'])
    expect(within(vitals).getByRole('button', { name: new RegExp(`^${v}: `) })).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'LCP over time' })).toBeTruthy();
  await userEvent.click(within(vitals).getByRole('button', { name: /^INP: / }));
  await waitFor(() => expect(router.state.location.search).toMatchObject({ vital: 'inp' }));
  expect(await screen.findByRole('heading', { name: 'INP over time' })).toBeTruthy();
  expect(await screen.findByRole('list', { name: 'Elements behind poor INP' })).toBeTruthy();
  const labels = expectNamed(agent);
  expect(labels).toContain('Elements of');
});

test('vitals: a page row filters by the page', async () => {
  const { router } = await renderConsole('/apps/atlas/vitals', 'Vitals');
  const page = await screen.findByRole('cell', { name: '/search' });
  await userEvent.click(page);
  await waitFor(() =>
    expect(router.state.location.search).toMatchObject({ f: [{ dim: 'page', value: '/search' }] }),
  );
});

test('events: trends list each event; picking one breaks it down by a prop', async () => {
  const { router } = await renderConsole('/apps/atlas/events', 'Events');
  const row = await screen.findByRole('cell', { name: 'search.run' });
  await userEvent.click(row);
  await waitFor(() => expect(router.state.location.search).toMatchObject({ event: 'search.run' }));
  const prop = await screen.findByRole('textbox', { name: 'Prop' });
  await userEvent.type(prop, 'layout{Enter}');
  await waitFor(() => expect(router.state.location.search).toMatchObject({ prop: 'layout' }));
  expect(await screen.findByRole('list', { name: 'search.run by layout' })).toBeTruthy();
});

test('events: a funnel of steps converts, and its steps live in the URL', async () => {
  const { router } = await renderConsole('/apps/atlas/events?tab=funnels', 'Events');
  const funnel = await screen.findByRole('list', { name: 'Funnel' }, { timeout: 10_000 });
  expect(within(funnel).getAllByRole('listitem').length).toBeGreaterThanOrEqual(2);
  expect(within(funnel).getByText('100%')).toBeTruthy();
  const labels = expectNamed(agent);
  for (const label of ['Step 1', 'Step 2', 'Within', 'Remove step 1']) expect(labels).toContain(label);
  const within1d = await agent.act({ steps: [{ ref: 'Within', action: 'setValue', args: ['1 day'] }] });
  expect(within1d.ok, within1d.error?.message).toBe(true);
  await waitFor(() => expect(router.state.location.search).toMatchObject({ within: '1d' }));
  await userEvent.click(screen.getByRole('button', { name: 'Step' }));
  await waitFor(() => expect((router.state.location.search as { steps?: unknown[] }).steps).toHaveLength(3));
});

test('events: retention is a cohort triangle of signed-in users', async () => {
  await renderConsole('/apps/atlas/events?tab=retention', 'Events');
  const table = await screen.findByRole('table', {}, { timeout: 10_000 });
  expect(within(table).getByRole('columnheader', { name: 'Week 0' })).toBeTruthy();
  expect(within(table).getAllByRole('rowheader').length).toBeGreaterThan(1);
  expect(within(table).getAllByText('100%').length).toBeGreaterThan(1);
  const labels = expectNamed(agent);
  for (const label of ['Period', 'Cohort step', 'Return step']) expect(labels).toContain(label);
});

test('a stage without analytics says how to turn it on', async () => {
  await renderConsole('/apps/inbox/analytics', 'Analytics');
  expect(await screen.findByText('No analytics on prod')).toBeTruthy();
});

test('overview: with analytics, visitors and the Core Web Vitals’ p75 link to their pages', async () => {
  await renderConsole('/apps/atlas', /^atlas/);
  expect(await screen.findByRole('link', { name: 'Visitors' })).toBeTruthy();
  for (const vital of ['LCP p75', 'INP p75', 'CLS p75'])
    expect((await screen.findByRole('link', { name: vital })).getAttribute('href')).toMatch(
      /^\/apps\/atlas\/vitals/,
    );
});
