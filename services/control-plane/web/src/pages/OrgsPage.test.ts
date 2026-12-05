import { afterEach, describe, expect, it } from '@effect/vitest';
import { Effect, Schema } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { stageMemory } from '../queries/remembered.ts';
import { currentRoute, unnamedControls, withConsole } from '../testing/console.ts';

/** How many orgs the list had, read back as its next load does. */
const rows = stageMemory('orgs-rows', Schema.Finite);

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

const rowText = (root: Locator.Node, name: string) =>
  Locator.textOf(
    Locator.all(root, HtmlLocator.role('row')).find(
      (row) => Locator.all(row, HtmlLocator.role('link', { name })).length > 0,
    )!,
  );

describe('orgs', () => {
  it.live('an admin sees every org, with their role, its members and its apps', () =>
    withConsole('/orgs', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('link', { name: 'kestrel' })).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        yield* play.expect(HtmlLocator.role('button', { name: 'New org' })).toExist();
        yield* play
          .expect(
            HtmlLocator.role('link', { name: 'Orgs' }).pipe(
              Locator.inside(HtmlLocator.role('navigation', { name: 'Navigation' })),
            ),
          )
          .toHaveAttribute('aria-current', 'page');
        // The demo admin owns kestrel with two others, and sees design-lab without being in it.
        const root = play.root.container;
        expect(rowText(root, 'kestrel')).toContain('Owner');
        expect(rowText(root, 'kestrel')).toContain('rin-okada, demo, sam-ferris');
        expect(rowText(root, 'kestrel')).toMatch(/1$/);
        expect(rowText(root, 'design-lab')).toContain('Admin');
        expect(rowText(root, 'demo')).toMatch(/Owner.*demo.*3$/);
      }),
    ),
  );

  it.live('the list remembers how many orgs it had, so its next load holds as many rows', () => {
    storage();
    return withConsole('/orgs', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('link', { name: 'kestrel' })).toExist();
        const orgs = Locator.all(play.root.container, HtmlLocator.role('row')).length - 1;
        expect(rows.read('orgs')).toBe(orgs);
      }),
    );
  });

  it.live('a member sees only the orgs they belong to', () =>
    withConsole(
      '/orgs',
      (play) =>
        Effect.gen(function* () {
          yield* play.expect(HtmlLocator.role('link', { name: 'design-lab' })).toExist();
          yield* play.expect(HtmlLocator.role('link', { name: 'kestrel' })).toBeAbsent();
          expect(rowText(play.root.container, 'design-lab')).toContain('Member');
          // Platform is for admins.
          yield* play.expect(HtmlLocator.role('link', { name: 'Platform' })).toBeAbsent();
        }),
      { as: 'jo-marsh' },
    ),
  );

  it.live('New org checks the name, makes the org and opens it', () =>
    withConsole('/orgs', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'New org' }));
        const dialog = HtmlLocator.role('dialog', { name: 'New org' });
        const create = HtmlLocator.role('button', { name: 'Create org' }).pipe(Locator.inside(dialog));
        yield* play.expect(create).toHaveAttribute('aria-disabled', 'true');
        yield* play.type(HtmlLocator.role('textbox', { name: 'Name' }), '-acme');
        yield* play
          .expect(Locator.text('starting and ending with a letter or digit').pipe(Locator.inside(dialog)))
          .toExist();
        yield* play.expect(create).toHaveAttribute('aria-disabled', 'true');
        // Half typed isn't wrong yet: a trailing hyphen waits for more.
        yield* play.type(HtmlLocator.role('textbox', { name: 'Name' }), 'acme-');
        yield* play
          .expect(Locator.text('starting and ending with a letter or digit').pipe(Locator.inside(dialog)))
          .toBeAbsent();
        yield* play.expect(create).toHaveAttribute('aria-disabled', 'true');
        // Lowercased as it's typed.
        yield* play.type(HtmlLocator.role('textbox', { name: 'Name' }), 'Acme');
        yield* play.expect(HtmlLocator.role('textbox', { name: 'Name' })).toHaveValue('acme');
        yield* play.type(HtmlLocator.role('textbox', { name: 'Description (optional)' }), 'Client work');
        yield* play.click(create);
        // The new org opens, owned by whoever made it.
        expect((yield* currentRoute)._tag).toBe('Org');
        yield* play.expect(Locator.text('Created acme')).toExist();
        yield* play.expect(HtmlLocator.role('heading', { level: 1, name: /^acme/ })).toExist();
        yield* play.expect(Locator.text('Client work', { exact: true })).toExist();
        yield* play.expect(Locator.text('No apps in acme')).toExist();
      }),
    ),
  );

  it.live('Enter without a name goes to the name', () =>
    withConsole('/orgs', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'New org' }));
        const description = HtmlLocator.role('textbox', { name: 'Description (optional)' });
        yield* play.focus(description);
        yield* play.submit(description);
        yield* play.expect(HtmlLocator.role('textbox', { name: 'Name' })).toBeFocused();
        yield* play.expect(HtmlLocator.role('dialog', { name: 'New org' })).toExist();
      }),
    ),
  );

  it.live('a name taken is said on the name, and the dialog stays open to change it', () =>
    withConsole('/orgs', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'New org' }));
        const name = HtmlLocator.role('textbox', { name: 'Name' });
        yield* play.type(name, 'kestrel');
        yield* play.click(HtmlLocator.role('button', { name: 'Create org' }));
        yield* play.expect(Locator.text("There's already an org named kestrel.")).toExist();
        yield* play.expect(name).toHaveAttribute('aria-invalid', 'true');
        yield* play.expect(name).toBeFocused();
        yield* play
          .expect(HtmlLocator.role('button', { name: 'Create org' }))
          .toHaveAttribute('aria-disabled', 'true');
        // No banner: the server's own sentence stays out of it.
        yield* play.expect(Locator.text('org kestrel already exists')).toBeAbsent();
        yield* play.expect(HtmlLocator.role('dialog', { name: 'New org' })).toExist();
        yield* play.type(name, 'kestrel-2');
        yield* play.expect(name).toHaveAttribute('aria-invalid', false);
      }),
    ),
  );
});
