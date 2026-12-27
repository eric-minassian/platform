import { describe, expect, it } from '@effect/vitest';
import { AppName } from '@ericminassian/platform-core/platform-api';
import { Effect } from 'effect';
import { Component, Router } from 'effect/ui';
import { HtmlLocator, TestMediaQueries } from 'effect/ui/html/testing';
import { Locator, Story, TestHost } from 'effect/ui/testing';
import { DEFAULT_PREFS, type Prefs } from '#domain/prefs';
import { App } from '../App.ts';
import { HoldCharts } from '../charts/ChartFrames.ts';
import { AppRoute } from '../routes.ts';
import {
  confirmButton,
  consoleAt,
  currentRoute,
  linksToNowhere,
  requested,
  resetDemo,
  unnamedControls,
  withConsole,
} from '../testing/console.ts';
import { AppShell, AppShellMessage } from './AppShell.ts';
import { ConsoleKey, ConsoleMessage } from './ConsoleKey.ts';
import { NARROW, PHONE, type Viewport } from './viewport.ts';

/** What `HtmlLocator.role` accepts, for the helpers that wrap it. */
type Role = Parameters<typeof HtmlLocator.role>[0];

const nav = HtmlLocator.role('navigation', { name: 'Navigation' });
const scope = HtmlLocator.role('button', { name: 'Switch app and stage: atlas, prod' });
const find = HtmlLocator.role('searchbox', { name: 'Find an app or stage' });
const search = HtmlLocator.role('combobox', { name: 'Search or run' });
const bar = Locator.className('bottom-bar');

describe('shell', () => {
  it.live("an app's navigation gathers its pages into sections, and lists only the parts the stage has", () =>
    withConsole('/apps/atlas/settings', (play) =>
      Effect.gen(function* () {
        const inNav = (role: Role, name?: string | RegExp) =>
          HtmlLocator.role(role, name === undefined ? {} : { name }).pipe(Locator.inside(nav));
        const names = (role: Role) =>
          Locator.all(play.root.container, inNav(role)).map((node) =>
            HtmlLocator.nameOf(play.root.container, node).replace(/\s+/g, ' '),
          );
        // The section of the page on screen is open; the others open in place.
        yield* play.expect(inNav('button', 'Settings')).toHaveAttribute('aria-expanded', 'true');
        yield* play.expect(inNav('button', 'Observe')).toHaveAttribute('aria-expanded', 'false');
        for (const section of ['Resources', 'Observe', 'Product']) {
          yield* play.click(inNav('button', section));
        }
        yield* play.expect(inNav('link', /^Issues, \d+ issues open, an alert is firing$/)).toExist();
        expect(names('link').map((name) => name.replace(/^Issues, .*/, 'Issues'))).toEqual([
          'Overview',
          'Issues',
          'Deployments',
          'Activity',
          'Logs',
          // atlas declares no email or realtime.
          'Database',
          'Storage',
          'Jobs',
          'Metrics',
          'Map',
          'Cost',
          'Traffic',
          'Events',
          'Sessions',
          'Flags',
          'General',
          'Domains',
          'Access',
          'Secrets, a secret is missing on a stage',
          'All apps',
          'Orgs',
          'Platform',
        ]);
        yield* play.expect(inNav('link', 'General')).toHaveAttribute('aria-current', 'page');
        yield* play.expect(inNav('link', 'Overview')).toHaveAttribute('aria-current', false);
        // Closed over the page on screen, a section still marks where you are.
        yield* play.click(inNav('button', 'Settings'));
        yield* play.expect(inNav('link', 'General')).toBeAbsent();
        yield* play.expect(inNav('button', /^Settings/)).toHaveAttribute('data-here', '');
        expect(unnamedControls(play.root.container)).toEqual([]);
        expect(linksToNowhere(play.root.container)).toEqual([]);
      }),
    ),
  );

  it.live("Settings' tabs are pages of the navigation, and an item's page is its list's", () =>
    Effect.gen(function* () {
      const link = (name: string) => HtmlLocator.role('link', { name }).pipe(Locator.inside(nav));
      yield* withConsole('/apps/atlas/settings?tab=access', (play) =>
        Effect.gen(function* () {
          yield* play.expect(link('Access')).toHaveAttribute('aria-current', 'page');
          yield* play.expect(link('General')).toHaveAttribute('aria-current', false);
          yield* play.expect(link('General')).toHaveAttribute('href', '/apps/atlas/settings');
          yield* play.expect(link('Access')).toHaveAttribute('href', '/apps/atlas/settings?tab=access');
        }),
      );
      yield* withConsole('/apps/atlas/database/items', (play) =>
        play.expect(link('Database')).toHaveAttribute('aria-current', 'page'),
      );
    }),
  );

  it.live('Issues counts what is open on the stage on screen', () =>
    withConsole('/apps/atlas?stage=pr-41', (play) =>
      play
        .expect(HtmlLocator.role('link', { name: 'Issues, 1 issue open' }).pipe(Locator.inside(nav)))
        .toExist(),
    ),
  );

  it.live('⌘B folds the navigation to a rail, whose sections open beside it, and opens it again', () =>
    withConsole('/apps/atlas/logs', (play) =>
      Effect.gen(function* () {
        const section = HtmlLocator.role('button', { name: 'Observe' }).pipe(Locator.inside(nav));
        const shell = (layout: string) => Locator.attr('data-layout', layout);
        yield* play.press('b', { ctrl: true });
        yield* play.expect(shell('rail')).toExist();
        // Its icons keep their pages' names, and what needs attention.
        yield* play
          .expect(
            HtmlLocator.role('link', { name: /^Issues, .* an alert is firing$/ }).pipe(Locator.inside(nav)),
          )
          .toExist();
        yield* play.click(section);
        for (const [name, path] of [
          ['Metrics', 'metrics'],
          ['Map', 'map'],
          ['Cost', 'cost'],
        ] as const) {
          yield* play
            .expect(HtmlLocator.role('menuitem', { name }))
            .toHaveAttribute('href', `/apps/atlas/${path}`);
        }
        yield* play.click(HtmlLocator.role('menuitem', { name: 'Map' }));
        yield* play.expect(HtmlLocator.role('menuitem', { name: 'Map' })).toBeAbsent();
        yield* play.press('b', { ctrl: true });
        yield* play.expect(shell('open')).toExist();
      }),
    ),
  );

  it.effect('charts keep their drawing while the navigation folds, and only then', () =>
    Effect.gen(function* () {
      const shell = (fold: Prefs['nav']) =>
        Effect.map(
          Story.make(AppShell, {
            route: AppRoute.Metrics({ params: { app: AppName.make('atlas') }, search: {} }),
            pages: {},
            viewport: { narrow: false, phone: false },
          }),
          (s) =>
            s
              .shared(ConsoleKey, { ...DEFAULT_PREFS, nav: fold })
              .keepPending('me')
              .keepPending('apps')
              .keepPending('summary'),
        );
      const pressed = yield* shell('auto');
      pressed
        .send(AppShellMessage.ToggledNav())
        .sent(ConsoleKey, ConsoleMessage.ChangedPrefs({ prefs: { ...DEFAULT_PREFS, nav: 'folded' } }))
        .expectExact(HoldCharts)
        .resolve(HoldCharts, Component.noop);
      // The window as it already was, then narrower: it folds by itself.
      const resized = yield* shell('auto');
      resized.send(AppShellMessage.ChangedNarrow({ narrow: false })).expectNone();
      resized.send(AppShellMessage.ChangedNarrow({ narrow: true })).expectExact(HoldCharts);
      resized.resolve(HoldCharts, Component.noop);
      // A fold the viewer chose holds.
      const chosen = yield* shell('folded');
      chosen.send(AppShellMessage.ChangedNarrow({ narrow: true })).expectNone();
    }),
  );

  it.live('a fold the viewer chose holds, whatever the window', () =>
    withConsole('/apps/atlas', (play) => play.expect(Locator.attr('data-layout', 'rail')).toExist(), {
      prefs: { nav: 'folded' },
    }),
  );

  it.live(
    'the first frame is laid out for the window the console opens in, before media queries answer',
    () =>
      Effect.gen(function* () {
        // `TestHost.mount` draws the first frame at once and starts subscriptions on `settle`; no
        // `TestMediaQueries` here, so the shell's media queries never answer: only the entry's reading.
        const at = (viewport: Viewport) =>
          TestHost.mount(
            App,
            Effect.map(Router.props(AppRoute), ({ route }) => ({
              route,
              prefs: DEFAULT_PREFS,
              pages: {},
              viewport,
            })),
          );
        const shell = Locator.attr('class', 'shell');
        const layout = (container: Locator.Node) =>
          Locator.all(container, shell).map((node) => node.attrs?.['data-layout']);
        resetDemo();
        const narrow = yield* at({ narrow: true, phone: false });
        expect(layout(narrow.container)).toEqual(['rail']);
        yield* TestHost.settle;
        expect(layout(narrow.container)).toEqual(['rail']);
        const phone = yield* at({ narrow: true, phone: true });
        expect(layout(phone.container)).toEqual(['phone']);
        expect(Locator.all(phone.container, bar)).toHaveLength(1);
        const wide = yield* at({ narrow: false, phone: false });
        expect(layout(wide.container)).toEqual(['open']);
        expect(Locator.all(wide.container, bar)).toHaveLength(0);
      }).pipe(Effect.scoped, Effect.provide(consoleAt('/apps/atlas/logs'))),
  );

  it.live('once the media query answers, the window it reads decides the fold', () =>
    Effect.gen(function* () {
      yield* TestMediaQueries.set(NARROW, true);
      yield* withConsole('/apps/atlas/logs', (play) =>
        Effect.gen(function* () {
          yield* play.expect(Locator.attr('data-layout', 'rail')).toExist();
          // The window widens past the breakpoint: the sidebar opens.
          yield* TestMediaQueries.set(NARROW, false);
          yield* play.expect(Locator.attr('data-layout', 'open')).toExist();
        }),
      );
    }).pipe(Effect.provide(TestMediaQueries.layer)),
  );

  it.live('Settings has a dot while a stage misses a secret it declares, which Secrets keeps once open', () =>
    Effect.gen(function* () {
      const inNav = (role: Role, name: string) => HtmlLocator.role(role, { name }).pipe(Locator.inside(nav));
      yield* withConsole('/apps/atlas', (play) =>
        play.expect(inNav('button', 'Settings, a secret is missing on a stage')).toExist(),
      );
      yield* withConsole('/apps/atlas/settings', (play) =>
        Effect.gen(function* () {
          yield* play.expect(inNav('button', 'Settings')).toExist();
          yield* play.expect(inNav('link', 'Secrets, a secret is missing on a stage')).toExist();
        }),
      );
      // Nothing to say, nothing said.
      yield* withConsole('/apps/notes', (play) => play.expect(inNav('button', 'Settings')).toExist());
    }),
  );

  it.live('search opens from the navigation, and jumps to a page', () =>
    withConsole('/apps/atlas/settings', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'Search or run' }).pipe(Locator.inside(nav)));
        yield* play.type(search, 'Logs');
        yield* play.keydown(search, 'Enter');
        expect((yield* currentRoute)._tag).toBe('Logs');
      }),
    ),
  );

  it.live(
    "⌘K opens the search, which finds a page's view by what it's about, such as Events' Retention",
    () =>
      withConsole('/apps/atlas/settings', (play) =>
        Effect.gen(function* () {
          yield* play.press('k', { meta: true });
          yield* play.type(search, 'Retention');
          yield* play.expect(HtmlLocator.role('option', { name: /Retention/ })).toExist();
          yield* play.keydown(search, 'Enter');
          const route = yield* currentRoute;
          expect(route._tag).toBe('Events');
          expect(route.search).toMatchObject({ tab: 'retention' });
        }),
      ),
  );

  it.live('what is typed while the search opens is what it looks for, and goes nowhere else', () =>
    withConsole('/apps/atlas/settings', (play) =>
      Effect.gen(function* () {
        yield* play.press('k', { meta: true });
        // `G` then `L` opens Logs from a page.
        for (const key of ['g', 'l', 'x', 'Backspace']) yield* play.press(key);
        yield* play.expect(search).toHaveValue('gl');
        expect((yield* currentRoute)._tag).toBe('Settings');
        yield* play.press('Escape');
        yield* play.expect(search).toBeAbsent();
        // Opened again, it starts empty.
        yield* play.press('k', { meta: true });
        yield* play.expect(search).toHaveValue('');
      }),
    ),
  );

  it.live('search holds actions under their own heading, and opens the forms they name', () =>
    withConsole('/apps/atlas/logs', (play) =>
      Effect.gen(function* () {
        yield* play.press('k', { meta: true });
        yield* play.type(search, 'new');
        const actions = HtmlLocator.role('group', { name: 'Actions' });
        for (const name of ['New alert rule', 'New org']) {
          yield* play.expect(HtmlLocator.role('option', { name }).pipe(Locator.inside(actions))).toExist();
        }
        yield* play.click(HtmlLocator.role('option', { name: 'New alert rule' }));
        const route = yield* currentRoute;
        expect(route._tag).toBe('Metrics');
        expect(route.search).toMatchObject({ tab: 'rules', new: true });
        yield* play.expect(HtmlLocator.role('textbox', { name: 'Rule name' })).toExist();
      }),
    ),
  );

  it.live(
    "search finds every open issue by the words in its title, and none by a title's letters in order",
    () =>
      withConsole('/apps/atlas/logs', (play) =>
        Effect.gen(function* () {
          const issues = HtmlLocator.role('group', { name: 'Issues' });
          const found = (name: RegExp) =>
            play.expect(HtmlLocator.role('option', { name }).pipe(Locator.inside(issues)));
          yield* play.press('k', { meta: true });
          yield* play.type(search, 'timeout');
          yield* found(/^TimeoutError: search ranking/).toExist();
          // On another stage, which it says.
          yield* play.type(search, 'RANKING_KEY');
          yield* found(/^RANKING_KEY isn’t set on pr-41.*pr-41 · /).toExist();
          yield* play.type(search, 'roll');
          yield* play.expect(HtmlLocator.role('option', { name: /^TypeError/ })).toBeAbsent();
        }),
      ),
  );

  it.live('search rolls prod back from anywhere, to the review of it, and forward again after', () =>
    withConsole('/apps/atlas/logs', (play) =>
      Effect.gen(function* () {
        const roll = HtmlLocator.role('option', { name: /^Roll/ });
        const review = HtmlLocator.role('alertdialog');
        yield* play.press('k', { meta: true });
        yield* play.type(search, 'roll');
        yield* play.expect(roll).toHaveText(/^Roll back prod to 8c9jqmph/);
        yield* play.keydown(search, 'Enter');
        yield* play.expect(review).toHaveText(/Roll back prod to 8c9jqmph/);
        yield* play.click(confirmButton('Roll back to 8c9jqmph on prod'));
        yield* play.expect(review).toBeAbsent();
        // Its question went with it: the page opened again asks nothing.
        expect((yield* currentRoute).search).toEqual({});
        yield* play.press('k', { meta: true });
        yield* play.type(search, 'roll');
        yield* play.expect(roll).toHaveText(/^Roll prod forward to tasgq7dp/);
      }),
    ),
  );

  it.live('search leads to where dead letters are redriven, and compares a preview with prod', () =>
    withConsole('/apps/atlas/logs', (play) =>
      Effect.gen(function* () {
        yield* play.press('k', { meta: true });
        yield* play.type(search, 'redrive');
        yield* play.keydown(search, 'Enter');
        expect(yield* currentRoute).toMatchObject({
          _tag: 'Job',
          params: { kind: 'queue', name: 'refresh' },
          search: { tab: 'dead' },
        });
        yield* play.press('k', { meta: true });
        yield* play.type(search, 'compare');
        yield* play.click(HtmlLocator.role('option', { name: 'Compare pr-41 with prod' }));
        expect((yield* currentRoute)._tag).toBe('Compare');
        yield* play.expect(HtmlLocator.role('heading', { level: 1 })).toExist();
      }),
    ),
  );

  it.live('search does what Settings does by name, and only what the app can', () =>
    Effect.gen(function* () {
      const option = (name: RegExp) => HtmlLocator.role('option', { name });
      yield* withConsole('/apps/atlas', (play) =>
        Effect.gen(function* () {
          yield* play.press('k', { meta: true });
          yield* play.type(search, 'missing secret');
          yield* play.expect(option(/^Set a missing secret/)).toExist();
          yield* play.type(search, 'rotate');
          yield* play.click(option(/^Rotate access keys/));
          expect((yield* currentRoute).search).toMatchObject({ tab: 'access', ask: 'rotate' });
        }),
      );
      // Every stage of shortlinks is open: there's no token to mint.
      yield* withConsole('/apps/shortlinks', (play) =>
        Effect.gen(function* () {
          yield* play.press('k', { meta: true });
          yield* play.type(search, 'access');
          yield* play.expect(option(/^Who can open shortlinks/)).toExist();
          yield* play.expect(option(/^Mint an access token/)).toBeAbsent();
        }),
      );
    }),
  );

  it.live("a trace that isn't found is named whole in the breadcrumb, as its page names it", () =>
    withConsole('/apps/atlas/traces/0001c8d8280000020000000000000999', (play) =>
      Effect.gen(function* () {
        const crumbs = HtmlLocator.role('navigation', { name: 'Breadcrumb' });
        yield* play
          .expect(HtmlLocator.role('heading', { level: 1, name: /0001c8d8280000020000000000000999/ }))
          .toExist();
        yield* play.expect(crumbs).toHaveText(/Logs.*0001c8d8280000020000000000000999$/);
      }),
    ),
  );

  it.live('a toast is read out as a note, and a failure as an alert, never as a dialog', () =>
    withConsole('/apps/atlas/logs', (play) =>
      Effect.gen(function* () {
        const copyLink = Effect.gen(function* () {
          yield* play.press('k', { meta: true });
          yield* play.type(search, 'copy link');
          yield* play.click(HtmlLocator.role('option', { name: 'Copy link to this page' }));
        });
        // Nothing to copy to here: the copy fails.
        yield* copyLink;
        yield* play.expect(HtmlLocator.role('alert')).toHaveText(/Couldn’t copy to the clipboard/);
        yield* play.expect(HtmlLocator.role('dialog', { name: /clipboard/ })).toBeAbsent();
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            Object.defineProperty(globalThis.navigator, 'clipboard', {
              value: { writeText: () => Promise.resolve() },
              configurable: true,
            }),
          ),
          () => Effect.sync(() => Reflect.deleteProperty(globalThis.navigator, 'clipboard')),
        );
        yield* copyLink;
        yield* play
          .expect(
            Locator.text('Copied the link to this page').pipe(Locator.inside(HtmlLocator.role('status'))),
          )
          .toExist();
        yield* play.expect(HtmlLocator.role('dialog', { name: /Copied/ })).toBeAbsent();
      }),
    ),
  );

  it.live('undo is one key while its toast shows, and takes the change back', () =>
    withConsole('/apps/atlas/issues/secret%3ARANKING_KEY?stage=pr-41', (play) =>
      Effect.gen(function* () {
        const mute = HtmlLocator.role('button', { name: 'Mute' });
        yield* play.click(mute);
        yield* play.click(HtmlLocator.role('menuitem', { name: 'For 1 hour' }));
        yield* play.expect(HtmlLocator.role('status')).toHaveText(/Muted/);
        yield* play.expect(HtmlLocator.role('button', { name: 'Unmute' })).toExist();
        yield* play.press('z', { ctrl: true });
        yield* play.expect(HtmlLocator.role('button', { name: 'Unmute' })).toBeAbsent();
        yield* play.expect(mute).toExist();
      }),
    ),
  );

  it.live('search that finds nothing on an app offers to search its logs for the words', () =>
    withConsole('/apps/atlas/metrics', (play) =>
      Effect.gen(function* () {
        yield* play.press('k', { meta: true });
        yield* play.type(search, 'refresh failed');
        yield* play
          .expect(HtmlLocator.role('option', { name: 'Search logs for “refresh failed”' }))
          .toExist();
        yield* play.keydown(search, 'Enter');
        const route = yield* currentRoute;
        expect(route._tag).toBe('Logs');
        expect(route.search).toMatchObject({ q: 'refresh failed' });
      }),
    ),
  );

  it.live('search switches the color scheme, and marks the one in use', () =>
    withConsole('/', (play) =>
      Effect.gen(function* () {
        yield* play.press('k', { meta: true });
        yield* play.type(search, 'theme');
        yield* play.expect(HtmlLocator.role('option', { name: /^System theme.*Current/ })).toExist();
        yield* play.click(HtmlLocator.role('option', { name: /^Dark theme/ }));
        yield* play.click(HtmlLocator.role('button', { name: 'Account: demo' }));
        yield* play
          .expect(HtmlLocator.role('menuitemradio', { name: 'Dark' }))
          .toHaveAttribute('aria-checked', 'true');
      }),
    ),
  );

  it.live("an app that doesn't exist has the platform's navigation, not a made-up app's", () =>
    withConsole('/apps/nope', (play) =>
      Effect.gen(function* () {
        // The card is the page's heading: the name isn't drawn twice ("nope" over "No app nope").
        yield* play.expect(HtmlLocator.role('heading', { level: 1, name: 'No app nope' })).toExist();
        yield* play.expect(HtmlLocator.role('heading', { level: 1, name: 'nope' })).toBeAbsent();
        yield* play
          .expect(
            HtmlLocator.role('link', { name: 'All apps' }).pipe(Locator.inside(HtmlLocator.role('main'))),
          )
          .toExist();
        const links = Locator.all(
          play.root.container,
          HtmlLocator.role('link').pipe(Locator.inside(nav)),
        ).map((link) => HtmlLocator.nameOf(play.root.container, link));
        expect(links).toEqual(['Apps', 'Orgs', 'Platform']);
        yield* play
          .expect(HtmlLocator.role('button', { name: 'Switch app' }).pipe(Locator.inside(nav)))
          .toExist();
        yield* play.expect(HtmlLocator.role('button', { name: /^Time range/ })).toBeAbsent();
      }),
    ),
  );

  it.live('outside an app, the switcher counts the apps and orgs there are', () =>
    withConsole('/orgs', (play) =>
      play
        .expect(HtmlLocator.role('button', { name: 'Switch app' }).pipe(Locator.inside(nav)))
        .toHaveText(/5 apps · 3 orgs/),
    ),
  );

  it.live('the account menu switches the color scheme', () =>
    withConsole('/', (play) =>
      Effect.gen(function* () {
        const account = HtmlLocator.role('button', { name: 'Account: demo' });
        yield* play.click(account);
        yield* play.click(HtmlLocator.role('menuitemradio', { name: 'Dark' }));
        yield* play.click(account);
        yield* play
          .expect(HtmlLocator.role('menuitemradio', { name: 'Dark' }))
          .toHaveAttribute('aria-checked', 'true');
      }),
    ),
  );

  it.live('the scope switcher lists the stages of this app and every app by org, and keeps the page', () =>
    withConsole('/apps/atlas/settings', (play) =>
      Effect.gen(function* () {
        yield* play.click(scope);
        const entries = HtmlLocator.role('menuitem').pipe(Locator.inside(Locator.className('switcher')));
        const entry = (name: string | RegExp) =>
          HtmlLocator.role('menuitem', { name }).pipe(Locator.inside(Locator.className('switcher')));
        for (const app of ['atlas', 'inbox', 'shortlinks', 'notes', 'All apps']) {
          yield* play.expect(entry(new RegExp(`^${app}`))).toExist();
        }
        yield* play.expect(entry(/^notes/)).toHaveAttribute('href', '/apps/notes/settings');
        // This app's stages first, Production before the previews.
        expect(
          Locator.all(play.root.container, entries)
            .slice(0, 2)
            .map((node) => /^(prod|pr-41)/.exec(Locator.textOf(node))?.[0]),
        ).toEqual(['prod', 'pr-41']);
        yield* play.expect(entry(/^prod/)).toHaveAttribute('aria-current', 'true');
        // Another stage of this app keeps the page.
        yield* play.expect(entry(/^pr-41/)).toHaveAttribute('href', '/apps/atlas/settings?stage=pr-41');
      }),
    ),
  );

  it.live("the scope switcher's filter narrows it to what it finds, and always leads to every app", () =>
    withConsole('/apps/atlas/deployments', (play) =>
      Effect.gen(function* () {
        const inSwitcher = Locator.inside(Locator.className('switcher'));
        const found = () =>
          Locator.all(play.root.container, HtmlLocator.role('menuitem').pipe(inSwitcher)).map(
            (node) => node.attrs?.['href'],
          );
        yield* play.click(scope);
        yield* play.type(find, 'pr-');
        expect(found()).toEqual(['/apps/atlas/deployments?stage=pr-41', '/']);
        yield* play.type(find, 'zzz');
        yield* play.expect(Locator.text('No app or stage matches').pipe(inSwitcher)).toExist();
        expect(found()).toEqual(['/']);
        // Opened again, it starts from the whole list.
        yield* play.click(scope);
        yield* play.expect(find).toBeAbsent();
        yield* play.click(scope);
        yield* play.expect(find).toHaveValue('');
      }),
    ),
  );

  it.live("an item's page names it in the breadcrumb, which switches between its list's others", () =>
    withConsole('/apps/atlas/database/items', (play) =>
      Effect.gen(function* () {
        const crumbs = HtmlLocator.role('navigation', { name: 'Breadcrumb' });
        yield* play
          .expect(HtmlLocator.role('link', { name: 'Database' }).pipe(Locator.inside(crumbs)))
          .toHaveAttribute('href', '/apps/atlas/database');
        yield* play.click(HtmlLocator.role('button', { name: 'Switch collection' }));
        yield* play
          .expect(HtmlLocator.role('menuitem', { name: /^items/ }))
          .toHaveAttribute('aria-current', 'page');
        yield* play
          .expect(HtmlLocator.role('menuitem', { name: 'All collections' }))
          .toHaveAttribute('href', '/apps/atlas/database');
        yield* play
          .expect(HtmlLocator.role('menuitem', { name: /^sources/ }))
          .toHaveAttribute('href', '/apps/atlas/database/sources');
      }),
    ),
  );

  it.live('J and K go to the next and the last of the list, from its item', () =>
    withConsole('/apps/atlas/database/items', (play) =>
      Effect.gen(function* () {
        const at = Effect.map(currentRoute, (route) => (route.params as { collection?: string }).collection);
        yield* play.expect(HtmlLocator.role('button', { name: 'Switch collection' })).toExist();
        yield* play.press('j');
        const next = yield* at;
        expect(next).not.toBe('items');
        yield* play.press('k');
        expect(yield* at).toBe('items');
      }),
    ),
  );

  it.live('search opens an org, from the orgs already read', () =>
    withConsole('/', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('link', { name: 'atlas' })).toExist();
        yield* play.click(HtmlLocator.role('button', { name: 'Search or run' }).pipe(Locator.inside(nav)));
        yield* play.type(search, 'kestrel');
        yield* play.expect(HtmlLocator.role('option', { name: /kestrel/ })).toExist();
        expect(requested.filter((url) => url.includes('/v1/orgs'))).toHaveLength(1);
        const org = Locator.all(play.root.container, HtmlLocator.role('option')).find((o) =>
          Locator.textOf(o).startsWith('kestrel'),
        );
        expect(org).toBeDefined();
        yield* play.click(
          HtmlLocator.role('option', { name: HtmlLocator.nameOf(play.root.container, org!) }),
        );
        const route = yield* currentRoute;
        expect(route._tag).toBe('Org');
        expect(route.params).toMatchObject({ org: 'kestrel' });
      }),
    ),
  );
});

type Play = Parameters<Parameters<typeof withConsole>[1]>[0];

/** Types `value` into the field labelled `label` and leaves it, as a person tabbing on does. */
const fill = (play: Play, label: string, value: string) =>
  Effect.gen(function* () {
    yield* play.focus(HtmlLocator.label(label));
    yield* play.type(HtmlLocator.label(label), value);
    yield* play.blur(HtmlLocator.label(label));
  });

/** Types a day and a 24-hour time into each end of the custom range. */
const enterRange = (
  play: Play,
  from: readonly [day: string, time: string],
  to: readonly [day: string, time: string],
) =>
  Effect.gen(function* () {
    yield* fill(play, 'From day', from[0]);
    yield* fill(play, 'From time', from[1]);
    yield* fill(play, 'To day', to[0]);
    yield* fill(play, 'To time', to[1]);
  });

const preset = (name: string) => HtmlLocator.role('option', { name: new RegExp(`^${name}`) });

/** What a phone's window answers, for the steps in it. */
const onPhone = <A, E, R>(steps: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    yield* TestMediaQueries.set(NARROW, true);
    yield* TestMediaQueries.set(PHONE, true);
    return yield* steps;
  }).pipe(Effect.provide(TestMediaQueries.layer));

const more = HtmlLocator.role('button', { name: 'More' });

describe('time picker', () => {
  it.live("a custom range typed into the time picker becomes the page's window", () =>
    withConsole('/apps/atlas/metrics', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'Time range: Last 24 hours' }));
        // Days read as ISO, whatever the browser's locale: never a US 12/02/2026.
        yield* play.expect(HtmlLocator.label('From day')).toHaveAttribute('placeholder', 'yyyy-mm-dd');
        // Apply is quiet until the range is changed, then the primary action.
        const apply = HtmlLocator.role('button', { name: 'Apply' });
        yield* play.expect(apply).toHaveAttribute('data-variant', false);
        yield* enterRange(play, ['2026-11-20', '08:00'], ['2026-11-21', '09:30']);
        yield* play.expect(apply).toHaveAttribute('data-variant', 'primary');
        yield* play.click(apply);
        // Typed in the viewer's time zone, since times aren't shown in UTC.
        expect((yield* currentRoute).search).toMatchObject({
          from: Date.parse('2026-11-20T08:00'),
          to: Date.parse('2026-11-21T09:30'),
        });
      }),
    ),
  );

  it.live('the range ends must be in order to apply', () =>
    withConsole('/apps/atlas/metrics', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'Time range: Last 24 hours' }));
        yield* enterRange(play, ['2026-11-21', '09:30'], ['2026-11-20', '08:00']);
        yield* play
          .expect(HtmlLocator.role('button', { name: 'Apply' }))
          .toHaveAttribute('aria-disabled', 'true');
        yield* play.expect(HtmlLocator.role('alert')).toHaveText('The start is after the end.');
      }),
    ),
  );

  it.live("a time that doesn't read stays as typed, says what's wanted, and keeps Apply off", () =>
    withConsole('/apps/atlas/metrics', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'Time range: Last 24 hours' }));
        const apply = HtmlLocator.role('button', { name: 'Apply' });
        const fromTime = HtmlLocator.label('From time');
        yield* fill(play, 'From time', '99:99');
        yield* play.expect(fromTime).toHaveValue('99:99');
        yield* play.expect(fromTime).toHaveAttribute('aria-invalid', 'true');
        yield* play.expect(Locator.text('Use HH:MM')).toExist();
        yield* play.expect(apply).toHaveAttribute('aria-disabled', 'true');
        // Pressed anyway, it applies nothing and the picker stays open.
        yield* play.click(apply);
        yield* play.expect(fromTime).toExist();
        expect((yield* currentRoute).search).not.toHaveProperty('from');
        // A day that isn't on the calendar says so too.
        yield* fill(play, 'From day', '2026-02-31');
        yield* play.expect(Locator.text('Use YYYY-MM-DD and HH:MM')).toExist();
        // Typed as people type a time, it reads as the console writes one.
        yield* fill(play, 'From day', '2026-11-20');
        yield* fill(play, 'From time', '930');
        yield* play.expect(fromTime).toHaveValue('09:30');
        // A bare hour is that hour on the dot.
        yield* fill(play, 'From time', '9');
        yield* play.expect(fromTime).toHaveValue('09:00');
        yield* play.expect(fromTime).toHaveAttribute('aria-invalid', false);
        yield* play.expect(Locator.text('Use HH:MM')).toBeAbsent();
        yield* play.expect(apply).toHaveAttribute('aria-disabled', false);
      }),
    ),
  );

  it.live(
    'on a phone, the picker is a sheet, which zooms out of a window of its own; a preset leaves it',
    () =>
      onPhone(
        Effect.suspend(() => {
          const from = Date.parse('2026-11-20T08:00:00Z');
          const to = Date.parse('2026-11-20T14:00:00Z');
          return withConsole(
            `/apps/atlas/metrics?from=${from}&to=${to}`,
            (play) =>
              Effect.gen(function* () {
                const trigger = HtmlLocator.role('button', { name: /^Time range/ });
                const sheet = HtmlLocator.role('dialog', { name: 'Time range' });
                const zoomOut = HtmlLocator.role('button', { name: 'Zoom out' }).pipe(Locator.inside(sheet));
                yield* play
                  .expect(HtmlLocator.role('button', { name: 'Time range: Nov 20, 08:00 – 14:00 UTC' }))
                  .toExist();
                yield* play.click(trigger);
                yield* play.click(zoomOut);
                yield* play.expect(sheet).toBeAbsent();
                const zoomed = (yield* currentRoute).search as { from?: number; to?: number };
                expect(zoomed.to! - zoomed.from!).toBeGreaterThan(to - from);
                yield* play.click(trigger);
                yield* play.click(
                  HtmlLocator.role('option', { name: 'Last 24 hours' }).pipe(Locator.inside(sheet)),
                );
                yield* play.expect(sheet).toBeAbsent();
                expect((yield* currentRoute).search).not.toHaveProperty('from');
                // A preset is a window with nothing to zoom out of.
                yield* play.click(trigger);
                yield* play.expect(zoomOut).toBeAbsent();
              }),
            { prefs: { utc: true } },
          );
        }),
      ),
  );

  it.live(
    'on a phone, the bar holds five things on every page of an app, so none moves from one to the next',
    () =>
      onPhone(
        Effect.forEach(['/apps/atlas', '/apps/atlas/settings', '/apps/notes'], (path) =>
          withConsole(path, (play) =>
            Effect.sync(() => {
              const [found] = Locator.all(play.root.container, bar);
              expect(found?.children?.filter((child) => child.tag !== undefined)).toHaveLength(5);
            }),
          ),
        ),
      ),
  );

  it.live('on a phone, More opens every page in a sheet, which a page picked in it closes', () =>
    onPhone(
      withConsole('/apps/atlas/logs', (play) =>
        Effect.gen(function* () {
          const sheet = HtmlLocator.role('dialog', { name: 'Pages' });
          const inSheet = (role: Role, name: string) =>
            HtmlLocator.role(role, { name }).pipe(Locator.inside(sheet));
          yield* play.expect(sheet).toBeAbsent();
          yield* play.expect(more).toHaveAttribute('aria-current', false);
          yield* play.click(more);
          yield* play.expect(inSheet('link', 'Logs')).toHaveAttribute('aria-current', 'page');
          yield* play.click(inSheet('button', 'Product'));
          yield* play.expect(inSheet('link', 'Sessions')).toHaveAttribute('href', '/apps/atlas/sessions');
          yield* play.click(inSheet('link', 'Sessions'));
          yield* play.expect(sheet).toBeAbsent();
        }),
      ),
    ),
  );

  it.live("on a phone, an item's page leads back to its list, and switches in a sheet", () =>
    onPhone(
      withConsole('/apps/atlas/database/items', (play) =>
        Effect.gen(function* () {
          yield* play.click(HtmlLocator.role('button', { name: 'items, switch collection' }));
          const sources = HtmlLocator.role('menuitem', { name: /^sources/ });
          yield* play.expect(sources).toHaveAttribute('href', '/apps/atlas/database/sources');
          yield* play.click(sources);
          yield* play.expect(sources).toBeAbsent();
          yield* play
            .expect(HtmlLocator.role('link', { name: 'Collections' }))
            .toHaveAttribute('href', '/apps/atlas/database');
        }),
      ),
    ),
  );

  it.live('the presets are one tab stop on the one in use, moved by the arrows, Home and End', () =>
    withConsole('/apps/atlas/metrics', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'Time range: Last 24 hours' }));
        yield* play.expect(preset('Last 24 hours')).toHaveAttribute('tabindex', '0');
        yield* play.expect(preset('Last hour')).toHaveAttribute('tabindex', '-1');
        yield* play.expect(preset('Last 24 hours')).toHaveAttribute('autofocus', '');
        yield* play.focus(preset('Last 24 hours'));
        yield* play.keydown(preset('Last 24 hours'), 'ArrowDown');
        yield* play.expect(preset('Last 7 days')).toBeFocused();
        yield* play.keydown(preset('Last 7 days'), 'Home');
        yield* play.expect(preset('Last hour')).toBeFocused();
        yield* play.keydown(preset('Last hour'), 'ArrowUp');
        yield* play.expect(preset('Last hour')).toBeFocused();
        yield* play.keydown(preset('Last hour'), 'End');
        yield* play.expect(preset('Last 30 days')).toBeFocused();
        yield* play.expect(preset('Last 30 days')).toHaveAttribute('tabindex', '0');
        yield* play.expect(preset('Last 24 hours')).toHaveAttribute('tabindex', '-1');
        // The one in use stays checked until another is picked.
        yield* play.expect(preset('Last 24 hours')).toHaveAttribute('aria-selected', 'true');
        yield* play.click(preset('Last 30 days'));
        expect((yield* currentRoute).search).toMatchObject({ range: '30d' });
      }),
    ),
  );
});
