import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';
import { TestClock } from 'effect/testing';
import { Router } from 'effect/ui';
import { HtmlLocator, TestFiles } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import { PutFile } from '../../../features/storage/uploads.ts';
import {
  confirmButton,
  currentRoute,
  eventually,
  linksToNowhere,
  requested,
  unnamedControls,
  withConsole,
} from '../../../testing/console.ts';

const button = (name: string | RegExp) => HtmlLocator.role('button', { name });
const link = (name: string | RegExp) => HtmlLocator.role('link', { name });
const inside = (outer: Locator.Locator) => Locator.inside(outer);
const dialog = HtmlLocator.role('alertdialog');
const panel = HtmlLocator.role('complementary', { name: 'File' });

describe('the stores', () => {
  it.live('link to their pages, on the stage shown, and sort and are found in the address', () =>
    withConsole('/apps/atlas/storage?stage=pr-41', (play) =>
      Effect.gen(function* () {
        const covers = link('covers').pipe(inside(HtmlLocator.role('table', { name: 'Stores' })));
        yield* play.expect(covers).toHaveAttribute('href', '/apps/atlas/storage/covers?stage=pr-41');
        expect(unnamedControls(play.root.container)).toEqual([]);
        expect(linksToNowhere(play.root.container)).toEqual([]);
        yield* play.click(button('Size'));
        expect((yield* currentRoute).search).toMatchObject({ sort: '-size' });
        yield* play.type(HtmlLocator.role('searchbox', { name: 'Filter stores' }), 'nothing');
        yield* play.expect(covers).toBeAbsent();
        yield* play.click(button(/^Clear/));
        yield* play.expect(covers).toExist();
      }),
    ),
  );

  it.live('that aren’t there have no page', () =>
    withConsole('/apps/atlas/storage/nope', (play) =>
      Effect.gen(function* () {
        yield* play.expect(HtmlLocator.role('heading', { name: /nope/ })).toExist();
        yield* play.expect(button('Upload')).toBeAbsent();
      }),
    ),
  );
});

describe('a store’s files', () => {
  it.live('are read a folder at a time, and each opens in the panel by its address', () =>
    withConsole('/apps/atlas/storage/covers', (play) =>
      Effect.gen(function* () {
        const files = HtmlLocator.role('list', { name: 'Files' });
        yield* play
          .expect(link(/^defaults\//).pipe(inside(files)))
          .toHaveAttribute('href', '/apps/atlas/storage/covers?prefix=defaults%2F');
        expect(unnamedControls(play.root.container)).toEqual([]);
        expect(linksToNowhere(play.root.container)).toEqual([]);
        const router = yield* Router.Router;
        yield* router.navigate('/apps/atlas/storage/covers?prefix=defaults%2F');
        yield* TestHost.settle;
        yield* play.expect(link('dark.svg')).toExist();
        yield* play.click(link('og.png'));
        expect((yield* currentRoute).search).toMatchObject({ item: 'defaults/og.png' });
        yield* play.expect(button('Copy URL').pipe(inside(panel))).toExist();
        // Uploaded here, by nobody in the app's own parts.
        yield* play.expect(panel).toHaveText(/Written by\s*Console/);
        expect(unnamedControls(play.root.container)).toEqual([]);
        yield* play.click(button('Close').pipe(inside(panel)));
        yield* play.expect(panel).toBeAbsent();
      }),
    ),
  );

  it.effect('are found by name, asking the API once the typing stops', () =>
    withConsole('/apps/atlas/storage/covers?prefix=defaults/', (play) =>
      Effect.gen(function* () {
        const filter = HtmlLocator.role('searchbox', { name: 'Filter by name' });
        for (const typed of ['d', 'da', 'dark']) yield* play.type(filter, typed);
        yield* TestClock.adjust('250 millis');
        yield* TestHost.settle;
        expect((yield* currentRoute).search).toMatchObject({ q: 'dark' });
        yield* play.expect(link('dark.svg')).toExist();
        yield* play.expect(link('og.png')).toBeAbsent();
        expect(
          requested
            .filter((url) => url.includes('find='))
            .map((url) => new URL(url).searchParams.get('find')),
        ).toEqual(['dark']);
      }),
    ),
  );

  it.live('that couldn’t be read say so, with Retry, and never that there are none', () =>
    withConsole(
      '/apps/atlas/storage/feeds',
      (play) =>
        Effect.gen(function* () {
          yield* TestHost.settle;
          yield* play.expect(button('Retry')).toExist();
          yield* play.expect(Locator.text('No files')).toBeAbsent();
        }),
      // The listing (with a store), not the stores.
      { failing: /\/storage\?.*store=/ },
    ),
  );

  it.live('several at once are deleted once it’s agreed to, on prod by the store’s name', () =>
    withConsole('/apps/atlas/storage/covers?prefix=defaults/', (play) =>
      Effect.gen(function* () {
        for (const name of ['dark.svg', 'light.svg'])
          yield* play.click(HtmlLocator.role('checkbox', { name: `Select ${name}` }));
        yield* play.click(button('Delete'));
        const confirm = confirmButton('Delete 2 files on prod');
        yield* play.expect(Locator.text('covers/defaults/dark.svg').pipe(inside(dialog))).toExist();
        yield* play.click(confirm);
        yield* play.expectIgnored();
        yield* play.type(HtmlLocator.role('textbox').pipe(inside(dialog)), 'covers');
        yield* play.click(confirm);
        yield* TestHost.settle;
        yield* play.expect(dialog).toBeAbsent();
        yield* play.expect(link('dark.svg')).toBeAbsent();
        yield* play.expect(link('light.svg')).toBeAbsent();
        yield* play.expect(link('og.png')).toExist();
      }),
    ),
  );
});

describe('an upload', () => {
  const png = (name: string) => new File([new Uint8Array(2_048)], name, { type: 'image/png' });

  it.live('says what it replaces, sends the files and shows them in the list', () =>
    withConsole('/apps/atlas/storage/covers?prefix=defaults/&stage=pr-41', (play) =>
      Effect.gen(function* () {
        yield* play.click(button('Upload'));
        yield* TestHost.settle;
        yield* TestFiles.choose([png('og.png'), png('new.png'), png('extra.png')]);
        yield* TestHost.settle;
        yield* play
          .expect(HtmlLocator.role('alertdialog', { name: 'Upload 3 files to covers/defaults/' }))
          .toExist();
        yield* play.expect(Locator.text('Replaces the live').pipe(inside(dialog))).toHaveCount(1);
        yield* play.expect(Locator.text('New file').pipe(inside(dialog))).toHaveCount(2);
        expect(unnamedControls(play.root.container)).toEqual([]);
        yield* play.click(button('Leave extra.png out'));
        yield* play.click(confirmButton('Upload 2 files'));
        yield* TestHost.settle;
        const tray = HtmlLocator.role('region', { name: 'Upload to covers/defaults/' });
        // It runs on its own, whatever the page does.
        const ended = Locator.text('2 files · 4.0 KB').pipe(inside(tray));
        yield* eventually(play.expect(ended).toExist());
        yield* play.expect(link('new.png')).toExist();
        yield* play.expect(link('extra.png')).toBeAbsent();
        yield* play.click(button('Close').pipe(inside(tray)));
        yield* play.expect(tray).toBeAbsent();
      }),
    ),
  );

  /** Someone else's upload to covers/defaults/ in the meantime. */
  const elsewhere = (name: string, stage: string) =>
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      const file = png(name);
      const body = {
        store: 'covers',
        files: [{ key: `defaults/${name}`, size: file.size, type: file.type }],
      };
      const answer = yield* http.execute(
        HttpClientRequest.post('/v1/apps/atlas/storage/upload', { urlParams: { stage } }).pipe(
          HttpClientRequest.bodyJsonUnsafe(body),
        ),
      );
      const { uploads } = (yield* answer.json) as {
        uploads: ReadonlyArray<{ url: string; headers: Record<string, string> }>;
      };
      yield* (yield* PutFile)({ ...uploads[0]!, file, onSent: () => {} });
    });

  for (const [stage, asks] of [
    ['prod', 'asks again on prod, where visitors load it now'],
    ['pr-41', 'is replaced from the tray on a preview'],
  ] as const)
    it.live(`whose name was taken while it was reviewed ${asks}`, () =>
      withConsole(`/apps/atlas/storage/covers?prefix=defaults/&stage=${stage}`, (play) =>
        Effect.gen(function* () {
          yield* play.click(button('Upload'));
          yield* TestHost.settle;
          yield* TestFiles.choose([png('late.png')]);
          yield* TestHost.settle;
          yield* play.expect(Locator.text('New file').pipe(inside(dialog))).toExist();
          yield* elsewhere('late.png', stage);
          yield* play.click(confirmButton(/^Upload 1 file/));
          const replace = button('Replace late.png');
          yield* eventually(play.expect(replace).toExist());
          requested.length = 0;
          // Told once one has arrived.
          const sent = () => requested.filter((url) => url.includes('/storage/uploaded')).length;
          yield* play.click(replace);
          yield* TestHost.settle;
          if (stage === 'prod') {
            yield* play.expect(dialog).toHaveText(/late\.png.*Replaces the live/);
            expect(sent()).toBe(0);
            yield* play.click(confirmButton(/^Replace file/));
            yield* TestHost.settle;
          }
          yield* play.expect(dialog).toBeAbsent();
          yield* eventually(Effect.sync(() => expect(sent()).toBe(1)));
          yield* play.expect(replace).toBeAbsent();
        }),
      ),
    );

  it.live('is reviewed when it’s dropped too, and nothing is sent when the review is closed', () =>
    withConsole('/apps/atlas/storage/feeds?stage=pr-41', (play) =>
      Effect.gen(function* () {
        yield* play.drop(Locator.className('st-main'), { files: [png('dropped.png')] });
        yield* TestHost.settle;
        yield* play.expect(HtmlLocator.role('alertdialog', { name: 'Upload 1 file to feeds/' })).toExist();
        yield* play.click(button('Cancel').pipe(inside(dialog)));
        yield* TestHost.settle;
        yield* play.expect(dialog).toBeAbsent();
        yield* play.expect(link('dropped.png')).toBeAbsent();
      }),
    ),
  );
});
