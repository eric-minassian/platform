import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import { currentRoute, unnamedControls, withConsole } from '../../../testing/console.ts';

describe('database', () => {
  it.live('an item opens in the split panel with its JSON, and Escape closes it', () =>
    withConsole('/apps/atlas/database', (play) =>
      Effect.gen(function* () {
        const row = HtmlLocator.role('row', { name: 'src_1' });
        yield* play.expect(row).toExist();
        yield* play.expect(HtmlLocator.role('textbox', { name: 'Partition key value' })).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        // The row is the way in, from the keyboard as from a click anywhere on it.
        yield* play.keydown(row, 'Enter');
        const panel = HtmlLocator.role('region', { name: 'Item' });
        yield* play.expect(Locator.text('"feedUrl"').pipe(Locator.inside(panel))).toExist();
        yield* play
          .expect(HtmlLocator.role('button', { name: 'Copy JSON' }).pipe(Locator.inside(panel)))
          .toExist();
        yield* play.press('Escape');
        yield* play.expect(panel).toBeAbsent();
        yield* play.click(row);
        yield* play.expect(panel).toExist();
      }),
    ),
  );

  it.live('a sealed value shows as Sealed, its ciphertext on hover and whole in the item’s JSON', () =>
    withConsole('/apps/notes/database', (play) =>
      Effect.gen(function* () {
        // Named by its id: the sealed title says nothing.
        const row = HtmlLocator.role('row', { name: 'note_1' });
        yield* play.expect(row).toExist();
        yield* play.expect(Locator.text('Sealed', { exact: true }).pipe(Locator.inside(row))).toHaveCount(2);
        yield* play.expect(Locator.attr('title', /^sealed1\./).pipe(Locator.inside(row))).toHaveCount(2);
        yield* play.expect(Locator.text('sealed1.').pipe(Locator.inside(row))).toBeAbsent();
        yield* play.click(row);
        const panel = HtmlLocator.role('region', { name: 'Item' });
        yield* play
          .expect(Locator.text('"title": "sealed1.q3F0bWFrZXk.').pipe(Locator.inside(panel)))
          .toExist();
      }),
    ),
  );

  it.live("items that couldn't be read say so once, with no count and no empty state", () =>
    withConsole(
      '/apps/atlas/database',
      (play) =>
        Effect.gen(function* () {
          // Past the read's one retry, half a second on.
          yield* Effect.sleep('700 millis');
          yield* TestHost.settle;
          yield* play.expect(Locator.text("Couldn't load the items")).toExist();
          yield* play.expect(HtmlLocator.role('button', { name: 'Retry' })).toExist();
          yield* play.expect(Locator.text('No items')).toBeAbsent();
          yield* play.expect(Locator.text('0 items')).toBeAbsent();
        }),
      { failing: /\/data\/items/ },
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

  it.live("files that couldn't be read say so, with Retry, and never that there are none", () =>
    withConsole(
      '/apps/atlas/storage',
      (play) =>
        Effect.gen(function* () {
          // Past the read's one retry, half a second on.
          yield* Effect.sleep('700 millis');
          yield* TestHost.settle;
          yield* play.expect(Locator.text("Couldn't load the files")).toExist();
          yield* play.expect(HtmlLocator.role('button', { name: 'Retry' })).toExist();
          yield* play.expect(Locator.text('No files yet')).toBeAbsent();
        }),
      // The listing (with a store), not the stores.
      { failing: /\/storage\?.*store=/ },
    ),
  );
});
