import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { currentRoute, requested, unnamedControls, withConsole } from '../testing/console.ts';

const nav = HtmlLocator.role('navigation', { name: 'Navigation' });
const search = HtmlLocator.role('combobox', { name: 'Search pages, apps, traces and sessions' });

describe('shell', () => {
  it.live("an app's navigation names every page it has, and only those", () =>
    withConsole('/apps/atlas/settings', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { level: 1, name: 'Settings' })).toExist();
        const pages = [
          'Overview',
          'Deployments',
          'Logs',
          'Traces',
          'Metrics',
          'Errors',
          'Vitals',
          'Alerts, 1 firing',
          'Analytics',
          'Events',
          'Sessions',
          'Flags',
          'Jobs',
          'Database',
          'Storage',
          'Secrets',
          'Cost',
          'Settings',
        ];
        // Pages that depend on the live deployment join the list with its manifest; the alert badge with the rules.
        const links = Locator.all(play.root.container, HtmlLocator.role('link').pipe(Locator.inside(nav)))
          .map((link) => HtmlLocator.nameOf(play.root.container, link).replace(/\s+/g, ''))
          .filter((name) => !name.startsWith('Platform'));
        expect(links).toEqual(pages.map((p) => p.replace(/\s+/g, '')));
        // atlas declares no email or realtime; it has analytics and flags.
        yield* play
          .expect(
            HtmlLocator.role('link', { name: 'Settings' }).pipe(
              Locator.inside(HtmlLocator.role('navigation', { name: 'Navigation' })),
            ),
          )
          .toHaveAttribute('aria-current', 'page');
        yield* play
          .expect(HtmlLocator.role('link', { name: 'Overview' }).pipe(Locator.inside(nav)))
          .toHaveAttribute('aria-current', false);
        expect(unnamedControls(play.root.container)).toEqual([]);
      }),
    ),
  );

  it.live('search opens from the toolbar, and jumps to a page', () =>
    withConsole('/apps/atlas/settings', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'Search' }));
        yield* play.type(search, 'Logs');
        yield* play.keydown(search, 'Enter');
        expect((yield* currentRoute)._tag).toBe('Logs');
      }),
    ),
  );

  it.live(
    '⌘K opens the search, which finds a page’s view by what it’s about, such as Events’ Retention',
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

  it.live('the app picker groups apps by org once there are several, and keeps the page', () =>
    withConsole('/apps/atlas/settings', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'App: atlas. Switch app' }));
        for (const name of ['atlas', 'inbox', 'shortlinks', 'notes', 'All apps']) {
          yield* play.expect(HtmlLocator.role('menuitem', { name })).toExist();
        }
        yield* play.expect(Locator.text('kestrel', { exact: true })).toExist();
        yield* play
          .expect(HtmlLocator.role('menuitem', { name: 'notes' }))
          .toHaveAttribute('href', '/apps/notes/settings');
      }),
    ),
  );

  it.live('search opens an org, read only once it opens', () =>
    withConsole('/', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('link', { name: 'atlas' })).toExist();
        const orgReads = () => requested.filter((url) => url.includes('/v1/orgs'));
        expect(orgReads()).toHaveLength(0);
        yield* play.click(HtmlLocator.role('button', { name: 'Search' }));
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

describe('time picker', () => {
  it.live('a custom range typed into the time picker becomes the page’s window', () =>
    withConsole('/apps/atlas/metrics', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'Time range: Last 24 hours' }));
        yield* play.type(HtmlLocator.label('From'), '2026-11-20T08:00');
        yield* play.type(HtmlLocator.label('To'), '2026-11-21T09:30');
        yield* play.click(HtmlLocator.role('button', { name: 'Apply range' }));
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
        yield* play.type(HtmlLocator.label('From'), '2026-11-21T09:30');
        yield* play.type(HtmlLocator.label('To'), '2026-11-20T08:00');
        yield* play
          .expect(HtmlLocator.role('button', { name: 'Apply range' }))
          .toHaveAttribute('aria-disabled', 'true');
      }),
    ),
  );

  it.live('on Retention the picker offers spans the cohorts need, and checks the one it reads', () =>
    withConsole('/apps/atlas/events?tab=retention', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'Time range: Last 8 weeks' }));
        const list = HtmlLocator.role('listbox', { name: 'Time range' });
        yield* play.expect(list).toHaveAttribute('aria-describedby');
        yield* play.expect(Locator.text('Retention reads at least 8 weeks.')).toExist();
        const options = Locator.all(
          play.root.container,
          HtmlLocator.role('option').pipe(Locator.inside(list)),
        );
        // Each reads its span and its short form: "Last 8 weeks", "8w".
        expect(options.map((o) => Locator.textOf(o))).toEqual(['Last 8 weeks8w', 'Last 12 weeks12w']);
        expect(options[0]?.attrs?.['aria-selected']).toBe('true');
        yield* play.click(HtmlLocator.role('option', { name: /Last 12 weeks/ }));
        expect((yield* currentRoute).search).toMatchObject({ range: '84d' });
      }),
    ),
  );
});
