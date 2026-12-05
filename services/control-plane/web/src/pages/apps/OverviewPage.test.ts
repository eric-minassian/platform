import { afterEach, describe, expect, it } from '@effect/vitest';
import { Effect, Option, Schema } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import { stageMemory } from '../../queries/remembered.ts';
import { AppRoute } from '../../routes.ts';
import { currentRoute, unnamedControls, withConsole } from '../../testing/console.ts';

/** What the Overview remembers of a stage's cards, read back as its next load does. */
const attention = stageMemory(
  'attention-rows',
  Schema.Struct({ rows: Schema.Finite, more: Schema.Boolean, line: Schema.optional(Schema.String) }),
);
const recent = stageMemory('recent-deployments', Schema.Finite);
const rollback = stageMemory('rollback', Schema.Boolean);
const previews = stageMemory('other-stages', Schema.Finite);
const head = stageMemory(
  'overview-head',
  Schema.Struct({ description: Schema.NullOr(Schema.String), speed: Schema.optional(Schema.Boolean) }),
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

const AppRouteOf = (href: string | undefined) => Option.getOrThrow(AppRoute.parse(href ?? ''));
const main = HtmlLocator.role('main');
const inMain = (role: Parameters<typeof HtmlLocator.role>[0], name: string | RegExp) =>
  HtmlLocator.role(role, { name }).pipe(Locator.inside(main));

describe('overview', () => {
  it.live('the live deployment leads, then health, one chart, and the stage around them', () =>
    withConsole('/apps/atlas', (play) =>
      Effect.gen(function* () {
        const live = HtmlLocator.role('region', { name: 'Production deployment' });
        yield* play.expect(live).toExist();
        yield* play
          .expect(HtmlLocator.role('link', { name: /^atlas\.example\.com/ }).pipe(Locator.inside(live)))
          .toExist();
        for (const name of [
          'Needs attention',
          'Routes',
          'Previews',
          'Speed',
          'Resources',
          'Recent deployments',
        ]) {
          // A card with a count says it after its title: "Previews (1)".
          yield* play
            .expect(HtmlLocator.role('heading', { name: new RegExp(`^${name}( \\(\\d+\\))?$`) }))
            .toExist();
        }
        // Prod has uptime and a cost; atlas measures browsers, so visitors too.
        for (const label of ['Requests', '5xx rate', 'p95 latency', 'Uptime']) {
          yield* play.expect(Locator.text(label, { exact: true }).pipe(Locator.inside(main))).toExist();
        }
        yield* play.expect(inMain('link', 'Cost')).toHaveAttribute('href', /^\/apps\/atlas\/cost/);
        expect(unnamedControls(play.root.container)).toEqual([]);
        for (const [role, name] of [
          ['button', 'Roll back'],
          ['button', 'More for the live deployment'],
          ['group', 'Chart'],
          ['button', 'More for Requests'],
          ['link', 'Latency by route'],
        ] as const) {
          yield* play.expect(inMain(role, name)).toExist();
        }
        yield* play.expect(inMain('link', 'Visit')).toHaveAttribute('href', 'https://atlas.example.com');
        yield* play
          .expect(inMain('link', 'example/atlas'))
          .toHaveAttribute('href', 'https://github.com/example/atlas');
      }),
    ),
  );

  it.live('the chart switches what it draws, and its menu opens it in Metrics or starts an alert', () =>
    withConsole('/apps/atlas', (play) =>
      Effect.gen(function* () {
        const chart = HtmlLocator.role('group', { name: 'Chart' });
        // atlas has jobs, so its runs are one of the choices.
        for (const name of ['Requests', 'Latency', '5xx rate', 'Page views', 'Job runs']) {
          yield* play.expect(HtmlLocator.role('button', { name }).pipe(Locator.inside(chart))).toExist();
        }
        const errors = HtmlLocator.role('button', { name: '5xx rate' }).pipe(Locator.inside(chart));
        yield* play.click(errors);
        yield* play.expect(errors).toHaveAttribute('aria-pressed', 'true');
        yield* play.expect(HtmlLocator.role('heading', { name: '5xx rate' })).toExist();
        yield* play.click(HtmlLocator.role('button', { name: 'More for 5xx rate' }));
        const items = Locator.all(play.root.container, HtmlLocator.role('menuitem')).map((i) =>
          HtmlLocator.nameOf(play.root.container, i),
        );
        expect(items).toEqual(['Open in Metrics', 'Create alert']);
        const open = Locator.get(
          play.root.container,
          HtmlLocator.role('menuitem', { name: 'Open in Metrics' }),
        );
        const route = AppRouteOf(open.attrs?.['href']);
        expect(route).toMatchObject({ _tag: 'Metrics' });
        expect(route.search).toHaveProperty('view');
      }),
    ),
  );

  it.live('a stage without jobs offers no chart of their runs, and says why', () =>
    withConsole('/apps/shortlinks', (play) =>
      Effect.gen(function* () {
        const chart = HtmlLocator.role('group', { name: 'Chart' });
        yield* play
          .expect(HtmlLocator.role('button', { name: 'Requests' }).pipe(Locator.inside(chart)))
          .toExist();
        yield* play.expect(HtmlLocator.role('heading', { name: /^Resources/ })).toExist();
        // The tab keeps its place from the first paint, so none appears late.
        const jobs = HtmlLocator.role('button', { name: 'Job runs' }).pipe(Locator.inside(chart));
        yield* play.expect(jobs).toHaveAttribute('aria-disabled', 'true');
        yield* play.expect(jobs).toHaveAttribute('title', 'shortlinks declares no jobs on prod');
      }),
    ),
  );

  it.live('the rollback asks first, naming the deployment it goes back to', () =>
    withConsole('/apps/atlas', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('button', { name: 'Roll back' }));
        yield* play.expect(HtmlLocator.role('alertdialog', { name: /^Roll prod back to / })).toExist();
        yield* play
          .expect(HtmlLocator.role('button', { name: /^Roll back to / }))
          .toHaveAttribute('data-agent-confirm');
        expect((yield* currentRoute)._tag).toBe('Overview');
      }),
    ),
  );

  it.live('what needs attention links to its page: the firing alert to its rule', () =>
    withConsole('/apps/atlas', (play) =>
      Effect.gen(function* () {
        const alert = HtmlLocator.role('link', { name: /^Refresh jobs failing/ });
        yield* play.expect(alert).toExist();
        const href = Locator.get(play.root.container, alert).attrs?.['href'];
        expect(AppRouteOf(href)).toMatchObject({ _tag: 'Alerts', search: { rule: 'a_jobs' } });
      }),
    ),
  );

  it.live(
    'what needs attention fills in one order, alerts then errors then jobs, and is counted once read',
    () =>
      withConsole('/apps/atlas', (play) =>
        Effect.gen(function* () {
          yield* play.expect(HtmlLocator.role('heading', { name: 'Needs attention (5)' })).toExist();
          // The card leads the first column.
          const column = Locator.all(play.root.container, Locator.className('overview-column'))[0]!;
          const list = Locator.all(column, Locator.className('card-list'))[0]!;
          const rows = () =>
            Locator.all(list, HtmlLocator.role('listitem')).map((row) => Locator.textOf(row));
          // Alerts, then the errors with events in the range (most first), then failing jobs, each
          // source's rows under the one before. A failing job's dead letters are on its row, not
          // a second row for the same job.
          expect(rows()).toEqual([
            expect.stringMatching(/^Refresh jobs failing/),
            expect.stringMatching(/^[A-Za-z]+Error/),
            expect.stringMatching(/^[A-Za-z]+Error/),
            expect.stringMatching(/^[A-Za-z]+Error/),
            expect.stringMatching(/^refreshqueue.* runs failed · 1 dead letter/),
          ]);
          // An error's events are those in the page's range, as the Errors list counts them.
          yield* play.expect(Locator.text(' in 24h')).toExist();
          const counts = rows()
            .slice(1, 4)
            .map((row) => Number(/Error(\d+) in 24h/.exec(row)?.[1]));
          expect(counts.every((n) => n > 0)).toBe(true);
          expect(counts).toEqual(counts.toSorted((a, b) => b - a));
        }),
      ),
  );

  it.live('open errors with no events in the range make one quiet row, not a row each', () => {
    // An hour from now: no error has events in it.
    const from = Date.now() + 3_600_000;
    return withConsole(`/apps/atlas?from=${from}&to=${from + 3_600_000}`, (play) =>
      Effect.gen(function* () {
        const quiet = HtmlLocator.role('link', { name: /^No new errors in this range/ });
        yield* play.expect(quiet).toExist();
        yield* play.expect(Locator.text('3 open errors').pipe(Locator.inside(quiet))).toExist();
        expect(AppRouteOf(Locator.get(play.root.container, quiet).attrs?.['href'])).toMatchObject({
          _tag: 'Errors',
        });
        // It needs nothing done, so the card's count leaves it out.
        yield* play.expect(HtmlLocator.role('heading', { name: 'Needs attention (2)' })).toExist();
        // No error row is left with a count of none, and none is left out to count under the list.
        yield* play.expect(Locator.text('0 in this range')).toBeAbsent();
        yield* play.expect(Locator.text('more open error')).toBeAbsent();
      }),
    );
  });

  it.live('what needs no look is named in a line, and only what the stage can have', () =>
    withConsole('/apps/inbox', (play) =>
      Effect.gen(function* () {
        // inbox measures no browsers, so there are no vitals to look for.
        yield* play.expect(Locator.text('Nothing needs attention', { exact: true })).toExist();
        yield* play
          .expect(Locator.text('No firing alerts, open errors or failing jobs.', { exact: true }))
          .toExist();
        // Its one deployment says there is no other, rather than leaving the card short.
        yield* play.expect(Locator.text('No earlier deployments.', { exact: true })).toExist();
      }),
    ).pipe(
      Effect.andThen(
        withConsole('/apps/atlas?stage=pr-41', (play) =>
          Effect.gen(function* () {
            yield* play.expect(HtmlLocator.role('heading', { name: 'Needs attention (1)' })).toExist();
            // The sources with nothing to show share a line under the one that has.
            yield* play
              .expect(Locator.text('No firing alerts, open errors or poor vitals.', { exact: true }))
              .toExist();
          }),
        ),
      ),
    ),
  );

  it.live('the cards remember what they listed, so the next load holds as many rows, in their words', () => {
    storage();
    return withConsole('/apps/inbox', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('Nothing needs attention', { exact: true })).toExist();
        yield* play.expect(Locator.text('No earlier deployments.', { exact: true })).toExist();
        // Clear: no rows, and the line that says so.
        expect(attention.read('inbox/prod')).toEqual({
          rows: 0,
          more: false,
          line: 'No firing alerts, open errors or failing jobs.',
        });
        expect(recent.read('inbox/prod')).toBe(1);
        // inbox has nothing to roll back to: its next load holds no room for Roll back.
        expect(rollback.read('inbox/prod')).toBe(false);
        expect(previews.read('inbox/prod')).toBe(0);
        // inbox measures no browsers: its next load holds no Speed card.
        expect(head.read('inbox/prod')).toMatchObject({
          description: 'Collects replies to the newsletter and sends the digest',
          speed: false,
        });
      }),
    ).pipe(
      Effect.andThen(
        withConsole('/apps/atlas?stage=pr-41', (play) =>
          Effect.gen(function* () {
            yield* play.expect(HtmlLocator.role('heading', { name: 'Needs attention (1)' })).toExist();
            // One row, and the line under it.
            expect(attention.read('atlas/pr-41')).toEqual({
              rows: 1,
              more: false,
              line: 'No firing alerts, open errors or poor vitals.',
            });
            expect(head.read('atlas/pr-41')?.speed).toBe(true);
          }),
        ),
      ),
      Effect.andThen(
        withConsole('/apps/atlas', (play) =>
          Effect.gen(function* () {
            yield* play.expect(HtmlLocator.role('button', { name: 'Roll back' })).toExist();
            expect(rollback.read('atlas/prod')).toBe(true);
          }),
        ),
      ),
    );
  });

  it.live(
    'what the stage records closes each column: custom metrics on the left, rate limits on the right',
    () =>
      withConsole('/apps/atlas', (play) =>
        Effect.gen(function* () {
          const column = (name: string) =>
            HtmlLocator.role('heading', { name }).pipe(Locator.inside(Locator.className('overview-column')));
          yield* play.expect(column('Custom metrics')).toExist();
          yield* play.expect(column('Rate limits')).toExist();
          const columns = Locator.all(play.root.container, Locator.className('overview-column'));
          expect(columns).toHaveLength(2);
          expect(Locator.textOf(columns[0]!)).toMatch(/Routes[\s\S]*Custom metrics/);
          expect(Locator.textOf(columns[1]!)).toMatch(/Resources[\s\S]*Rate limits/);
        }),
      ),
  );

  it.live('resources link to their pages, and the parts not declared say how to add them', () =>
    withConsole('/apps/atlas', (play) =>
      Effect.gen(function* () {
        const database = HtmlLocator.role('link', { name: /^Database/ });
        yield* play.expect(database).toHaveAttribute('href', /^\/apps\/atlas\/database/);
        yield* play
          .expect(HtmlLocator.role('link', { name: /^feeds/ }))
          .toHaveAttribute('href', /^\/apps\/atlas\/storage/);
        // atlas sends no email: its link says how to start, and its page does too.
        yield* play
          .expect(HtmlLocator.role('link', { name: 'Email' }).pipe(Locator.inside(HtmlLocator.role('main'))))
          .toHaveAttribute('title', 'Set email in plat.config.ts and deploy.');
      }),
    ),
  );

  it.live("prod lists its previews, and a preview's own overview lists the rest without prod's figures", () =>
    withConsole('/apps/atlas', (play) =>
      Effect.gen(function* () {
        const preview = HtmlLocator.role('link', { name: 'pr-41' });
        yield* play.expect(preview).toHaveAttribute('href', '/apps/atlas?stage=pr-41');
      }),
    ).pipe(
      Effect.andThen(
        withConsole('/apps/atlas?stage=pr-41', (play) =>
          Effect.gen(function* () {
            yield* play.expect(HtmlLocator.role('region', { name: 'Live on pr-41' })).toExist();
            yield* play.expect(HtmlLocator.role('heading', { name: /^Other stages/ })).toExist();
            yield* play
              .expect(HtmlLocator.role('link', { name: 'prod' }))
              .toHaveAttribute('href', '/apps/atlas');
            yield* play.expect(Locator.text('p95 latency', { exact: true })).toExist();
            yield* play.expect(Locator.text('Uptime', { exact: true })).toBeAbsent();
            yield* play.expect(inMain('link', 'Cost')).toBeAbsent();
          }),
        ),
      ),
    ),
  );

  it.live('an app with a host of its own is visited there', () =>
    withConsole('/apps/shortlinks', (play) =>
      Effect.gen(function* () {
        yield* play.expect(inMain('link', 'Visit')).toHaveAttribute('href', 'https://go.example.com');
        yield* play
          .expect(Locator.text('go.example.com').pipe(Locator.inside(HtmlLocator.role('definition'))))
          .toExist();
      }),
    ),
  );

  it.live('a stage that measures no browsers has no visitors or speed', () =>
    withConsole('/apps/inbox', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { name: /^Resources/ })).toExist();
        yield* play.expect(Locator.text('Uptime', { exact: true })).toExist();
        yield* play.expect(inMain('link', 'Visitors')).toBeAbsent();
        yield* play.expect(HtmlLocator.role('heading', { name: 'Speed' })).toBeAbsent();
      }),
    ),
  );
});

describe('overview, when a read fails', () => {
  const unread = (play: { readonly root: { readonly container: Locator.Node } }, title: string) =>
    // Each "—" names what failed once for a screen reader; a figure's tooltip says it again, unseen by one.
    Locator.all(
      play.root.container,
      Locator.text(title, { exact: true }).pipe(
        Locator.and(Locator.className('sr-only')),
        Locator.inside(main),
      ),
    ).length;

  it.live('the traffic failing keeps every tile, its figures "—"; the chart under them says why, once', () =>
    withConsole(
      '/apps/atlas',
      (play) =>
        Effect.gen(function* () {
          // Past the read's one retry, half a second on.
          yield* Effect.sleep('700 millis');
          yield* TestHost.settle;
          const chart = HtmlLocator.role('region', { name: 'Requests chart' });
          yield* play
            .expect(HtmlLocator.role('alert').pipe(Locator.inside(chart)))
            .toHaveText(/^Couldn't load the requests\b/);
          yield* play
            .expect(HtmlLocator.role('button', { name: 'Retry' }).pipe(Locator.inside(chart)))
            .toExist();
          // Each traffic tile keeps its place, a "—" that says what failed; the others still show theirs.
          expect(unread(play, "Couldn't load the traffic")).toBe(3);
          for (const label of ['Requests', '5xx rate', 'p95 latency', 'Uptime']) {
            yield* play.expect(Locator.text(label, { exact: true }).pipe(Locator.inside(main))).toExist();
          }
          yield* play.expect(Locator.text(' checks').pipe(Locator.inside(main))).toExist();
        }),
      { failing: /\/series\?/ },
    ),
  );

  it.live('the errors\' counts failing: each open error is listed, its count "—"', () =>
    withConsole(
      '/apps/atlas',
      (play) =>
        Effect.gen(function* () {
          // Past the read's one retry, half a second on.
          yield* Effect.sleep('700 millis');
          yield* TestHost.settle;
          expect(unread(play, "Couldn't load its events in this range")).toBeGreaterThan(0);
          // No row of its own: the card keeps the height it held while it read.
          yield* play.expect(HtmlLocator.role('alert').pipe(Locator.inside(main))).toBeAbsent();
        }),
      { failing: /\/errors\/occurrences\?/ },
    ),
  );

  /** How many times the page says a read failed in these words: once, with its Retry, is the rule. */
  const said = (play: { readonly root: { readonly container: Locator.Node } }, title: string) =>
    Locator.all(
      play.root.container,
      Locator.text(title, { exact: true }).pipe(
        Locator.inside(HtmlLocator.role('alert')),
        Locator.inside(main),
      ),
    ).length;

  it.live(
    'the deployments failing: Recent deployments says so, once; Needs attention names it in its header, no row; Roll back is off',
    () =>
      withConsole(
        '/apps/atlas',
        (play) =>
          Effect.gen(function* () {
            // Past the read's one retry, half a second on.
            yield* Effect.sleep('1000 millis');
            yield* TestHost.settle;
            yield* play
              .expect(Locator.text("Couldn't load the deployments").pipe(Locator.inside(main)))
              .toExist();
            yield* TestHost.settle;
            expect(said(play, "Couldn't load the deployments")).toBe(1);
            // On the card's title line, muted, with no Retry: not a row under its own.
            yield* play
              .expect(
                HtmlLocator.role('button', { name: "Couldn't check deployments" }).pipe(Locator.inside(main)),
              )
              .toExist();
            yield* play.expect(Locator.text("Couldn't check deployments.")).toBeAbsent();
            const rollBack = HtmlLocator.role('button', { name: 'Roll back' });
            yield* play.expect(rollBack).toHaveAttribute('aria-disabled', 'true');
            // Why it's off is its description, shown on hover, focus or a press.
            const described = Locator.all(play.root.container, rollBack)[0]?.attrs?.['aria-describedby'];
            expect(described).toBeTypeOf('string');
            expect(
              Locator.all(play.root.container, Locator.attr('id', String(described))).map(Locator.textOf),
            ).toEqual(["Couldn't load the deployments to roll back to"]);
          }),
        { failing: /\/apps\/atlas\/deployments\?/ },
      ),
  );

  it.live('the jobs failing: Needs attention names them in its header, with no row under the rest', () =>
    withConsole(
      '/apps/atlas',
      (play) =>
        Effect.gen(function* () {
          // Read once the stage's parts are, then past their one retry.
          yield* Effect.sleep('1500 millis');
          yield* TestHost.settle;
          yield* play
            .expect(
              HtmlLocator.role('button', { name: "Couldn't check jobs or dead letters" }).pipe(
                Locator.inside(main),
              ),
            )
            .toExist();
          yield* play.expect(Locator.text("Couldn't load the jobs")).toBeAbsent();
          yield* play.expect(Locator.text("Couldn't load the dead letters")).toBeAbsent();
          // What it found none of leaves out the jobs it couldn't look at (in the room the words
          // naming them would take).
          yield* play.expect(Locator.text('No poor vitals.', { exact: true })).toExist();
        }),
      { failing: /\/apps\/atlas\/(jobs|dead-letters)\?/ },
    ),
  );

  it.live('the vitals failing: the Speed card says so, once; Needs attention names it in its header', () =>
    withConsole(
      '/apps/atlas',
      (play) =>
        Effect.gen(function* () {
          // Read once the stage's parts are, then past its one retry.
          yield* Effect.sleep('1500 millis');
          yield* TestHost.settle;
          yield* play.expect(Locator.text("Couldn't load the vitals").pipe(Locator.inside(main))).toExist();
          yield* TestHost.settle;
          expect(said(play, "Couldn't load the vitals")).toBe(1);
          yield* play
            .expect(HtmlLocator.role('button', { name: "Couldn't check vitals" }).pipe(Locator.inside(main)))
            .toExist();
        }),
      { failing: /\/apps\/atlas\/vitals\?/ },
    ),
  );

  it.live(
    "the vitals failing on a stage with nothing to attend to: clear for what it checked, and it names what it couldn't",
    () =>
      withConsole(
        '/apps/shortlinks',
        (play) =>
          Effect.gen(function* () {
            yield* Effect.sleep('1500 millis');
            yield* TestHost.settle;
            yield* play.expect(Locator.text('Nothing needs attention', { exact: true })).toExist();
            // What it found none of leaves out what it couldn't check.
            yield* play.expect(Locator.text('No firing alerts or open errors.', { exact: true })).toExist();
            yield* play
              .expect(
                HtmlLocator.role('button', { name: "Couldn't check vitals" }).pipe(Locator.inside(main)),
              )
              .toExist();
          }),
        { failing: /\/apps\/shortlinks\/vitals\?/ },
      ),
  );

  it.live(
    'the live deployment failing: Resources keeps its frame and says so, never the kinds in its place',
    () =>
      withConsole(
        '/apps/atlas',
        (play) =>
          Effect.gen(function* () {
            // Read once the summary names the live deployment, then past its one retry.
            yield* Effect.sleep('1500 millis');
            yield* TestHost.settle;
            yield* play
              .expect(Locator.text("Couldn't load the resources").pipe(Locator.inside(main)))
              .toExist();
            yield* TestHost.settle;
            expect(said(play, "Couldn't load the resources")).toBe(1);
            // Its count is "—", not the kinds the app declares counted in its place.
            yield* play.expect(Locator.text('(—)', { exact: true }).pipe(Locator.inside(main))).toExist();
          }),
        { failing: /\/deployments\/[^/?]+$/ },
      ),
  );
});
