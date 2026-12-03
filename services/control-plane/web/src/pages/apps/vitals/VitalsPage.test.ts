import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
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
});
