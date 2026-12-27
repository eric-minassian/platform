import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { linksToNowhere, unnamedControls, withConsole } from '../../../testing/console.ts';

describe('cost', () => {
  it.live("the month's bill by service and by part of the map, each part a link to its page", () =>
    withConsole('/apps/atlas/cost', (play) =>
      Effect.gen(function* () {
        const resources = HtmlLocator.role('table', { name: 'Cost by resource' });
        yield* play.expect(Locator.text('DynamoDB').pipe(Locator.inside(resources))).toExist();
        const nodes = HtmlLocator.role('table', { name: 'Cost by part' });
        const node = (name: string) => HtmlLocator.role('link', { name }).pipe(Locator.inside(nodes));
        yield* play.expect(node('GET /api/search')).toExist();
        yield* play.expect(node('refresh')).toHaveAttribute('href', '/apps/atlas/jobs/queue/refresh');
        yield* play.expect(node('items')).toHaveAttribute('href', '/apps/atlas/database/items');
        yield* play.expect(node('Logs and metrics')).toHaveAttribute('href', '/apps/atlas/logs');
        yield* play.expect(Locator.attr('href', '/apps/atlas/map?lens=cost')).toHaveCount(1);
        expect(unnamedControls(play.root.container)).toEqual([]);
        expect(linksToNowhere(play.root.container)).toEqual([]);
      }),
    ),
  );

  it.live("each stage's server compute is priced in both modes, the cheaper one marked", () =>
    withConsole('/apps/atlas/cost', (play) =>
      Effect.gen(function* () {
        const compute = HtmlLocator.role('table', { name: 'Server compute' });
        const prod = HtmlLocator.role('row', { name: /^prod/ }).pipe(Locator.inside(compute));
        yield* play.expect(prod).toHaveCount(1);
        const priced = Locator.attr('data-label', /^(Request|Instance) mode$/).pipe(Locator.inside(prod));
        const cells = Locator.all(play.root.container, priced).map(Locator.textOf);
        expect(cells).toHaveLength(2);
        for (const cell of cells) expect(cell).toMatch(/≈ \$[\d.,]+/);
        expect(cells.filter((cell) => cell.includes('Cheaper'))).toHaveLength(1);
      }),
    ),
  );

  it.live('a service pressed in the legend leaves the chart until it is pressed again', () =>
    withConsole('/apps/atlas/cost', (play) =>
      Effect.gen(function* () {
        const lambda = HtmlLocator.role('button', { name: /^Lambda/ });
        const chart = Locator.attr('aria-label', /^atlas cost per day by service: Lambda/);
        yield* play.expect(chart).toExist();
        yield* play.expect(lambda).toHaveAttribute('aria-pressed', 'true');
        yield* play.click(lambda);
        yield* play.expect(lambda).toHaveAttribute('aria-pressed', 'false');
        yield* play.expect(chart).toBeAbsent();
        yield* play.click(lambda);
        yield* play.expect(chart).toExist();
      }),
    ),
  );

  it.live('the split by part failing leaves the bill, with a retry where the parts would be', () =>
    withConsole(
      '/apps/atlas/cost',
      (play) =>
        Effect.gen(function* () {
          yield* play.expect(HtmlLocator.role('table', { name: 'Cost by resource' })).toExist();
          yield* play.expect(Locator.text('Couldn’t load the cost by part')).toExist();
          yield* play.expect(HtmlLocator.role('button', { name: 'Retry' })).toExist();
        }),
      { failing: /\/uses\?/ },
    ),
  );

  it.live(
    'an app that was never deployed says what a deployment would show here, as its other pages do',
    () =>
      withConsole('/apps/moodboard/cost', (play) =>
        Effect.gen(function* () {
          yield* play.expect(Locator.text('Nothing is live on prod')).toExist();
          yield* play.expect(Locator.text('Deploy the app to see what it costs.')).toExist();
          yield* play.expect(HtmlLocator.role('table')).toBeAbsent();
        }),
      ),
  );
});
