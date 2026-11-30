import { screen, waitFor, within } from '@testing-library/react';
import { createAgent } from '@ui-sdk/react/agent';
import { expect, test } from 'vitest';
import { fetched } from '../test/demo-api.ts';
import { renderConsole } from '../test/render.tsx';

const agent = createAgent();

test('every control on the apps page has a name an agent can find', async () => {
  await renderConsole('/', 'Apps');
  await screen.findByRole('link', { name: 'atlas' });
  const components = agent.snapshot().filter((e) => !e.offPage && e.component !== 'more');
  for (const entry of components)
    expect(entry.label, `${entry.component} ${entry.ref} has no name`).toBeTruthy();
  const labels = components.map((e) => e.label);
  for (const label of ['Filter apps', 'Find…', 'Fold sidebar', 'Account: demo']) {
    expect(labels, `${label} is missing from the snapshot`).toContain(label);
  }
});

test('filtering narrows the list to matching apps', async () => {
  await renderConsole('/', 'Apps');
  await screen.findByRole('link', { name: 'atlas' });
  const result = await agent.act({ steps: [{ ref: 'Filter apps', action: 'setValue', args: ['inbox'] }] });
  expect(result.ok, result.error?.message).toBe(true);
  const table = screen.getByRole('table');
  expect(within(table).getByRole('link', { name: 'inbox' })).toBeTruthy();
  expect(within(table).queryByRole('link', { name: 'atlas' })).toBeNull();
});

test('apps of more than one org show their org, and the list narrows to one org', async () => {
  const { router } = await renderConsole('/', 'Apps');
  const table = await screen.findByRole('table');
  await within(table).findByRole('link', { name: 'atlas' });
  expect(within(table).getByRole('columnheader', { name: 'Org' })).toBeTruthy();
  const notes = within(table).getByRole('link', { name: 'notes' }).closest('tr')!;
  expect(within(notes).getByRole('link', { name: 'kestrel' }).getAttribute('href')).toBe('/orgs/kestrel');
  const narrowed = await agent.act({ steps: [{ ref: 'Org filter', action: 'setValue', args: ['kestrel'] }] });
  expect(narrowed.ok, narrowed.error?.message).toBe(true);
  await waitFor(() => expect(router.state.location.search).toMatchObject({ org: 'kestrel' }));
  await waitFor(() =>
    expect(within(screen.getByRole('table')).queryByRole('link', { name: 'atlas' })).toBeNull(),
  );
  expect(screen.getByRole('heading', { name: '1 app in kestrel' })).toBeTruthy();
  // One org's apps need no column saying which.
  expect(within(screen.getByRole('table')).queryByRole('columnheader', { name: 'Org' })).toBeNull();
});

test('the apps list reads nothing about orgs: their names come with the apps', async () => {
  await renderConsole('/?org=demo', 'Apps');
  const table = await screen.findByRole('table');
  await within(table).findByRole('link', { name: 'atlas' });
  expect(within(table).queryByRole('link', { name: 'notes' })).toBeNull();
  expect(
    fetched.mock.calls.map(([input]) => String(input instanceof Request ? input.url : input)),
  ).not.toContainEqual(expect.stringContaining('/v1/orgs'));
});
