import { describe, expect, it } from '@effect/vitest';
import type { UsesResponse } from '@ericminassian/platform-core';
import { Effect } from 'effect';
import { HtmlLocator, TestMediaQueries } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { HoldMap, MapEvents } from '../../../features/map/HoldMap.ts';
import { PHONE } from '../../../shell/viewport.ts';
import {
  answerHeld,
  currentRoute,
  holdAnswers,
  linksToNowhere,
  requested,
  unnamedControls,
  withConsole,
} from '../../../testing/console.ts';

const canvas = HtmlLocator.role('group', { name: /^Map of / });
const part = (name: string | RegExp) =>
  HtmlLocator.role('link', typeof name === 'string' ? { name } : { name }).pipe(
    Locator.inside(Locator.attr('class', 'map-canvas')),
  );
const inspector = HtmlLocator.role('complementary', { name: 'Selected part' });
const inside = (text: string) => Locator.text(text).pipe(Locator.inside(inspector));
/** What was called, with more routes and hosts than the map has room to draw each of. */
const manyCalls = (answer: UsesResponse): UsesResponse => ({
  ...answer,
  uses: [
    ...answer.uses,
    ...Array.from({ length: 16 }, (_, i) => ({
      from: `route:GET /api/reports/${i}`,
      to: 'collection:items',
      mode: 'read' as const,
      calls: 1,
      errors: 0,
      ms: 4,
    })),
    ...Array.from({ length: 9 }, (_, i) => ({
      from: 'queue:refresh',
      to: `host:feeds-${i}.example.com`,
      mode: 'call' as const,
      calls: 1,
      errors: 0,
      ms: 80,
    })),
  ],
});
/** The test host lays nothing out, so the canvas is told its room, as its observer would. */
const room = MapEvents.Resized({ width: 1200, height: 640 });

describe('map', () => {
  it.live('draws the parts and the calls between them, each a link to itself', () =>
    withConsole('/apps/atlas/map', (play) =>
      Effect.gen(function* () {
        yield* play.expect(canvas).toExist();
        yield* play.mounted(HoldMap, room);
        yield* play.expect(part(/^refresh/)).toExist();
        yield* play.expect(part(/^items/)).toHaveAttribute('href', '/apps/atlas/map?item=collection%3Aitems');
        yield* play.expect(part(/^GET \/api\/search/)).toExist();
        // A call that fails says how, unasked.
        yield* play.expect(part(/^Calls from refresh to news\.example\.org: 429 × /)).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        expect(linksToNowhere(play.root.container)).toEqual([]);
      }),
    ),
  );

  it.live('a part picked opens beside the map, in the address; Close leaves the map', () =>
    withConsole('/apps/atlas/map', (play) =>
      Effect.gen(function* () {
        yield* play.mounted(HoldMap, room);
        yield* play.click(part(/^refresh/));
        expect((yield* currentRoute).search).toMatchObject({ item: 'queue:refresh' });
        yield* play.expect(inside('refresh')).toExist();
        // What's wrong with it now comes first, in a sentence that opens the alert.
        const alert = HtmlLocator.role('link', {
          name: /^Refresh jobs failing.* above 3.* Firing for /,
        }).pipe(Locator.inside(inspector));
        yield* play.expect(alert).toExist();
        yield* play.expect(inside('Sent by')).toExist();
        yield* play.expect(inside('POST /api/sources/:id/refresh')).toExist();
        yield* play
          .expect(HtmlLocator.role('link', { name: 'Open in Jobs' }))
          .toHaveAttribute('href', '/apps/atlas/jobs/queue/refresh');
        // Its calls are links between the two.
        yield* play.click(HtmlLocator.role('link', { name: /^items/ }).pipe(Locator.inside(inspector)));
        expect((yield* currentRoute).search).toMatchObject({ item: 'queue:refresh>collection:items' });
        yield* play.expect(inside('refresh → items')).toExist();
        yield* play.click(HtmlLocator.role('button', { name: 'Close' }));
        yield* play.expect(inspector).toBeAbsent();
        expect((yield* currentRoute).search).not.toHaveProperty('item');
      }),
    ),
  );

  for (const [item, says] of [
    ['visitors', 'Top pages'],
    ['edge', 'Public stores'],
    ['server', 'Runtime'],
    ['route:GET /api/search', 'Calls'],
    ['cron:digest', 'Schedule'],
    ['collection:items', 'Keys'],
    ['store:covers', 'Writers and readers'],
    ['host:news.example.org', 'Error answers'],
    ['queue:refresh>host:news.example.org', 'Between'],
    ['new:email', 'What it adds'],
    ['queue:gone', 'Nothing here'],
  ] as const)
    it.live(`${item} has something to say`, () =>
      withConsole(`/apps/atlas/map?item=${encodeURIComponent(item)}`, (play) =>
        Effect.gen(function* () {
          yield* play.expect(inside(says)).toExist();
          expect(linksToNowhere(play.root.container)).toEqual([]);
        }),
      ),
    );

  it.live('a call’s chart is by the hour, and by the day over a long range', () =>
    Effect.gen(function* () {
      const between = `/apps/atlas/map?item=${encodeURIComponent('queue:refresh>collection:items')}`;
      yield* withConsole(between, (play) => play.expect(inside('per hour')).toExist());
      yield* withConsole(`${between}&range=7d`, (play) => play.expect(inside('per day')).toExist());
    }),
  );

  it.live('calls drawn as one have no chart: nothing tallies them by the hour', () =>
    Effect.gen(function* () {
      for (const [item, name] of [
        ['routes>collection:items', /Other routes/],
        ['queue:refresh>host:*', /Other hosts/],
      ] as const)
        yield* withConsole(
          `/apps/atlas/map?item=${encodeURIComponent(item)}`,
          (play) =>
            Effect.gen(function* () {
              yield* play.expect(inside('Between')).toExist();
              yield* play.expect(inspector).toHaveText(name);
              yield* play.expect(inside('per hour')).toBeAbsent();
              yield* play.expect(Locator.className('map-chart-wait')).toBeAbsent();
              expect(requested.filter((url) => url.includes('caller='))).toEqual([]);
            }),
          { amended: { of: /\/uses\?/, as: (answer) => manyCalls(answer as UsesResponse) } },
        );
    }),
  );

  it.live('another call picked waits for its own chart, not under the one before’s', () =>
    withConsole(`/apps/atlas/map?item=${encodeURIComponent('queue:refresh>collection:items')}`, (play) =>
      Effect.gen(function* () {
        yield* play.mounted(HoldMap, room);
        yield* play.expect(inside('per hour')).toExist();
        holdAnswers(/caller=/);
        yield* play.click(part(/^Calls from refresh to sources/));
        yield* play.expect(inspector).toHaveText(/refresh → sources/);
        yield* play.expect(inside('per hour')).toBeAbsent();
        answerHeld();
        yield* play.expect(inside('per hour')).toExist();
      }),
    ),
  );

  it.live('a call over a short range is charted by the minute', () =>
    withConsole(
      `/apps/atlas/map?range=15m&item=${encodeURIComponent('route:GET /api/search>collection:items')}`,
      (play) =>
        Effect.gen(function* () {
          yield* play.mounted(HoldMap, room);
          yield* play.expect(inside('per minute')).toExist();
          yield* play.expect(inside('per hour')).toBeAbsent();
        }),
    ),
  );

  it.live('says when a short window of the past counts whole hours, and since when calls are counted', () =>
    Effect.gen(function* () {
      const hour = 3_600_000;
      const from = Math.floor(Date.now() / hour) * hour - 96 * hour;
      const says = (search: string, text: string, there: boolean) =>
        withConsole(`/apps/atlas/map?${search}`, (play) =>
          Effect.gen(function* () {
            yield* play.mounted(HoldMap, room);
            const note = play.expect(Locator.text(text));
            yield* there ? note.toExist() : note.toBeAbsent();
          }),
        );
      const whole = 'so this counts whole hours: ';
      yield* says(`from=${from + 20 * 60_000}&to=${from + 50 * 60_000}`, whole, true);
      yield* says(`from=${from}&to=${from + 3 * hour}`, whole, false);
      yield* says('range=7d', 'Calls between parts are counted since ', true);
      yield* says('range=24h', 'Calls between parts are counted since ', false);
    }),
  );

  it.live('and over an hour by as many bars as the inspector has room for', () =>
    withConsole(
      `/apps/atlas/map?range=1h&item=${encodeURIComponent('route:GET /api/search>collection:items')}`,
      (play) =>
        Effect.gen(function* () {
          yield* play.mounted(HoldMap, room);
          yield* play.expect(inside('per 5 minutes')).toExist();
        }),
    ),
  );

  it.live('a lens keeps what is picked, and has the parts say what it is about', () =>
    withConsole('/apps/atlas/map?lens=cost&item=queue:refresh', (play) =>
      Effect.gen(function* () {
        yield* play.mounted(HoldMap, room);
        yield* play.expect(Locator.text('Not on this bill').pipe(Locator.inside(canvas))).toHaveCount(3);
        yield* play
          .expect(HtmlLocator.role('link', { name: 'Errors' }))
          .toHaveAttribute('href', '/apps/atlas/map?lens=errors&item=queue%3Arefresh');
      }),
    ),
  );

  it.live('counts errors over its own window, as Traffic does, and names the ones still open', () =>
    Effect.gen(function* () {
      const counted: Array<number> = [];
      for (const range of ['1h', '7d']) {
        const shown = yield* withConsole(`/apps/atlas/map?range=${range}`, (play) =>
          Effect.gen(function* () {
            yield* play.mounted(HoldMap, room);
            const [errors] = Locator.all(
              play.root.container,
              HtmlLocator.role('link', { name: /JS error/ }).pipe(Locator.inside(canvas)),
            );
            // The issue's own count is since it began: a job's line has its name, and its runs' figures.
            yield* play.expect(HtmlLocator.role('link', { name: /refresh.*FetchError/ })).toExist();
            yield* play.expect(HtmlLocator.role('link', { name: /\d events?\b/ })).toBeAbsent();
            return errors === undefined ? 0 : Number(/(\d+) JS error/.exec(Locator.textOf(errors))?.[1]);
          }),
        );
        const traffic = yield* withConsole(`/apps/atlas/traffic?range=${range}`, (play) =>
          Effect.map(play.expect(Locator.className('tr-errors')).toExist(), () =>
            Locator.all(play.root.container, Locator.className('tr-errors'))
              .map((cell) => Number.parseInt(Locator.textOf(cell), 10))
              .reduce((n, errors) => n + errors, 0),
          ),
        );
        expect(shown).toBe(traffic);
        counted.push(shown);
      }
      expect(counted[0]).toBeLessThan(counted[1]!);
    }),
  );

  it.live('zooms in steps, to the whole map, and no farther than it can be read', () =>
    withConsole('/apps/atlas/map', (play) =>
      Effect.gen(function* () {
        yield* play.mounted(HoldMap, MapEvents.Resized({ width: 2400, height: 1400 }));
        yield* play.expect(Locator.text('100%')).toExist();
        const more = HtmlLocator.role('button', { name: 'Zoom in' });
        yield* play.click(more);
        yield* play.expect(Locator.text('125%')).toExist();
        yield* play.click(more);
        yield* play.click(more);
        yield* play.expect(Locator.text('160%')).toExist();
        yield* play.click(HtmlLocator.role('button', { name: 'Fit the map' }));
        yield* play.expect(Locator.text('100%')).toExist();
      }),
    ),
  );

  it.live('an SDK too old to count calls is said, with the version that does', () =>
    withConsole('/apps/shortlinks/map', (play) =>
      play.expect(Locator.text('Calls between parts are counted from version 0.15.0 of the SDK.')).toExist(),
    ),
  );

  it.live('the calls failing to load leaves the parts, and says so with a retry', () =>
    withConsole(
      '/apps/atlas/map',
      (play) =>
        Effect.gen(function* () {
          yield* play.mounted(HoldMap, room);
          yield* play.expect(Locator.text('Couldn’t load the calls between parts')).toExist();
          yield* play.expect(HtmlLocator.role('button', { name: 'Retry' })).toExist();
          yield* play.expect(part(/^refresh/)).toExist();
        }),
      { failing: /\/uses\?/ },
    ),
  );

  it.live('an app with nothing live has no map', () =>
    withConsole('/apps/moodboard/map', (play) =>
      play.expect(Locator.text('Nothing is live on prod')).toExist(),
    ),
  );

  it.live('on a phone, the parts are a list in the order a request goes, with what each calls', () =>
    Effect.gen(function* () {
      yield* TestMediaQueries.set(PHONE, true);
      yield* withConsole('/apps/atlas/map', (play) =>
        Effect.gen(function* () {
          yield* play.expect(HtmlLocator.role('link', { name: /^GET \/api\/search/ })).toExist();
          yield* play.expect(canvas).toBeAbsent();
          yield* play.click(HtmlLocator.role('link', { name: /^digest/ }));
          yield* play.expect(inside('Schedule')).toExist();
          expect(unnamedControls(play.root.container)).toEqual([]);
        }),
      );
    }).pipe(Effect.provide(TestMediaQueries.layer)),
  );
});
