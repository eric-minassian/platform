import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { currentRoute, requested, unnamedControls, withConsole } from '../testing/console.ts';

/** What `HtmlLocator.role` accepts, for the helpers that wrap it. */
type Role = Parameters<typeof HtmlLocator.role>[0];

const nav = HtmlLocator.role('navigation', { name: 'Navigation' });
const search = HtmlLocator.role('combobox', { name: 'Search pages, apps, traces and sessions' });

describe('shell', () => {
  it.live("an app's navigation gathers its pages into sections, and lists only the parts the stage has", () =>
    withConsole('/apps/atlas/settings', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { level: 1, name: 'Settings' })).toExist();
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
          'General',
          'Access',
          'Secrets',
          'Cost',
          'All apps',
          'Orgs',
          'Platform',
        ]);
        yield* play.expect(inNav('link', 'General')).toHaveAttribute('aria-current', 'page');
        yield* play.expect(inNav('link', 'Overview')).toHaveAttribute('aria-current', false);
        expect(unnamedControls(play.root.container)).toEqual([]);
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
            ['Alerts', 'alerts'],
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
