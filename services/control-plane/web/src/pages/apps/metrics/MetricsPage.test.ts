import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import { currentRoute, unnamedControls, withConsole } from '../../../testing/console.ts';

const chart = HtmlLocator.role('group', { name: 'Chart' });
const viewOf = (view: object) => `/apps/atlas/metrics?view=${encodeURIComponent(JSON.stringify(view))}`;

describe('metrics', () => {
  it.live("the explorer's controls, without number or table charts", () =>
    withConsole('/apps/atlas/metrics', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('button', { name: 'Copy as CLI' })).toExist();
        for (const [role, name] of [
          ['combobox', 'Metric of a'],
          ['combobox', 'Statistic of a'],
          ['combobox', 'Group by of a'],
          ['group', 'Chart'],
          ['group', 'Scale'],
          ['button', 'Query'],
          ['button', 'Expression'],
        ] as const) {
          yield* play.expect(HtmlLocator.role(role, { name })).toExist();
        }
        expect(unnamedControls(play.root.container)).toEqual([]);
        const kinds = Locator.all(
          play.root.container,
          HtmlLocator.role('button').pipe(Locator.inside(chart)),
        );
        expect(kinds.map((b) => HtmlLocator.nameOf(play.root.container, b))).toEqual([
          'Line',
          'Area',
          'Bar',
          'Heatmap',
        ]);
        yield* play.click(HtmlLocator.role('button', { name: 'Area' }).pipe(Locator.inside(chart)));
        expect((yield* currentRoute).search).toMatchObject({ view: { chart: 'area' } });
      }),
    ),
  );

  it.live(
    "routes that couldn't be read say so in the editor's line, and the route picker says why it's empty",
    () =>
      withConsole(
        '/apps/atlas/metrics',
        (play) =>
          Effect.gen(function* () {
            yield* play.expect(HtmlLocator.role('button', { name: 'Copy as CLI' })).toExist();
            // Past the read's one retry, half a second on.
            yield* Effect.sleep('700 millis');
            yield* TestHost.settle;
            yield* play.expect(Locator.text("Couldn't load the routes")).toExist();
            expect(Locator.all(play.root.container, HtmlLocator.role('alert'))).toHaveLength(1);
          }),
        { failing: /\/routes\?/ },
      ),
  );

  it.live('the CLI line asks for the same query, and an alertable one offers Create alert with it', () =>
    withConsole(
      viewOf({ kind: 'metrics', queries: [{ id: 'a', metric: 'latency', stat: 'p95' }], chart: 'line' }),
      (play) =>
        Effect.gen(function* () {
          yield* play
            .expect(HtmlLocator.label('The same query on the CLI'))
            .toHaveText('$ plat metrics --app atlas --metric latency --stat p95 --since 24h --json');
          yield* play
            .expect(HtmlLocator.role('link', { name: 'Create alert' }))
            .toHaveAttribute('href', /\/apps\/atlas\/alerts\?.*draft=/);
        }),
    ),
  );

  it.live('a grouped query has no alert; a new query and an expression join the view', () =>
    withConsole('/apps/atlas/metrics', (play) =>
      Effect.gen(function* () {
        // Requests by status class: one series per class, which no rule can watch.
        yield* play.expect(HtmlLocator.role('link', { name: 'Create alert' })).toBeAbsent();
        yield* play.click(HtmlLocator.role('button', { name: 'Query' }));
        expect((yield* currentRoute).search).toMatchObject({ view: { queries: [{ id: 'a' }, { id: 'b' }] } });
        yield* play.click(HtmlLocator.role('button', { name: 'Expression' }));
        expect((yield* currentRoute).search).toMatchObject({
          view: { expressions: [{ id: 'e1', expr: '100 * b / a' }] },
        });
        yield* play.expect(HtmlLocator.role('textbox', { name: 'Expression e1' })).toExist();
        yield* play.expect(HtmlLocator.role('button', { name: 'Hide a' })).toExist();
      }),
    ),
  );

  it.live('a latency histogram draws as a heatmap, and other queries say what a heatmap needs', () =>
    Effect.gen(function* () {
      yield* withConsole(
        viewOf({
          kind: 'metrics',
          queries: [{ id: 'a', metric: 'latency', stat: 'histogram' }],
          chart: 'heatmap',
        }),
        (play) =>
          Effect.gen(function* () {
            yield* play.expect(HtmlLocator.role('img', { name: 'Latency distribution' })).toExist();
            // A heatmap has no linear or log scale, and no summary of lines.
            yield* play.expect(HtmlLocator.role('group', { name: 'Scale' })).toBeAbsent();
          }),
      );
      yield* withConsole(
        viewOf({
          kind: 'metrics',
          queries: [{ id: 'a', metric: 'requests', stat: 'count' }],
          chart: 'heatmap',
        }),
        (play) => play.expect(Locator.text('Nothing to draw as a heatmap')).toExist(),
      );
    }),
  );
});
