import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { currentRoute, linksToNowhere, unnamedControls, withConsole } from '../../../testing/console.ts';

const list = HtmlLocator.role('list', { name: 'Requests, runs and page views' });
const rows = HtmlLocator.role('button').pipe(Locator.inside(list));
const field = HtmlLocator.role('textbox', { name: 'Filter logs' });
const spans = HtmlLocator.role('group', { name: 'Spans' });
const at = (f: object) => `/apps/atlas/logs?view=traces&f=${encodeURIComponent(JSON.stringify(f))}`;
/** Two calls to one route can start in the same millisecond, so a row's name needn't be unique. */
const firstRow = Locator.make('the first row', (root) => Locator.all(root, rows).slice(0, 1));

describe('requests', () => {
  it.live('lists requests, runs and page views together, under a chart of them', () =>
    withConsole('/apps/atlas/logs', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { level: 1, name: 'Logs' })).toExist();
        yield* play.expect(HtmlLocator.role('region', { name: 'Rows over time' })).toExist();
        const names = Locator.all(play.root.container, rows).map((n) =>
          HtmlLocator.nameOf(play.root.container, n),
        );
        expect(names.length).toBeGreaterThanOrEqual(50);
        for (const kind of [/GET/, /VIEW/, /QUEUE|CRON|EVENT|TASK/])
          expect(names.some((name) => kind.test(name))).toBe(true);
        expect(unnamedControls(play.root.container)).toEqual([]);
        expect(linksToNowhere(play.root.container)).toEqual([]);
      }),
    ),
  );

  it.live('say which whole hours an old half hour’s counts are of, unless its rows are what’s counted', () =>
    Effect.gen(function* () {
      const words = Locator.text('Minute data is kept for 3 days, so this counts whole hours:');
      const hour = Math.floor(Date.now() / 3_600_000 - 5 * 24) * 3_600_000;
      const past = `from=${hour + 600_000}&to=${hour + 2_400_000}`;
      yield* withConsole(`/apps/atlas/logs?${past}`, (play) => play.expect(words).toExist());
      yield* withConsole(`/apps/atlas/logs?view=traces&q=api&${past}`, (play) =>
        Effect.gen(function* () {
          yield* play.expect(firstRow).toExist();
          yield* play.expect(words).toBeAbsent();
        }),
      );
    }),
  );

  it.live('typed filters become chips on Enter, and the rest of the text searches', () =>
    withConsole('/apps/atlas/logs', (play) =>
      Effect.gen(function* () {
        yield* play.type(field, 'FetchError source:worker outcome:failed');
        yield* play.submit(field);
        expect((yield* currentRoute).search).toMatchObject({
          view: 'traces',
          q: 'FetchError',
          f: { kind: 'job', outcome: 'error' },
        });
        yield* play.expect(HtmlLocator.role('button', { name: 'Remove source worker' })).toExist();
        for (const row of Locator.all(play.root.container, rows))
          expect(HtmlLocator.nameOf(play.root.container, row)).toContain('FetchError');
        yield* play.click(HtmlLocator.role('button', { name: 'Remove source worker' }));
        expect((yield* currentRoute).search).toMatchObject({ f: { outcome: 'error' } });
      }),
    ),
  );

  it.live('a row opens in place, in the address, with its spans and the ways on from it', () =>
    withConsole(at({ kind: 'job', outcome: 'error' }), (play) =>
      Effect.gen(function* () {
        yield* play.expect(firstRow).toHaveAttribute('aria-expanded', 'false');
        yield* play.click(firstRow);
        yield* play.expect(firstRow).toHaveAttribute('aria-expanded', 'true');
        expect((yield* currentRoute).search).toHaveProperty('item');
        yield* play.expect(spans).toExist();
        yield* play
          .expect(HtmlLocator.role('link', { name: 'Open the trace' }))
          .toHaveAttribute('href', /^\/apps\/atlas\/traces\//);
        yield* play.expect(HtmlLocator.role('link', { name: 'Open the job' })).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        expect(linksToNowhere(play.root.container)).toEqual([]);
        yield* play.click(firstRow);
        yield* play.expect(firstRow).toHaveAttribute('aria-expanded', 'false');
        expect((yield* currentRoute).search).not.toHaveProperty('item');
      }),
    ),
  );

  it.live('Only this route narrows the list to the open row’s route', () =>
    withConsole(at({ kind: 'req', outcome: 'error' }), (play) =>
      Effect.gen(function* () {
        yield* play.click(firstRow);
        yield* play.click(HtmlLocator.role('button', { name: 'Only this route' }));
        const { search } = yield* currentRoute;
        expect(search).toMatchObject({ f: { kind: 'req', outcome: 'error' } });
        expect((search as { f: { routes: ReadonlyArray<string> } }).f.routes).toHaveLength(1);
      }),
    ),
  );

  it.live('a filter pattern, which searches lines, leads to them', () =>
    withConsole(`/apps/atlas/logs?view=traces&q=${encodeURIComponent('{ $.level = "error" }')}`, (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('A filter pattern searches lines, not requests')).toExist();
        yield* play
          .expect(HtmlLocator.role('link', { name: 'Search the lines' }))
          .toHaveAttribute('href', /view=lines/);
      }),
    ),
  );

  it.live('more rows come under the ones there', () =>
    withConsole('/apps/atlas/logs', (play) =>
      Effect.gen(function* () {
        const before = Locator.all(play.root.container, rows).length;
        yield* play.click(HtmlLocator.role('button', { name: 'Show 50 more' }));
        expect(Locator.all(play.root.container, rows).length).toBeGreaterThan(before);
      }),
    ),
  );

  it.live('requests that could not be read say so, with the filters still at hand', () =>
    withConsole(
      '/apps/atlas/logs',
      (play) =>
        Effect.gen(function* () {
          yield* play.expect(Locator.text('Couldn’t load the requests')).toExist();
          yield* play.expect(Locator.text('Couldn’t load the counts')).toExist();
          yield* play.expect(field).toExist();
        }),
      { failing: /\/apps\/atlas\/(traces|series)/ },
    ),
  );

  it.live('an app with nothing live has no list to read', () =>
    withConsole('/apps/moodboard/logs', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('Nothing is live on prod')).toExist();
        yield* play.expect(field).toBeAbsent();
      }),
    ),
  );
});
