import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator } from 'effect/ui/testing';
import { currentRoute, unnamedControls, withConsole } from '../../../testing/console.ts';

describe('database', () => {
  it.live('an item opens in the split panel with its JSON, and Escape closes it', () =>
    withConsole('/apps/atlas/database', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('button', { name: 'Open src_1' })).toExist();
        yield* play.expect(HtmlLocator.role('textbox', { name: 'Partition key value' })).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        yield* play.click(HtmlLocator.role('button', { name: 'Open src_1' }));
        const panel = HtmlLocator.role('region', { name: 'Item' });
        yield* play.expect(Locator.text('"feedUrl"').pipe(Locator.inside(panel))).toExist();
        yield* play
          .expect(HtmlLocator.role('button', { name: 'Copy JSON' }).pipe(Locator.inside(panel)))
          .toExist();
        yield* play.press('Escape');
        yield* play.expect(panel).toBeAbsent();
      }),
    ),
  );
});

describe('storage', () => {
  it.live('a key prefix, submitted, goes in the URL and narrows the listing', () =>
    withConsole('/apps/atlas/storage', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('button', { name: 'Download src_2.xml' })).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        const prefix = HtmlLocator.role('textbox', { name: 'Key prefix' });
        yield* play.type(prefix, 'uploads/');
        yield* play.submit(prefix);
        expect((yield* currentRoute).search).toMatchObject({ prefix: 'uploads/' });
        // The demo answers any prefix with its files under it.
        yield* play.expect(HtmlLocator.role('button', { name: 'Download uploads/src_1.xml' })).toExist();
        yield* play.expect(HtmlLocator.role('navigation', { name: 'Prefix' })).toExist();
      }),
    ),
  );
});
