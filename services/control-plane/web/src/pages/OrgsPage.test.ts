import { afterEach, describe, expect, it } from '@effect/vitest';
import { Effect, Schema } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { stageMemory } from '../queries/remembered.ts';
import {
  confirmButton,
  currentRoute,
  linksToNowhere,
  unnamedControls,
  withConsole,
} from '../testing/console.ts';
import { forgetsLocal, keepsLocal } from '../testing/storage.ts';

/** How many orgs the list had, read back as its next load does. */
const rows = stageMemory('orgs-rows', Schema.Finite);

afterEach(forgetsLocal);

const main = HtmlLocator.role('main');
const button = (name: string) => HtmlLocator.role('button', { name });
const orgLink = (name: string) => HtmlLocator.role('link', { name }).pipe(Locator.inside(main));
const name = HtmlLocator.role('textbox', { name: 'Org name' });

const rowText = (root: Locator.Node, org: string) =>
  Locator.textOf(
    Locator.all(root, HtmlLocator.role('row')).find(
      (row) => Locator.all(row, HtmlLocator.role('link', { name: org })).length > 0,
    )!,
  );

describe('orgs', () => {
  it.live('an admin sees every org, with their role, its members and its apps', () =>
    withConsole('/orgs', (play) =>
      Effect.gen(function* () {
        yield* play.expect(orgLink('kestrel')).toExist();
        const root = play.root.container;
        expect(unnamedControls(root)).toEqual([]);
        expect(linksToNowhere(root)).toEqual([]);
        yield* play.expect(orgLink('kestrel')).toHaveAttribute('href', '/orgs/kestrel');
        // The demo admin owns kestrel with two others, and sees design-lab without being in it.
        expect(rowText(root, 'kestrel')).toMatch(/Notes, shared with the writing group.*Owner3notes/);
        expect(rowText(root, 'design-lab')).toMatch(/Admin2moodboard/);
        expect(rowText(root, 'demo')).toMatch(/Personal org of demo.*Owner1.*atlas/);
      }),
    ),
  );

  it.live('a member sees only the orgs they belong to', () =>
    withConsole(
      '/orgs',
      (play) =>
        Effect.gen(function* () {
          yield* play.expect(orgLink('design-lab')).toExist();
          yield* play.expect(orgLink('kestrel')).toBeAbsent();
          expect(rowText(play.root.container, 'design-lab')).toContain('Member');
          // Platform is for admins.
          yield* play.expect(HtmlLocator.role('link', { name: 'Platform' })).toBeAbsent();
        }),
      { as: 'jo-marsh' },
    ),
  );

  it.live('the list remembers how many orgs it had, so its next load holds as many rows', () => {
    keepsLocal();
    return withConsole('/orgs', (play) =>
      Effect.gen(function* () {
        yield* play.expect(orgLink('kestrel')).toExist();
        expect(rows.read('orgs')).toBe(3);
      }),
    );
  });

  it.live('searching narrows them by name or by what they are for', () =>
    withConsole('/orgs', (play) =>
      Effect.gen(function* () {
        const search = HtmlLocator.role('searchbox', { name: 'Filter orgs' });
        yield* play.type(search, 'writing');
        yield* play.expect(orgLink('kestrel')).toExist();
        yield* play.expect(orgLink('demo')).toBeAbsent();
        expect((yield* currentRoute).search).toMatchObject({ q: 'writing' });
        yield* play.type(search, 'billing');
        yield* play.expect(Locator.text('No orgs match “billing”')).toExist();
        yield* play.click(button('Clear filters'));
        yield* play.expect(orgLink('demo')).toExist();
      }),
    ),
  );

  it.live('a new org is named in its row, reviewed, and lands in the list', () =>
    withConsole('/orgs', (play) =>
      Effect.gen(function* () {
        yield* play.click(button('New org'));
        yield* play.expect(name).toBeFocused();
        const create = button('Create org').pipe(Locator.inside(main));
        yield* play.expect(create).toHaveAttribute('title', 'Name the org first');
        yield* play.type(name, '-acme');
        yield* play.expect(name).toHaveAttribute('aria-invalid', 'true');
        yield* play.expect(Locator.text('starting and ending with a letter or digit')).toExist();
        // Half typed isn't wrong yet: a trailing hyphen waits for more, until it's submitted.
        yield* play.type(name, 'acme-');
        yield* play.expect(name).toHaveAttribute('aria-invalid', false);
        yield* play.expect(create).toHaveAttribute('aria-disabled', 'true');
        yield* play.submit(name);
        yield* play.expect(name).toHaveAttribute('aria-invalid', 'true');
        yield* play.expect(HtmlLocator.role('alertdialog')).toBeAbsent();
        // Lowercased as it's typed.
        yield* play.type(name, 'Acme');
        yield* play.expect(name).toHaveValue('acme');
        yield* play.submit(name);
        yield* play
          .expect(HtmlLocator.role('alertdialog', { name: 'Create acme' }))
          .toHaveText(/new org · no apps.*You become its only owner/);
        yield* play.click(confirmButton(/^Create org/));
        yield* play.expect(Locator.text('Created acme')).toExist();
        expect(rowText(play.root.container, 'acme')).toMatch(/Owner1None/);
        yield* play.expect(orgLink('acme')).toBeFocused();
        yield* play.expect(name).toBeAbsent();
      }),
    ),
  );

  it.live('⌘K’s "New org" opens the row, and Escape puts it away', () =>
    withConsole('/orgs?new=true', (play) =>
      Effect.gen(function* () {
        yield* play.expect(name).toBeFocused();
        expect((yield* currentRoute).search).not.toHaveProperty('new');
        yield* play.keydown(name, 'Escape');
        yield* play.expect(name).toBeAbsent();
        yield* play.expect(button('New org')).toBeFocused();
      }),
    ),
  );

  it.live('a name another org has is said on the name, before and after the API says so', () =>
    withConsole(
      '/orgs?new=true',
      (play) =>
        Effect.gen(function* () {
          yield* play.type(name, 'design-lab');
          yield* play.expect(Locator.text('design-lab is taken.')).toExist();
          // An org this member isn't in, which only the API knows of.
          yield* play.type(name, 'kestrel');
          yield* play.submit(name);
          yield* play.click(confirmButton(/^Create org/));
          yield* play
            .expect(HtmlLocator.role('alertdialog', { name: 'Create kestrel' }))
            .toHaveText(/kestrel is taken\./);
          yield* play.click(button('Cancel').pipe(Locator.inside(HtmlLocator.role('alertdialog'))));
          yield* play.expect(name).toHaveAttribute('aria-invalid', 'true');
          yield* play.type(name, 'kestrel-2');
          yield* play.expect(name).toHaveAttribute('aria-invalid', false);
        }),
      { as: 'jo-marsh' },
    ),
  );
});
