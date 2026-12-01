import { screen, waitFor, within } from '@testing-library/react';
import { createAgent } from '@ui-sdk/react/agent';
import { beforeEach, expect, test } from 'vitest';
import { expectNamed } from '../../test/agent.ts';
import { resetDemo, signInAs } from '../../test/demo-api.ts';
import { findToast, renderConsole } from '../../test/render.tsx';

let approve = false;
const agent = createAgent({ allow: (step) => !step.confirm || approve });

// Each test starts from the demo as it starts, signed in as its admin.
beforeEach(() => {
  approve = false;
  resetDemo();
});

test('secrets: the add form, the missing secret, and each row’s actions', async () => {
  await renderConsole('/apps/atlas/secrets', 'Secrets');
  await screen.findByRole('button', { name: 'Set RANKING_KEY' });
  const labels = expectNamed(agent);
  for (const label of ['Name', 'Value', 'Applies to', 'Actions for FEED_TOKEN', 'Set RANKING_KEY']) {
    expect(labels).toContain(label);
  }
  const value = screen.getByLabelText<HTMLInputElement>('Value');
  expect(value.type, 'a value is typed masked').toBe('password');
  const save = screen.getByRole('button', { name: 'Save' });
  expect(save.hasAttribute('disabled') || save.getAttribute('aria-disabled') === 'true').toBe(true);
});

test('secrets: deleting one asks a person first', async () => {
  approve = false;
  await renderConsole('/apps/atlas/secrets', 'Secrets');
  await screen.findByRole('button', { name: 'Actions for FEED_TOKEN' });
  const opened = await agent.act({
    steps: [{ ref: 'Actions for FEED_TOKEN', action: 'press', args: ['Delete'] }],
  });
  expect(opened.ok, opened.error?.message).toBe(true);
  const dialog = await screen.findByRole('alertdialog');
  expect(dialog.textContent).toContain('FEED_TOKEN');
});

test('settings: each setting saves on its own, once it changed', async () => {
  await renderConsole('/apps/atlas/settings', 'Settings');
  const save = await screen.findByRole('button', { name: 'Save description' });
  const labels = expectNamed(agent);
  for (const label of [
    'Description',
    'Repository',
    'Move to',
    'Save description',
    'Save repository',
    'Move app',
    'Delete app',
  ]) {
    expect(labels).toContain(label);
  }
  expect(save.hasAttribute('disabled')).toBe(true);
  const typed = await agent.act({
    steps: [{ ref: 'Description', action: 'setValue', args: ['Feeds, indexed'] }],
  });
  expect(typed.ok, typed.error?.message).toBe(true);
  await waitFor(() => expect(save.hasAttribute('disabled')).toBe(false));
  expect(screen.getByRole('button', { name: 'Save repository' }).hasAttribute('disabled')).toBe(true);
  // plat.config.ts decides the listing, so it's said here, not set.
  const directory = screen.getByRole('heading', { name: 'Public directory' }).closest('section')!;
  expect(directory.textContent).toMatch(/^Public directoryListed: anyone can read prod's description/);
  expect(within(directory).getByRole('link', { name: '/v1/public/apps' })).toBeTruthy();
});

test('cost: the month so far, the days, and what each compute mode would cost', async () => {
  await renderConsole('/apps/atlas/cost', 'Cost');
  expect(await screen.findByRole('heading', { name: 'Cost per day' })).toBeTruthy();
  expect(within(document.body).getByText('Month to date')).toBeTruthy();
  expectNamed(agent);
});

test('settings: moving the app to another org names who gains and loses it', async () => {
  approve = true;
  await renderConsole('/apps/atlas/settings', 'Settings');
  const card = (await screen.findByRole('heading', { name: 'Org' })).closest('section')!;
  expect(within(card).getByRole('link', { name: 'demo' }).getAttribute('href')).toBe('/orgs/demo');
  expect(within(card).getByRole('button', { name: 'Move app' }).hasAttribute('disabled')).toBe(true);
  // Picking an org is possible once the orgs you're in and your role are read.
  await waitFor(() =>
    expect(within(card).getByRole('combobox', { name: 'Move to' }).hasAttribute('disabled')).toBe(false),
  );
  const opened = await agent.act({
    steps: [
      { ref: 'Move to', action: 'setValue', args: ['kestrel'] },
      { ref: 'Move app', action: 'press' },
    ],
  });
  expect(opened.ok, opened.error?.message).toBe(true);
  const dialog = await screen.findByRole('alertdialog', { name: 'Move atlas to kestrel?' });
  await waitFor(() => expect(dialog.textContent).toContain('Gain accessrin-okada, sam-ferris'));
  expect(dialog.textContent).toContain('Lose accessNobody');
  const moved = await agent.act({
    steps: [{ ref: 'Move atlas to kestrel?', action: 'press', args: ['Move to kestrel'] }],
  });
  expect(moved.ok, moved.error?.message).toBe(true);
  expect(await findToast('Moved atlas to kestrel')).toBeTruthy();
  await waitFor(() => expect(within(card).getByRole('link', { name: 'kestrel' })).toBeTruthy());
  // Moving it back takes it from kestrel's other members.
  await agent.act({
    steps: [
      { ref: 'Move to', action: 'setValue', args: ['demo'] },
      { ref: 'Move app', action: 'press' },
    ],
  });
  const back = await screen.findByRole('alertdialog', { name: 'Move atlas to demo?' });
  await waitFor(() => expect(back.textContent).toContain('Lose accessrin-okada, sam-ferris'));
});

test('settings: only owners of its org move an app', async () => {
  signInAs('sam-ferris');
  await renderConsole('/apps/notes/settings', 'Settings');
  const card = (await screen.findByRole('heading', { name: 'Org' })).closest('section')!;
  expect(await within(card).findByText('Only owners of kestrel can move it to another org.')).toBeTruthy();
  expect(within(card).getByRole('combobox', { name: 'Move to' }).hasAttribute('disabled')).toBe(true);
  expect(within(card).getByRole('button', { name: 'Move app' }).hasAttribute('disabled')).toBe(true);
});
