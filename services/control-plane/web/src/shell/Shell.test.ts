import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { Router } from 'effect/ui';
import { HtmlLocator, TestMediaQueries } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import { DEFAULT_PREFS } from '#domain/prefs';
import { App } from '../App.ts';
import { AppRoute } from '../routes.ts';
import {
  consoleAt,
  currentRoute,
  linksToNowhere,
  requested,
  resetDemo,
  unnamedControls,
  withConsole,
} from '../testing/console.ts';
import { SheetModal } from './Navigation.ts';
import { NARROW, type Viewport } from './viewport.ts';

/** What `HtmlLocator.role` accepts, for the helpers that wrap it. */
type Role = Parameters<typeof HtmlLocator.role>[0];

const nav = HtmlLocator.role('navigation', { name: 'Navigation' });
const search = HtmlLocator.role('combobox', { name: 'Search pages, apps, traces and sessions' });

describe('shell', () => {
  it.live("an app's navigation gathers its pages into sections, and lists only the parts the stage has", () =>
    withConsole('/apps/atlas/settings', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { level: 1, name: 'General' })).toExist();
        const inNav = (role: Role, name?: string) =>
          HtmlLocator.role(role, name === undefined ? {} : { name }).pipe(Locator.inside(nav));
        const names = (role: Role) =>
          Locator.all(play.root.container, inNav(role)).map((node) =>
            HtmlLocator.nameOf(play.root.container, node).replace(/\s+/g, ' '),
          );
        // Flags joins with the live deployment's manifest, the alert badge with the rules.
        yield* play.expect(inNav('link', 'Flags')).toExist();
        yield* play
          .expect(inNav('button', 'Observability, 1 firing'))
          .toHaveAttribute('aria-expanded', 'false');
        // The section of the page on screen is open; the others open in place.
        yield* play.expect(inNav('button', 'Settings')).toHaveAttribute('aria-expanded', 'true');
        for (const section of ['Observability, 1 firing', 'Analytics', 'Resources']) {
          yield* play.click(inNav('button', section));
        }
        expect(names('link')).toEqual([
          'Overview',
          'Deployments',
          'Logs',
          'Traces',
          'Metrics',
          'Errors',
          'Alerts, 1 firing',
          'Traffic',
          'Speed',
          'Events',
          'Sessions',
          'Flags',
          // atlas declares no email or realtime.
          'Database',
          'Storage',
          'Jobs',
          'Cost',
          'General',
          'Access',
          'Secrets',
          'All apps',
          'Orgs',
          'Platform',
        ]);
        yield* play.expect(inNav('link', 'General')).toHaveAttribute('aria-current', 'page');
        yield* play.expect(inNav('link', 'Overview')).toHaveAttribute('aria-current', false);
        expect(unnamedControls(play.root.container)).toEqual([]);
        expect(linksToNowhere(play.root.container)).toEqual([]);
      }),
    ),
  );

  it.live('Settings lists its Access tab as a page of its own', () =>
    withConsole('/apps/atlas/settings?tab=access', (play) =>
      Effect.gen(function* () {
        const link = (name: string) => HtmlLocator.role('link', { name }).pipe(Locator.inside(nav));
        yield* play.expect(link('Access')).toHaveAttribute('aria-current', 'page');
        yield* play.expect(link('General')).toHaveAttribute('aria-current', false);
        yield* play.expect(link('General')).toHaveAttribute('href', '/apps/atlas/settings');
        yield* play.expect(link('Access')).toHaveAttribute('href', '/apps/atlas/settings?tab=access');
      }),
    ),
  );

  it.live('folded, the navigation is a rail whose sections open beside it', () =>
    withConsole(
      '/apps/atlas/logs',
      (play) =>
        Effect.gen(function* () {
          const observability = HtmlLocator.role('button', { name: 'Observability, 1 firing' }).pipe(
            Locator.inside(nav),
          );
          yield* play.click(observability);
          for (const [name, path] of [
            ['Traces', 'traces'],
            ['Metrics', 'metrics'],
            ['Errors', 'errors'],
            // The rail's pip says something fires; the flyout says which page.
            ['Alerts, 1 firing', 'alerts'],
          ] as const) {
            yield* play
              .expect(HtmlLocator.role('menuitem', { name }))
              .toHaveAttribute('href', `/apps/atlas/${path}`);
          }
        }),
      { prefs: { nav: 'folded' } },
    ),
  );

  it.live("the navigation's edge resizes it from the keyboard, within its bounds", () =>
    withConsole('/apps/atlas', (play) =>
      Effect.gen(function* () {
        const edge = HtmlLocator.role('separator', { name: 'Resize the navigation' });
        yield* play.expect(edge).toHaveAttribute('aria-valuenow', '232');
        yield* play.keydown(edge, 'ArrowRight');
        yield* play.expect(edge).toHaveAttribute('aria-valuenow', '248');
        for (let i = 0; i < 12; i++) yield* play.keydown(edge, 'ArrowLeft');
        yield* play.expect(edge).toHaveAttribute('aria-valuenow', '200');
      }),
    ),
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
        const bar = HtmlLocator.role('navigation', { name: 'Sections' });
        resetDemo();
        const narrow = yield* at({ narrow: true, phone: false });
        expect(Locator.all(narrow.container, shell).map((node) => node.attrs['data-nav'])).toEqual([
          'folded',
        ]);
        yield* TestHost.settle;
        expect(Locator.all(narrow.container, shell).map((node) => node.attrs['data-nav'])).toEqual([
          'folded',
        ]);
        const phone = yield* at({ narrow: true, phone: true });
        expect(Locator.all(phone.container, bar)).toHaveLength(1);
        const wide = yield* at({ narrow: false, phone: false });
        expect(Locator.all(wide.container, shell).map((node) => node.attrs['data-nav'])).toEqual(['open']);
        expect(Locator.all(wide.container, bar)).toHaveLength(0);
      }).pipe(Effect.scoped, Effect.provide(consoleAt('/apps/atlas/logs'))),
  );

  it.live('once the media query answers, the window it reads decides the fold', () =>
    Effect.gen(function* () {
      yield* TestMediaQueries.set(NARROW, true);
      yield* withConsole('/apps/atlas/logs', (play) =>
        Effect.gen(function* () {
          const edge = HtmlLocator.role('separator', { name: 'Resize the navigation' });
          // Folded: the rail has no edge to drag.
          yield* play.expect(edge).toBeAbsent();
          // The window widens past the breakpoint: the sidebar opens.
          yield* TestMediaQueries.set(NARROW, false);
          yield* play.expect(edge).toExist();
        }),
      );
    }).pipe(Effect.provide(TestMediaQueries.layer)),
  );

  it.live('search opens from the toolbar, and jumps to a page', () =>
    withConsole('/apps/atlas/settings', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'Search' }).pipe(Locator.inside(nav)));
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
        expect(route._tag).toBe('Alerts');
        expect(route.search).toMatchObject({ new: true });
        yield* play.expect(HtmlLocator.role('dialog', { name: /alert rule/i })).toExist();
      }),
    ),
  );

  it.live("a trace that isn't found is named whole in the breadcrumb, as its page names it", () =>
    withConsole('/apps/atlas/traces/0001c8d8280000020000000000000999', (play) =>
      Effect.gen(function* () {
        const crumbs = HtmlLocator.role('navigation', { name: 'Breadcrumbs' });
        yield* play
          .expect(HtmlLocator.role('heading', { level: 1, name: /0001c8d8280000020000000000000999/ }))
          .toExist();
        yield* play.expect(crumbs).toHaveText(/Traces\s*0001c8d8280000020000000000000999$/);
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
        yield* play.expect(HtmlLocator.role('alert')).toHaveText(/Couldn't copy to the clipboard/);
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
        yield* play.expect(HtmlLocator.role('status')).toHaveText(/Copied the link to this page/);
        yield* play.expect(HtmlLocator.role('dialog', { name: /Copied/ })).toBeAbsent();
      }),
    ),
  );

  it.live("the alerts drawer says each rule's state as the Alerts page does, firing first", () =>
    withConsole('/apps/atlas', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'Alerts, 1 firing' }));
        const drawer = HtmlLocator.role('dialog', { name: 'Alerts' });
        const rows = HtmlLocator.role('listitem').pipe(Locator.inside(drawer));
        yield* play.expect(rows).toExist();
        const texts = Locator.all(play.root.container, rows).map((row) => Locator.textOf(row));
        expect(texts[0]).toMatch(/^Refresh jobs failing\s*Firing/);
        // Red, as the bell, the sidebar's count and the Alerts page have it: never amber here alone.
        yield* play
          .expect(
            Locator.className('chip').pipe(
              Locator.inside(drawer),
              Locator.and(Locator.attr('data-tone', 'bad')),
            ),
          )
          .toHaveText('Firing');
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

  it.live("an app that doesn't exist lists no pages of a made-up app, only the ways out", () =>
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
        // The foot's links, kept from the first paint so the foot doesn't move as the app turns out not to exist.
        expect(links).toEqual(['All apps', 'Orgs', 'Platform']);
        yield* play
          .expect(HtmlLocator.role('button', { name: 'Switch app' }).pipe(Locator.inside(nav)))
          .toExist();
        yield* play.expect(HtmlLocator.role('button', { name: /^Time range/ })).toBeAbsent();
      }),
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

  it.live('the scope switcher lists apps by org and the stages of each, and keeps the page', () =>
    withConsole('/apps/atlas/settings', (play) =>
      Effect.gen(function* () {
        yield* play.click(
          HtmlLocator.role('button', { name: 'Switch app and stage: atlas, prod' }).pipe(Locator.inside(nav)),
        );
        const dialog = HtmlLocator.role('dialog', { name: 'Switch app and stage' });
        const inDialog = (role: Role, name: string | RegExp) =>
          HtmlLocator.role(role, { name }).pipe(Locator.inside(dialog));
        for (const org of ['demo', 'kestrel']) yield* play.expect(inDialog('group', org)).toExist();
        for (const app of ['atlas', 'inbox', 'shortlinks', 'notes', 'All apps']) {
          yield* play.expect(inDialog('link', new RegExp(`^${app}`))).toExist();
        }
        yield* play.expect(inDialog('link', /^notes/)).toHaveAttribute('href', '/apps/notes/settings');
        // Production first, then the previews.
        expect(
          Locator.all(play.root.container, inDialog('link', /^(prod|pr-41), /)).map((link) =>
            Locator.textOf(link).startsWith('prod'),
          ),
        ).toEqual([true, false]);
        // Another stage of this app keeps the page; a preview is one of them.
        yield* play
          .expect(inDialog('link', /^pr-41, preview/))
          .toHaveAttribute('href', '/apps/atlas/settings?stage=pr-41');
        // Enter follows the first app the filter finds.
        const filter = inDialog('textbox', 'Find an app');
        yield* play.type(filter, 'note');
        yield* play.keydown(filter, 'Enter');
        const route = yield* currentRoute;
        expect(route._tag).toBe('Settings');
        expect(route.params).toMatchObject({ app: 'notes' });
      }),
    ),
  );

  it.live('the scope switcher moves between apps and their stages with the arrow keys', () =>
    withConsole('/apps/atlas/deployments', (play) =>
      Effect.gen(function* () {
        yield* play.click(
          HtmlLocator.role('button', { name: 'Switch app and stage: atlas, prod' }).pipe(Locator.inside(nav)),
        );
        const dialog = HtmlLocator.role('dialog', { name: 'Switch app and stage' });
        const option = (name: RegExp) => HtmlLocator.role('link', { name }).pipe(Locator.inside(dialog));
        const filter = HtmlLocator.role('textbox', { name: 'Find an app' });
        yield* play.expect(option(/^inbox/)).toExist();
        yield* play.focus(filter);
        yield* play.press('ArrowDown');
        yield* play.expect(option(/^atlas/)).toBeFocused();
        yield* play.press('ArrowDown');
        yield* play.expect(option(/^inbox/)).toBeFocused();
        // Right goes into the stages of the app in focus, Left back to it.
        yield* play.press('ArrowRight');
        yield* play.expect(option(/^prod, production/)).toBeFocused();
        yield* play.press('ArrowLeft');
        yield* play.expect(option(/^inbox/)).toBeFocused();
        yield* play.press('ArrowUp');
        yield* play.press('ArrowUp');
        yield* play.expect(filter).toBeFocused();
      }),
    ),
  );

  it.live('search opens an org, read only once it opens', () =>
    withConsole('/', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('link', { name: 'atlas' })).toExist();
        const orgReads = () => requested.filter((url) => url.includes('/v1/orgs'));
        expect(orgReads()).toHaveLength(0);
        yield* play.click(HtmlLocator.role('button', { name: 'Search' }).pipe(Locator.inside(nav)));
        yield* play.expect(HtmlLocator.role('option', { name: /kestrel/ })).toExist();
        expect(orgReads()).toHaveLength(1);
        yield* play.type(search, 'kestrel');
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

describe('time picker', () => {
  it.live("a custom range typed into the time picker becomes the page's window", () =>
    withConsole('/apps/atlas/metrics', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'Time range: Last 24 hours' }));
        // Days read as ISO, whatever the browser's locale: never a US 12/02/2026.
        yield* play.expect(HtmlLocator.label('From day')).toHaveAttribute('placeholder', 'yyyy-mm-dd');
        // Apply is quiet until the range is changed, then the primary action.
        const apply = HtmlLocator.role('button', { name: 'Apply range' });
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
          .expect(HtmlLocator.role('button', { name: 'Apply range' }))
          .toHaveAttribute('aria-disabled', 'true');
        yield* play.expect(HtmlLocator.role('alert')).toHaveText('The start is after the end.');
      }),
    ),
  );

  it.live("a time that doesn't read stays as typed, says what's wanted, and keeps Apply off", () =>
    withConsole('/apps/atlas/metrics', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'Time range: Last 24 hours' }));
        const apply = HtmlLocator.role('button', { name: 'Apply range' });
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

  it.live('on a phone, the sheet names the window it zooms out from; a preset leaves it', () =>
    Effect.gen(function* () {
      yield* TestMediaQueries.set('(max-width: 639px)', true);
      yield* TestMediaQueries.set('(max-width: 767px)', true);
      const from = Date.parse('2026-11-20T08:00:00Z');
      const to = Date.parse('2026-11-20T14:00:00Z');
      yield* withConsole(
        `/apps/atlas/metrics?from=${from}&to=${to}`,
        (play) =>
          Effect.gen(function* () {
            const trigger = HtmlLocator.role('button', { name: /^Time range/ });
            const sheet = HtmlLocator.role('dialog', { name: 'Time range' });
            const inSheet = (name: string) =>
              HtmlLocator.role('button', { name }).pipe(Locator.inside(sheet));
            // The bar holds the trigger alone: no room beside it on a phone.
            yield* play.expect(HtmlLocator.role('button', { name: 'Zoom out' })).toBeAbsent();
            yield* play
              .expect(HtmlLocator.role('button', { name: 'Back to the last 24 hours' }))
              .toBeAbsent();
            yield* play.click(trigger);
            yield* play
              .expect(Locator.text('Nov 20, 08:00 – 14:00 UTC').pipe(Locator.inside(sheet)))
              .toExist();
            yield* play.click(inSheet('Zoom out'));
            yield* play.expect(sheet).toBeAbsent();
            const zoomed = (yield* currentRoute).search as { from?: number; to?: number };
            expect(zoomed.to! - zoomed.from!).toBeGreaterThan(to - from);
            // Back to 24 hours is the preset of that name: no button repeats it.
            yield* play.click(trigger);
            yield* play.expect(inSheet('Last 24 hours')).toBeAbsent();
            yield* play.click(
              HtmlLocator.role('option', { name: 'Last 24 hours' }).pipe(Locator.inside(sheet)),
            );
            yield* play.expect(sheet).toBeAbsent();
            expect((yield* currentRoute).search).not.toHaveProperty('from');
          }),
        { prefs: { utc: true } },
      );
    }).pipe(Effect.provide(TestMediaQueries.layer)),
  );

  it.live('on a phone, the closed sheet of navigation is out of reach until More opens it', () =>
    Effect.gen(function* () {
      yield* TestMediaQueries.set('(max-width: 639px)', true);
      yield* TestMediaQueries.set('(max-width: 767px)', true);
      yield* withConsole('/apps/atlas/logs', (play) =>
        Effect.gen(function* () {
          // Off-screen, its links would still take Tab and a screen reader's cursor.
          const sheet = Locator.tag('nav').pipe(Locator.and(Locator.attr('aria-label', 'Navigation')));
          yield* play.expect(sheet).toHaveAttribute('inert', '');
          yield* play.click(HtmlLocator.role('button', { name: 'More' }));
          yield* play.expect(sheet).toHaveAttribute('inert', false);
          yield* play.click(HtmlLocator.role('link', { name: 'Deployments' }).pipe(Locator.inside(sheet)));
          yield* play.expect(sheet).toHaveAttribute('inert', '');
        }),
      );
    }).pipe(Effect.provide(TestMediaQueries.layer)),
  );

  it.live('on a phone, the open sheet is modal: the page behind is inert, and focus goes back to More', () =>
    Effect.gen(function* () {
      yield* TestMediaQueries.set('(max-width: 639px)', true);
      yield* TestMediaQueries.set('(max-width: 767px)', true);
      yield* withConsole('/apps/atlas/logs', (play) =>
        Effect.gen(function* () {
          const sheet = Locator.tag('nav').pipe(Locator.and(Locator.attr('aria-label', 'Navigation')));
          const behind = Locator.tag('div').pipe(Locator.and(Locator.attr('class', 'main')));
          const more = HtmlLocator.role('button', { name: 'More' });
          const modal = (open: boolean, returnFocus: boolean) =>
            SheetModal({ open, returnFocus, to: 'nav-more' });
          yield* play.click(more);
          yield* play.expect(behind).toHaveAttribute('inert', '');
          yield* play.expectMount(modal(true, true));
          // Escape, as the kit's dismissal stack hears it once no menu in the sheet is open.
          yield* play.mounted(SheetModal, { reason: 'escape-key', pointerType: '' });
          yield* play.expect(sheet).toHaveAttribute('inert', '');
          yield* play.expect(behind).toHaveAttribute('inert', false);
          yield* play.expectMount(modal(false, true));
          // The page on screen's own link closes it, and leads nowhere: focus goes back to More.
          yield* play.click(more);
          yield* play.click(HtmlLocator.role('link', { name: 'Logs' }).pipe(Locator.inside(sheet)));
          yield* play.expectMount(modal(false, true));
          // A link to another page leaves focus to that page's heading.
          yield* play.click(more);
          yield* play.click(HtmlLocator.role('link', { name: 'Deployments' }).pipe(Locator.inside(sheet)));
          yield* play.expectMount(modal(false, false));
        }),
      );
    }).pipe(Effect.provide(TestMediaQueries.layer)),
  );

  it.live('the presets are one tab stop on the one in use, moved by the arrows, Home and End', () =>
    withConsole('/apps/atlas/metrics', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'Time range: Last 24 hours' }));
        yield* play.expect(preset('Last 24 hours')).toHaveAttribute('tabindex', '0');
        yield* play.expect(preset('Last 15 minutes')).toHaveAttribute('tabindex', '-1');
        yield* play.expect(preset('Last 24 hours')).toHaveAttribute('autofocus', '');
        // Two columns: Down is a row on, Right the next one along.
        yield* play.focus(preset('Last 24 hours'));
        yield* play.keydown(preset('Last 24 hours'), 'ArrowDown');
        yield* play.expect(preset('Last 7 days')).toBeFocused();
        yield* play.keydown(preset('Last 7 days'), 'ArrowLeft');
        yield* play.expect(preset('Last 2 days')).toBeFocused();
        yield* play.keydown(preset('Last 2 days'), 'Home');
        yield* play.expect(preset('Last 15 minutes')).toBeFocused();
        yield* play.keydown(preset('Last 15 minutes'), 'ArrowUp');
        yield* play.expect(preset('Last 15 minutes')).toBeFocused();
        yield* play.keydown(preset('Last 15 minutes'), 'End');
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
