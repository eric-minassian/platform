import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';
import { HtmlLocator, TestFiles } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import {
  confirmButton,
  cutOffUploads,
  eventually,
  failOnce,
  requested,
  withConsole,
} from '../../testing/console.ts';
import { PutFile } from './uploads.ts';

const button = (name: string | RegExp) => HtmlLocator.role('button', { name });
const tray = HtmlLocator.role('region', { name: 'Upload to covers/defaults/' });
const TAKEN = Locator.text('Another file has this name now').pipe(Locator.inside(tray));
const FOLDER = '/apps/atlas/storage/covers?prefix=defaults/&stage=pr-41';
const png = (name: string, bytes = 2_048) => new File([new Uint8Array(bytes)], name, { type: 'image/png' });
const recorded = () => requested.filter((url) => url.includes('/storage/uploaded')).length;

type Play = Parameters<Parameters<typeof withConsole>[1]>[0];

const upload = (play: Play, files: ReadonlyArray<File>) =>
  Effect.gen(function* () {
    yield* play.click(button('Upload'));
    yield* TestHost.settle;
    yield* TestFiles.choose([...files]);
    yield* TestHost.settle;
    yield* play.click(confirmButton(/^Upload \d+ files?$/));
  });
/** What the tray says of an upload that's over. */
const says = (play: Play, words: string) =>
  eventually(play.expect(Locator.text(words).pipe(Locator.inside(tray))).toExist());

/** Someone else's file, at this name. */
const elsewhere = (file: File) =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const files = [{ key: `defaults/${file.name}`, size: file.size, type: file.type }];
    const answer = yield* http.execute(
      HttpClientRequest.post('/v1/apps/atlas/storage/upload', { urlParams: { stage: 'pr-41' } }).pipe(
        HttpClientRequest.bodyJsonUnsafe({ store: 'covers', files }),
      ),
    );
    const { uploads } = (yield* answer.json) as {
      uploads: ReadonlyArray<{ url: string; headers: Record<string, string> }>;
    };
    yield* (yield* PutFile)({ ...uploads[0]!, file, onSent: () => {} });
  });

describe('an upload that’s cut off', () => {
  it.live('once the bucket has the file is uploaded: it’s listed, and Activity has it', () =>
    withConsole(FOLDER, (play) =>
      Effect.gen(function* () {
        cutOffUploads(1, { arrives: true });
        yield* upload(play, [png('late.png')]);
        yield* says(play, '1 file · 2.0 KB');
        yield* play.expect(TAKEN).toBeAbsent();
        yield* play.expect(HtmlLocator.role('link', { name: 'late.png' })).toExist();
        expect(recorded()).toBe(1);
      }),
    ),
  );

  it.live('and whose name someone else took before another go doesn’t pass theirs for it', () =>
    withConsole(FOLDER, (play) =>
      Effect.gen(function* () {
        cutOffUploads(3, { arrives: false });
        yield* upload(play, [png('late.png')]);
        yield* says(play, '1 file not uploaded');
        yield* play.expect(TAKEN).toBeAbsent();
        yield* elsewhere(png('late.png', 1_024));
        yield* play.click(button('Try again').pipe(Locator.inside(tray)));
        yield* eventually(play.expect(TAKEN).toExist());
        expect(recorded()).toBe(0);
      }),
    ),
  );
});

describe('Activity', () => {
  it.live('has each file of a large upload once, when part of it had to be told again', () =>
    withConsole(FOLDER, (play) =>
      Effect.gen(function* () {
        failOnce(/\/storage\/uploaded/, 2);
        yield* upload(
          play,
          Array.from({ length: 60 }, (_, i) => png(`many-${i}.png`)),
        );
        yield* says(play, '60 files · 120 KB');
        // Fifty, the other ten, and those again.
        expect(recorded()).toBe(3);
        const http = yield* HttpClient.HttpClient;
        const answer = yield* http.get('/v1/apps/atlas/activity', { urlParams: { stage: 'pr-41' } });
        const { events } = (yield* answer.json) as {
          events: ReadonlyArray<{ kind: string; count?: number }>;
        };
        // Newest first, before what the demo's own people did.
        expect(events.slice(0, 3).map((e) => (e.kind === 'storage.put' ? e.count : undefined))).toEqual([
          10,
          50,
          undefined,
        ]);
      }),
    ),
  );
});
