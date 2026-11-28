import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createAgent } from '@ui-sdk/react/agent';
import { expect, test, vi } from 'vitest';
import { expectNamed } from '../../test/agent.ts';
import { renderConsole } from '../../test/render.tsx';

const agent = createAgent();

/**
 * rrweb rebuilds a recording into a sandboxed iframe, which jsdom can't
 * provide; this stands in for its replayer with the clock the player drives.
 */
vi.mock('@rrweb/replay', () => ({
  Replayer: class {
    private offset = 0;
    private readonly start: number;
    private readonly end: number;
    constructor(events: ReadonlyArray<{ timestamp: number }>) {
      this.start = events[0]!.timestamp;
      this.end = events.at(-1)!.timestamp;
    }
    on() {
      return this;
    }
    getMetaData() {
      return { startTime: this.start, endTime: this.end, totalTime: this.end - this.start };
    }
    getCurrentTime() {
      return this.offset;
    }
    play(offset = this.offset) {
      this.offset = offset;
    }
    pause(offset = this.offset) {
      this.offset = offset;
    }
    setConfig() {}
    destroy() {}
  },
}));

test('sessions: filters live in the URL, and a session opens with its moment', async () => {
  const { router } = await renderConsole('/apps/atlas/sessions', 'Sessions');
  await screen.findAllByRole('link', { name: /^[A-Z][a-z]{2} \d+, \d\d:\d\d$/ });
  const labels = expectNamed(agent);
  for (const label of ['With errors', 'With replay', 'Page', 'Country', 'Device', 'User hash'])
    expect(labels).toContain(label);
  const filtered = await agent.act({ steps: [{ ref: 'With replay', action: 'setChecked', args: [true] }] });
  expect(filtered.ok, filtered.error?.message).toBe(true);
  await waitFor(() => expect(router.state.location.search).toMatchObject({ f: { replay: true } }));
  const [first] = await screen.findAllByRole('link', { name: /^[A-Z][a-z]{2} \d+, \d\d:\d\d$/ });
  await userEvent.click(first!);
  await waitFor(() => expect(router.state.location.pathname).toMatch(/^\/apps\/atlas\/sessions\/[^/]+$/));
  expect(router.state.location.search).toHaveProperty('at');
});

test('session: its facts, the replay with its controls, and a timeline whose moments play from there', async () => {
  const { router } = await renderConsole(
    '/apps/atlas/sessions?f=%7B%22replay%22%3Atrue%2C%22errors%22%3Atrue%7D',
    'Sessions',
  );
  const [first] = await screen.findAllByRole('link', { name: /^[A-Z][a-z]{2} \d+, \d\d:\d\d$/ });
  await userEvent.click(first!);
  await screen.findByRole('heading', { level: 1, name: /^Session / });
  const timeline = await screen.findByRole('list', { name: 'Session timeline' });
  expect(within(timeline).getAllByText(/^Viewed/).length).toBeGreaterThan(0);
  // A server request links its trace; a browser error links its group.
  expect(within(timeline).getAllByRole('link', { name: /^Trace of / }).length).toBeGreaterThan(0);
  const error = within(timeline).getByRole('link', { name: /^TypeError: / });
  expect(error.getAttribute('href')).toContain('fp=fp_health');
  const replay = screen.getByRole('region', { name: 'Replay' });
  expect(within(replay).getByRole('combobox', { name: 'Speed' })).toBeTruthy();
  // The chunks load, then it plays and pauses, and a moment on the timeline plays from there.
  const play = await within(replay).findByRole('button', { name: 'Play' });
  await waitFor(() =>
    expect(play.hasAttribute('disabled') || play.hasAttribute('data-disabled')).toBe(false),
  );
  await userEvent.click(play);
  await userEvent.click(await within(replay).findByRole('button', { name: 'Pause' }));
  const moments = within(timeline).getAllByRole('button', { name: /^Play from / });
  const last = moments.at(-1)!;
  const at = last.textContent;
  await userEvent.click(last);
  await waitFor(() =>
    expect(within(replay).getByRole('slider', { name: 'Position' }).getAttribute('aria-valuetext')).toMatch(
      new RegExp(`^${at} of `),
    ),
  );
  const labels = expectNamed(agent);
  for (const label of ['View logs', 'Copy id', 'Skip idle']) expect(labels).toContain(label);
  expect(router.state.location.pathname).toMatch(/^\/apps\/atlas\/sessions\//);
});

test('errors: a source filter, and a browser error shows its page, browser and session', async () => {
  const { router } = await renderConsole('/apps/atlas/errors', 'Errors');
  const changed = await agent.act({ steps: [{ ref: 'Source', action: 'setValue', args: ['Browser'] }] });
  expect(changed.ok, changed.error?.message).toBe(true);
  await waitFor(() => expect(router.state.location.search).toMatchObject({ source: 'browser' }));
  const detail = await screen.findByRole('region', { name: 'TypeError' });
  expect(within(detail).getByText('Page')).toBeTruthy();
  expect(within(detail).getByText(/Chrome|Safari|Firefox|Edge/)).toBeTruthy();
  const session = await within(detail).findByRole('link', { name: 'View session' });
  expect(session.getAttribute('href')).toMatch(/^\/apps\/atlas\/sessions\/[^/?]+\?/);
  await agent.act({ steps: [{ ref: 'Source', action: 'setValue', args: ['Server'] }] });
  await waitFor(() =>
    expect(screen.queryByRole('region', { name: 'TypeError' })?.textContent ?? '').not.toContain('Browser'),
  );
});

test('logs: the browser stream is one of the stage’s streams', async () => {
  // An hour's lines are enough, and quick for the demo to make.
  await renderConsole('/apps/atlas/logs?range=1h', 'Logs');
  expect(await screen.findByRole('checkbox', { name: 'browser' })).toBeTruthy();
});

test('traces: page views start traces, and their waterfall holds the calls they made', async () => {
  const { router } = await renderConsole('/apps/atlas/traces?range=1h', 'Traces');
  const picked = await agent.act({ steps: [{ ref: 'Kind', action: 'setValue', args: ['Page views'] }] });
  expect(picked.ok, picked.error?.message).toBe(true);
  await waitFor(() => expect(router.state.location.search).toMatchObject({ f: { kind: 'view' } }));
  const [first] = await screen.findAllByRole('link', { name: /^view ?\// });
  await userEvent.click(first!);
  const waterfall = await screen.findByRole('treegrid');
  expect(within(waterfall).getAllByRole('row').length).toBeGreaterThan(1);
  expect(await screen.findByText('Page view')).toBeTruthy();
});
