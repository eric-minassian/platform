import { describe, expect, it } from '@effect/vitest';
import type { DataCollections, DataWrite } from '@ericminassian/platform-core';
import { Effect } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';
import { Router } from 'effect/ui';
import { HtmlLocator, TestFiles } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import {
  confirmButton,
  currentRoute,
  linksToNowhere,
  requested,
  unnamedControls,
  withConsole,
} from '../../../testing/console.ts';

const button = (name: string | RegExp) => HtmlLocator.role('button', { name });
/** A document's row, by something it shows. */
const row = (shows: string) => HtmlLocator.role('row', { name: new RegExp(shows) });
/** A cell by its row's document and what it shows. */
const cell = (of: string, shows: string) =>
  HtmlLocator.role('gridcell', { name: shows }).pipe(Locator.inside(row(of)));
const editor = (field: string) =>
  HtmlLocator.role('textbox', { name: field }).pipe(Locator.inside(HtmlLocator.role('grid')));
const bar = HtmlLocator.role('region', { name: 'Changes to review' });
const panel = HtmlLocator.role('complementary', { name: 'Document' });
const inside = (outer: Locator.Locator) => Locator.inside(outer);

/** What someone else's console, or the app, writes in the meantime. */
const elsewhere = (collection: string, writes: ReadonlyArray<DataWrite>, stage = 'prod') =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const { status } = yield* http.execute(
      HttpClientRequest.post('/v1/apps/atlas/data/write', { urlParams: { stage } }).pipe(
        HttpClientRequest.bodyJsonUnsafe({ collection, writes }),
      ),
    );
    expect(status).toBe(200);
  });
const source = (id: string) => ({ pk: `sources#${id}`, sk: '#' });

describe('the collections', () => {
  it.live('link to their pages, and sort and are found in the address', () =>
    withConsole('/apps/atlas/database', (play) =>
      Effect.gen(function* () {
        const table = HtmlLocator.role('table', { name: 'Collections' });
        const items = HtmlLocator.role('link', { name: 'items' }).pipe(inside(table));
        yield* play.expect(items).toHaveAttribute('href', '/apps/atlas/database/items');
        expect(unnamedControls(play.root.container)).toEqual([]);
        expect(linksToNowhere(play.root.container)).toEqual([]);
        yield* play.click(button('Documents'));
        expect((yield* currentRoute).search).toEqual({ sort: '-documents' });
        yield* play
          .expect(HtmlLocator.role('columnheader', { name: 'Documents' }))
          .toHaveAttribute('aria-sort', 'descending');
        yield* play.type(HtmlLocator.role('searchbox', { name: 'Filter collections' }), 'nothing');
        yield* play.expect(items).toBeAbsent();
        yield* play.click(button(/^Clear/));
        yield* play.expect(items).toExist();
      }),
    ),
  );

  it.live('say so on a stage without any, and with Retry when they couldn’t be read', () =>
    Effect.gen(function* () {
      yield* withConsole('/apps/moodboard/database', (play) =>
        play.expect(HtmlLocator.role('table', { name: 'Collections' })).toBeAbsent(),
      );
      yield* withConsole(
        '/apps/atlas/database',
        (play) =>
          Effect.gen(function* () {
            yield* TestHost.settle;
            yield* play.expect(button('Retry')).toExist();
            yield* play.expect(Locator.text('No collections')).toBeAbsent();
          }),
        { failing: /\/data\/collections/ },
      );
    }),
  );
});

describe('the documents', () => {
  it.live(
    'of a collection the live deployment hasn’t used yet are only read, and say what changes that',
    () =>
      withConsole(
        '/apps/atlas/database/sources',
        (play) =>
          Effect.gen(function* () {
            yield* play.expect(row('src_10')).toExist();
            yield* play.expect(Locator.text('They can be changed once it uses the collection.')).toExist();
            yield* play.expect(button('Add document')).toBeAbsent();
          }),
        {
          amended: {
            of: /\/data\/collections/,
            as: (answer) => {
              const { collections } = answer as DataCollections;
              return {
                ...(answer as object),
                collections: collections.map((c) => ({ ...c, outdated: true })),
              };
            },
          },
        },
      ),
  );

  it.live('are read in the key’s order, each open in the panel by its address', () =>
    withConsole('/apps/atlas/database/sources', (play) =>
      Effect.gen(function* () {
        yield* play.expect(row('src_10')).toExist();
        yield* play.expect(HtmlLocator.role('columnheader', { name: 'feedUrl' })).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        yield* play.click(button('Open src_10'));
        expect((yield* currentRoute).search).toMatchObject({ item: 'src_10' });
        yield* play
          .expect(HtmlLocator.role('textbox', { name: 'title' }).pipe(inside(panel)))
          .toHaveValue('Go Blog');
        expect(unnamedControls(play.root.container)).toEqual([]);
        yield* play.click(button('Close').pipe(inside(panel)));
        yield* play.expect(panel).toBeAbsent();
        expect((yield* currentRoute).search).not.toHaveProperty('item');
      }),
    ),
  );

  it.live('are read by a key from the address, saying how and what it cost', () => {
    const f = encodeURIComponent(
      JSON.stringify({
        partition: { sourceId: 'src_hn' },
        filters: [{ field: 'score', op: 'gte', value: 200 }],
      }),
    );
    return withConsole(`/apps/atlas/database/items?f=${f}`, (play) =>
      Effect.gen(function* () {
        yield* play.expect(row('src_hn')).toExist();
        yield* play.expect(Locator.text('table keys, one partition')).toExist();
        yield* play.expect(Locator.text('read units')).toExist();
        yield* play.click(button(/^Remove filter score/));
        const { search } = yield* currentRoute;
        expect(search).toMatchObject({ f: { partition: { sourceId: 'src_hn' } } });
        expect(search).not.toHaveProperty('f.filters');
      }),
    );
  });

  it.live('a filter removed from its popover closes it, and leaves the others as they were', () => {
    const [score, title] = [
      { field: 'score', op: 'gte', value: 200 },
      { field: 'title', op: 'contains', value: 'a' },
    ];
    const f = encodeURIComponent(JSON.stringify({ filters: [score, title] }));
    return withConsole(`/apps/atlas/database/items?f=${f}`, (play) =>
      Effect.gen(function* () {
        yield* play.click(button(/^Filter: score/));
        yield* play.expect(button('Apply')).toExist();
        yield* play.click(button('Remove'));
        expect((yield* currentRoute).search).toEqual({ f: { filters: [title] } });
        yield* play.expect(button('Apply')).toBeAbsent();
        yield* play.expect(button(/^Filter: title/)).toExist();
        yield* play.expect(button(/^Filter: score/)).toBeAbsent();
      }),
    );
  });

  it.live('a field and its value can be typed, one after the other', () =>
    withConsole('/apps/atlas/database/sources', (play) =>
      Effect.gen(function* () {
        yield* play.click(button('Filter'));
        const field = button(/^status/);
        for (const key of 'stat') yield* play.keydown(field, key);
        yield* play.click(field);
        const value = (name: string) =>
          button(name).pipe(Locator.inside(HtmlLocator.role('group', { name: 'status value' })));
        yield* play.keydown(value('ok'), 'p');
        yield* play.expect(value('paused')).toHaveAttribute('aria-pressed', 'true');
        yield* play.expect(value('ok')).toHaveAttribute('aria-pressed', 'false');
      }),
    ),
  );

  it.live('wait for someone to agree before a filter scans the whole table', () => {
    const f = encodeURIComponent(JSON.stringify({ filters: [{ field: 'tag', op: 'eq', value: 'search' }] }));
    return withConsole(`/apps/atlas/database/items?f=${f}`, (play) =>
      Effect.gen(function* () {
        yield* play.expect(button('Run scan')).toExist();
        expect(requested.filter((url) => url.includes('/data/query'))).toEqual([]);
        yield* play.click(button(/^Use (index )?byTag/));
        expect((yield* currentRoute).search).toMatchObject({
          f: { index: 'byTag', partition: { tag: 'search' } },
        });
        yield* play.expect(row('search')).toExist();
      }),
    );
  });

  it.live('that couldn’t be read say so once, with Retry and no empty state', () =>
    withConsole(
      '/apps/atlas/database/sources',
      (play) =>
        Effect.gen(function* () {
          yield* TestHost.settle;
          yield* play.expect(Locator.text('Couldn’t read sources')).toExist();
          yield* play.expect(button('Retry')).toExist();
          yield* play.expect(Locator.text('No documents')).toBeAbsent();
        }),
      { failing: /\/data\/query/ },
    ),
  );

  it.live('are only read where the console doesn’t know how they’re kept, or can’t open them', () =>
    Effect.gen(function* () {
      yield* withConsole('/apps/shortlinks/database/links', (play) =>
        Effect.gen(function* () {
          yield* play.expect(HtmlLocator.role('grid')).toHaveAttribute('aria-readonly', 'true');
          yield* play.expect(button('Add document')).toBeAbsent();
        }),
      );
      yield* withConsole('/apps/notes/database/notes', (play) =>
        Effect.gen(function* () {
          // Named by its id: the sealed title says nothing.
          yield* play.expect(cell('note_1 ', 'Sealed')).toHaveCount(2);
          yield* play.expect(Locator.text('sealed1.').pipe(inside(HtmlLocator.role('grid')))).toBeAbsent();
          yield* play.expect(button('Add document')).toBeAbsent();
        }),
      );
    }),
  );

  it.live('export as they’re shown', () =>
    withConsole('/apps/atlas/database/users', (play) =>
      Effect.gen(function* () {
        yield* play.expect(row('usr_01jd8q4c')).toExist();
        yield* play.click(button('Export'));
        yield* play.click(HtmlLocator.role('menuitem', { name: /CSV/ }));
        yield* TestHost.settle;
        const [file] = yield* TestFiles.downloads;
        expect(file?.name).toBe('atlas-prod-users.csv');
        const text = yield* Effect.promise(() => file!.text());
        expect(text.split('\r\n')[0]).toContain('id');
        expect(text).toContain('usr_01jd8q4c');
      }),
    ),
  );
});

describe('editing', () => {
  it.live('a cell queues a change, which the review saves and Undo takes back', () =>
    withConsole('/apps/atlas/database/sources?stage=pr-41', (play) =>
      Effect.gen(function* () {
        const title = cell('src_10', 'Go Blog');
        yield* play.click(title);
        yield* play.click(title);
        yield* play.type(editor('title'), 'The Go Blog');
        yield* play.keydown(editor('title'), 'Enter');
        yield* play.expect(cell('src_10', 'The Go Blog')).toExist();
        yield* play.expect(Locator.text('1 update').pipe(inside(bar))).toExist();
        yield* play.click(button('Review').pipe(inside(bar)));
        const dialog = HtmlLocator.role('alertdialog', { name: 'Save 1 change to sources' });
        yield* play.expect(Locator.text('"The Go Blog"').pipe(inside(dialog))).toExist();
        yield* play.expect(Locator.text('"Go Blog"').pipe(inside(dialog))).toExist();
        yield* play.click(confirmButton('Save 1 change'));
        yield* TestHost.settle;
        yield* play.expect(bar).toBeAbsent();
        yield* play.expect(cell('src_10', 'The Go Blog')).toExist();
        yield* play.click(button('Undo'));
        yield* TestHost.settle;
        yield* play.expect(cell('src_10', 'Go Blog')).toExist();
      }),
    ),
  );

  it.live('a queued change is still said from the app’s other pages', () =>
    withConsole('/apps/atlas/database/sources?stage=pr-41', (play) =>
      Effect.gen(function* () {
        const waiting = HtmlLocator.role('button', { name: 'Resources, 1 change queued' });
        yield* play.expect(waiting).toBeAbsent();
        yield* play.click(cell('src_10', 'Go Blog'));
        yield* play.click(cell('src_10', 'Go Blog'));
        yield* play.type(editor('title'), 'The Go Blog');
        yield* play.keydown(editor('title'), 'Enter');
        yield* (yield* Router.Router).navigate('/apps/atlas/logs?stage=pr-41');
        yield* play.expect(HtmlLocator.role('heading', { name: 'Logs' })).toExist();
        yield* play.expect(waiting).toExist();
        // Only on the stage it's for.
        yield* (yield* Router.Router).navigate('/apps/atlas/logs');
        yield* play.expect(waiting).toBeAbsent();
      }),
    ),
  );

  it.live('a value put back as it was leaves nothing queued, and one that doesn’t fit says why', () =>
    withConsole('/apps/atlas/database/sources?stage=pr-41', (play) =>
      Effect.gen(function* () {
        const type = (from: string, column: string, to: string) =>
          Effect.gen(function* () {
            yield* play.click(cell('src_10', from));
            yield* play.click(cell('src_10', from));
            yield* play.type(editor(column), to);
            yield* play.keydown(editor(column), 'Enter');
          });
        yield* type('Go Blog', 'title', 'Other');
        yield* play.expect(bar).toExist();
        yield* type('Other', 'title', 'Go Blog');
        yield* play.expect(bar).toBeAbsent();
        yield* type('298', 'itemCount', 'many');
        yield* play.expect(editor('itemCount')).toHaveAttribute('aria-invalid', 'true');
        yield* play.expect(Locator.text('Must be a number')).toExist();
        yield* play.keydown(editor('itemCount'), 'Escape');
        yield* play.expect(cell('src_10', '298')).toExist();
      }),
    ),
  );

  it.live('a document someone wrote to meanwhile shows both, and saves what’s chosen', () =>
    withConsole('/apps/atlas/database/sources?stage=pr-41', (play) =>
      Effect.gen(function* () {
        yield* play.click(cell('src_10', 'Go Blog'));
        yield* play.click(cell('src_10', 'Go Blog'));
        yield* play.type(editor('title'), 'Mine');
        yield* play.keydown(editor('title'), 'Enter');
        yield* elsewhere(
          'sources',
          [{ op: 'update', key: source('src_10'), set: { title: 'Theirs' }, expect: { title: 'Go Blog' } }],
          'pr-41',
        );
        yield* play.click(button('Review').pipe(inside(bar)));
        yield* play.click(confirmButton('Save 1 change'));
        yield* TestHost.settle;
        const dialog = HtmlLocator.role('alertdialog', { name: 'A document changed since you read it' });
        const clash = HtmlLocator.role('region', { name: 'sources/src_10' }).pipe(inside(dialog));
        for (const value of ['"Go Blog"', '"Theirs"', '"Mine"'])
          yield* play.expect(Locator.text(value).pipe(inside(clash))).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        yield* play.click(button('Use mine').pipe(inside(clash)));
        yield* play.click(confirmButton('Save 1 change'));
        yield* TestHost.settle;
        yield* play.expect(dialog).toBeAbsent();
        yield* play.expect(cell('src_10', 'Mine')).toExist();
      }),
    ),
  );

  it.live('several at once are deleted together, on prod once the collection’s name is typed', () =>
    withConsole('/apps/atlas/database/sources', (play) =>
      Effect.gen(function* () {
        for (const id of ['src_11', 'src_12'])
          yield* play.click(HtmlLocator.role('checkbox', { name: `Select ${id}` }));
        const picked = HtmlLocator.role('toolbar', { name: 'Selected documents' });
        yield* play.expect(Locator.text('2 selected').pipe(inside(picked))).toExist();
        yield* play.click(button('Delete').pipe(inside(picked)));
        yield* play.expect(Locator.text('2 deletes').pipe(inside(bar))).toExist();
        yield* play.click(button('Review').pipe(inside(bar)));
        const save = confirmButton('Save 2 changes on prod');
        yield* play.click(save);
        yield* play.expectIgnored();
        yield* play.type(
          HtmlLocator.role('textbox').pipe(inside(HtmlLocator.role('alertdialog'))),
          'sources',
        );
        yield* play.click(save);
        yield* TestHost.settle;
        yield* play.expect(row('src_11')).toBeAbsent();
        yield* play.expect(row('src_12')).toBeAbsent();
        yield* play.expect(row('src_13')).toExist();
      }),
    ),
  );

  it.live('a new document isn’t missing anything until a field is left empty, or Review asks', () =>
    withConsole('/apps/atlas/database/sources', (play) =>
      Effect.gen(function* () {
        const [missing, wrong] = [
          Locator.text('missing').pipe(inside(row('src_43'))),
          Locator.text('needs').pipe(inside(bar)),
        ];
        yield* play.expect(row('src_10')).toExist();
        yield* play.click(button('Add document'));
        yield* play.expect(Locator.text('required').pipe(inside(row('src_43')))).toExist();
        yield* play.expect(missing).toBeAbsent();
        yield* play.expect(wrong).toBeAbsent();
        // Its title is being typed; left as it was, that's what it lacks.
        yield* play.keydown(editor('title'), 'Escape');
        yield* play.expect(missing).toHaveCount(1);
        yield* play.expect(Locator.text('src_43 needs title').pipe(inside(bar))).toExist();
        yield* play.click(cell('src_43', 'missing'));
        yield* play.type(editor('title'), 'Example');
        yield* play.keydown(editor('title'), 'Enter');
        yield* play.expect(missing).toBeAbsent();
        // Review says what else it needs, rather than open.
        yield* play.click(button('Review').pipe(inside(bar)));
        yield* play.expect(HtmlLocator.role('alertdialog')).toBeAbsent();
        yield* play.expect(missing).toHaveCount(1);
        yield* play.expect(Locator.text('src_43 needs feedUrl').pipe(inside(bar))).toExist();
        yield* play.expect(button('Review').pipe(inside(bar))).toHaveAttribute('aria-disabled', 'true');
      }),
    ),
  );

  it.live('a new document is made in the form, held back until it’s whole, and queued', () =>
    withConsole('/apps/atlas/database/sources', (play) =>
      Effect.gen(function* () {
        yield* play.expect(row('src_10')).toExist();
        yield* play.click(button('Add document'));
        yield* play.click(button('Open the new document'));
        const input = (name: string) => HtmlLocator.role('textbox', { name }).pipe(inside(panel));
        // The next number after those there.
        yield* play.expect(input('id')).toHaveValue('src_43');
        // Nothing's asked of what hasn't been filled in yet, until it's been in and left empty.
        const wrong = Locator.attr('aria-invalid', 'true').pipe(inside(panel));
        yield* play.expect(wrong).toBeAbsent();
        yield* play.type(input('title'), 'E');
        yield* play.type(input('title'), '');
        yield* play.expect(wrong).toHaveCount(1);
        yield* play.expect(input('title')).toHaveAttribute('aria-invalid', 'true');
        yield* play.type(input('title'), 'Example');
        yield* play.type(input('feedUrl'), 'not a url');
        yield* play.expect(input('feedUrl')).toHaveAttribute('aria-invalid', 'true');
        yield* play
          .expect(button('Queue change').pipe(inside(panel)))
          .toHaveAttribute('aria-disabled', 'true');
        yield* play.type(input('feedUrl'), 'https://example.com/feed.xml');
        yield* play.click(button('Queue change').pipe(inside(panel)));
        yield* play.expect(Locator.text('1 insert').pipe(inside(bar))).toExist();
        expect(unnamedControls(play.root.container)).toEqual([]);
        yield* play.click(button('Review').pipe(inside(bar)));
        yield* play.click(confirmButton('Save 1 change on prod'));
        yield* TestHost.settle;
        yield* play.expect(bar).toBeAbsent();
        yield* play.expect(row('src_43')).toExist();
      }),
    ),
  );
});

describe('what’s typed and not queued', () => {
  const at = '/apps/atlas/database/sources?stage=pr-41';
  const go = (url: string) => Effect.flatMap(Router.Router, (router) => router.navigate(url));

  it.live('on a document is there again after its other tabs, and after another page', () =>
    withConsole(`${at}&item=src_10`, (play) =>
      Effect.gen(function* () {
        const title = HtmlLocator.role('textbox', { name: 'title' }).pipe(inside(panel));
        yield* play.type(title, 'Half typed');
        yield* play.expect(bar).toBeAbsent();
        for (const page of [
          `${at}&item=src_10&tab=structure`,
          `${at}&item=src_9`,
          '/apps/atlas?stage=pr-41',
        ]) {
          yield* go(page);
          yield* play.expect(title.pipe(Locator.and(Locator.attr('value', 'Half typed')))).toBeAbsent();
          yield* go(`${at}&item=src_10`);
          yield* play.expect(title).toHaveValue('Half typed');
        }
        // Another stage's document of the same id is another document.
        yield* go('/apps/atlas/database/sources?item=src_10');
        yield* play.expect(title).toHaveValue('Go Blog');
      }),
    ),
  );

  it.live('in a cell and not a value stays, saying why, when focus goes elsewhere', () =>
    withConsole(at, (play) =>
      Effect.gen(function* () {
        yield* play.click(cell('src_10', '298'));
        yield* play.click(cell('src_10', '298'));
        yield* play.type(editor('itemCount'), 'many');
        yield* play.focus(editor('itemCount'));
        yield* play.blur(editor('itemCount'));
        yield* play.expect(editor('itemCount')).toHaveValue('many');
        yield* play.expect(Locator.text('Must be a number')).toExist();
      }),
    ),
  );
});

describe('a collection’s other views', () => {
  it.live('show how it’s declared and keyed, and what the console changed', () =>
    Effect.gen(function* () {
      yield* withConsole('/apps/atlas/database/items?tab=structure', (play) =>
        Effect.gen(function* () {
          yield* play.expect(Locator.text('expiresAt')).toExist();
          yield* play.expect(Locator.text('byTag')).toExist();
          expect(unnamedControls(play.root.container)).toEqual([]);
          expect(linksToNowhere(play.root.container)).toEqual([]);
        }),
      );
      yield* withConsole('/apps/atlas/database/items?tab=activity', (play) =>
        Effect.gen(function* () {
          yield* play.expect(Locator.text('Changes from the console')).toExist();
          expect(unnamedControls(play.root.container)).toEqual([]);
          expect(linksToNowhere(play.root.container)).toEqual([]);
        }),
      );
    }),
  );
});
