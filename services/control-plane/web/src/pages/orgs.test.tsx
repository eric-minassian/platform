import { screen, waitFor, within } from '@testing-library/react';
import { createAgent } from '@ui-sdk/react/agent';
import { beforeEach, expect, test } from 'vitest';
import { expectNamed } from '../test/agent.ts';
import { resetDemo, signInAs } from '../test/demo-api.ts';
import { findToast, renderConsole } from '../test/render.tsx';

// A person approves what these tests confirm.
const agent = createAgent({ allow: () => true });

// Each test starts from the demo's orgs, signed in as its admin.
beforeEach(resetDemo);

const rowOf = (name: string) => screen.getByRole('link', { name }).closest('tr')!;

test('orgs: an admin sees every org, with their role, its members and its apps', async () => {
  await renderConsole('/orgs', 'Orgs');
  await screen.findByRole('link', { name: 'kestrel' });
  const labels = expectNamed(agent);
  expect(labels).toContain('New org');
  expect(labels).toContain('Orgs');
  expect(screen.getByRole('link', { name: 'Orgs', current: 'page' })).toBeTruthy();
  // The demo admin owns kestrel with two others, and sees design-lab without being in it.
  await waitFor(() => expect(rowOf('kestrel').textContent).toContain('Owner'));
  const kestrel = rowOf('kestrel');
  expect(kestrel.textContent).toContain('rin-okada, demo, sam-ferris');
  expect(within(kestrel).getAllByRole('cell').at(-1)!.textContent).toBe('1');
  expect(rowOf('design-lab').textContent).toContain('Admin');
  expect(rowOf('demo').textContent).toMatch(/Owner.*demo.*3$/);
});

test('orgs: a member sees only the orgs they belong to', async () => {
  signInAs('jo-marsh');
  await renderConsole('/orgs', 'Orgs');
  await screen.findByRole('link', { name: 'design-lab' });
  expect(screen.queryByRole('link', { name: 'kestrel' })).toBeNull();
  await waitFor(() => expect(rowOf('design-lab').textContent).toContain('Member'));
  // Platform is for admins.
  expect(screen.queryByRole('link', { name: 'Platform' })).toBeNull();
});

test('orgs: New org checks the name, makes the org and opens it', async () => {
  const { router } = await renderConsole('/orgs', 'Orgs');
  await screen.findByRole('link', { name: 'kestrel' });
  const opened = await agent.act({ steps: [{ ref: 'New org', action: 'press' }] });
  expect(opened.ok, opened.error?.message).toBe(true);
  const dialog = await screen.findByRole('dialog', { name: 'New org' });
  const create = within(dialog).getByRole('button', { name: 'Create org' });
  expect(create.hasAttribute('disabled')).toBe(true);
  const bad = await agent.act({ steps: [{ ref: 'Name', action: 'setValue', args: ['-acme'] }] });
  expect(bad.ok, bad.error?.message).toBe(true);
  expect(await within(dialog).findByText(/starting and ending with a letter or digit/)).toBeTruthy();
  expect(create.hasAttribute('disabled')).toBe(true);
  const made = await agent.act({
    steps: [
      { ref: 'Name', action: 'setValue', args: ['Acme'] },
      { ref: 'Description (optional)', action: 'setValue', args: ['Client work'] },
      { ref: 'Create org', action: 'press' },
    ],
  });
  expect(made.ok, made.error?.message).toBe(true);
  // Lowercased as it's typed; the new org opens (its page loads on demand), owned by whoever made it.
  await waitFor(() => expect(router.state.location.pathname).toBe('/orgs/acme'), { timeout: 10_000 });
  expect(await findToast('Created acme')).toBeTruthy();
  expect(await screen.findByRole('heading', { level: 1, name: /^acme/ }, { timeout: 10_000 })).toBeTruthy();
  expect(await screen.findByText('Client work')).toBeTruthy();
  expect(await screen.findByText('No apps in acme')).toBeTruthy();
});

test('orgs: a name taken is refused, and the dialog stays open to change it', async () => {
  await renderConsole('/orgs', 'Orgs');
  await screen.findByRole('link', { name: 'kestrel' });
  const tried = await agent.act({
    steps: [
      { ref: 'New org', action: 'press' },
      { ref: 'Name', action: 'setValue', args: ['kestrel'] },
      { ref: 'Create org', action: 'press' },
    ],
  });
  expect(tried.ok, tried.error?.message).toBe(true);
  expect(await screen.findByText('org kestrel already exists')).toBeTruthy();
  expect(screen.getByRole('dialog', { name: 'New org' })).toBeTruthy();
});
