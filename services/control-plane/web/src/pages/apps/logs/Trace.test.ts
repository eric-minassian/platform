import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { currentRoute, linksToNowhere, unnamedControls, withConsole } from '../../../testing/console.ts';
import { HoldInspector } from '../../../ui/Inspector.ts';

const list = HtmlLocator.role('list', { name: 'Requests, runs and page views' });
const rowAt = (index: number) =>
  Locator.make(`row ${index + 1}`, (root) =>
    Locator.all(root, HtmlLocator.role('button').pipe(Locator.inside(list))).slice(index, index + 1),
  );
const waterfall = HtmlLocator.role('treegrid', { name: 'Spans of this trace' });
const spanRows = HtmlLocator.role('row').pipe(Locator.inside(waterfall));
const spanPanel = HtmlLocator.role('complementary', { name: 'Span' });
const heading = HtmlLocator.role('heading', { level: 1 });
const at = (f: object) => `/apps/atlas/logs?view=traces&f=${encodeURIComponent(JSON.stringify(f))}`;

/**
 * The console at the trace of the first row that `f` lists, by the way a person gets there: the first
 * whose spans weren't kept with `unkept`, which no filter asks for.
 */
const withTrace = <A, E, R>(
  f: object,
  steps: (play: Parameters<Parameters<typeof withConsole>[1]>[0]) => Effect.Effect<A, E, R>,
  unkept = false,
) =>
  Effect.gen(function* () {
    let href = '';
    yield* withConsole(at(f), (play) =>
      Effect.gen(function* () {
        for (let index = 0; index < 10; index++) {
          yield* play.click(rowAt(index));
          const link = Locator.get(play.root.container, HtmlLocator.role('link', { name: 'Open the trace' }));
          href = String(link.attrs?.['href']);
          if (!unkept || !href.includes('kept=true')) return;
          yield* play.click(rowAt(index));
        }
      }),
    );
    return yield* withConsole(href, steps);
  });

describe('a trace', () => {
  it.live('names what started it, how it ended, and leads to its job, its issue and its lines', () =>
    withTrace({ kind: 'job', outcome: 'error' }, (play) =>
      Effect.gen(function* () {
        yield* play.expect(heading).toHaveText(/^(queue|cron|event|task) \S+$/);
        yield* play.expect(waterfall).toExist();
        for (const [name, href] of [
          ['Open the job', /^\/apps\/atlas\/jobs\//],
          ['Open the issue', /^\/apps\/atlas\/issues\//],
          ['Its lines', /view=lines.*f=.*trace/],
        ] as const)
          yield* play.expect(HtmlLocator.role('link', { name })).toHaveAttribute('href', href);
        yield* play.expect(HtmlLocator.role('button', { name: 'Copy the trace’s id' })).toExist();
        yield* play.expect(HtmlLocator.role('list', { name: 'Lines written during this trace' })).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        expect(linksToNowhere(play.root.container)).toEqual([]);
      }),
    ),
  );

  it.live('a page view’s holds the calls its page made, and leads to its session', () =>
    withTrace({ kind: 'view' }, (play) =>
      Effect.gen(function* () {
        yield* play.expect(heading).toHaveText(/^view \//);
        expect(Locator.all(play.root.container, spanRows).length).toBeGreaterThan(1);
        yield* play.expect(Locator.text('Page view').pipe(Locator.inside(spanPanel))).toExist();
        yield* play
          .expect(HtmlLocator.role('link', { name: 'Open the session' }))
          .toHaveAttribute('href', /^\/apps\/atlas\/sessions\//);
      }),
    ),
  );

  it.live(
    '↓ opens the next span in the address, ← and → fold and open one, Escape hands the panel back',
    () =>
      withTrace({ recorded: true, kind: 'job', outcome: 'error' }, (play) =>
        Effect.gen(function* () {
          const spans = Locator.all(play.root.container, spanRows);
          expect(spans.length).toBeGreaterThan(1);
          const row = (i: number) =>
            HtmlLocator.role('row', { name: HtmlLocator.nameOf(play.root.container, spans[i]!) }).pipe(
              Locator.inside(waterfall),
            );
          // The root is selected, its detail in the panel, with nothing in the address.
          yield* play.expect(row(0)).toHaveAttribute('aria-selected', 'true');
          expect((yield* currentRoute).search).not.toHaveProperty('item');
          yield* play.keydown(waterfall, 'ArrowDown');
          yield* play.expect(row(1)).toHaveAttribute('aria-selected', 'true');
          expect((yield* currentRoute).search).toHaveProperty('item');
          yield* play.expect(Locator.text('In ').pipe(Locator.inside(spanPanel))).toExist();

          yield* play.keydown(waterfall, 'ArrowLeft');
          yield* play.expect(row(0)).toHaveAttribute('aria-selected', 'true');
          yield* play.keydown(waterfall, 'ArrowLeft');
          yield* play.expect(row(0)).toHaveAttribute('aria-expanded', 'false');
          expect(Locator.all(play.root.container, spanRows).length).toBe(1);
          yield* play.keydown(waterfall, 'ArrowRight');
          yield* play.expect(row(0)).toHaveAttribute('aria-expanded', 'true');
          expect(Locator.all(play.root.container, spanRows).length).toBe(spans.length);

          // Closed, the panel stands in for the root again, with nothing to close.
          yield* play.mounted(HoldInspector, 'escape-key');
          yield* play.expect(spanPanel).toHaveAttribute('data-placeholder', '');
          expect((yield* currentRoute).search).not.toHaveProperty('item');
          yield* play
            .expect(HtmlLocator.role('button', { name: 'Close' }).pipe(Locator.inside(spanPanel)))
            .toBeAbsent();
        }),
      ),
  );

  it.live("one whose spans weren't kept says why, and leads to its lines and to kept ones", () =>
    withTrace(
      { kind: 'req', outcome: 'ok' },
      (play) =>
        Effect.gen(function* () {
          yield* play.expect(Locator.text('Spans not kept')).toExist();
          // No one-bar waterfall, and no inspector opened to repeat the header.
          yield* play.expect(waterfall).toBeAbsent();
          yield* play.expect(spanPanel).toBeAbsent();
          // Its lines are offered once, in the panel.
          yield* play.expect(HtmlLocator.role('link', { name: 'Its lines' })).toHaveCount(1);
          yield* play
            .expect(HtmlLocator.role('link', { name: 'Kept traces on this route' }))
            .toHaveAttribute('href', /^\/apps\/atlas\/logs\?.*recorded/);
        }),
      true,
    ),
  );

  it.live('one that is nowhere says so, with nothing to open or copy, and the way back', () =>
    withConsole('/apps/atlas/traces/0123456789abcdef0123456789abcdef', (play) =>
      Effect.gen(function* () {
        yield* play.expect(heading).toHaveText('No trace 0123456789abcdef0123456789abcdef on prod');
        expect(play.root.head().title).toBe('Not found · atlas · Platform');
        yield* play.expect(HtmlLocator.role('button', { name: 'Copy the trace’s id' })).toBeAbsent();
        yield* play
          .expect(HtmlLocator.role('link', { name: 'All requests' }))
          .toHaveAttribute('href', /^\/apps\/atlas\/logs/);
      }),
    ),
  );

  it.live('one that could not be read says so, under its id', () =>
    withConsole(
      '/apps/atlas/traces/0001c9524e0100020000000000000000',
      (play) =>
        Effect.gen(function* () {
          yield* play.expect(heading).toHaveText('Trace 0001c952');
          yield* play.expect(Locator.text('Couldn’t load the trace')).toExist();
          yield* play.expect(waterfall).toBeAbsent();
        }),
      { failing: /\/apps\/atlas\/traces\// },
    ),
  );
});
