import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { currentRoute, unnamedControls, withConsole } from '../../../testing/console.ts';

const source = HtmlLocator.role('group', { name: 'Source' });
const detail = HtmlLocator.role('region', { name: 'TypeError' });

describe('errors', () => {
  it.live('a source filter, and a browser error shows its page, browser and session', () =>
    withConsole('/apps/atlas/errors', (play) =>
      Effect.gen(function* () {
        expect(unnamedControls(play.root.container)).toEqual([]);
        yield* play.click(HtmlLocator.role('button', { name: 'Browser' }).pipe(Locator.inside(source)));
        expect((yield* currentRoute).search).toMatchObject({ source: 'browser' });
        // The newest group opens in the split panel.
        yield* play.expect(detail).toExist();
        yield* play.expect(Locator.text('Page').pipe(Locator.inside(detail))).toExist();
        expect(Locator.textOf(Locator.get(play.root.container, detail))).toMatch(
          /Chrome|Safari|Firefox|Edge/,
        );
        yield* play
          .expect(HtmlLocator.role('link', { name: 'View session' }).pipe(Locator.inside(detail)))
          .toHaveAttribute('href', /^\/apps\/atlas\/sessions\/[^/?]+\?/);
        yield* play.click(HtmlLocator.role('button', { name: 'Server' }).pipe(Locator.inside(source)));
        expect((yield* currentRoute).search).toMatchObject({ source: 'server' });
        yield* play
          .expect(HtmlLocator.role('region', { name: /Error/ }).pipe(Locator.and(Locator.text('Browser'))))
          .toBeAbsent();
      }),
    ),
  );

  it.live('a group picked from the list opens in the split panel, its fingerprint in the URL', () =>
    withConsole('/apps/atlas/errors?status=all', (play) =>
      Effect.gen(function* () {
        const rows = Locator.all(
          play.root.container,
          HtmlLocator.role('row').pipe(Locator.inside(HtmlLocator.role('table', { name: 'Error groups' }))),
        ).slice(1);
        expect(rows.length).toBeGreaterThan(1);
        const second = HtmlLocator.role('row', { name: HtmlLocator.nameOf(play.root.container, rows[1]!) });
        yield* play.keydown(second, 'Enter');
        expect((yield* currentRoute).search).toHaveProperty('fp');
        yield* play.expect(second).toHaveAttribute('aria-selected', 'true');
        for (const name of ['Resolve', 'Ignore', 'View logs']) {
          yield* play.expect(HtmlLocator.role(name === 'View logs' ? 'link' : 'button', { name })).toExist();
        }
        yield* play.press('Escape');
        yield* play.expect(HtmlLocator.role('button', { name: 'Resolve' })).toBeAbsent();
      }),
    ),
  );
});
