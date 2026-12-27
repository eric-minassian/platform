import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import {
  answerHeld,
  currentRoute,
  holdAnswers,
  linksToNowhere,
  requested,
  unnamedControls,
  withConsole,
} from '../../../testing/console.ts';

const board = HtmlLocator.role('list', { name: 'Charts' });
const card = (name: string) => HtmlLocator.role('region', { name });
const titles = Locator.className('board-card-title');
const leading = titles.pipe(Locator.inside(Locator.attr('data-wide')));
const figure = Locator.className('board-figure').pipe(Locator.inside(card('Runs of refresh')));
const menuOf = (name: string) => HtmlLocator.role('button', { name: `More for ${name}` });
const entry = (name: string) => HtmlLocator.role('menuitem', { name });
const editor = HtmlLocator.role('complementary', { name: /^(New chart|Edit )/ });
const inEditor = (role: 'button' | 'radio' | 'textbox' | 'group', name: string) =>
  HtmlLocator.role(role, { name }).pipe(Locator.inside(editor));
/** The charts as they're laid out. */
const order = (play: { readonly root: { readonly container: Parameters<typeof Locator.all>[0] } }) =>
  Locator.all(play.root.container, titles).map(Locator.textOf);
const viewOf = (view: object) =>
  `/apps/atlas/metrics?chart=new&view=${encodeURIComponent(JSON.stringify(view))}`;

describe('metrics board', () => {
  it.live('leads with the chart whose rule is firing, each with its figure and its menu', () =>
    withConsole('/apps/atlas/metrics', (play) =>
      Effect.gen(function* () {
        yield* play.expect(board).toExist();
        yield* play.expect(titles).toHaveCount(6);
        // It's third as it was saved.
        yield* play.expect(leading).toHaveText('Runs of refresh');
        yield* play
          .expect(HtmlLocator.role('link', { name: /^Firing/ }).pipe(Locator.inside(card('Runs of refresh'))))
          .toHaveAttribute('href', '/apps/atlas/metrics?tab=rules&rule=a_jobs');
        yield* play
          .expect(Locator.className('board-figure').pipe(Locator.inside(card('Runs of refresh'))))
          .toHaveText(/^\d+failed of [\d,.]+K?$/);
        yield* play
          .expect(Locator.className('board-figure').pipe(Locator.inside(card('Sum of feed_bytes'))))
          .toHaveText(/MB$/);
        expect(unnamedControls(play.root.container)).toEqual([]);
        expect(linksToNowhere(play.root.container)).toEqual([]);
      }),
    ),
  );

  it.live('a chart is added from the inspector, with what is being made in the address', () =>
    withConsole('/apps/atlas/metrics?chart=new', (play) =>
      Effect.gen(function* () {
        yield* play.expect(editor).toExist();
        yield* play.expect(inEditor('button', 'Add to board')).toExist();
        yield* play.click(inEditor('radio', 'Latency'));
        expect((yield* currentRoute).search).toMatchObject({
          chart: 'new',
          view: { queries: [{ metric: 'latency', stat: 'p95' }] },
        });
        yield* play.type(inEditor('textbox', 'Name'), 'How slow it is');
        yield* play.click(inEditor('button', 'Add to board'));
        yield* play.expect(editor).toBeAbsent();
        yield* play.expect(titles).toHaveCount(7);
        expect(order(play).at(-1)).toBe('How slow it is');
        expect((yield* currentRoute).search).not.toHaveProperty('view');
      }),
    ),
  );

  it.live('several queries and an expression over them are one chart; one that is hidden is left out', () =>
    withConsole('/apps/atlas/metrics?chart=new', (play) =>
      Effect.gen(function* () {
        yield* play.click(inEditor('button', 'Query'));
        yield* play.click(inEditor('button', 'Expression'));
        expect((yield* currentRoute).search).toMatchObject({
          view: { queries: [{ id: 'a' }, { id: 'b' }], expressions: [{ id: 'e1', expr: '100 * b / a' }] },
        });
        yield* play.expect(inEditor('textbox', 'Expression e1')).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        // An expression that can't be worked out isn't put on the board.
        yield* play.type(inEditor('textbox', 'Expression e1'), 'a / c');
        yield* play.keydown(inEditor('textbox', 'Expression e1'), 'Enter');
        yield* play.expect(Locator.text('There is no query c.').pipe(Locator.inside(editor))).toExist();
        yield* play.expect(inEditor('button', 'Add to board')).toHaveAttribute('aria-disabled', 'true');
      }),
    ),
  );

  it.live('a series changed in the editor is never drawn or summed up from the one before', () =>
    withConsole(
      viewOf({
        kind: 'metrics',
        queries: [{ id: 'a', metric: 'cold_starts', stat: 'count' }],
        chart: 'line',
      }),
      (play) =>
        Effect.gen(function* () {
          const summed = Locator.className('summary-name').pipe(Locator.inside(editor));
          const plot = HtmlLocator.role('img').pipe(Locator.inside(Locator.className('chart-preview')));
          yield* play.expect(summed).toHaveText('cold starts');
          yield* play.expect(plot).toExist();
          holdAnswers(/\/series\?/);
          yield* play.click(inEditor('radio', 'Latency'));
          yield* play.expect(summed).toBeAbsent();
          yield* play.expect(plot).toBeAbsent();
          answerHeld();
          yield* play.expect(HtmlLocator.role('table', { name: 'Summary' })).toHaveText(/GET \/api\/search/);
          yield* play.expect(plot).toExist();
        }),
    ),
  );

  it.live('a chart on the board is changed in place, and one unchanged has nothing to save', () =>
    withConsole('/apps/atlas/metrics?chart=requests-by-status', (play) =>
      Effect.gen(function* () {
        const save = inEditor('button', 'Save chart');
        yield* play.expect(save).toHaveAttribute('aria-disabled', 'true');
        yield* play.click(
          HtmlLocator.role('button', { name: 'Line' }).pipe(Locator.inside(inEditor('group', 'Show as'))),
        );
        yield* play.type(inEditor('textbox', 'Name'), 'Traffic');
        yield* play.click(save);
        yield* play.expect(editor).toBeAbsent();
        yield* play.expect(card('Traffic')).toExist();
        yield* play.expect(card('Requests by status')).toBeAbsent();
        yield* play.expect(titles).toHaveCount(6);
      }),
    ),
  );

  it.live('a chart is moved, widened and taken off from its menu, and Undo puts it back where it was', () =>
    withConsole('/apps/atlas/metrics', (play) =>
      Effect.gen(function* () {
        yield* play.expect(menuOf('Requests by status')).toExist();
        expect(order(play)[1]).toBe('Requests by status');
        yield* play.click(menuOf('Requests by status'));
        yield* play.click(entry('Move later'));
        expect(order(play).slice(1, 3)).toEqual(['p95 latency by route', 'Requests by status']);

        yield* play.click(menuOf('Sum of items_indexed'));
        yield* play.click(entry('Make it full width'));
        yield* play.expect(card('Sum of items_indexed')).toHaveAttribute('data-wide');

        yield* play.click(menuOf('Sum of items_indexed'));
        yield* play.click(entry('Remove from the board'));
        yield* play.expect(card('Sum of items_indexed')).toBeAbsent();
        yield* play.click(HtmlLocator.role('button', { name: 'Undo' }));
        yield* play.expect(card('Sum of items_indexed')).toExist();
        expect(order(play)[3]).toBe('Sum of items_indexed');
        yield* play.expect(Locator.text('Sum of items_indexed is back')).toExist();
      }),
    ),
  );

  it.live('Compare draws the last two deployments over each other, and names both', () =>
    withConsole('/apps/atlas/metrics', (play) =>
      Effect.gen(function* () {
        yield* play.click(HtmlLocator.role('switch', { name: 'Compare with the previous deploy' }));
        expect((yield* currentRoute).search).toMatchObject({ compare: true });
        yield* play
          .expect(Locator.className('board-note'))
          .toHaveText(/^The first 3 hours of \w+ \(solid\) against the same of \w+ \(dashed\)/);
        yield* play
          .expect(HtmlLocator.role('link', { name: 'Compare the deployments' }))
          .toHaveAttribute('href', /^\/apps\/atlas\/deployments\/compare\?/);
        // What's drawn is named: only the failed runs, only the requests as a whole.
        yield* play.expect(leading).toHaveText('Failed job runs of refresh');
        yield* play.expect(Locator.text('3 hours after each deploy')).toExist();
      }),
    ),
  );

  it.live('Compare waits for the hours after each deployment, rather than drawing the window it was at', () =>
    withConsole('/apps/atlas/metrics?compare=true', (play) => play.expect(figure).toHaveText(/ before/)).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          const from = requested.flatMap((url) => {
            const { pathname, searchParams } = new URL(url);
            const ts = pathname.endsWith('/series') ? searchParams.get('from') : null;
            return ts === null ? [] : [Number(ts)];
          });
          const live = Math.max(...from);
          return withConsole(
            '/apps/atlas/metrics',
            (play) =>
              Effect.gen(function* () {
                yield* play.expect(figure).toHaveText(/failed of/);
                holdAnswers(new RegExp(`/series\\?.*from=${live}`));
                yield* play.click(HtmlLocator.role('switch', { name: 'Compare with the previous deploy' }));
                yield* play.expect(leading).toHaveText('Failed job runs of refresh');
                yield* play.expect(figure).toHaveText('');
                answerHeld();
                yield* play.expect(figure).toHaveText(/ before/);
              }),
            { again: true },
          );
        }),
      ),
    ),
  );

  it.live('a stage with one deployment says there is nothing to compare, and keeps its window', () =>
    withConsole('/apps/shortlinks/metrics?compare=true', (play) =>
      Effect.gen(function* () {
        yield* play.expect(Locator.className('board-note')).toHaveText(/has had one deployment/);
        yield* play.expect(HtmlLocator.role('button', { name: /Last 24 hours/ })).toExist();
      }),
    ),
  );

  it.live('a latency distribution draws as a heatmap, and other queries say what a heatmap needs', () =>
    Effect.gen(function* () {
      yield* withConsole(
        viewOf({
          kind: 'metrics',
          queries: [{ id: 'a', metric: 'latency', stat: 'histogram' }],
          chart: 'heatmap',
        }),
        (play) =>
          Effect.gen(function* () {
            yield* play.expect(HtmlLocator.role('img', { name: /^Latency distribution/ })).toExist();
            // A heatmap has no linear or log scale.
            yield* play.expect(inEditor('group', 'Scale')).toBeAbsent();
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

  it.live('a chart that fails leaves the others; a board that fails says so, with Retry', () =>
    Effect.gen(function* () {
      yield* withConsole(
        '/apps/atlas/metrics',
        (play) =>
          Effect.gen(function* () {
            yield* TestHost.settle;
            yield* play.expect(titles).toHaveCount(6);
            yield* play.expect(Locator.text('Couldn’t load the job runs')).toExist();
            yield* play
              .expect(Locator.className('board-figure').pipe(Locator.inside(card('Sum of items_indexed'))))
              .toExist();
          }),
        { failing: /%22metric%22%3A%22jobs%22/ },
      );
      yield* withConsole(
        '/apps/atlas/metrics',
        (play) =>
          Effect.gen(function* () {
            yield* TestHost.settle;
            yield* play.expect(Locator.text('Couldn’t load the board')).toExist();
            yield* play.expect(HtmlLocator.role('button', { name: 'Retry' })).toExist();
          }),
        { failing: /\/board/ },
      );
    }),
  );
});
