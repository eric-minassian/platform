import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createAgent } from '@ui-sdk/react/agent';
import { expect, test, vi } from 'vitest';
import { expectNamed } from '../../test/agent.ts';
import { renderConsole } from '../../test/render.tsx';

let approve = false;
const agent = createAgent({ allow: (step) => !step.confirm || approve });
// Watched from before the API client first reads `fetch`, which it keeps.
const fetched = vi.spyOn(globalThis, 'fetch');

test('flags: every flag with its switch, rules, exposures and experiment; a dropped one can be deleted', async () => {
  await renderConsole('/apps/atlas/flags', 'Flags');
  for (const name of ['new-ranking', 'source-health', 'search-layout', 'digest-preview'])
    expect(await screen.findByRole('link', { name })).toBeTruthy();
  const dropped = screen.getByRole('link', { name: 'digest-preview' }).closest('tr')!;
  expect(within(dropped).getByText('Not declared')).toBeTruthy();
  // A switch that can't be used says why, beside it.
  const held = within(dropped).getByRole('switch', { name: 'digest-preview on' });
  expect(held.hasAttribute('data-disabled')).toBe(true);
  expect(held.getAttribute('aria-describedby')).toBeTruthy();
  expect(within(dropped).getByText('Not served')).toBeTruthy();
  const split = screen.getByRole('link', { name: 'search-layout' }).closest('tr')!;
  expect(within(split).getByText('Held on by its experiment')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Experiment running' })).toBeTruthy();
  const labels = expectNamed(agent);
  for (const label of ['new-ranking on', 'search-layout on', 'Delete digest-preview'])
    expect(labels).toContain(label);
  await agent.act({ steps: [{ ref: 'Delete digest-preview', action: 'press' }] });
  expect((await screen.findByRole('alertdialog')).textContent).toContain('digest-preview');
});

test('flags: turning a flag off asks first, and needs a person', async () => {
  approve = false;
  await renderConsole('/apps/atlas/flags', 'Flags');
  const toggle = await screen.findByRole('switch', { name: 'new-ranking on' });
  expect(toggle.getAttribute('aria-checked')).toBe('true');
  await userEvent.click(toggle);
  const dialog = await screen.findByRole('alertdialog', { name: 'Turn new-ranking off on prod?' });
  expect(dialog.textContent).toContain('Its rollout and overrides are kept');
  const refused = await agent.act({
    steps: [{ ref: 'Turn new-ranking off on prod?', action: 'press', args: ['Turn new-ranking off'] }],
  });
  expect(refused.ok).toBe(false);
  await userEvent.click(within(dialog).getByRole('button', { name: 'Turn new-ranking off' }));
  expect(await screen.findByText('new-ranking is off on prod')).toBeTruthy();
  await waitFor(() =>
    expect(screen.getByRole('switch', { name: 'new-ranking on' }).getAttribute('aria-checked')).toBe('false'),
  );
});

test('flag: rules change after a confirmation that says what changes', async () => {
  approve = true;
  await renderConsole('/apps/atlas/flags/new-ranking', 'new-ranking');
  const add = await screen.findByRole('textbox', { name: 'Email or user hash' });
  await userEvent.type(add, 'Ada@Example.com{Enter}');
  expect(await screen.findByText('ada@example.com')).toBeTruthy();
  const asked = await agent.act({ steps: [{ ref: 'Save rules', action: 'press' }] });
  expect(asked.ok, asked.error?.message).toBe(true);
  const dialog = await screen.findByRole('alertdialog', { name: 'Change new-ranking’s rules on prod?' });
  expect(dialog.textContent).toContain('1 user pinned');
  const saved = await agent.act({
    steps: [{ ref: 'Change new-ranking’s rules on prod?', action: 'press', args: ['Save rules'] }],
  });
  expect(saved.ok, saved.error?.message).toBe(true);
  expect(await screen.findByText('Saved new-ranking’s rules')).toBeTruthy();
  expect(await screen.findByRole('button', { name: 'Unpin ada@example.com' })).toBeTruthy();
});

test('flag: a running experiment shows each variant against the control, and stopping it asks what ships', async () => {
  approve = false;
  fetched.mockClear();
  await renderConsole('/apps/atlas/flags/search-layout', 'search-layout');
  // The experiment sets who gets what: one line in place of the rollout's controls.
  const rules = (await screen.findByRole('heading', { name: 'Rules' })).closest('section')!;
  expect(within(rules).queryByRole('spinbutton', { name: 'Rollout' })).toBeNull();
  expect(within(rules).getByText(/^Split by/).textContent).toBe('Split by x_layout: list 50 · cards 50');
  const experiments = (await screen.findByRole('heading', { name: /^Experiments/ })).closest('section')!;
  const table = await within(experiments).findByRole('table');
  for (const header of [
    'Exposed',
    'Converted',
    'Rate',
    'Lift',
    '95% interval, pts',
    'Chance to beat control',
  ])
    expect(within(table).getByRole('columnheader', { name: header })).toBeTruthy();
  expect(within(table).getByText('Control')).toBeTruthy();
  // Its results came with the list (read here, or by an earlier page of the stage): none of their own.
  const urls = fetched.mock.calls.map(([input]) => String(input instanceof Request ? input.url : input));
  expect(urls.filter((u) => u.includes('/experiments/x_layout'))).toEqual([]);
  // One runs at a time: no starting another.
  expect(within(experiments).queryByRole('button', { name: 'Start experiment' })).toBeNull();
  await agent.act({ steps: [{ ref: 'Stop experiment', action: 'press' }] });
  const dialog = await screen.findByRole('alertdialog', { name: 'Stop x_layout?' });
  expect(within(dialog).getByText(/^Results stay on this page\. After stopping,/).textContent).toBe(
    'Results stay on this page. After stopping, search-layout:',
  );
  expect(within(dialog).getAllByRole('radio').length).toBe(3);
  // Decided: stopping ships the winner unless told otherwise.
  expect(
    within(dialog)
      .getByRole('radio', { name: /Ships cards/ })
      .getAttribute('aria-checked'),
  ).toBe('true');
  const refused = await agent.act({
    steps: [{ ref: 'Stop x_layout?', action: 'press', args: ['Stop and ship cards'] }],
  });
  expect(refused.ok).toBe(false);
});

test('flag: one the live deployment dropped shows its kept rules without editing them, and can be deleted', async () => {
  await renderConsole('/apps/atlas/flags/digest-preview', /^digest-preview/);
  const rules = (await screen.findByRole('heading', { name: 'Rules' })).closest('section')!;
  expect(within(rules).getByText('10% get true')).toBeTruthy();
  expect(within(rules).getByText('ada@example.com')).toBeTruthy();
  expect(within(rules).queryByRole('spinbutton')).toBeNull();
  expect(within(rules).queryByRole('textbox')).toBeNull();
  expect(within(rules).queryByRole('button')).toBeNull();
  expect(screen.getByRole('button', { name: 'Delete digest-preview' })).toBeTruthy();
  // Nothing can run on it: one line in the Experiments panel says so.
  const experiments = (await screen.findByRole('heading', { name: 'Experiments' })).closest('section')!;
  expect(experiments.textContent).toBe('ExperimentsOnly a declared flag can run one.');
});

test('flag: starting an experiment takes a goal, a split and a rollout, and a person', async () => {
  approve = false;
  const { router } = await renderConsole('/apps/atlas/flags/source-health', 'source-health');
  // Its stopped experiment stays listed.
  expect(await screen.findByRole('heading', { name: 'Past experiments' })).toBeTruthy();
  await userEvent.click(await screen.findByRole('button', { name: 'Start experiment' }));
  const dialog = await screen.findByRole('dialog');
  const labels = expectNamed(agent);
  for (const label of ['Goal', 'Weight of false', 'Weight of true', 'In the experiment'])
    expect(labels).toContain(label);
  const goal = await agent.act({ steps: [{ ref: 'Goal', action: 'setValue', args: ['item.saved'] }] });
  expect(goal.ok, goal.error?.message).toBe(true);
  const start = within(dialog).getByRole('button', { name: 'Start experiment' });
  expect(start.getAttribute('data-agent-confirm')).toBe('Start experiment');
  await userEvent.click(start);
  expect(await screen.findByText(/^Started \S+ on source-health$/)).toBeTruthy();
  await waitFor(() => expect(router.state.location.search).toHaveProperty('experiment'));
  expect(await screen.findByRole('button', { name: 'Stop experiment' })).toBeTruthy();
});
