import { afterEach, describe, expect, it } from '@effect/vitest';
import { Effect, Schema } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { stageMemory } from '../queries/remembered.ts';
import { confirmButton, currentRoute, unnamedControls, withConsole } from '../testing/console.ts';

const membersTable = HtmlLocator.role('table', { name: 'Members' });
const members = (root: Locator.Node) =>
  Locator.all(root, HtmlLocator.role('row').pipe(Locator.inside(membersTable)))
    .slice(1)
    .map((row) => Locator.textOf(row).replace(/\s+/g, ''));
const heading = (root: Locator.Node) =>
  Locator.textOf(Locator.get(root, HtmlLocator.role('heading', { level: 1 })));

/** What an org's page remembers of it, read back as its next load does. */
const shapes = stageMemory(
  'org',
  Schema.Struct({
    apps: Schema.Finite,
    members: Schema.Finite,
    end: Schema.optional(
      Schema.Struct({ leave: Schema.NullOr(Schema.String), remove: Schema.NullOr(Schema.String) }),
    ),
  }),
);

/** A browser's storage, for the page to remember what it showed in. */
const storage = () => {
  const items: Record<string, string> = {};
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (key: string) => items[key] ?? null,
      setItem: (key: string, value: string) => {
        items[key] = value;
      },
    },
    configurable: true,
    writable: true,
  });
};

afterEach(() => {
  Reflect.deleteProperty(globalThis, 'localStorage');
});

describe('org', () => {
  it.live("it remembers its rows and its last card's words, so its next load holds them", () => {
    storage();
    return withConsole('/orgs/kestrel', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { name: 'Delete org' })).toExist();
        expect(shapes.read('kestrel')).toEqual({
          apps: 1,
          members: 3,
          end: {
            leave: 'As a platform admin, you keep managing it and its apps.',
            remove: 'Move or delete its apps first: notes.',
          },
        });
      }),
    );
  });

  it.live('an owner sees its apps and members, and manages it', () =>
    withConsole('/orgs/kestrel', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { name: 'Members' })).toExist();
        const root = play.root.container;
        expect(heading(root).replace(/\s+/g, '')).toBe('kestrelOwner');
        yield* play.expect(Locator.text('Notes, shared with the writing group', { exact: true })).toExist();
        yield* play
          .expect(
            HtmlLocator.role('link', { name: /^notes/ }).pipe(Locator.and(Locator.className('org-app'))),
          )
          .toHaveAttribute('href', '/apps/notes');
        // Owners first, then by login (avatars' initials lead each row's text).
        expect(members(root)).toEqual([
          expect.stringMatching(/demoyouOwner/),
          expect.stringMatching(/rin-okadaOwner/),
          expect.stringMatching(/sam-ferrisMember/),
        ]);
        expect(unnamedControls(root)).toEqual([]);
        for (const [role, name] of [
          ['button', 'Add member'],
          ['button', 'Actions for rin-okada'],
          ['button', 'Actions for demo'],
          ['textbox', 'Description'],
          ['textbox', 'GitHub account'],
          ['button', 'Save description'],
          ['button', 'Save github account'],
          ['button', 'Delete org'],
          ['button', 'Leave org'],
        ] as const) {
          yield* play.expect(HtmlLocator.role(role, { name })).toExist();
        }
        // An org with apps can't be deleted; the card says what to do first.
        yield* play
          .expect(HtmlLocator.role('button', { name: 'Delete org' }))
          .toHaveAttribute('aria-disabled', 'true');
        yield* play.expect(Locator.text('Move or delete its apps first')).toExist();
        yield* play
          .expect(HtmlLocator.role('form', { name: 'GitHub account' }))
          .toHaveText(/Linked to example\. Clear it to unlink\./);
      }),
    ),
  );

  it.live('adding a member offers the platform members not in it', () =>
    withConsole('/orgs/kestrel', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'Add member' }));
        // A searchable list: typing narrows it to the member, and Enter takes the first match.
        yield* play.click(HtmlLocator.role('combobox', { name: 'Member' }));
        const search = HtmlLocator.role('combobox', { name: 'Search platform members' });
        yield* play.type(search, 'jo');
        yield* play.keydown(search, 'Enter');
        yield* play.expect(HtmlLocator.role('combobox', { name: 'Member' })).toHaveText(/jo-marsh/);
        yield* play.click(HtmlLocator.role('radio', { name: 'Owner' }));
        const popup = Locator.all(
          play.root.container,
          HtmlLocator.role('dialog', { name: 'Add a member to kestrel' }),
        )[0]?.attrs?.id;
        yield* play.click(HtmlLocator.role('button', { name: 'Add to kestrel' }));
        yield* play.expect(Locator.text('Added jo-marsh to kestrel')).toExist();
        expect(members(play.root.container)).toContainEqual(expect.stringMatching(/jo-marshOwner/));
        // The dialog closes as their row lands, and leaves focus on its menu (not on Add member).
        expect(popup).toBeTypeOf('string');
        yield* play
          .expect(HtmlLocator.role('button', { name: 'Actions for jo-marsh' }))
          .toHaveAttribute('data-final-focus', String(popup));

        // Everyone's in now: nothing to pick or add, and the dialog's one button is Close.
        yield* play.click(HtmlLocator.role('button', { name: 'Add member' }));
        yield* play
          .expect(HtmlLocator.role('dialog', { name: 'Add a member to kestrel' }))
          .toHaveText(/Every platform member is in kestrel\./);
        yield* play.expect(HtmlLocator.role('button', { name: 'Close' })).toExist();
        yield* play.expect(HtmlLocator.role('button', { name: 'Add to kestrel' })).toBeAbsent();
        yield* play.expect(HtmlLocator.role('combobox', { name: 'Member' })).toBeAbsent();
      }),
    ),
  );

  it.live('Enter without a member chosen goes to the picker', () =>
    withConsole('/orgs/kestrel', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'Add member' }));
        const dialog = HtmlLocator.role('dialog', { name: 'Add a member to kestrel' });
        yield* play.submit(Locator.tag('form').pipe(Locator.inside(dialog)));
        yield* play.expect(HtmlLocator.role('combobox', { name: 'Member' })).toBeFocused();
        yield* play.expect(dialog).toExist();
      }),
    ),
  );

  it.live('Enter opens the member picker, and only an Enter pressed on it', () =>
    withConsole('/orgs/kestrel', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'Add member' }));
        const picker = HtmlLocator.role('combobox', { name: 'Member' });
        const key = { key: 'Enter', code: 'Enter', shift: false, ctrl: false, alt: false, meta: false };
        const up = {
          ...key,
          composing: false,
          repeat: false,
          editable: false,
          selectionStart: null,
          selectionEnd: null,
        };
        // The keyup of the Enter that opened the dialog lands on the picker: it opens nothing.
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

  it.live('an org keeps an owner; the API says why when asked otherwise', () =>
    withConsole('/orgs/demo', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'Actions for demo' }));
        yield* play.click(HtmlLocator.role('menuitem', { name: 'Make member' }));
        // An admin giving up ownership isn't asked: the API answers.
        yield* play.expect(Locator.text('demo needs an owner: make someone else one first')).toExist();
        expect(members(play.root.container)).toEqual([expect.stringMatching(/demoyouOwner/)]);
      }),
    ),
  );

  it.live('removing a member asks first, naming what they lose', () =>
    withConsole('/orgs/kestrel', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'Actions for sam-ferris' }));
        yield* play.click(HtmlLocator.role('menuitem', { name: 'Remove from org' }));
        const dialog = HtmlLocator.role('alertdialog', { name: 'Remove sam-ferris from kestrel?' });
        yield* play.expect(dialog).toHaveText(/They'll no longer manage notes/);
        yield* play.click(confirmButton('Remove member'));
        yield* play.expect(Locator.text('Removed sam-ferris from kestrel')).toExist();
        expect(members(play.root.container)).toHaveLength(2);
      }),
    ),
  );

  it.live('one without apps is deleted once its name is typed', () =>
    withConsole('/orgs/design-lab', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('No apps in design-lab')).toExist();
        yield* play.click(HtmlLocator.role('button', { name: 'Delete org' }));
        const dialog = HtmlLocator.role('alertdialog', { name: 'Delete design-lab?' });
        const confirm = confirmButton('Delete design-lab');
        yield* play.expect(confirm).toHaveAttribute('aria-disabled', 'true');
        const field = HtmlLocator.role('textbox', { name: 'Type design-lab to confirm' }).pipe(
          Locator.inside(dialog),
        );
        // Enter in the field confirms, once what's typed is the name.
        yield* play.type(field, 'design-la');
        yield* play.submit(field);
        yield* play.expectIgnored();
        yield* play.expect(dialog).toExist();
        yield* play.type(field, 'design-lab');
        yield* play.expect(confirm).toHaveAttribute('aria-disabled', false);
        yield* play.submit(field);
        expect((yield* currentRoute)._tag).toBe('Orgs');
        yield* play.expect(Locator.text('Deleted design-lab')).toExist();
        yield* play.expect(HtmlLocator.role('link', { name: 'kestrel' })).toExist();
        yield* play.expect(HtmlLocator.role('link', { name: 'design-lab' })).toBeAbsent();
      }),
    ),
  );

  it.live("a member who doesn't own it sees it as it is, and can leave", () =>
    withConsole(
      '/orgs/kestrel',
      (play) =>
        Effect.gen(function* () {
          yield* play.expect(HtmlLocator.role('heading', { name: 'Details' })).toExist();
          expect(heading(play.root.container).replace(/\s+/g, '')).toBe('kestrelMember');
          yield* play.expect(Locator.text('Owners add and remove members.')).toExist();
          for (const name of ['Add member', 'Save description', 'Delete org', 'Actions for rin-okada']) {
            yield* play.expect(HtmlLocator.role('button', { name })).toBeAbsent();
          }
          yield* play.click(HtmlLocator.role('button', { name: 'Leave org' }));
          yield* play.click(confirmButton('Leave kestrel'));
          expect((yield* currentRoute)._tag).toBe('Orgs');
          yield* play.expect(Locator.text('Left kestrel')).toExist();
          yield* play.expect(HtmlLocator.role('link', { name: 'design-lab' })).toExist();
          yield* play.expect(HtmlLocator.role('link', { name: 'kestrel' })).toBeAbsent();
        }),
      { as: 'sam-ferris' },
    ),
  );

  it.live("one you're not in is not found", () =>
    withConsole(
      '/orgs/kestrel',
      (play) =>
        Effect.gen(function* () {
          // Named as typed, as a missing flag or trace is, under its name.
          yield* play.expect(HtmlLocator.role('heading', { name: 'kestrel' })).toExist();
          yield* play.expect(Locator.text('No org kestrel')).toExist();
          yield* play.expect(HtmlLocator.role('link', { name: 'All orgs' })).toExist();
          expect(play.root.head().title).toBe('Not found · Platform');
        }),
      { as: 'jo-marsh' },
    ),
  );
});
