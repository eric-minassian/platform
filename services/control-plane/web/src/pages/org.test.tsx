import { RegistryProvider } from '@effect/atom-react';
import { createMemoryHistory } from '@tanstack/react-router';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import { createAgent } from '@ui-sdk/react/agent';
import { beforeEach, expect, test } from 'vitest';
import { App } from '../app.tsx';
import { createConsoleRouter } from '../router.tsx';
import { expectNamed } from '../test/agent.ts';
import { resetDemo, signInAs } from '../test/demo-api.ts';
import { renderConsole } from '../test/render.tsx';

// A person approves what these tests confirm.
const agent = createAgent({ allow: () => true });

// Each test starts from the demo's orgs, signed in as its admin.
beforeEach(resetDemo);

const members = () => {
  const table = within(screen.getByRole('heading', { name: 'Members' }).closest('section')!).getByRole(
    'table',
  );
  return within(table)
    .getAllByRole('row')
    .slice(1)
    .map((r) => r.textContent);
};

test('org: an owner sees its apps and members, and manages it', async () => {
  await renderConsole('/orgs/kestrel', /^kestrel/);
  await screen.findByRole('heading', { name: 'Members' });
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('kestrelOwner');
  expect(screen.getByText('Notes, shared with the writing group')).toBeTruthy();
  const apps = within(screen.getByRole('heading', { name: 'Apps' }).closest('section')!);
  expect(apps.getByRole('link', { name: /^notes/ }).getAttribute('href')).toBe('/apps/notes');
  // Owners first, then by login.
  await waitFor(() =>
    expect(members()).toEqual([
      expect.stringMatching(/^demoyouOwner/),
      expect.stringMatching(/^rin-okadaOwner/),
      expect.stringMatching(/^sam-ferrisMember/),
    ]),
  );
  const labels = expectNamed(agent);
  for (const label of [
    'Add member',
    'Actions for rin-okada',
    'Actions for demo',
    'Description',
    'GitHub account',
    'Save description',
    'Save github account',
    'Delete org',
    'Leave org',
  ]) {
    expect(labels).toContain(label);
  }
  // An org with apps can't be deleted; the card says what to do first.
  expect(screen.getByRole('button', { name: 'Delete org' }).hasAttribute('disabled')).toBe(true);
  expect(screen.getByText(/Move or delete its apps first/)).toBeTruthy();
  expect(screen.getByText(/Linked to/).textContent).toBe('Linked to example. Clear it to unlink.');
});

test('org: adding a member offers the platform members not in it', async () => {
  await renderConsole('/orgs/kestrel', /^kestrel/);
  await screen.findByRole('heading', { name: 'Members' });
  const added = await agent.act({
    steps: [
      { ref: 'Add member', action: 'press' },
      { ref: 'Member', action: 'setValue', args: ['jo-marsh'] },
      { ref: 'Role', action: 'setValue', args: ['owner'] },
      { ref: 'Add to kestrel', action: 'press' },
    ],
  });
  expect(added.ok, added.error?.message).toBe(true);
  expect(await screen.findByText('Added jo-marsh to kestrel')).toBeTruthy();
  await waitFor(() => expect(members()).toContainEqual(expect.stringMatching(/^jo-marshOwner/)));
});

test('org: an org keeps an owner; the API says why when asked otherwise', async () => {
  await renderConsole('/orgs/demo', /^demo/);
  await screen.findByRole('heading', { name: 'Members' });
  const tried = await agent.act({
    steps: [{ ref: 'Actions for demo', action: 'press', args: ['Make member'] }],
  });
  expect(tried.ok, tried.error?.message).toBe(true);
  expect(await screen.findByText('demo needs an owner: make someone else one first')).toBeTruthy();
  expect(members()).toEqual([expect.stringMatching(/^demoyouOwner/)]);
});

test('org: removing a member asks first, naming what they lose', async () => {
  await renderConsole('/orgs/kestrel', /^kestrel/);
  await screen.findByRole('heading', { name: 'Members' });
  const opened = await agent.act({
    steps: [{ ref: 'Actions for sam-ferris', action: 'press', args: ['Remove from org'] }],
  });
  expect(opened.ok, opened.error?.message).toBe(true);
  const dialog = await screen.findByRole('alertdialog');
  expect(dialog.textContent).toContain("They'll no longer manage notes");
  const removed = await agent.act({
    steps: [{ ref: 'Remove sam-ferris from kestrel?', action: 'press', args: ['Remove member'] }],
  });
  expect(removed.ok, removed.error?.message).toBe(true);
  expect(await screen.findByText('Removed sam-ferris from kestrel')).toBeTruthy();
  await waitFor(() => expect(members()).toHaveLength(2));
});

test('org: one without apps is deleted once its name is typed', async () => {
  const { router } = await renderConsole('/orgs/design-lab', /^design-lab/);
  await screen.findByText('No apps in design-lab');
  const del = screen.getByRole('button', { name: 'Delete org' });
  await waitFor(() => expect(del.hasAttribute('disabled')).toBe(false));
  const opened = await agent.act({ steps: [{ ref: 'Delete org', action: 'press' }] });
  expect(opened.ok, opened.error?.message).toBe(true);
  const dialog = await screen.findByRole('alertdialog');
  const confirm = within(dialog).getByRole('button', { name: 'Delete design-lab' });
  expect(confirm.hasAttribute('disabled')).toBe(true);
  const done = await agent.act({
    steps: [
      { ref: 'Type design-lab to confirm', action: 'setValue', args: ['design-lab'] },
      { ref: 'Delete design-lab?', action: 'press', args: ['Delete design-lab'] },
    ],
  });
  expect(done.ok, done.error?.message).toBe(true);
  await waitFor(() => expect(router.state.location.pathname).toBe('/orgs'));
  expect(await screen.findByText('Deleted design-lab')).toBeTruthy();
  await screen.findByRole('link', { name: 'kestrel' });
  expect(screen.queryByRole('link', { name: 'design-lab' })).toBeNull();
});

test('org: a member who doesn’t own it sees it as it is, and can leave', async () => {
  signInAs('sam-ferris');
  const { router } = await renderConsole('/orgs/kestrel', /^kestrel/);
  await screen.findByRole('heading', { name: 'Details' });
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('kestrelMember');
  expect(screen.getByText('Owners add and remove members.')).toBeTruthy();
  for (const name of ['Add member', 'Save description', 'Delete org', 'Actions for rin-okada']) {
    expect(screen.queryByRole('button', { name }), name).toBeNull();
  }
  const left = await agent.act({
    steps: [
      { ref: 'Leave org', action: 'press' },
      { ref: 'Leave kestrel?', action: 'press', args: ['Leave kestrel'] },
    ],
  });
  expect(left.ok, left.error?.message).toBe(true);
  await waitFor(() => expect(router.state.location.pathname).toBe('/orgs'));
  expect(await screen.findByText('Left kestrel')).toBeTruthy();
  await screen.findByRole('link', { name: 'design-lab' });
  expect(screen.queryByRole('link', { name: 'kestrel' })).toBeNull();
});

test('org: one you’re not in is not found', async () => {
  signInAs('jo-marsh');
  const router = createConsoleRouter(createMemoryHistory({ initialEntries: ['/orgs/kestrel'] }));
  render(
    <RegistryProvider defaultIdleTTL={400}>
      <App router={router} />
    </RegistryProvider>,
  );
  await act(() => router.load());
  expect(await screen.findByText('Org not found', undefined, { timeout: 10_000 })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'All orgs' })).toBeTruthy();
  await waitFor(() => expect(document.title).toBe('Not found · Platform'));
});
