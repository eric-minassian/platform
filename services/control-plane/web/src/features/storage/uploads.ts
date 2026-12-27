/**
 * Uploads to a stage's stores. One runs on its own, whatever page you're on: a store's page shows
 * its own as they go (`Tray`), and where nobody is looking a toast says how it ended.
 *
 * The browser sends each file to the bucket itself, on a link signed as its turn comes, so one that
 * waits behind a large file never finds its link run out. The API hears which arrived at the end: it
 * records them in Activity and has the edge drop what they replaced.
 *
 * Files are kept here from the moment they're picked. What a page holds of one is what it draws, and
 * the id to upload it by.
 */
import { CONSOLE_WRITER, STORAGE_UPLOAD_MAX } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import {
  Array as Arr,
  Context,
  Data,
  Deferred,
  Duration,
  Effect,
  Layer,
  Queue,
  Schedule,
  Schema,
  type Scope,
  Stream,
} from 'effect';
import { Command, Component, Mount, Query, Subscription } from 'effect/ui';
import { Toaster } from 'effect/ui/kit';
import { type ApiFailure, failureMessage } from '#domain/errors';
import { counted } from '#domain/format';
import { ConsoleClient, RetryAfter } from '../../api/ConsoleClient.ts';
import { kept } from '../../api/Kept.ts';
import { ListActivity } from '../../queries/changes.ts';
import { GetStorageUsage } from '../../queries/data.ts';
import { GetFile, ListFolder, ReadFileStart } from '../../queries/files.ts';

/** Files sent at once. */
const AT_ONCE = 3;

/** Whose files they are: a store on a stage. */
export const Place = Schema.Struct({ app: AppName, stage: StageName, store: Schema.String });
export type Place = typeof Place.Type;
export const placeKey = ({ app, stage, store }: Place): string => `${app}/${stage}/${store}`;

/** A file picked or dropped, as a page draws it. */
export const HeldFile = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  size: Schema.Finite,
  /** As the browser takes it from the name; `''` when it knows none. */
  type: Schema.String,
  /** An image's own address in this tab. */
  preview: Schema.optional(Schema.String),
});
export type HeldFile = typeof HeldFile.Type;

export const Sending = Schema.Struct({
  ...HeldFile.fields,
  key: Schema.String,
  replaces: Schema.Boolean,
  state: Schema.Literals(['waiting', 'sending', 'sent', 'failed', 'stopped']),
  /** Bytes sent so far. */
  sent: Schema.Finite,
  /** Why it failed. */
  problem: Schema.optional(Schema.String),
  /** It failed because a file has its name since: it takes saying that it replaces it. */
  taken: Schema.optional(Schema.Boolean),
});
export type Sending = typeof Sending.Type;

export const Upload = Schema.Struct({
  id: Schema.String,
  /** The folder they go to: `items/`, or `''`. */
  prefix: Schema.String,
  running: Schema.Boolean,
  files: Schema.Array(Sending),
  /** Why Activity doesn't have it. */
  unrecorded: Schema.optional(Schema.String),
});
export type Upload = typeof Upload.Type;

/** Sends a file to its link, saying how far it is; answers with the bucket's status. */
export interface Put {
  (request: {
    readonly url: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly file: File;
    readonly onSent: (bytes: number) => void;
  }): Effect.Effect<number, CutOff>;
}
export class CutOff extends Data.TaggedError('CutOff') {}

/** `fetch` can't say how much of a body it has sent, so this is the older way to send one. */
const putWithProgress: Put = ({ url, headers, file, onSent }) =>
  Effect.callback((resume) => {
    const request = new XMLHttpRequest();
    request.open('PUT', url);
    for (const [name, value] of Object.entries(headers)) request.setRequestHeader(name, value);
    request.upload.addEventListener('progress', (event) => onSent(event.loaded));
    request.addEventListener('load', () => resume(Effect.succeed(request.status)));
    request.addEventListener('error', () => resume(Effect.fail(new CutOff())));
    request.send(file);
    return Effect.sync(() => request.abort());
  });

export const PutFile = Context.Reference<Put>('console/PutFile', { defaultValue: () => putWithProgress });

class Failed extends Data.TaggedError('Failed')<{
  readonly problem: string;
  readonly taken?: boolean;
  /** Worth another go by itself. */
  readonly passing?: boolean;
}> {}

const TAKEN = 'Another file has this name now';

const refused = (failure: ApiFailure): Failed =>
  new Failed({
    problem: failure.code === 'exists' ? TAKEN : failureMessage(failure),
    taken: failure.code === 'exists',
    passing: failure.kind === 'unreachable' || (failure.status ?? 0) >= 500,
  });

/** What the bucket's answer to a PUT means, when it isn't that it has the file. */
const statusProblem = (status: number): Failed | undefined =>
  status < 300
    ? undefined
    : status === 412
      ? new Failed({ problem: TAKEN, taken: true })
      : new Failed({ problem: `Storage refused it (${status})`, passing: true });

export const whereTo = (store: string, prefix: string): string => `${store}/${prefix}`;

export interface ToSend extends HeldFile {
  readonly key: string;
  readonly replaces: boolean;
}

export class Uploader extends Context.Service<
  Uploader,
  {
    /** A store's uploads, now and as they go: those running, and those that ended and nobody has closed. */
    readonly at: (place: Place) => Stream.Stream<ReadonlyArray<Upload>>;
    /** Keeps files until they're let go of or uploaded. */
    readonly hold: (files: ReadonlyArray<File>) => Effect.Effect<ReadonlyArray<HeldFile>>;
    readonly letGo: (ids: ReadonlyArray<string>) => Effect.Effect<void>;
    /** Sends files to a folder, and says which upload that is. */
    readonly start: (place: Place, prefix: string, files: ReadonlyArray<ToSend>) => Effect.Effect<string>;
    /** Sends what failed again; `replace`, the one whose name was taken, as a replacement. */
    readonly again: (place: Place, upload: string, replace?: string) => Effect.Effect<void>;
    /** Stops what hasn't been sent. */
    readonly stop: (upload: string) => Effect.Effect<void>;
    readonly close: (place: Place, upload: string) => Effect.Effect<void>;
    /** While its scope is open, a page shows this store's uploads. */
    readonly shown: (place: string) => Effect.Effect<void, never, Scope.Scope>;
  }
>()('console/Uploader') {
  static readonly layer = Layer.effect(
    Uploader,
    Effect.gen(function* () {
      const { api, call } = yield* ConsoleClient;
      const cache = yield* Query.Cache;
      const toaster = yield* Toaster;
      const put = yield* PutFile;
      const backoff = Schedule.exponential(Duration.times(yield* RetryAfter, 2));
      const scope = yield* Effect.scope;

      const files = new Map<string, File>();
      /** Files sent to the bucket that heard nothing certain back: it may have them. */
      const unanswered = new Set<string>();
      const previews = new Map<string, string>();
      const stops = new Map<string, Deferred.Deferred<void>>();
      const showing = new Map<string, number>();
      let ids = 0;

      const letGo = (gone: ReadonlyArray<string>) =>
        Effect.sync(() => {
          for (const id of gone) {
            files.delete(id);
            unanswered.delete(id);
            const preview = previews.get(id);
            if (preview !== undefined) URL.revokeObjectURL(preview);
            previews.delete(id);
          }
        });

      /** Each store's uploads, by `placeKey`, and who's shown them. */
      const uploads = new Map<string, ReadonlyArray<Upload>>();
      const watching = new Set<(changed: string) => void>();
      const uploadsAt = (place: Place) => uploads.get(placeKey(place)) ?? [];
      const setUploads = (place: Place, all: ReadonlyArray<Upload>) => {
        uploads.set(placeKey(place), all);
        for (const tell of watching) tell(placeKey(place));
      };
      const change = (place: Place, id: string, f: (upload: Upload) => Upload) =>
        setUploads(
          place,
          uploadsAt(place).map((u) => (u.id === id ? f(u) : u)),
        );
      const changeFile = (place: Place, id: string, file: string, to: Partial<Sending>) =>
        change(place, id, (u) => ({
          ...u,
          files: u.files.map((f) => (f.id === file ? { ...f, ...to } : f)),
        }));

      /** Leaving the console stops what's running: the browser asks first. */
      const warn = (event: Event) => event.preventDefault();
      const guard = () => {
        if (stops.size === 1) globalThis.addEventListener?.('beforeunload', warn);
        if (stops.size === 0) globalThis.removeEventListener?.('beforeunload', warn);
      };
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          stops.clear();
          guard();
        }),
      );

      const send = (place: Place, id: string, { id: file, key, size, type, replaces }: Sending) => {
        const attempt = Effect.gen(function* () {
          const body = files.get(file);
          if (body === undefined) return yield* new Failed({ problem: 'The file isn’t here any more' });
          const { app, stage, store } = place;
          const { uploads: links } = yield* call(
            api.manage.storageUpload({
              params: { app },
              query: { stage },
              payload: {
                store,
                files: [{ key, size, ...(type === '' ? {} : { type }) }],
                ...(replaces ? { replace: true } : {}),
              },
            }),
          ).pipe(Effect.mapError(refused));
          const [link] = links;
          if (link === undefined) return yield* new Failed({ problem: 'It got no link to be sent to' });
          const before = unanswered.has(file);
          unanswered.add(file);
          const status = yield* put({
            url: link.url,
            headers: link.headers,
            file: body,
            onSent: (bytes) => changeFile(place, id, file, { sent: Math.min(size, bytes) }),
          }).pipe(Effect.mapError(() => new Failed({ problem: 'The upload was cut off', passing: true })));
          if (!before && status < 500) unanswered.delete(file);
          const problem = statusProblem(status);
          return yield* problem ?? Effect.void;
        }).pipe(
          // Its name is taken: by the file itself, when an earlier try arrived and its answer was lost.
          Effect.catchIf(
            (failure) => failure.taken === true && unanswered.has(file),
            (failure) =>
              call(
                api.manage.storageObject({
                  params: { app: place.app },
                  query: { stage: place.stage, store: place.store, key },
                }),
              ).pipe(
                Effect.mapError(refused),
                Effect.flatMap((there) =>
                  there.writtenBy === CONSOLE_WRITER && there.size === size
                    ? Effect.void
                    : Effect.fail(failure),
                ),
              ),
          ),
        );
        return Effect.suspend(() => {
          changeFile(place, id, file, { state: 'sending', sent: 0 });
          return attempt;
        }).pipe(
          Effect.retry({
            times: 2,
            while: (failure) => failure.passing === true,
            schedule: backoff,
          }),
          Effect.match({
            onSuccess: () => changeFile(place, id, file, { state: 'sent', sent: size }),
            onFailure: ({ problem, taken = false }) =>
              changeFile(place, id, file, { state: 'failed', sent: 0, problem, taken }),
          }),
        );
      };

      /** Tells the API which arrived, and reads again what now lists them. */
      const record = Effect.fnUntraced(function* (place: Place, id: string, sent: ReadonlyArray<Sending>) {
        const { app, stage, store } = place;
        // Each on its own: one that fails is told again without those Activity has already.
        yield* Effect.forEach(
          Arr.chunksOf(sent, STORAGE_UPLOAD_MAX),
          (some) =>
            call(
              api.manage.storageUploaded({
                params: { app },
                query: { stage },
                payload: {
                  store,
                  keys: some.map((f) => f.key),
                  replaced: some.filter((f) => f.replaces).map((f) => f.key),
                },
              }),
            ).pipe(
              Effect.retry({ times: 2, schedule: backoff }),
              Effect.catch((failure) =>
                Effect.sync(() => change(place, id, (u) => ({ ...u, unrecorded: failureMessage(failure) }))),
              ),
            ),
          { discard: true },
        );
        yield* Effect.all(
          [
            ListFolder.invalidate(),
            GetStorageUsage.invalidate(),
            GetFile.invalidate(),
            ReadFileStart.invalidate(),
            ListActivity.invalidate(),
          ],
          { discard: true },
        ).pipe(Effect.provideService(Query.Cache, cache));
      });

      const run = Effect.fnUntraced(function* (place: Place, id: string) {
        const stopped = yield* Deferred.make<void>();
        stops.set(id, stopped);
        guard();
        const waiting = (uploadsAt(place).find((u) => u.id === id)?.files ?? []).filter(
          (f) => f.state === 'waiting',
        );
        yield* Effect.forEach(waiting, (file) => send(place, id, file), {
          concurrency: AT_ONCE,
          discard: true,
        }).pipe(Effect.raceFirst(Deferred.await(stopped)));
        change(place, id, (u) => ({
          ...u,
          files: u.files.map((f) =>
            f.state === 'waiting' || f.state === 'sending' ? { ...f, state: 'stopped', sent: 0 } : f,
          ),
        }));
        const tried = new Set(waiting.map((f) => f.id));
        const all = uploadsAt(place).find((u) => u.id === id)?.files ?? [];
        const sent = all.filter((f) => f.state === 'sent' && tried.has(f.id));
        if (sent.length > 0) yield* record(place, id, sent);
        yield* letGo(sent.map((f) => f.id).filter((file) => !previews.has(file)));
        change(place, id, (u) => ({ ...u, running: false }));
        stops.delete(id);
        guard();
        if ((showing.get(placeKey(place)) ?? 0) > 0) return;
        const failed = all.filter((f) => f.state === 'failed').length;
        const to = `${whereTo(place.store, uploadsAt(place).find((u) => u.id === id)?.prefix ?? '')} on ${place.stage}`;
        yield* toaster.add(
          failed > 0
            ? {
                id: `upload:${id}`,
                title: `${failed} of ${counted(waiting.length, 'file')} didn’t upload to ${to}`,
                type: 'error',
              }
            : {
                id: `upload:${id}`,
                title: `Uploaded ${counted(sent.length, 'file')} to ${to}`,
                type: 'success',
              },
        );
      });
      const running = (place: Place, id: string) => run(place, id).pipe(Effect.forkIn(scope), Effect.asVoid);

      return Uploader.of({
        at: (place) =>
          Stream.callback<ReadonlyArray<Upload>>((queue) =>
            Effect.acquireRelease(
              Effect.sync(() => {
                const tell = () => Queue.offerUnsafe(queue, uploadsAt(place));
                const heard = (changed: string) => {
                  if (changed === placeKey(place)) tell();
                };
                watching.add(heard);
                tell();
                return heard;
              }),
              (heard) => Effect.sync(() => watching.delete(heard)),
            ),
          ),
        hold: (picked) =>
          Effect.sync(() =>
            picked.map((file): HeldFile => {
              const id = `file-${(ids += 1)}`;
              files.set(id, file);
              const preview = file.type.startsWith('image/') ? URL.createObjectURL?.(file) : undefined;
              if (preview !== undefined) previews.set(id, preview);
              const { name, size, type } = file;
              return { id, name, size, type, ...(preview === undefined ? {} : { preview }) };
            }),
          ),
        letGo,
        start: (place, prefix, sending) =>
          Effect.suspend(() => {
            const id = `upload-${(ids += 1)}`;
            // One that ended well has said so: the new one takes its place.
            const over = (u: Upload) => !u.running && u.files.every((f) => f.state === 'sent');
            const before = uploadsAt(place);
            setUploads(place, [
              ...before.filter((u) => !over(u)),
              {
                id,
                prefix,
                running: true,
                files: sending.map((f): Sending => ({ ...f, state: 'waiting', sent: 0 })),
              },
            ]);
            return letGo(before.filter(over).flatMap((u) => u.files.map((f) => f.id))).pipe(
              Effect.andThen(running(place, id)),
              Effect.as(id),
            );
          }),
        again: (place, id, replace) =>
          Effect.suspend(() => {
            if (stops.has(id)) return Effect.void;
            change(place, id, ({ unrecorded: _, ...u }) => ({
              ...u,
              running: true,
              files: u.files.map((f): Sending => {
                if (f.state !== 'failed' && f.state !== 'stopped') return f;
                if (replace === undefined ? f.taken === true : f.id !== replace) return f;
                const { problem: _problem, taken: _taken, ...rest } = f;
                return { ...rest, state: 'waiting', sent: 0, replaces: f.replaces || replace === f.id };
              }),
            }));
            return running(place, id);
          }),
        stop: (id) =>
          Effect.suspend(() => {
            const stopped = stops.get(id);
            return stopped === undefined ? Effect.void : Effect.asVoid(Deferred.succeed(stopped, undefined));
          }),
        close: (place, id) =>
          Effect.suspend(() => {
            const closed = uploadsAt(place).find((u) => u.id === id && !u.running);
            if (closed === undefined) return Effect.void;
            setUploads(
              place,
              uploadsAt(place).filter((u) => u.id !== id),
            );
            return letGo(closed.files.map((f) => f.id));
          }),
        shown: (place) =>
          Effect.acquireRelease(
            Effect.sync(() => showing.set(place, (showing.get(place) ?? 0) + 1)),
            () => Effect.sync(() => showing.set(place, (showing.get(place) ?? 1) - 1)),
          ).pipe(Effect.asVoid),
      });
    }),
  );
}

/** Holds files the viewer chose: what's written of them in a Model is their facts. */
export class HoldFiles extends Command.Service<HoldFiles>()('console/storage/HoldFiles', {
  args: { files: Schema.Array(Schema.instanceOf(File)) },
  success: Schema.Array(HeldFile),
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Uploader,
      (uploader) =>
        ({ files }) =>
          uploader.hold(files),
    ),
  );
}
export class LetFilesGo extends Command.Service<LetFilesGo>()('console/storage/LetFilesGo', {
  args: { ids: Schema.Array(Schema.String) },
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Uploader,
      (uploader) =>
        ({ ids }) =>
          uploader.letGo(ids),
    ),
  );
}
export class StartUpload extends Command.Service<StartUpload>()('console/storage/StartUpload', {
  args: {
    place: Place,
    prefix: Schema.String,
    files: Schema.Array(Schema.Struct({ ...HeldFile.fields, key: Schema.String, replaces: Schema.Boolean })),
  },
  success: Schema.String,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Uploader,
      (uploader) =>
        ({ place, prefix, files }) =>
          uploader.start(place, prefix, files),
    ),
  );
}
export class UploadAgain extends Command.Service<UploadAgain>()('console/storage/UploadAgain', {
  args: { place: Place, upload: Schema.String, replace: Schema.optional(Schema.String) },
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Uploader,
      (uploader) =>
        ({ place, upload, replace }) =>
          uploader.again(place, upload, replace),
    ),
  );
}
export class StopUpload extends Command.Service<StopUpload>()('console/storage/StopUpload', {
  args: { upload: Schema.String },
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Uploader,
      (uploader) =>
        ({ upload }) =>
          uploader.stop(upload),
    ),
  );
}
export class CloseUpload extends Command.Service<CloseUpload>()('console/storage/CloseUpload', {
  args: { place: Place, upload: Schema.String },
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Uploader,
      (uploader) =>
        ({ place, upload }) =>
          uploader.close(place, upload),
    ),
  );
}

export const UploadsLive = Layer.mergeAll(
  HoldFiles.layer,
  LetFilesGo.layer,
  StartUpload.layer,
  UploadAgain.layer,
  StopUpload.layer,
  CloseUpload.layer,
).pipe(Layer.provideMerge(kept(Uploader.layer)));

/** A store's uploads, now and as they go. */
export const onUploads = <M>(place: Place, message: (uploads: ReadonlyArray<Upload>) => M) =>
  Subscription.make('uploads', placeKey(place), () =>
    Stream.unwrap(Effect.map(Uploader, (uploader) => uploader.at(place))).pipe(Stream.map(message)),
  );

/** On the part of a page that shows a store's uploads: they need no toast to say they ended. */
export const ShowsUploads = Mount.make(
  'ShowsUploads',
  { args: { place: Schema.String } },
  (_element: Element, { place }) =>
    Uploader.use((uploader) => uploader.shown(place)).pipe(
      Effect.andThen(Effect.never),
      Effect.scoped,
      Effect.as(Component.noop),
    ),
);
