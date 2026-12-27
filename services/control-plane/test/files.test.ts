import { S3ServiceException } from '@aws-sdk/client-s3';
import { assert, describe, it } from '@effect/vitest';
import { STORAGE_COUNT_MAX } from '@ericminassian/platform-core';
import { Effect, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import {
  AppFiles,
  attachment,
  commonFolder,
  fileKeyError,
  IMAGE_LINK_MAX_BYTES,
  invalidationPaths,
  type ListOptions,
  pageOfFolder,
  type StoreRef,
} from '../src/files.ts';
import { awsLayer, refusal, runtime, settingsLayer } from './support.ts';

interface Command {
  readonly constructor: { readonly name: string };
  readonly input: Input;
}
/** What the commands used here are given, of what each takes. */
interface Input {
  readonly Key: string;
  readonly Prefix: string;
  readonly Delimiter?: string;
  readonly MaxKeys: number;
  readonly ContinuationToken?: string;
  readonly Delete: { readonly Objects: ReadonlyArray<{ readonly Key: string }> };
  readonly DistributionId: string;
  readonly InvalidationBatch: {
    readonly Paths: { readonly Quantity: number; readonly Items: string[] };
  };
}
interface Stored {
  readonly size: number;
  readonly type?: string;
  readonly cacheControl?: string;
  readonly metadata?: Record<string, string>;
  readonly at?: Date;
}

const at = new Date('2026-12-01T00:00:00.000Z');
const missing = () =>
  new S3ServiceException({ name: 'NotFound', $fault: 'client', $metadata: {}, message: 'NotFound' });

/** S3 holding `objects` by their whole key, 1,000 at a time as it lists them, and the edge beside it. */
const setup = (objects: Record<string, Stored>, options: { readonly edgeFails?: boolean } = {}) => {
  const bucket = new Map(Object.entries(objects));
  const lists: Input[] = [];
  const invalidated: string[][] = [];
  const s3 = {
    send: async (command: Command) => {
      const { input } = command;
      switch (command.constructor.name) {
        case 'ListObjectsV2Command': {
          lists.push(input);
          const prefix = input.Prefix;
          const keys = [...bucket.keys()].filter((k) => k.startsWith(prefix)).toSorted();
          const folderOf = (k: string) =>
            input.Delimiter && k.slice(prefix.length).includes('/')
              ? prefix + k.slice(prefix.length, k.indexOf('/', prefix.length) + 1)
              : undefined;
          const start = Number(input.ContinuationToken ?? 0);
          const page = keys.slice(start, start + input.MaxKeys);
          return {
            Contents: page
              .filter((k) => !folderOf(k))
              .map((Key) => ({ Key, Size: bucket.get(Key)!.size, LastModified: bucket.get(Key)!.at ?? at })),
            CommonPrefixes: [...new Set(page.flatMap((k) => folderOf(k) ?? []))].map((Prefix) => ({
              Prefix,
            })),
            ...(start + page.length < keys.length
              ? { NextContinuationToken: String(start + page.length) }
              : {}),
          };
        }
        case 'HeadObjectCommand': {
          const found = bucket.get(input.Key);
          if (!found) throw missing();
          return {
            ContentLength: found.size,
            ContentType: found.type,
            CacheControl: found.cacheControl,
            Metadata: found.metadata,
            LastModified: found.at ?? at,
          };
        }
        case 'DeleteObjectsCommand':
          for (const { Key } of input.Delete.Objects) bucket.delete(Key);
          return {};
        default:
          throw new Error(`the test's S3 doesn't answer ${command.constructor.name}`);
      }
    },
  };
  const cloudfront = {
    send: async ({ input }: Command) => {
      if (options.edgeFails) throw new Error('TooManyInvalidationsInProgress');
      assert.strictEqual(input.DistributionId, 'E123');
      assert.strictEqual(input.InvalidationBatch.Paths.Quantity, input.InvalidationBatch.Paths.Items.length);
      invalidated.push(input.InvalidationBatch.Paths.Items);
    },
  };
  const layer = AppFiles.layer.pipe(
    Layer.provide([
      awsLayer({ s3: () => s3, cloudfront: () => cloudfront }),
      settingsLayer({
        runtime: Effect.succeed({
          ...runtime,
          distributionArn: 'arn:aws:cloudfront::000000000000:distribution/E123',
        }),
      }),
    ]),
  );
  return {
    bucket,
    lists,
    invalidated,
    use: <A, E>(f: (files: AppFiles['Service']) => Effect.Effect<A, E>) =>
      Effect.provide(AppFiles.use(f), layer),
  };
};

const covers: StoreRef = { app: 'shop', stage: 'prod', store: 'covers', public: true };
const exports: StoreRef = { app: 'shop', stage: 'prod', store: 'exports', public: false };
/** Where a store's files are in the bucket. */
const COVERS = '_public/shop/prod/covers/';
const EXPORTS = 'shop/prod/exports/';

describe('listing', () => {
  it.effect('lists a public store under the public prefix, its folders apart when asked', () =>
    Effect.gen(function* () {
      const { use, lists } = setup({
        [`${COVERS}index.json`]: { size: 1 },
        [`${COVERS}items/a.webp`]: { size: 2 },
        [`${COVERS}items/b.webp`]: { size: 3 },
        [`${COVERS}items/old/c.webp`]: { size: 4 },
        [`${EXPORTS}all.csv`]: { size: 5 },
      });
      const lastModified = at.toISOString();
      assert.deepStrictEqual(yield* use((f) => f.list(covers, { folders: true })), {
        objects: [{ key: 'index.json', size: 1, lastModified }],
        folders: ['items/'],
      });
      assert.deepStrictEqual(yield* use((f) => f.list(covers, { folders: true, prefix: 'items/' })), {
        objects: [
          { key: 'items/a.webp', size: 2, lastModified },
          { key: 'items/b.webp', size: 3, lastModified },
        ],
        folders: ['items/old/'],
      });
      // Without folders, every file under the prefix, as consoles before them ask.
      const flat = yield* use((f) => f.list(covers, { prefix: 'items/' }));
      assert.deepStrictEqual(
        flat.objects.map((o) => o.key),
        ['items/a.webp', 'items/b.webp', 'items/old/c.webp'],
      );
      assert.notProperty(flat, 'folders');
      yield* use((f) => f.list(exports, {}));
      assert.strictEqual(lists.at(-1)?.Prefix, EXPORTS);
    }),
  );

  it('pages through a folder read whole, in the order asked, whatever is written meanwhile', () => {
    const day = (n: number) => `2026-12-0${n}T00:00:00.000Z`;
    const objects = [
      { key: 'i/a.webp', size: 5, lastModified: day(1) },
      { key: 'i/b.webp', size: 9, lastModified: day(3) },
      { key: 'i/c.webp', size: 5, lastModified: day(2) },
    ];
    const level = { objects, folders: ['i/z/', 'i/old/'], exact: true };
    const pages = (options: ListOptions, size: number, then = level) => {
      const read: string[][] = [];
      let cursor: string | undefined;
      do {
        const page = pageOfFolder(
          cursor === undefined ? level : then,
          { prefix: 'i/', ...options, cursor },
          size,
        )!;
        read.push([...(page.folders ?? []), ...page.objects.map((o) => o.key)]);
        ({ cursor } = page);
      } while (cursor !== undefined && read.length < 9);
      return read;
    };
    const [old, z, a, b, c] = ['i/old/', 'i/z/', 'i/a.webp', 'i/b.webp', 'i/c.webp'];
    assert.deepStrictEqual(pages({ sort: 'largest' }, 2), [[old, z], [b, a], [c]]);
    assert.deepStrictEqual(pages({ sort: 'newest' }, 3), [
      [old, z, b],
      [c, a],
    ]);
    assert.deepStrictEqual(pages({ sort: 'newest' }, 5), [[old, z, b, c, a]]);
    assert.deepStrictEqual(pages({ find: 'B.WEB' }, 2), [[b]]);
    // The folder's own name isn't its files'.
    assert.deepStrictEqual(pages({ find: 'i' }, 2), [[]]);
    const written = [...objects, { key: 'i/new.webp', size: 1, lastModified: day(4) }];
    assert.deepStrictEqual(pages({ sort: 'newest' }, 3, { ...level, objects: written }), [
      [old, z, b],
      [c, a],
    ]);
    assert.deepStrictEqual(pageOfFolder(level, { prefix: 'i/', find: '.webp' }, 1)?.found, {
      files: 3,
      exact: true,
    });
    for (const cursor of ['', 'nope', Buffer.from('["file"]').toString('base64url')])
      assert.isUndefined(pageOfFolder(level, { prefix: 'i/', cursor }), cursor);
  });

  it.effect('reads a folder whole to sort or search it, and links the images it can draw', () =>
    Effect.gen(function* () {
      const { use, lists } = setup({
        ...Object.fromEntries(
          Array.from({ length: 1_200 }, (_, i) => [
            `${EXPORTS}day/${String(i).padStart(4, '0')}.csv`,
            { size: i },
          ]),
        ),
        [`${EXPORTS}day/deep/x.csv`]: { size: 1 },
      });
      const { objects, found, cursor } = yield* use((f) =>
        f.list(exports, { folders: true, prefix: 'day/', sort: 'largest' }),
      );
      assert.deepStrictEqual(
        [objects[0]?.key, objects.length, found],
        ['day/1199.csv', 199, { files: 1_200, exact: true }],
      );
      assert.isString(cursor);
      assert.lengthOf(lists, 2);
      assert.deepStrictEqual(
        yield* refusal(use((f) => f.list(exports, { folders: true, sort: 'newest', cursor: 'nope' }))),
        ['BadRequest', 'bad_request'],
      );

      const mixed = setup({
        [`${EXPORTS}a.webp`]: { size: 10 },
        [`${EXPORTS}big.webp`]: { size: IMAGE_LINK_MAX_BYTES + 1 },
        [`${EXPORTS}notes.txt`]: {
          size: 10,
          type: 'text/plain',
          metadata: { 'plat-by': 'job%3Afetch' },
        },
      });
      yield* TestClock.setTime(Date.parse('2026-12-10T12:00:00.000Z'));
      const linked = yield* mixed.use((f) => f.list(exports, { folders: true, links: true }));
      assert.deepStrictEqual(
        linked.objects.map(({ key, url }) => [key, url && new URL(url).pathname]),
        [
          ['a.webp', `/${EXPORTS}a.webp`],
          ['big.webp', undefined],
          ['notes.txt', undefined],
        ],
      );
      const written = yield* mixed.use((f) => f.list(exports, { folders: true, details: true }));
      assert.deepStrictEqual(
        written.objects.map((o) => [o.type, o.writtenBy]),
        [
          [undefined, undefined],
          [undefined, undefined],
          ['text/plain', 'job:fetch'],
        ],
      );
      // The same link a minute later: the browser has what it's for.
      yield* TestClock.adjust('1 minute');
      const again = yield* mixed.use((f) => f.list(exports, { folders: true, links: true }));
      assert.strictEqual(again.objects[0]?.url, linked.objects[0]?.url);
      // Another once the image is replaced: what the browser has isn't it any more.
      mixed.bucket.set(`${EXPORTS}a.webp`, { size: 12, at: new Date('2026-12-10T12:00:30.000Z') });
      const replaced = yield* mixed.use((f) => f.list(exports, { folders: true, links: true }));
      assert.notStrictEqual(replaced.objects[0]?.url, linked.objects[0]?.url);
      yield* TestClock.adjust('5 minutes');
      const later = yield* mixed.use((f) => f.list(exports, { folders: true, links: true }));
      assert.notStrictEqual(later.objects[0]?.url, linked.objects[0]?.url);
    }),
  );

  it.effect('counts a store by folder, and stops at its bound', () =>
    Effect.gen(function* () {
      const { use } = setup({
        [`${COVERS}index.json`]: { size: 1 },
        [`${COVERS}items/a.webp`]: { size: 20 },
        [`${COVERS}items/old/c.webp`]: {
          size: 30,
          at: new Date('2026-12-02T00:00:00.000Z'),
          metadata: { 'plat-by': 'job%3Afetch' },
        },
        [`${COVERS}avatars/x.webp`]: { size: 4 },
      });
      assert.deepStrictEqual(yield* use((f) => f.usage(covers)), {
        total: { prefix: '', files: 4, bytes: 55, exact: true },
        lastWrite: { key: 'items/old/c.webp', at: '2026-12-02T00:00:00.000Z', by: 'job:fetch' },
        folders: [
          { prefix: 'items/', files: 2, bytes: 50, exact: true },
          { prefix: 'avatars/', files: 1, bytes: 4, exact: true },
          { prefix: '', files: 1, bytes: 1, exact: true },
        ],
      });
      assert.deepStrictEqual((yield* use((f) => f.usage(covers, 'items/'))).folders, [
        { prefix: 'items/old/', files: 1, bytes: 30, exact: true },
        { prefix: '', files: 1, bytes: 20, exact: true },
      ]);

      const many = setup(
        Object.fromEntries(
          Array.from({ length: STORAGE_COUNT_MAX + 1_500 }, (_, i) => [
            `${EXPORTS}${String(i).padStart(6, '0')}`,
            { size: 1 },
          ]),
        ),
      );
      const { total, lastWrite } = yield* many.use((f) => f.usage(exports));
      // The newest of those it read may not be the newest.
      assert.isUndefined(lastWrite);
      assert.deepStrictEqual(total, {
        prefix: '',
        files: STORAGE_COUNT_MAX,
        bytes: STORAGE_COUNT_MAX,
        exact: false,
      });
      assert.lengthOf(many.lists, STORAGE_COUNT_MAX / 1_000);
    }),
  );
});

describe('one file', () => {
  it.effect('says its type, caching and writer, with a URL that opens it', () =>
    Effect.gen(function* () {
      const { use } = setup({
        [`${COVERS}items/a b.webp`]: {
          size: 2,
          type: 'image/webp',
          cacheControl: 'public, max-age=60',
          metadata: { 'plat-by': 'job%3Afetch', 'plat-rev': 'r1' },
        },
      });
      const { url, ...object } = yield* use((f) => f.object(covers, 'items/a b.webp'));
      assert.deepInclude(object, {
        key: 'items/a b.webp',
        size: 2,
        type: 'image/webp',
        cacheControl: 'public, max-age=60',
        writtenBy: 'job:fetch',
        rev: 'r1',
      });
      assert.strictEqual(new URL(url).pathname, `/${COVERS}items/a%20b.webp`);
      const saved = new URL(yield* use((f) => f.downloadUrl(covers, 'items/a b.webp', true)));
      assert.strictEqual(
        saved.searchParams.get('response-content-disposition'),
        `attachment; filename="a b.webp"; filename*=UTF-8''a%20b.webp`,
      );
      assert.strictEqual(
        attachment(`x/ü"'.txt`),
        `attachment; filename="__'.txt"; filename*=UTF-8''%C3%BC%22%27.txt`,
      );
      assert.deepStrictEqual(yield* refusal(use((f) => f.object(covers, 'items/none.webp'))), [
        'NotFound',
        'not_found',
      ]);
    }),
  );
});

describe('uploads', () => {
  const file = { key: 'items/a.webp', size: 12, type: 'image/webp', cacheControl: 'public, max-age=60' };

  it.effect('signs the key, size, type and writer, and that nothing is there yet', () =>
    Effect.gen(function* () {
      const { use } = setup({});
      const { uploads } = yield* use((f) => f.upload(covers, { files: [file] }));
      const [upload] = uploads;
      const url = new URL(upload!.url);
      assert.strictEqual(url.pathname, `/${COVERS}items/a.webp`);
      const signed = url.searchParams.get('X-Amz-SignedHeaders')!.split(';');
      // The browser sets the length itself; the rest it's told to send.
      assert.include(signed, 'content-length');
      for (const header of Object.keys(upload!.headers)) assert.include(signed, header);
      assert.deepInclude(upload!.headers, {
        'content-type': 'image/webp',
        'cache-control': 'public, max-age=60',
        'if-none-match': '*',
      });
      // Who, the activity says: anyone who may read the file is answered with its metadata.
      assert.strictEqual(upload!.headers['x-amz-meta-plat-by'], 'console');
    }),
  );

  it.effect('refuses to replace a file nobody said to replace', () =>
    Effect.gen(function* () {
      const { use } = setup({ [`${COVERS}items/a.webp`]: { size: 2 } });
      const files = [file, { key: 'items/b.webp', size: 1 }];
      const error = yield* Effect.flip(use((f) => f.upload(covers, { files })));
      assert.deepStrictEqual(
        [error._tag, error.message],
        ['Conflict', 'covers already has items/a.webp: replace it, or pick other names'],
      );
      // With what is there, for whoever asks whether to replace it.
      assert.deepStrictEqual(error._tag === 'Conflict' ? error.current : undefined, [
        { key: 'items/a.webp', size: 2, lastModified: at.toISOString() },
      ]);
      const { uploads } = yield* use((f) => f.upload(covers, { files, replace: true }));
      assert.lengthOf(uploads, 2);
      for (const { headers } of uploads) assert.notProperty(headers, 'if-none-match');
      // Its type is its name's when nothing else says.
      assert.strictEqual(uploads[1]?.headers['content-type'], 'image/webp');
    }),
  );

  it.effect('refuses keys that apps and the edge couldn’t read, and the same one twice', () =>
    Effect.gen(function* () {
      for (const key of ['/a', 'a/', '../a', 'a/./b'])
        assert.isString(fileKeyError(key), `${key} should be refused`);
      for (const key of ['a', 'a b/ü.txt', '.well-known/x']) assert.isUndefined(fileKeyError(key));
      const { use } = setup({});
      const refused = (files: ReadonlyArray<{ key: string; size: number }>) =>
        refusal(use((f) => f.upload(covers, { files })));
      assert.deepStrictEqual(yield* refused([{ key: '../a', size: 1 }]), ['BadRequest', 'bad_request']);
      assert.deepStrictEqual(
        yield* refused([
          { key: 'a', size: 1 },
          { key: 'a', size: 2 },
        ]),
        ['BadRequest', 'bad_request'],
      );
      assert.deepStrictEqual(yield* refused([{ key: 'a', size: 6 * 1024 ** 3 }]), [
        'BadRequest',
        'bad_request',
      ]);
    }),
  );
});

describe('the edge’s copies', () => {
  it('are dropped by the path asked for and the one it’s rewritten to', () => {
    assert.deepStrictEqual(invalidationPaths(covers, ['items/a b.webp', 'x.png']), [
      '/__platform/storage/covers/items/a%20b.webp',
      '/__platform/storage/covers/x.png',
      `/${COVERS}items/a%20b.webp`,
      `/${COVERS}x.png`,
    ]);
  });

  it('are dropped by the folder they share when there are many', () => {
    const keys = Array.from({ length: 11 }, (_, i) => `items/2026/${i}.webp`);
    assert.deepStrictEqual(invalidationPaths(covers, keys), [
      '/__platform/storage/covers/items/2026/*',
      `/${COVERS}items/2026/*`,
    ]);
    assert.strictEqual(commonFolder(['a/b/c.txt', 'a/bd/e.txt']), 'a/');
    assert.strictEqual(commonFolder(['a/b.txt', 'c.txt']), '');
    assert.strictEqual(commonFolder(['a/b.txt']), 'a/');
  });

  it.effect('of a private store there are none, and a failure to drop them doesn’t fail the change', () =>
    Effect.gen(function* () {
      const { use, invalidated } = setup({});
      yield* use((f) => f.invalidate(exports, ['a']));
      assert.deepStrictEqual(invalidated, []);
      yield* use((f) => f.invalidate(covers, ['a']));
      assert.deepStrictEqual(invalidated, [['/__platform/storage/covers/a', `/${COVERS}a`]]);
      yield* setup({}, { edgeFails: true }).use((f) => f.invalidate(covers, ['a']));
    }),
  );
});

describe('deleting', () => {
  it.effect('deletes those named, there or not', () =>
    Effect.gen(function* () {
      const { use, bucket } = setup({ [`${EXPORTS}a`]: { size: 1 }, [`${EXPORTS}b`]: { size: 2 } });
      assert.deepStrictEqual(
        (yield* use((f) => f.present(exports, ['a', 'z']))).map((o) => [o.key, o.size]),
        [['a', 1]],
      );
      yield* use((f) => f.remove(exports, ['a', 'z']));
      assert.deepStrictEqual([...bucket.keys()], [`${EXPORTS}b`]);
    }),
  );
});
