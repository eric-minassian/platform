import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { createAgent } from '@ui-sdk/react/agent';
import { toast } from '@ui-sdk/react/toast';
import { beforeEach, expect, test } from 'vitest';
import { expectNamed } from '../../test/agent.ts';
import { fetched, resetDemo, signInAs } from '../../test/demo-api.ts';
import { findToast, renderConsole } from '../../test/render.tsx';

const agent = createAgent();

// Each test starts from the demo as it starts, signed in as its admin, with no toast from the last.
beforeEach(() => {
  resetDemo();
  toast.dismiss();
});

const accessCard = () => screen.findByRole('form', { name: 'Access' });

const checked = (card: HTMLElement) =>
  within(card)
    .getAllByRole('radio')
    .find((r) => r.getAttribute('aria-checked') === 'true');

const listed = (card: HTMLElement, name: string) =>
  within(within(card).getByRole('list', { name }))
    .getAllByRole('listitem')
    .map((li) => li.textContent);

const putAccess = (app: string, body: unknown) =>
  fetched(`/v1/apps/${app}/access`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

test('access: the card shows the saved policy, and a saved change reaches the rest of the page', async () => {
  await renderConsole('/apps/notes/settings', 'Settings');
  const card = await accessCard();
  const labels = expectNamed(agent);
  for (const label of [
    'Access',
    'Platform members',
    'Remove jo-marsh',
    'Email addresses',
    'Add address',
    'Remove @example.org',
    'Save access',
  ]) {
    expect(labels).toContain(label);
  }
  for (const name of ['Public', 'Previews protected', 'All stages protected'])
    expect(within(card).getByRole('radio', { name })).toBeTruthy();
  expect(card.textContent).toContain('Members of kestrel and platform admins always get in.');
  expect(card.textContent).toContain(
    'Saving signs everyone out of protected stages until they sign in again.',
  );
  expect(checked(card)?.closest('label')?.textContent).toBe('All stages protected');
  expect(listed(card, 'Platform members let in')).toEqual([expect.stringMatching(/^jo-marsh/)]);
  expect(listed(card, 'Email addresses let in')).toEqual([
    'lena@example.net',
    '@example.orgevery address at example.org',
  ]);
  // A protected prod is left out of the directory.
  const directory = screen.getByRole('heading', { name: 'Public directory' }).closest('section')!;
  expect(directory.textContent).toContain('Not listed: prod is protected');

  const save = within(card).getByRole('button', { name: 'Save access' });
  expect(save.hasAttribute('disabled')).toBe(true);
  const picked = await agent.act({ steps: [{ ref: 'Access', action: 'setValue', args: ['previews'] }] });
  expect(picked.ok, picked.error?.message).toBe(true);
  await waitFor(() => expect(save.hasAttribute('disabled')).toBe(false));
  const saved = await agent.act({ steps: [{ ref: 'Save access', action: 'press' }] });
  expect(saved.ok, saved.error?.message).toBe(true);
  expect(await findToast("Saved notes's access")).toBeTruthy();
  // The app's record is read again: prod is public now, so the directory may list it.
  await waitFor(() => expect(directory.textContent).toContain("Listed: anyone can read prod's description"));
  await waitFor(() => expect(save.hasAttribute('disabled')).toBe(true));
  const app = (await (await fetched('/v1/apps/notes')).json()) as { app: { access: unknown } };
  expect(app.app.access).toEqual({
    protect: 'previews',
    members: ['jo-marsh'],
    emails: ['lena@example.net', '@example.org'],
  });
});

test('access: an address is checked before it goes on the list, and lowercased', async () => {
  await renderConsole('/apps/atlas/settings', 'Settings');
  const card = await accessCard();
  expect(checked(card)?.closest('label')?.textContent).toBe('Previews protected');
  const input = within(card).getByRole<HTMLInputElement>('textbox', { name: 'Email addresses' });
  const type = async (value: string) => {
    const typed = await agent.act({ steps: [{ ref: 'Email addresses', action: 'setValue', args: [value] }] });
    expect(typed.ok, typed.error?.message).toBe(true);
  };
  await type('lena');
  // Enter adds to the list rather than saving the card.
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(
    await within(card).findByText('An address (name@example.com) or a domain (@example.com).'),
  ).toBeTruthy();
  expect(within(card).queryByRole('list', { name: 'Email addresses let in' })).toBeNull();
  await type(' Lena@Example.NET ');
  await waitFor(() =>
    expect(within(card).queryByText('An address (name@example.com) or a domain (@example.com).')).toBeNull(),
  );
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(listed(card, 'Email addresses let in')).toEqual(['lena@example.net']));
  expect(input.value).toBe('');
  // One typed but not added is saved with the rest.
  await type('@Example.org');
  const saved = await agent.act({ steps: [{ ref: 'Save access', action: 'press' }] });
  expect(saved.ok, saved.error?.message).toBe(true);
  expect(await findToast("Saved atlas's access")).toBeTruthy();
  const app = (await (await fetched('/v1/apps/atlas')).json()) as { app: { access: unknown } };
  expect(app.app.access).toEqual({
    protect: 'previews',
    members: [],
    emails: ['lena@example.net', '@example.org'],
  });
  await waitFor(() =>
    expect(listed(card, 'Email addresses let in')).toEqual([
      'lena@example.net',
      '@example.orgevery address at example.org',
    ]),
  );
  // Removing one is a change to save, and Discard puts it back.
  const removed = await agent.act({ steps: [{ ref: 'Remove lena@example.net', action: 'press' }] });
  expect(removed.ok, removed.error?.message).toBe(true);
  expect(listed(card, 'Email addresses let in')).toHaveLength(1);
  await agent.act({ steps: [{ ref: 'Discard access changes', action: 'press' }] });
  await waitFor(() => expect(listed(card, 'Email addresses let in')).toHaveLength(2));
});

test('access: the member picker offers platform members outside the org, and adds them', async () => {
  await renderConsole('/apps/atlas/settings', 'Settings');
  const card = await accessCard();
  const picker = within(card).getByRole('combobox', { name: 'Platform members' });
  // demo's members manage atlas, and admins always get in: the others are offered.
  await waitFor(() => expect(picker.hasAttribute('disabled')).toBe(false));
  expect(picker.textContent).toBe('Add a platform member');
  const added = await agent.act({
    steps: [{ ref: 'Platform members', action: 'setValue', args: ['rin-okada'] }],
  });
  expect(added.ok, added.error?.message).toBe(true);
  await waitFor(() => expect(listed(card, 'Platform members let in')).toEqual(['rin-okada']));
  // The pick went to the list: the field is empty again, and closed.
  expect(picker.textContent).toBe('Add a platform member');
  expect(picker.getAttribute('aria-expanded')).toBe('false');
  // Once on the list, they're not offered again.
  await agent.act({ steps: [{ ref: 'Platform members', action: 'setOpen', args: [true] }] });
  const listbox = await screen.findByRole('listbox');
  expect(within(listbox).queryByRole('option', { name: 'rin-okada' })).toBeNull();
  expect(
    within(listbox)
      .getAllByRole('option')
      .map((o) => o.textContent),
  ).toEqual(['jo-marsh', 'sam-ferris']);
  await agent.act({ steps: [{ ref: 'Platform members', action: 'setOpen', args: [false] }] });
  const saved = await agent.act({ steps: [{ ref: 'Save access', action: 'press' }] });
  expect(saved.ok, saved.error?.message).toBe(true);
  expect(await findToast("Saved atlas's access")).toBeTruthy();
  const app = (await (await fetched('/v1/apps/atlas')).json()) as { app: { access: { members: string[] } } };
  expect(app.app.access.members).toEqual(['rin-okada']);
});

test('access: with every platform member in its org or let in, there is no one to add', async () => {
  await renderConsole('/apps/notes/settings', 'Settings');
  const card = await accessCard();
  const picker = within(card).getByRole('combobox', { name: 'Platform members' });
  await waitFor(() => expect(picker.textContent).toBe('No other platform members'));
  expect(picker.hasAttribute('disabled')).toBe(true);
});

test('access: Public hides the lists, and keeps them for when a stage is protected again', async () => {
  await renderConsole('/apps/notes/settings', 'Settings');
  const card = await accessCard();
  const open = await agent.act({ steps: [{ ref: 'Access', action: 'setValue', args: ['none'] }] });
  expect(open.ok, open.error?.message).toBe(true);
  await waitFor(() => expect(within(card).queryByRole('textbox', { name: 'Email addresses' })).toBeNull());
  expect(within(card).getByRole('button', { name: 'Save access' }).hasAttribute('disabled')).toBe(false);
  await agent.act({ steps: [{ ref: 'Access', action: 'setValue', args: ['all'] }] });
  await waitFor(() => expect(listed(card, 'Email addresses let in')).toHaveLength(2));
  expect(within(card).getByRole('button', { name: 'Save access' }).hasAttribute('disabled')).toBe(true);
});

test("access: the demo API's rules, as the console meets them", async () => {
  const notMember = await putAccess('notes', { protect: 'all', members: ['nobody'], emails: [] });
  expect(notMember.status).toBe(400);
  expect(((await notMember.json()) as { error: { code: string } }).error.code).toBe('not_a_platform_member');
  const platform = await putAccess('platform', { protect: 'all', members: [], emails: [] });
  expect(platform.status).toBe(403);
  // Lists lose their duplicates; logins take the platform's spelling, addresses lowercase.
  const ok = await putAccess('atlas', {
    protect: 'all',
    members: ['Jo-Marsh', 'jo-marsh'],
    emails: ['A@Example.com', 'a@example.com'],
  });
  expect(await ok.json()).toEqual({ protect: 'all', members: ['jo-marsh'], emails: ['a@example.com'] });
  const bad = await putAccess('atlas', { protect: 'all', members: [], emails: ['not an address'] });
  expect(bad.status).toBe(400);
  // An app you can't see is not found.
  signInAs('jo-marsh');
  expect((await putAccess('notes', { protect: 'none', members: [], emails: [] })).status).toBe(404);
});

test('access: protected stages carry a lock where they appear', async () => {
  await renderConsole('/apps/atlas/deployments', 'Deployments');
  const stages = (await screen.findByRole('heading', { name: 'Stages' })).closest('section')!;
  const row = (stage: string) =>
    within(stages)
      .getByRole('link', { name: new RegExp(`^${stage}`) })
      .closest('li')!;
  await waitFor(() => expect(within(row('pr-41')).getByText('Protected')).toBeTruthy());
  expect(within(row('prod')).queryByText('Protected')).toBeNull();
  // The switcher marks the stage too.
  const switcher = agent
    .snapshot()
    .find((c) => c.label === 'atlas, prod: switch app or stage' && c.component !== 'tooltip')!;
  const opened = await agent.act({ steps: [{ ref: switcher.ref, action: 'press' }] });
  expect(opened.ok, opened.error?.message).toBe(true);
  const group = await screen.findByRole('group', { name: 'atlas stages' });
  expect(within(within(group).getByRole('option', { name: /pr-41/ })).getByText('Protected')).toBeTruthy();
  expect(within(within(group).getByRole('option', { name: /prod/ })).queryByText('Protected')).toBeNull();
});

test('access: the apps list marks apps whose prod is protected', async () => {
  await renderConsole('/', 'Apps');
  const row = async (app: string) => (await screen.findByRole('link', { name: app })).closest('tr')!;
  expect(within(await row('notes')).getByText('Prod is protected')).toBeTruthy();
  // atlas protects only its previews.
  expect(within(await row('atlas')).queryByText('Prod is protected')).toBeNull();
});

test('access: a protected stage is marked beside its domain on the Overview', async () => {
  await renderConsole('/apps/notes', /^notes/);
  const domain = await screen.findByText('notes.example.com');
  await waitFor(() =>
    expect(within(domain.closest('dd, div')!.parentElement!).getByText('Protected')).toBeTruthy(),
  );
  expect(agent.snapshot().some((c) => c.label === 'notes, prod (protected): switch app or stage')).toBe(true);
});
