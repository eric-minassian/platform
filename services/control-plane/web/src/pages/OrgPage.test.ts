import { afterEach, describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { Router } from 'effect/ui';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { shapeMemory } from '../features/orgs/shape.ts';
import {
  confirmButton,
  currentRoute,
  linksToNowhere,
  unnamedControls,
  withConsole,
} from '../testing/console.ts';
import { forgetsLocal, keepsLocal } from '../testing/storage.ts';

afterEach(forgetsLocal);

const main = HtmlLocator.role('main');
const button = (name: string | RegExp) => HtmlLocator.role('button', { name });
const review = (name: string) => HtmlLocator.role('alertdialog', { name });
const picker = HtmlLocator.role('combobox', { name: 'Member to add' });
const header = Locator.className('org-head');

const membersTable = HtmlLocator.role('table', { name: 'Members' });
/** Each member's row, as its text; an avatar's initials lead it. */
const members = (root: Locator.Node) =>
  Locator.all(root, HtmlLocator.role('row').pipe(Locator.inside(membersTable)))
    .slice(1)
    .map((row) => Locator.textOf(row).replace(/\s+/g, ''));

describe('org', () => {
  it.live('an owner sees its apps and members, and manages it', () =>
    withConsole('/orgs/kestrel', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('link', { name: 'notes' }).pipe(Locator.inside(main))).toExist();
        const root = play.root.container;
        yield* play.expect(HtmlLocator.role('heading', { level: 1, name: 'kestrel' })).toExist();
        yield* play.expect(header).toHaveText(/You are an owner.*3 members.*1 app.*github\.com\/example/);
        // Owners first, then by login.
        expect(members(root)).toEqual([
          expect.stringMatching(/demoyouOwner/),
          expect.stringMatching(/rin-okadaOwner/),
          expect.stringMatching(/sam-ferrisMember/),
        ]);
        expect(unnamedControls(root)).toEqual([]);
        expect(linksToNowhere(root)).toEqual([]);
        // An org with apps can't be deleted, and says which to move or delete first.
        yield* play.expect(button('Delete org')).toHaveAttribute('aria-disabled', 'true');
        yield* play
          .expect(HtmlLocator.role('region', { name: 'Delete org' }))
          .toHaveText(/Move or delete notes first\./);
      }),
    ),
  );

  it.live('it remembers its rows, so its next load holds them', () => {
    keepsLocal();
    return withConsole('/orgs/kestrel', (play) =>
      Effect.gen(function* () {
        yield* play.expect(header).toHaveText(/3 members/);
        expect(shapeMemory.read('kestrel')).toEqual({ apps: 1, members: 3, manages: true });
      }),
    );
  });

  it.live('a platform member who isn’t in it is added, once reviewed', () =>
    withConsole('/orgs/kestrel', (play) =>
      Effect.gen(function* () {
        yield* play.click(button('Add member'));
        yield* play.expect(picker).toBeFocused();
        yield* play.expect(button('Add as member')).toHaveAttribute('aria-disabled', 'true');
        // A searchable list: typing narrows it to the member, and Enter takes the first match.
        yield* play.click(picker);
        const search = HtmlLocator.role('combobox', { name: 'Search platform members' });
        yield* play.type(search, 'jo');
        yield* play.keydown(search, 'Enter');
        yield* play.expect(picker).toHaveText(/jo-marsh/);
        yield* play.click(button('Add as member'));
        yield* play
          .expect(review('Add jo-marsh to kestrel'))
          .toHaveText(/Access · kestrel · 3 → 4 members.*can deploy and manage notes on every stage/);
        yield* play.click(confirmButton('Add as member'));
        yield* play.expect(Locator.text('Added jo-marsh to kestrel')).toExist();
        expect(members(play.root.container)).toContainEqual(expect.stringMatching(/jo-marshMember/));
        yield* play.expect(button('Add member')).toBeFocused();

        // Everyone's in now: nobody to pick.
        yield* play.click(button('Add member'));
        yield* play.expect(membersTable).toHaveText(/Every platform member is in kestrel\./);
        yield* play.expect(picker).toBeAbsent();
      }),
    ),
  );

  it.live('Enter opens the member picker, and only an Enter pressed on it', () =>
    withConsole('/orgs/kestrel', (play) =>
      Effect.gen(function* () {
        yield* play.click(button('Add member'));
        const key = { key: 'Enter', code: 'Enter', shift: false, ctrl: false, alt: false, meta: false };
        const up = {
          ...key,
          composing: false,
          repeat: false,
          editable: false,
          selectionStart: null,
          selectionEnd: null,
        };
        // The keyup of the Enter that opened the row lands on the picker: it opens nothing.
        yield* play.fire(picker, 'keyup', up);
        yield* play.expectIgnored();
        yield* play.expect(picker).toHaveAttribute('aria-expanded', 'false');
        yield* play.keydown(picker, 'Enter');
        yield* play.fire(picker, 'keyup', up);
        yield* play.expect(picker).toHaveAttribute('aria-expanded', 'true');
        yield* play.expect(HtmlLocator.role('combobox', { name: 'Search platform members' })).toExist();
      }),
    ),
  );

  it.live('a member’s role is changed, and they’re removed, once reviewed', () =>
    withConsole('/orgs/kestrel', (play) =>
      Effect.gen(function* () {
        const more = button('Change sam-ferris’s role or remove them');
        yield* play.click(more);
        yield* play.click(HtmlLocator.role('menuitem', { name: 'Make an owner' }));
        yield* play
          .expect(review('Make sam-ferris an owner of kestrel'))
          .toHaveText(/Access · kestrel · Member → Owner.*Removed: role.*Member.*Added: role.*Owner/);
        yield* play.click(confirmButton('Make owner'));
        yield* play.expect(Locator.text('Made sam-ferris an owner of kestrel')).toExist();
        expect(members(play.root.container)).toContainEqual(expect.stringMatching(/sam-ferrisOwner/));

        yield* play.click(more);
        yield* play.click(HtmlLocator.role('menuitem', { name: 'Remove from kestrel' }));
        yield* play
          .expect(review('Remove sam-ferris from kestrel'))
          .toHaveText(/kestrel · 3 → 2 members.*loses access to notes at once.*Removed: member.*sam-ferris/);
        yield* play.click(confirmButton('Remove member'));
        yield* play.expect(Locator.text('Removed sam-ferris from kestrel')).toExist();
        expect(members(play.root.container)).toHaveLength(2);
      }),
    ),
  );

  it.live('an org keeps an owner: its last one can neither step down nor leave', () =>
    withConsole('/orgs/demo', (play) =>
      Effect.gen(function* () {
        yield* play.expect(header).toHaveText(/1 member/);
        yield* play.expect(button('Change your role')).toBeAbsent();
        yield* play.expect(button('Leave org')).toBeAbsent();
      }),
    ),
  );

  it.live('its description and GitHub account are saved by one review of both', () =>
    withConsole('/orgs/kestrel', (play) =>
      Effect.gen(function* () {
        const github = HtmlLocator.role('textbox', { name: 'GitHub account' });
        yield* play.type(HtmlLocator.role('textbox', { name: 'Description' }), 'Notes');
        yield* play.type(github, '-acme');
        yield* play.expect(button('Save')).toHaveAttribute('aria-disabled', 'true');
        yield* play.type(github, 'acme');
        yield* play.click(button('Save'));
        yield* play
          .expect(review('Change kestrel'))
          .toHaveText(
            /Access · kestrel · CI deploys from github\.com\/acme.*description.*Notes.*github account.*example.*acme/,
          );
        yield* play.click(confirmButton('Save'));
        yield* play.expect(Locator.text('Saved kestrel')).toExist();
        yield* play.expect(header).toHaveText(/github\.com\/acme/);
        yield* play.expect(button('Save')).toHaveAttribute('aria-disabled', 'true');
        yield* play.expect(button('Discard')).toBeAbsent();
      }),
    ),
  );

  it.live('one without apps is deleted once its name is typed', () =>
    withConsole('/orgs?new=true', (play) =>
      Effect.gen(function* () {
        // One made here: every org of the demo has an app.
        const field = HtmlLocator.role('textbox', { name: 'Org name' });
        yield* play.type(field, 'reading-club');
        yield* play.submit(field);
        yield* play.click(confirmButton(/^Create org/));
        yield* (yield* Router.Router).navigate('/orgs/reading-club');
        yield* play.expect(Locator.text('No apps in reading-club yet')).toExist();
        yield* play.click(button('Delete org'));
        const dialog = review('Delete reading-club');
        const confirm = confirmButton('Delete org');
        yield* play.expect(confirm).toHaveAttribute('aria-disabled', 'true');
        const typed = HtmlLocator.role('textbox').pipe(Locator.inside(dialog));
        // Enter in the field confirms, once what's typed is the name.
        yield* play.type(typed, 'reading-clu');
        yield* play.submit(typed);
        yield* play.expectIgnored();
        yield* play.expect(dialog).toExist();
        yield* play.type(typed, 'reading-club');
        yield* play.submit(typed);
        expect((yield* currentRoute)._tag).toBe('Orgs');
        yield* play.expect(Locator.text('Deleted reading-club')).toExist();
        yield* play.expect(HtmlLocator.role('link', { name: 'reading-club' })).toBeAbsent();
      }),
    ),
  );

  it.live('a member who doesn’t own it sees it as it is, and can leave', () =>
    withConsole(
      '/orgs/kestrel',
      (play) =>
        Effect.gen(function* () {
          yield* play.expect(header).toHaveText(/You are a member/);
          for (const name of ['Add member', 'Save', 'Delete org', /^Change rin-okada/])
            yield* play.expect(button(name)).toBeAbsent();
          yield* play.expect(HtmlLocator.role('textbox', { name: 'Description' })).toBeAbsent();
          yield* play
            .expect(HtmlLocator.role('region', { name: 'General' }))
            .toHaveText(/Notes, shared with the writing group/);
          yield* play.click(button('Leave org'));
          yield* play.expect(review('Leave kestrel')).toHaveText(/You lose access to notes at once/);
          yield* play.click(confirmButton('Leave org'));
          expect((yield* currentRoute)._tag).toBe('Orgs');
          yield* play.expect(Locator.text('Left kestrel')).toExist();
          yield* play.expect(HtmlLocator.role('link', { name: 'kestrel' })).toBeAbsent();
        }),
      { as: 'sam-ferris' },
    ),
  );

  it.live('one you’re not in is not found', () =>
    withConsole(
      '/orgs/kestrel',
      (play) =>
        Effect.gen(function* () {
          yield* play.expect(HtmlLocator.role('heading', { level: 1, name: 'No org kestrel' })).toExist();
          yield* play.expect(HtmlLocator.role('link', { name: 'All orgs' })).toHaveAttribute('href', '/orgs');
          expect(play.root.head().title).toBe('Not found · Platform');
        }),
      { as: 'jo-marsh' },
    ),
  );
});
