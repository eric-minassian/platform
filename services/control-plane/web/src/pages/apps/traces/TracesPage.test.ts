import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { currentRoute, unnamedControls, withConsole } from '../../../testing/console.ts';

const traces = HtmlLocator.role('table', { name: 'Traces' });
const waterfall = HtmlLocator.role('treegrid', { name: 'Spans of this trace' });
const spanRows = HtmlLocator.role('row').pipe(Locator.inside(waterfall));
const spanPanel = HtmlLocator.role('region', { name: 'Span' });
/** The list while an older read stands in for the one loading, dimmed. */
const settled = traces.pipe(Locator.inside(Locator.attr('aria-busy', 'true')));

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

        const rows = Locator.all(
          play.root.container,
          HtmlLocator.role('row', { name: /\/api\// }).pipe(Locator.inside(traces)),
        );
        expect(rows.length).toBeGreaterThan(0);
        yield* play.keydown(
          HtmlLocator.role('row', { name: HtmlLocator.nameOf(play.root.container, rows[0]!) }),
          'Enter',
        );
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
        const rows = Locator.all(
          play.root.container,
          HtmlLocator.role('row', { name: /^view / }).pipe(Locator.inside(traces)),
        );
        expect(rows.length).toBeGreaterThan(0);
        yield* play.keydown(
          HtmlLocator.role('row', { name: HtmlLocator.nameOf(play.root.container, rows[0]!) }),
          'Enter',
        );
        yield* play.expect(waterfall).toExist();
        expect(Locator.all(play.root.container, spanRows).length).toBeGreaterThan(1);
        yield* play.expect(Locator.text('Page view').pipe(Locator.inside(spanPanel))).toExist();
      }),
    ),
  );

  it.live('the waterfall: ↓ selects the next span, ← and → close and open one, Escape closes the panel', () =>
    withConsole('/apps/atlas/traces?f=%7B%22recorded%22%3Atrue%2C%22outcome%22%3A%22error%22%7D', (play) =>
      Effect.gen(function* () {
        yield* play.expect(settled).toBeAbsent();
        const rows = Locator.all(
          play.root.container,
          HtmlLocator.role('row', { name: /\/api\// }).pipe(Locator.inside(traces)),
        );
        yield* play.keydown(
          HtmlLocator.role('row', { name: HtmlLocator.nameOf(play.root.container, rows[0]!) }),
          'Enter',
        );
        yield* play.expect(waterfall).toExist();
        const spans = Locator.all(play.root.container, spanRows);
        expect(spans.length).toBeGreaterThan(1);
        const name = (i: number) => HtmlLocator.nameOf(play.root.container, spans[i]!);
        const row = (i: number) => HtmlLocator.role('row', { name: name(i) }).pipe(Locator.inside(waterfall));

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

        yield* play.press('Escape');
        yield* play.expect(spanPanel).toBeAbsent();
      }),
    ),
  );

  it.live('a trace that is nowhere says so, with its id to copy', () =>
    withConsole('/apps/atlas/traces/0123456789abcdef0123456789abcdef', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.text('No events with this trace id in the last 7 days')).toExist();
        yield* play.expect(HtmlLocator.role('button', { name: 'Copy id' })).toExist();
      }),
    ),
  );
});
