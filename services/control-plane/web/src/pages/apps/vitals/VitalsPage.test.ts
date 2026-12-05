import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import { currentRoute, unnamedControls, withConsole } from '../../../testing/console.ts';

describe('vitals', () => {
  it.live('each vital rated with its split; choosing one charts it and lists pages and elements', () =>
    withConsole('/apps/atlas/vitals', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { name: 'Speed', level: 1 })).toExist();
        const vitals = HtmlLocator.role('group', { name: 'Vitals' });
        yield* play
          .expect(HtmlLocator.role('button', { name: /^LCP: \d/ }).pipe(Locator.inside(vitals)))
          .toExist();
        for (const v of ['INP', 'CLS', 'FCP', 'TTFB'])
          yield* play
            .expect(HtmlLocator.role('button', { name: new RegExp(`^${v}: `) }).pipe(Locator.inside(vitals)))
            .toExist();
        yield* play.expect(HtmlLocator.role('heading', { name: 'LCP over time' })).toExist();
        // The line, and the key to the band it's read against.
        const legend = HtmlLocator.role('list', { name: 'Legend' });
        yield* play.expect(Locator.text('LCP p75').pipe(Locator.inside(legend))).toExist();
        yield* play.expect(Locator.text('Needs improvement').pipe(Locator.inside(legend))).toExist();
        yield* play.click(HtmlLocator.role('button', { name: /^INP: / }).pipe(Locator.inside(vitals)));
        expect((yield* currentRoute).search).toMatchObject({ vital: 'inp' });
        yield* play.expect(HtmlLocator.role('heading', { name: 'INP over time' })).toExist();
        yield* play.expect(HtmlLocator.role('list', { name: 'Elements behind poor INP' })).toExist();
        yield* play.expect(HtmlLocator.role('group', { name: 'Elements of' })).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
      }),
    ),
  );

  it.live('a page row filters by the page, and its columns sort', () =>
    withConsole('/apps/atlas/vitals', (play) =>
      Effect.gen(function* () {
        const table = HtmlLocator.role('table', { name: 'Vitals by page' });
        yield* play.click(HtmlLocator.role('cell', { name: '/search' }).pipe(Locator.inside(table)));
        expect((yield* currentRoute).search).toMatchObject({ f: [{ dim: 'page', value: '/search' }] });
        // Busiest first; a header sorts by its column, and again reverses it.
        const views = HtmlLocator.role('columnheader', { name: 'Views' }).pipe(Locator.inside(table));
        yield* play.expect(views).toHaveAttribute('aria-sort', 'descending');
        yield* play.click(HtmlLocator.role('button', { name: 'Page' }).pipe(Locator.inside(table)));
        yield* play
          .expect(HtmlLocator.role('columnheader', { name: 'Page' }).pipe(Locator.inside(table)))
          .toHaveAttribute('aria-sort', 'ascending');
      }),
    ),
  );

  it.live('vitals that couldn\'t be read say so once, over the cards, which keep their place with "—"', () =>
    withConsole(
      '/apps/atlas/vitals',
      (play) =>
        Effect.gen(function* () {
          // Past the read's one retry, half a second on.
          yield* Effect.sleep('700 millis');
          yield* TestHost.settle;
          // The cards, the chart and the pages are one read: one row says it, with one Retry.
          expect(Locator.all(play.root.container, HtmlLocator.role('alert'))).toHaveLength(1);
          const retry = HtmlLocator.role('button', { name: 'Retry' }).pipe(
            Locator.inside(HtmlLocator.role('main')),
          );
          expect(Locator.all(play.root.container, retry)).toHaveLength(1);
          // Over the cards, first on screen: before the chart, which keeps its frame, quiet.
          const order = Locator.elements(play.root.container);
          const [alert] = Locator.all(play.root.container, HtmlLocator.role('alert'));
          const [chart] = Locator.all(
            play.root.container,
            HtmlLocator.role('heading', { name: 'LCP over time' }),
          );
          expect(order.indexOf(alert!)).toBeLessThan(order.indexOf(chart!));
          // Each card's "—" says why, as a figure explains itself.
          const unread = HtmlLocator.role('button', { name: "Couldn't load the vitals" });
          expect(Locator.all(play.root.container, unread)).toHaveLength(5);
          yield* play.expect(Locator.text('No page loads in this range')).toBeAbsent();
          // The elements are another read, and answered.
          yield* play.expect(Locator.text("Couldn't load the elements")).toBeAbsent();
        }),
      // The page's read, not the elements'.
      { failing: /\/vitals\?/ },
    ),
  );
});
