import { describe, expect, it } from '@effect/vitest';
import type { DataWrite } from '@ericminassian/platform-core';
import { Effect } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';
import { Router } from 'effect/ui';
import { HtmlLocator } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import { answerHeld, confirmButton, holdAnswers, requested, withConsole } from '../../testing/console.ts';

const inside = Locator.inside;
const button = (name: string | RegExp) => HtmlLocator.role('button', { name });
const bar = HtmlLocator.role('region', { name: 'Changes to review' });
const dialog = HtmlLocator.role('alertdialog');
const row = (id: string) => HtmlLocator.role('row').pipe(Locator.and(Locator.attr('data-item', id)));
const cell = (id: string, value: string) =>
  HtmlLocator.role('gridcell', { name: value }).pipe(inside(row(id)));
const title = HtmlLocator.role('textbox', { name: 'title' });

const SOURCES = '/apps/atlas/database/sources?stage=pr-41';
type Play = Parameters<Parameters<typeof withConsole>[1]>[0];

const retitle = (play: Play, id: string, from: string, to: string) =>
  Effect.gen(function* () {
    yield* play.click(cell(id, from));
    yield* play.click(cell(id, from));
    yield* play.type(title, to);
    yield* play.keydown(title, 'Enter');
    yield* play.expect(cell(id, to)).toExist();
  });
const save = (play: Play, n: string) =>
  Effect.gen(function* () {
    yield* play.click(button('Review').pipe(inside(bar)));
    yield* play.click(confirmButton(`Save ${n}`));
    yield* TestHost.settle;
  });
const writes = () => requested.filter((url) => url.includes('/data/write')).length;
/** What someone else's console, or the app, sets a document's title to in the meantime. */
const elsewhere = (id: string, from: string, to: string) =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const write: DataWrite = {
      op: 'update',
      key: { pk: `sources#${id}`, sk: '#' },
      set: { title: to },
      expect: { title: from },
    };
    const { status } = yield* http.execute(
      HttpClientRequest.post('/v1/apps/atlas/data/write', { urlParams: { stage: 'pr-41' } }).pipe(
        HttpClientRequest.bodyJsonUnsafe({ collection: 'sources', writes: [write] }),
      ),
    );
    expect(status).toBe(200);
  });

describe('a save whose answer never came', () => {
  /** Two documents' changes, saved from a page that's left before it hears of it. */
  const saveAndLeave = (play: Play) =>
    Effect.gen(function* () {
      yield* retitle(play, 'src_10', 'Go Blog', 'Mine');
      yield* play.click(HtmlLocator.role('checkbox', { name: 'Select src_9' }));
      yield* play.click(button('Delete').pipe(inside(HtmlLocator.role('toolbar'))));
      yield* play.expect(bar).toHaveText(/1 update · 1 delete/);
      holdAnswers(/\/data\/write/);
      yield* save(play, '2 changes');
      const router = yield* Router.Router;
      yield* router.navigate('/apps/atlas?stage=pr-41');
      yield* play.expect(bar).toBeAbsent();
      answerHeld();
      yield* router.navigate(SOURCES);
      yield* play.expect(bar).toHaveText(/1 update · 1 delete/);
    });

  it.live('is there already when it’s saved again: no clash with oneself', () =>
    withConsole(SOURCES, (play) =>
      Effect.gen(function* () {
        yield* saveAndLeave(play);
        yield* save(play, '2 changes');
        yield* play.expect(dialog).toBeAbsent();
        yield* play.expect(bar).toBeAbsent();
        yield* play.expect(Locator.text('Saved 2 changes to pr-41')).toExist();
        yield* play.expect(cell('src_10', 'Mine')).toExist();
        yield* play.expect(row('src_9')).toBeAbsent();
      }),
    ),
  );

  it.live('leaves the choice of what someone else has written to since', () =>
    withConsole(SOURCES, (play) =>
      Effect.gen(function* () {
        yield* saveAndLeave(play);
        yield* elsewhere('src_10', 'Mine', 'Theirs');
        yield* save(play, '2 changes');
        yield* play.expect(dialog).toHaveText(/A document changed since you read it/);
        const clash = HtmlLocator.role('region').pipe(inside(dialog));
        yield* play.expect(clash).toHaveCount(1);
        yield* play.expect(bar).toHaveText(/1 update/);
        yield* play.click(button('Keep theirs').pipe(inside(clash)));
        yield* play.click(confirmButton('Keep theirs'));
        yield* TestHost.settle;
        yield* play.expect(bar).toBeAbsent();
        yield* play.expect(cell('src_10', 'Theirs')).toExist();
        yield* play.expect(row('src_9')).toBeAbsent();
      }),
    ),
  );
});

describe('a save of what someone else did too', () => {
  it.live('writes the rest of it', () =>
    withConsole(SOURCES, (play) =>
      Effect.gen(function* () {
        yield* retitle(play, 'src_10', 'Go Blog', 'Same');
        yield* retitle(play, 'src_9', 'Rust Blog', 'Other');
        yield* elsewhere('src_10', 'Go Blog', 'Same');
        requested.length = 0;
        yield* save(play, '2 changes');
        expect(writes()).toBe(2);
        yield* play.expect(dialog).toBeAbsent();
        yield* play.expect(bar).toBeAbsent();
        for (const [id, now] of [
          ['src_10', 'Same'],
          ['src_9', 'Other'],
        ] as const)
          yield* play.expect(cell(id, now)).toExist();
      }),
    ),
  );
});
