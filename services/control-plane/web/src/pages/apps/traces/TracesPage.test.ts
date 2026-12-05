import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import { currentRoute, unnamedControls, withConsole } from '../../../testing/console.ts';

const traces = HtmlLocator.role('table', { name: 'Traces' });
const waterfall = HtmlLocator.role('treegrid', { name: 'Spans of this trace' });
const spanRows = HtmlLocator.role('row').pipe(Locator.inside(waterfall));
const spanPanel = HtmlLocator.role('region', { name: 'Span' });
/** The list while an older read stands in for the one loading, dimmed. */
const settled = traces.pipe(Locator.inside(Locator.attr('aria-busy', 'true')));
// Two calls to one route can start in the same second, so a row's name needn't be unique.
const firstRow = (name: RegExp) =>
  Locator.make(`the first trace row named ${name}`, (root) =>
    Locator.all(root, HtmlLocator.role('row', { name }).pipe(Locator.inside(traces))).slice(0, 1),
  );

describe('traces', () => {
  it.live('filters by outcome, and a trace opens as a waterfall', () =>
    withConsole('/apps/atlas/traces', (play) =>
      Effect.gen(function* () {
        for (const [role, name] of [
          ['group', 'Kind'],
          ['group', 'Outcome'],
          ['spinbutton', 'At least, in milliseconds'],
          ['switch', 'Only with spans'],
          ['combobox', 'All routes'],
        ] as const) {
          yield* play.expect(HtmlLocator.role(role, { name })).toExist();
        }
        expect(unnamedControls(play.root.container)).toEqual([]);

        yield* play.click(
          HtmlLocator.role('button', { name: 'Failed' }).pipe(
            Locator.inside(HtmlLocator.role('group', { name: 'Outcome' })),
          ),
        );
        expect((yield* currentRoute).search).toMatchObject({ f: { outcome: 'error' } });
        // The failed ones, once read: the last filters' rows stand in, dimmed, until then.
        yield* play.expect(settled).toBeAbsent();

        yield* play.expect(firstRow(/\/api\//)).toExist();
        yield* play.keydown(firstRow(/\/api\//), 'Enter');
        const route = yield* currentRoute;
        expect(route._tag).toBe('Trace');
        expect(route.search).toHaveProperty('at');

        yield* play.expect(waterfall).toExist();
        expect(Locator.all(play.root.container, spanRows).length).toBeGreaterThan(1);
        yield* play.expect(HtmlLocator.role('button', { name: 'Collapse all spans' })).toExist();
        yield* play.expect(HtmlLocator.role('button', { name: 'Expand all spans' })).toExist();
        // The bars' colours are named: a failure, and each family of the calls.
        yield* play
          .expect(
            Locator.text('failed').pipe(Locator.inside(HtmlLocator.role('list', { name: 'Span colours' }))),
          )
          .toExist();
        yield* play
          .expect(HtmlLocator.role('link', { name: 'Logs' }).pipe(Locator.inside(HtmlLocator.role('main'))))
          .toHaveAttribute('href', /f=.*trace/);
        expect(unnamedControls(play.root.container)).toEqual([]);
      }),
    ),
  );

  it.live('page views start traces, and their waterfall holds the calls they made', () =>
    withConsole('/apps/atlas/traces?range=1h', (play) =>
      Effect.gen(function* () {
        yield* play.click(
          HtmlLocator.role('button', { name: 'Page views' }).pipe(
            Locator.inside(HtmlLocator.role('group', { name: 'Kind' })),
          ),
        );
        expect((yield* currentRoute).search).toMatchObject({ f: { kind: 'view' } });
        // Page views alone: the filters on what calls did go.
        yield* play.expect(HtmlLocator.role('group', { name: 'Outcome' })).toBeAbsent();
        yield* play.expect(settled).toBeAbsent();
        yield* play.expect(firstRow(/^view /)).toExist();
        // Its link says what started it, so a new tab draws a page view's places from the first frame.
        const link = Locator.get(
          Locator.get(play.root.container, firstRow(/^view /)),
          HtmlLocator.role('link'),
        );
        expect(new URL(link.attrs?.['href'] ?? '', 'https://console.test').searchParams.get('kind')).toBe(
          'view',
        );
        yield* play.keydown(firstRow(/^view /), 'Enter');
        expect((yield* currentRoute).search).toMatchObject({ kind: 'view' });
        yield* play.expect(waterfall).toExist();
        expect(Locator.all(play.root.container, spanRows).length).toBeGreaterThan(1);
        yield* play.expect(Locator.text('Page view').pipe(Locator.inside(spanPanel))).toExist();
      }),
    ),
  );

  it.live(
    'the waterfall: ↓ selects the next span, ← and → close and open one, Escape hands the panel back to the root',
    () =>
      withConsole('/apps/atlas/traces?f=%7B%22recorded%22%3Atrue%2C%22outcome%22%3A%22error%22%7D', (play) =>
        Effect.gen(function* () {
          yield* play.expect(settled).toBeAbsent();
          yield* play.keydown(firstRow(/\/api\//), 'Enter');
          yield* play.expect(waterfall).toExist();
          const spans = Locator.all(play.root.container, spanRows);
          expect(spans.length).toBeGreaterThan(1);
          const name = (i: number) => HtmlLocator.nameOf(play.root.container, spans[i]!);
          const row = (i: number) =>
            HtmlLocator.role('row', { name: name(i) }).pipe(Locator.inside(waterfall));

          // The root is selected, and its detail is in the split panel.
          yield* play.expect(row(0)).toHaveAttribute('aria-selected', 'true');
          yield* play.expect(spanPanel).toExist();
          yield* play.keydown(waterfall, 'ArrowDown');
          yield* play.expect(row(1)).toHaveAttribute('aria-selected', 'true');
          yield* play.expect(Locator.text('In ').pipe(Locator.inside(spanPanel))).toExist();

          // ← goes back to the caller, a second ← closes it, → opens it again.
          yield* play.keydown(waterfall, 'ArrowLeft');
          yield* play.expect(row(0)).toHaveAttribute('aria-selected', 'true');
          yield* play.keydown(waterfall, 'ArrowLeft');
          yield* play.expect(row(0)).toHaveAttribute('aria-expanded', 'false');
          expect(Locator.all(play.root.container, spanRows).length).toBe(1);
          yield* play.keydown(waterfall, 'ArrowRight');
          yield* play.expect(row(0)).toHaveAttribute('aria-expanded', 'true');
          expect(Locator.all(play.root.container, spanRows).length).toBe(spans.length);

          // Wide, the panel is part of the page: closed, it stands in for the root again, with nothing
          // to close.
          yield* play.press('Escape');
          yield* play.expect(spanPanel).toHaveAttribute('data-placeholder', '');
          yield* play
            .expect(HtmlLocator.role('button', { name: 'Close' }).pipe(Locator.inside(spanPanel)))
            .toBeAbsent();
        }),
      ),
  );

  it.live("a trace whose spans weren't kept says why, and leads to its logs and to kept traces", () =>
    withConsole('/apps/atlas/traces', (play) =>
      Effect.gen(function* () {
        yield* play.expect(settled).toBeAbsent();
        const unkept = Locator.all(
          play.root.container,
          Locator.make("rows whose spans weren't kept", (root) =>
            Locator.elements(root).filter((n) => n.tag === 'tr' && Locator.textOf(n).includes('Not kept')),
          ),
        );
        // Two requests can share a name and a second: one whose name is its own.
        const names = unkept.map((n) => HtmlLocator.nameOf(play.root.container, n));
        const name = names.find(
          (n) => Locator.all(play.root.container, HtmlLocator.role('row', { name: n })).length === 1,
        );
        expect(name).toBeDefined();
        // Its link says so, so the page opens in its shape even in a tab of its own.
        const [link] = Locator.all(
          play.root.container,
          Locator.tag('a').pipe(Locator.inside(HtmlLocator.role('row', { name: name! }))),
        );
        expect(String(link?.attrs?.['href'])).toContain('kept=false');
        yield* play.keydown(HtmlLocator.role('row', { name: name! }), 'Enter');
        yield* play.expect(Locator.text('Spans not kept')).toExist();
        // No one-bar waterfall, and no inspector opened to repeat the header.
        yield* play.expect(waterfall).toBeAbsent();
        yield* play.expect(spanPanel).toBeAbsent();
        yield* play.expect(HtmlLocator.role('link', { name: "Show this trace's logs" })).toExist();
        // Its lines are offered once, in the panel: the header has no Logs of its own (the sidebar's is no trace's).
        const logs = Locator.all(play.root.container, HtmlLocator.role('link', { name: 'Logs' }));
        expect(logs.filter((n) => decodeURIComponent(String(n.attrs?.['href'])).includes('trace'))).toEqual(
          [],
        );
        const kept = Locator.get(
          play.root.container,
          HtmlLocator.role('link', { name: 'Find kept traces on this route' }),
        );
        const href = decodeURIComponent(String(kept.attrs?.['href']));
        expect(href).toMatch(/^\/apps\/atlas\/traces\?/);
        expect(href).toContain('recorded');
      }),
    ),
  );

  it.live('a trace that is nowhere says so, with nothing to open or copy, and the way back', () =>
    withConsole('/apps/atlas/traces/0123456789abcdef0123456789abcdef', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('No trace 0123456789abcdef0123456789abcdef on prod')).toExist();
        // Named by its id in full, as typed, and titled as not found.
        yield* play
          .expect(HtmlLocator.role('heading', { level: 1, name: 'Trace 0123456789abcdef0123456789abcdef' }))
          .toExist();
        expect(play.root.head().title).toBe('Not found · atlas · Platform');
        yield* play.expect(HtmlLocator.role('button', { name: 'Copy id' })).toBeAbsent();
        yield* play
          .expect(HtmlLocator.role('link', { name: 'Logs' }).pipe(Locator.inside(HtmlLocator.role('main'))))
          .toBeAbsent();
        const back = HtmlLocator.role('link', { name: 'All traces' });
        yield* play.expect(back).toExist();
        expect(Locator.all(play.root.container, back)[0]!.attrs?.['href']?.split('?')[0]).toBe(
          '/apps/atlas/traces',
        );
      }),
    ),
  );

  it.live('traces that could not be read say so once: in the list, with the chart over it quiet', () =>
    withConsole(
      '/apps/atlas/traces',
      (play) =>
        Effect.gen(function* () {
          // Past the read's one retry, half a second on.
          yield* Effect.sleep('700 millis');
          yield* TestHost.settle;
          const alerts = Locator.all(play.root.container, HtmlLocator.role('alert'));
          expect(alerts).toHaveLength(1);
          yield* play.expect(Locator.text("Couldn't load the traces")).toExist();
          yield* play.expect(Locator.text("Couldn't load the durations")).toBeAbsent();
          yield* play.expect(Locator.text('No traces match')).toBeAbsent();
        }),
      // The chart's read and the list's, both.
      { failing: /\/apps\/atlas\/traces\?/ },
    ),
  );
});
