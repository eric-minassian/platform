import { resolve } from 'node:path';
import { describe, expect, it } from '@effect/vitest';
import { CSRF_HEADER } from '@ericminassian/platform-core/platform-api';
import { Effect } from 'effect';
import { Router } from 'effect/ui';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import { resetDemo, signInAs, unnamedControls, withConsole } from '../../../testing/console.ts';

// The demo API the console runs over, called directly to read back what a save stored. Server code: a
// computed path, so this project doesn't type-check it.
const demoModule = resolve(import.meta.dirname, '../../../../../src/demo/fetch.ts');
const demo = (await import(/* @vite-ignore */ demoModule)) as {
  readonly demoFetch: (request: Request) => Promise<Response>;
};
const api = (path: string, init: RequestInit = {}) =>
  Effect.promise(() =>
    demo.demoFetch(
      new Request(`http://console.test${path}`, {
        ...init,
        headers: { 'content-type': 'application/json', [CSRF_HEADER]: '1' },
      }),
    ),
  );
const json = (response: Response) => Effect.promise(() => response.json() as Promise<unknown>);
const accessOf = (app: string) =>
  api(`/v1/apps/${app}`).pipe(
    Effect.flatMap(json),
    Effect.map((body) => (body as { readonly app: { readonly access: unknown } }).app.access),
  );
const putAccess = (app: string, body: unknown) =>
  api(`/v1/apps/${app}/access`, { method: 'PUT', body: JSON.stringify(body) });

const button = (name: string | RegExp) => HtmlLocator.role('button', { name });
const card = HtmlLocator.role('form', { name: 'Access' });
const inCard = (locator: Locator.Locator) => locator.pipe(Locator.inside(card));
const radio = (name: string) => inCard(HtmlLocator.role('radio', { name }));
const picker = inCard(HtmlLocator.role('combobox', { name: 'Platform members' }));
const emailField = inCard(HtmlLocator.role('textbox', { name: 'Email addresses' }));
const save = button('Save access');
const addButton = button('Add address');
/** Opens a Settings page from the sidebar, as its link would: the test host doesn't follow links. */
const openPage = (root: Locator.Node, name: string) =>
  Effect.flatMap(Router.Router, (router) => {
    const tab = Locator.get(
      root,
      HtmlLocator.role('link', { name }).pipe(
        Locator.inside(HtmlLocator.role('navigation', { name: 'Navigation' })),
      ),
    );
    return router.navigate(tab.attrs?.href ?? '');
  });
const ADDRESS_ERROR = 'Enter an address like name@example.com, or a domain like @example.com.';

/** The entries of one of the card's lists, as text (a member's row starts with their avatar's initials). */
const listed = (root: Locator.Node, name: string) =>
  Locator.all(
    root,
    HtmlLocator.role('listitem').pipe(Locator.inside(HtmlLocator.role('list', { name }))),
  ).map((item) => Locator.textOf(item));

describe('access', () => {
  it.live('the card shows the saved policy, and a saved change reaches General', () =>
    withConsole('/apps/notes/settings?tab=access', (play) =>
      Effect.gen(function* () {
        yield* play.expect(card).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        // No picker: every other platform member is in kestrel or let in (see below).
        for (const [role, name] of [
          ['button', 'Remove jo-marsh'],
          ['textbox', 'Email addresses'],
          ['button', 'Add address'],
          ['button', 'Remove @example.org'],
          ['button', 'Save access'],
          ['radio', 'Public'],
          ['radio', 'Previews protected'],
          ['radio', 'All stages protected'],
        ] as const) {
          yield* play.expect(inCard(HtmlLocator.role(role, { name }))).toExist();
        }
        yield* play.expect(card).toHaveText(/Members of kestrel and platform admins always get in\./);
        yield* play
          .expect(card)
          .toHaveText(/Saving signs everyone out of protected stages until they sign in again\./);
        yield* play.expect(radio('All stages protected')).toBeChecked();
        const root = play.root.container;
        expect(listed(root, 'Platform members let in')).toEqual([expect.stringMatching(/jo-marsh$/)]);
        expect(listed(root, 'Email addresses let in')).toEqual([
          'lena@example.net',
          '@example.orgevery address at example.org',
        ]);
        // A protected prod is left out of the directory, on General.
        const directory = HtmlLocator.role('region', { name: 'Public directory' });
        yield* openPage(root, 'General');
        yield* play.expect(directory).toHaveText(/Not listed: prod is protected/);
        yield* openPage(root, 'Access');

        yield* play.expect(save).toHaveAttribute('aria-disabled', 'true');
        yield* play.click(radio('Previews protected'));
        yield* play.expect(save).toHaveAttribute('aria-disabled', false);
        yield* play.click(save);
        yield* play.expect(Locator.text('Access saved')).toExist();
        yield* play.expect(save).toHaveAttribute('aria-disabled', 'true');
        expect(yield* accessOf('notes')).toEqual({
          protect: 'previews',
          members: ['jo-marsh'],
          emails: ['lena@example.net', '@example.org'],
        });
        // The app's record is read again: prod is public now, so the directory may list it.
        yield* openPage(root, 'General');
        yield* play.expect(directory).toHaveText(/Listed: anyone can read prod's description/);
      }),
    ),
  );

  it.live('an address is checked before it goes on the list, and lowercased', () =>
    withConsole('/apps/atlas/settings?tab=access', (play) =>
      Effect.gen(function* () {
        yield* play.expect(radio('Previews protected')).toBeChecked();
        yield* play.type(emailField, 'lena');
        // Add waits for an address; pressed anyway, it says what's wrong.
        yield* play.expect(addButton).toHaveAttribute('aria-disabled', 'true');
        yield* play.click(addButton);
        yield* play.expect(inCard(Locator.text(ADDRESS_ERROR))).toExist();
        // Enter adds to the list rather than saving the card.
        yield* play.keydown(emailField, 'Enter');
        yield* play.expect(inCard(Locator.text(ADDRESS_ERROR))).toExist();
        yield* play.expect(emailField).toHaveAttribute('aria-invalid', 'true');
        yield* play.expect(HtmlLocator.role('list', { name: 'Email addresses let in' })).toBeAbsent();
        yield* play.type(emailField, ' Lena@Example.NET ');
        yield* play.expect(inCard(Locator.text(ADDRESS_ERROR))).toBeAbsent();
        yield* play.expect(addButton).toHaveAttribute('aria-disabled', false);
        yield* play.keydown(emailField, 'Enter');
        expect(listed(play.root.container, 'Email addresses let in')).toEqual(['lena@example.net']);
        yield* play.expect(emailField).toHaveValue('');
        // One typed but not added is saved with the rest.
        yield* play.type(emailField, '@Example.org');
        yield* play.click(save);
        yield* play.expect(Locator.text('Access saved')).toExist();
        expect(yield* accessOf('atlas')).toEqual({
          protect: 'previews',
          members: [],
          emails: ['lena@example.net', '@example.org'],
        });
        expect(listed(play.root.container, 'Email addresses let in')).toEqual([
          'lena@example.net',
          '@example.orgevery address at example.org',
        ]);
        // Removing one is a change to save, and Discard puts it back. Focus goes on to the one beside it,
        // and to the address field once none is left.
        yield* play.click(button('Remove lena@example.net'));
        expect(listed(play.root.container, 'Email addresses let in')).toHaveLength(1);
        yield* play.expect(button('Remove @example.org')).toBeFocused();
        yield* play.click(button('Remove @example.org'));
        yield* play.expect(emailField).toBeFocused();
        yield* play.click(button('Discard access changes'));
        expect(listed(play.root.container, 'Email addresses let in')).toHaveLength(2);
      }),
    ),
  );

  it.live('taking the last member off the list hands focus to the member picker', () =>
    withConsole('/apps/notes/settings?tab=access', (play) =>
      Effect.gen(function* () {
        yield* play.click(button('Remove jo-marsh'));
        yield* play.expect(button('Remove jo-marsh')).toBeAbsent();
        // The one removed can be added back, so the picker appears, and focus goes to it.
        yield* play.expect(picker).toBeFocused();
      }),
    ),
  );

  it.live('a bad address left in the field stops the save, and says why', () =>
    withConsole('/apps/atlas/settings?tab=access', (play) =>
      Effect.gen(function* () {
        yield* play.click(radio('All stages protected'));
        yield* play.type(emailField, 'not an address');
        // Nothing says so while it's typed; leaving the field does.
        yield* play.expect(inCard(Locator.text(ADDRESS_ERROR))).toBeAbsent();
        yield* play.focus(emailField);
        yield* play.blur(emailField);
        yield* play.expect(inCard(Locator.text(ADDRESS_ERROR))).toExist();
        yield* play.click(save);
        yield* play.expect(Locator.text('Access saved')).toBeAbsent();
        expect(yield* accessOf('atlas')).toMatchObject({ protect: 'previews' });
      }),
    ),
  );

  it.live('the member picker offers platform members outside the org, and adds them', () =>
    withConsole('/apps/atlas/settings?tab=access', (play) =>
      Effect.gen(function* () {
        // demo's members manage atlas, and admins always get in: the others are offered.
        yield* play.expect(picker).toBeDisabled(false);
        yield* play.expect(picker).toHaveText('Add a platform member');
        yield* play.click(picker);
        yield* play.click(HtmlLocator.role('option', { name: 'rin-okada' }));
        expect(listed(play.root.container, 'Platform members let in')).toEqual([
          expect.stringMatching(/rin-okada$/),
        ]);
        // The pick went to the list: the field is empty again, and closed.
        yield* play.expect(picker).toHaveText('Add a platform member');
        yield* play.expect(picker).toHaveAttribute('aria-expanded', 'false');
        // Once on the list, they're not offered again.
        yield* play.click(picker);
        const options = Locator.all(play.root.container, HtmlLocator.role('option')).map((o) =>
          HtmlLocator.nameOf(play.root.container, o),
        );
        expect(options).toEqual(['jo-marsh', 'sam-ferris']);
        // The Add member picker's search, as on the org page: Escape in it closes the list.
        yield* play.keydown(
          inCard(HtmlLocator.role('combobox', { name: 'Search platform members' })),
          'Escape',
        );
        yield* play.expect(picker).toHaveAttribute('aria-expanded', 'false');
        yield* play.click(save);
        yield* play.expect(Locator.text('Access saved')).toExist();
        expect(yield* accessOf('atlas')).toMatchObject({ members: ['rin-okada'] });
      }),
    ),
  );

  it.live('with every platform member in its org or let in, there is no one to add', () =>
    withConsole('/apps/notes/settings?tab=access', (play) =>
      Effect.gen(function* () {
        // A line says so, rather than a picker with nothing in it.
        yield* play.expect(inCard(Locator.text('No other platform members to add.'))).toExist();
        yield* play.expect(picker).toBeAbsent();
      }),
    ),
  );

  it.live(
    "the platform's members failing to load says so in the picker's place, not as a picker still loading",
    () =>
      withConsole(
        '/apps/atlas/settings?tab=access',
        (play) =>
          Effect.gen(function* () {
            // Past the read's one retry, half a second on.
            yield* Effect.sleep('700 millis');
            yield* TestHost.settle;
            yield* play
              .expect(inCard(HtmlLocator.role('alert')))
              .toHaveText(/^Couldn't load the platform's members/);
            yield* play.expect(inCard(button('Retry'))).toExist();
            yield* play.expect(picker).toBeAbsent();
          }),
        { failing: /^\/v1\/members$/ },
      ),
  );

  it.live('Public hides the lists, and keeps them for when a stage is protected again', () =>
    withConsole('/apps/notes/settings?tab=access', (play) =>
      Effect.gen(function* () {
        yield* play.expect(emailField).toExist();
        yield* play.click(radio('Public'));
        yield* play.expect(emailField).toBeAbsent();
        yield* play.expect(save).toHaveAttribute('aria-disabled', false);
        yield* play.click(radio('All stages protected'));
        expect(listed(play.root.container, 'Email addresses let in')).toHaveLength(2);
        yield* play.expect(save).toHaveAttribute('aria-disabled', 'true');
      }),
    ),
  );

  it.live("the demo API's rules, as the console meets them", () =>
    Effect.gen(function* () {
      resetDemo();
      const notMember = yield* putAccess('notes', { protect: 'all', members: ['nobody'], emails: [] });
      expect(notMember.status).toBe(400);
      expect(((yield* json(notMember)) as { error: { code: string } }).error.code).toBe(
        'not_a_platform_member',
      );
      const platform = yield* putAccess('platform', { protect: 'all', members: [], emails: [] });
      expect(platform.status).toBe(403);
      // Lists lose their duplicates; logins take the platform's spelling, addresses lowercase.
      const ok = yield* putAccess('atlas', {
        protect: 'all',
        members: ['Jo-Marsh', 'jo-marsh'],
        emails: ['A@Example.com', 'a@example.com'],
      });
      expect(yield* json(ok)).toEqual({ protect: 'all', members: ['jo-marsh'], emails: ['a@example.com'] });
      const bad = yield* putAccess('atlas', { protect: 'all', members: [], emails: ['not an address'] });
      expect(bad.status).toBe(400);
      // An app you can't see is not found.
      signInAs('jo-marsh');
      expect((yield* putAccess('notes', { protect: 'none', members: [], emails: [] })).status).toBe(404);
      resetDemo();
    }),
  );

  it.live('protected stages carry a lock where they appear', () =>
    withConsole('/apps/atlas/deployments', (play) =>
      Effect.gen(function* () {
        const stages = HtmlLocator.role('list', { name: 'Stages' });
        yield* play.expect(stages).toExist();
        const rows = Locator.all(
          play.root.container,
          HtmlLocator.role('listitem').pipe(Locator.inside(stages)),
        ).map((row) => Locator.textOf(row));
        expect(rows.find((row) => row.startsWith('pr-41'))).toContain('Protected');
        expect(rows.find((row) => row.startsWith('prod'))).not.toContain('Protected');
        // The scope switcher marks the stage too.
        yield* play.click(
          button('Switch app and stage: atlas, prod').pipe(
            Locator.inside(HtmlLocator.role('navigation', { name: 'Navigation' })),
          ),
        );
        const dialog = HtmlLocator.role('dialog', { name: 'Switch app and stage' });
        yield* play
          .expect(HtmlLocator.role('link', { name: /^pr-41, .*protected$/ }).pipe(Locator.inside(dialog)))
          .toExist();
        yield* play
          .expect(HtmlLocator.role('link', { name: /^prod, .*live$/ }).pipe(Locator.inside(dialog)))
          .toExist();
      }),
    ),
  );

  it.live('the apps list marks apps whose prod is protected', () =>
    withConsole('/', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('link', { name: 'notes' })).toExist();
        const rows = Locator.all(play.root.container, HtmlLocator.role('row')).map((row) =>
          Locator.textOf(row),
        );
        expect(rows.find((row) => row.startsWith('notes'))).toContain('Prod is protected');
        // atlas protects only its previews.
        expect(rows.find((row) => row.startsWith('atlas'))).not.toContain('Prod is protected');
      }),
    ),
  );

  it.live('a protected stage is marked beside its domain on the Overview', () =>
    withConsole('/apps/notes', (play) =>
      Effect.gen(function* () {
        yield* play
          .expect(Locator.text('notes.example.com').pipe(Locator.inside(HtmlLocator.role('definition'))))
          .toExist();
        const domain = Locator.all(play.root.container, HtmlLocator.role('definition')).find((dd) =>
          Locator.textOf(dd).includes('notes.example.com'),
        );
        expect(domain === undefined ? '' : Locator.textOf(domain)).toContain('Protected');
        yield* play
          .expect(
            button('Switch app and stage: notes, prod (protected)').pipe(
              Locator.inside(HtmlLocator.role('navigation', { name: 'Navigation' })),
            ),
          )
          .toExist();
      }),
    ),
  );
});
