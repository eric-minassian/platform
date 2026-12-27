import { resolve } from 'node:path';
import { assert, describe, expect, it } from '@effect/vitest';
import { CSRF_HEADER } from '@ericminassian/platform-core/platform-api';
import { Effect } from 'effect';
import { Router } from 'effect/ui';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import {
  confirmButton,
  currentRoute,
  emptyFirstPage,
  requested,
  resetDemo,
  signInAs,
  unnamedControls,
  withConsole,
} from '../../../testing/console.ts';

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
const card = HtmlLocator.role('region', { name: /^Who can open/ });
const inCard = (locator: Locator.Locator) => locator.pipe(Locator.inside(card));
const radio = (name: string) => inCard(HtmlLocator.role('radio', { name }));
const picker = inCard(HtmlLocator.role('combobox', { name: 'Platform members' }));
const emailField = inCard(HtmlLocator.role('textbox', { name: 'Email address or domain' }));
const save = inCard(button('Save'));
const review = HtmlLocator.role('alertdialog', { name: /^Change who can open/ });
const addButton = button('Add address');
const ADDRESS_ERROR = 'Enter an address like name@example.com, or a domain like @example.com.';

/** Saves what's drafted: the review, then its confirm. */
const saveAccess = (play: { readonly click: (target: Locator.Locator) => Effect.Effect<void, unknown> }) =>
  Effect.andThen(play.click(save), play.click(confirmButton(/^Save access/)));

/** The entries of one of the card's lists, as text (a member's row starts with their avatar's initials). */
const listed = (root: Locator.Node, name: string) =>
  Locator.all(
    root,
    HtmlLocator.role('listitem').pipe(Locator.inside(HtmlLocator.role('list', { name }))),
  ).map((item) => Locator.textOf(item));

describe('access', () => {
  it.live('the saved policy, and a change to it reviewed with who it reaches before it’s saved', () =>
    withConsole('/apps/notes/settings?tab=access', (play) =>
      Effect.gen(function* () {
        yield* play.expect(radio('All stages protected')).toBeChecked();
        const root = play.root.container;
        expect(unnamedControls(root)).toEqual([]);
        expect(listed(root, 'Platform members')).toEqual([expect.stringMatching(/jo-marsh/)]);
        expect(listed(root, 'Email addresses')).toEqual([
          'lena@example.net',
          '@example.orgevery address at example.org',
        ]);
        expect(listed(root, 'Stages')).toEqual([expect.stringMatching(/^prodProtected/)]);
        yield* play.expect(save).toHaveAttribute('aria-disabled', 'true');
        yield* play.click(radio('Previews protected'));
        // The stages say what the draft does to them.
        expect(listed(root, 'Stages')).toEqual([expect.stringMatching(/^prodPublic/)]);
        yield* play.click(save);
        yield* play
          .expect(review)
          .toHaveText(/^Access · Previews protected · everyone on a protected stage signs in again/);
        yield* play.expect(review).toHaveText(/All stages protected.*Previews protected/);
        // Nothing is written until it's agreed to.
        expect(yield* accessOf('notes')).toMatchObject({ protect: 'all' });
        yield* play.click(button('Cancel').pipe(Locator.inside(review)));
        yield* play.expect(radio('Previews protected')).toBeChecked();
        yield* saveAccess(play);
        yield* play.expect(Locator.text('Saved access')).toExist();
        yield* play.expect(save).toHaveAttribute('aria-disabled', 'true');
        expect(yield* accessOf('notes')).toEqual({
          protect: 'previews',
          members: ['jo-marsh'],
          emails: ['lena@example.net', '@example.org'],
        });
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
        yield* play.expect(HtmlLocator.role('list', { name: 'Email addresses' })).toBeAbsent();
        yield* play.type(emailField, ' Lena@Example.NET ');
        yield* play.expect(inCard(Locator.text(ADDRESS_ERROR))).toBeAbsent();
        yield* play.expect(addButton).toHaveAttribute('aria-disabled', false);
        yield* play.keydown(emailField, 'Enter');
        expect(listed(play.root.container, 'Email addresses')).toEqual(['lena@example.net']);
        yield* play.expect(emailField).toHaveValue('');
        // One typed but not added is saved with the rest.
        yield* play.type(emailField, '@Example.org');
        yield* saveAccess(play);
        yield* play.expect(Locator.text('Saved access')).toExist();
        expect(yield* accessOf('atlas')).toEqual({
          protect: 'previews',
          members: [],
          emails: ['lena@example.net', '@example.org'],
        });
        expect(listed(play.root.container, 'Email addresses')).toEqual([
          'lena@example.net',
          '@example.orgevery address at example.org',
        ]);
        // Removing one is a change to save, and Discard puts it back. Focus goes on to the one beside it,
        // and to the address field once none is left.
        yield* play.click(button('Remove lena@example.net'));
        expect(listed(play.root.container, 'Email addresses')).toHaveLength(1);
        yield* play.expect(button('Remove @example.org')).toBeFocused();
        yield* play.click(button('Remove @example.org'));
        yield* play.expect(emailField).toBeFocused();
        yield* play.click(button('Reset'));
        expect(listed(play.root.container, 'Email addresses')).toHaveLength(2);
      }),
    ),
  );

  it.live('a change not saved is still there after another page, and after a reload', () =>
    Effect.gen(function* () {
      const drafted = (play: { readonly root: { readonly container: Locator.Node } }) =>
        listed(play.root.container, 'Email addresses');
      yield* withConsole('/apps/atlas/settings?tab=access', (play) =>
        Effect.gen(function* () {
          const router = yield* Router.Router;
          yield* play.click(radio('All stages protected'));
          yield* play.type(emailField, 'lena@example.net');
          yield* play.keydown(emailField, 'Enter');
          for (const elsewhere of ['/apps/atlas/settings', '/apps/notes/settings?tab=access']) {
            yield* router.navigate(elsewhere);
            yield* play.expect(save.pipe(Locator.and(Locator.attr('aria-disabled', 'false')))).toBeAbsent();
            yield* router.navigate('/apps/atlas/settings?tab=access');
            yield* play.expect(radio('All stages protected')).toBeChecked();
            expect(drafted(play)).toEqual(['lena@example.net']);
          }
        }),
      );
      yield* withConsole(
        '/apps/atlas/settings?tab=access',
        (play) =>
          Effect.gen(function* () {
            yield* play.expect(radio('All stages protected')).toBeChecked();
            expect(drafted(play)).toEqual(['lena@example.net']);
            yield* play.click(button('Reset'));
            yield* play.expect(radio('Previews protected')).toBeChecked();
            yield* play.expect(save).toHaveAttribute('aria-disabled', 'true');
          }),
        { again: true },
      );
    }),
  );

  it.live('a save changes what was changed here, and keeps what someone else saved meanwhile', () =>
    withConsole('/apps/notes/settings?tab=access', (play) =>
      Effect.gen(function* () {
        yield* play.click(button('Remove lena@example.net'));
        yield* play.type(emailField, 'mira@example.com');
        yield* putAccess('notes', {
          protect: 'previews',
          members: [],
          emails: ['lena@example.net', '@example.org', 'theirs@example.com'],
        });
        yield* saveAccess(play);
        yield* play.expect(Locator.text('Saved access')).toExist();
        expect(yield* accessOf('notes')).toEqual({
          protect: 'previews',
          members: [],
          emails: ['@example.org', 'theirs@example.com', 'mira@example.com'],
        });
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
        yield* play.expect(Locator.text('Saved access')).toBeAbsent();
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
        expect(listed(play.root.container, 'Platform members')).toEqual([expect.stringMatching(/rin-okada/)]);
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
        yield* saveAccess(play);
        yield* play.expect(Locator.text('Saved access')).toExist();
        expect(yield* accessOf('atlas')).toMatchObject({ members: ['rin-okada'] });
      }),
    ),
  );

  it.live('with every platform member in its org or let in, there is no one to add', () =>
    withConsole('/apps/notes/settings?tab=access', (play) =>
      Effect.gen(function* () {
        // A line says so, rather than a picker with nothing in it.
        yield* play.expect(inCard(Locator.text('No other platform members'))).toExist();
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
            yield* TestHost.settle;
            yield* play
              .expect(inCard(HtmlLocator.role('alert')))
              .toHaveText(/^Couldn’t load the platform’s members/);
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
        expect(listed(play.root.container, 'Email addresses')).toHaveLength(2);
        yield* play.expect(save).toHaveAttribute('aria-disabled', 'true');
      }),
    ),
  );

  it.live('a log whose newest changes minted none says so, and looks further back', () =>
    withConsole(
      '/apps/atlas/settings?tab=access',
      (play) =>
        Effect.gen(function* () {
          yield* play.expect(Locator.text('No recent tokens')).toExist();
          yield* play.click(button('Look further back'));
          yield* play.expect(HtmlLocator.role('table', { name: 'Recent tokens' })).toExist();
          yield* play.expect(Locator.text('No recent tokens')).toBeAbsent();
        }),
      { amended: emptyFirstPage('access') },
    ),
  );

  it.live('a token is minted after a review, shown once and kept out of the address', () =>
    withConsole('/apps/atlas/settings?tab=access', (play) =>
      Effect.gen(function* () {
        yield* play.click(button('7 days'));
        yield* play.click(button('Mint token'));
        const mint = HtmlLocator.role('alertdialog', { name: 'Mint an access token for pr-41' });
        yield* play.expect(mint).toHaveText(/^Access · pr-41 · anyone with this token can open it until /);
        yield* play.click(confirmButton('Mint token'));
        const token = HtmlLocator.role('textbox', { name: 'Access token for pr-41' });
        yield* play.expect(token).toExist();
        const value: unknown = Locator.get(play.root.container, token).props?.['value'];
        assert(typeof value === 'string');
        expect(value.length).toBeGreaterThan(20);
        expect(requested.some((url) => url.includes(value))).toBe(false);
        // The list has it by who and until when, never by its value.
        const recent = HtmlLocator.role('table', { name: 'Recent tokens' });
        yield* play.expect(recent).toHaveText(/demo.*pr-41.*7 days.*Valid/);
        expect(Locator.textOf(Locator.get(play.root.container, recent))).not.toContain(value);
        yield* play.click(button('Done'));
        yield* play.expect(token).toBeAbsent();
        yield* play.expect(button('Mint token')).toExist();
      }),
    ),
  );

  it.live('⌘K’s link opens the keys’ review, and rotating them ends every token', () =>
    withConsole('/apps/atlas/settings?tab=access&ask=rotate', (play) =>
      Effect.gen(function* () {
        const rotate = HtmlLocator.role('alertdialog', { name: /^Rotate/ });
        yield* play.expect(rotate).toExist();
        const recent = HtmlLocator.role('table', { name: 'Recent tokens' });
        yield* play.expect(recent).toHaveText(/Valid/);
        yield* play.click(confirmButton(/^Rotate/));
        yield* play.expect(rotate).toBeAbsent();
        expect((yield* currentRoute).search).toEqual({ tab: 'access' });
        expect(Locator.textOf(Locator.get(play.root.container, recent))).not.toContain('Valid');
      }),
    ),
  );

  it.live('with every stage open there’s no token to mint, and it says so', () =>
    withConsole('/apps/shortlinks/settings?tab=access', (play) =>
      Effect.gen(function* () {
        yield* play.expect(button('Mint token')).toHaveAttribute('aria-disabled', 'true');
        yield* play
          .expect(button('Mint token'))
          .toHaveAttribute('aria-description', /^Every stage is open to anyone/);
        yield* play.click(button('Mint token'));
        yield* play.expectIgnored();
        yield* play.expect(HtmlLocator.role('alertdialog')).toBeAbsent();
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
        const stages = HtmlLocator.role('region', { name: /^Deployments by stage/ });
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
        const entry = (name: RegExp) =>
          HtmlLocator.role('menuitem', { name }).pipe(Locator.inside(Locator.className('switcher')));
        yield* play.expect(entry(/^pr-41/)).toHaveText(/Protected/);
        yield* play.expect(Locator.text('Protected').pipe(Locator.inside(entry(/^prod/)))).toBeAbsent();
      }),
    ),
  );

  it.live('the Overview says who a protected stage lets in, with a link to change it', () =>
    withConsole('/apps/notes', (play) =>
      Effect.gen(function* () {
        yield* play
          .expect(
            HtmlLocator.role('link', { name: /^Protected · / }).pipe(
              Locator.inside(HtmlLocator.role('definition')),
            ),
          )
          .toHaveAttribute('href', /^\/apps\/notes\/settings.*access/);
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
