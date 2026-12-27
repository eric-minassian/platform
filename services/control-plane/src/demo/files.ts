/**
 * The files in the demo's stores: atlas's covers and feed snapshots, and an inbox of attachments
 * larger than a count reads. They're made up as they're listed; uploads and deletes change them in
 * memory until a reset, through URLs of the demo's own in place of S3's presigned ones.
 */
import {
  CONSOLE_WRITER,
  contentTypeFor,
  OBJECT_WRITER_META,
  objectWriter,
  STORAGE_COUNT_MAX,
  type StoredObject,
  type StoredObjectInfo,
  uploadLengthError,
} from '@ericminassian/platform-core';
import { BadRequest, Conflict, NotFound } from '@ericminassian/platform-core/platform-api';
import { Effect, Layer } from 'effect';
import {
  AppFiles,
  fileKeyError,
  type ListOptions,
  pageOfFolder,
  readsWhole,
  type StorageListing,
  type StoreRef,
  withLinks,
} from '../files.ts';
import { noise, revAt, T0 } from './data.ts';
import { ITEMS, SOURCES } from './documents.ts';

const MIN = 60_000;
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

interface DemoFile {
  readonly key: string;
  readonly size: number;
  readonly at: number;
  readonly type?: string;
  readonly by?: string;
  readonly cacheControl?: string;
  /** What was uploaded; the rest have contents made up as they're read. */
  readonly bytes?: Uint8Array;
}

const chars = '0123456789abcdefghjkmnpqrstvwxyz';
const idOf = (n: number) =>
  Array.from({ length: 6 }, (_, i) => chars[Math.floor(noise((n + 1) * MIN, 801 + i) * 32)]).join('');

/** Sizes that add up to `bytes`, spread around their mean. */
const sized = (files: ReadonlyArray<Omit<DemoFile, 'size'>>, bytes: number, salt: number): DemoFile[] => {
  const weights = files.map((_, i) => 0.3 + 1.4 * noise((i + 1) * MIN, salt));
  const total = weights.reduce((n, w) => n + w, 0);
  return files.map((f, i) => ({ ...f, size: Math.round((bytes * weights[i]!) / total) }));
};

const covers = (items: number, bytes: number): DemoFile[] => [
  ...sized(
    Array.from({ length: items }, (_, i) => {
      const item = ITEMS[i];
      return {
        key: `items/${item?.id ?? `itm_${idOf(i)}`}.webp`,
        at: (item ? Date.parse(item.publishedAt) : T0 - 10 * DAY - i * 9 * MIN) + 3 * MIN,
        by: 'queue:refresh',
        cacheControl: 'public, max-age=31536000, immutable',
      };
    }),
    bytes,
    811,
  ),
  ...sized(
    SOURCES.slice(0, items > 5_000 ? 42 : 12).map((s, i) => ({
      key: `sources/${s.id}.webp`,
      at: T0 - (20 + i) * DAY,
      by: 'route:POST /api/sources/:id/refresh',
    })),
    items > 5_000 ? 31e6 : 9.8e6,
    812,
  ),
  ...sized(
    ['dark.svg', 'light.svg', 'missing.svg'].map((name) => ({
      key: `defaults/${name}`,
      at: T0 - 58 * DAY,
      by: CONSOLE_WRITER,
    })),
    0.9e6,
    813,
  ),
  // Replaced from the console, as Activity has it.
  { key: 'defaults/og.png', size: 312 * 1024, at: T0 - 4 * DAY, by: CONSOLE_WRITER },
];

/** `count` snapshots and what was parsed from each, in a folder for each source. */
const feeds = (count: number, bytes: number): DemoFile[] => {
  const fetched = SOURCES.filter((s) => s.feedUrl).slice(0, count > 200 ? undefined : 12);
  const names = Array.from({ length: count }, (_, i) => {
    const source = fetched[i % fetched.length]!;
    const at = T0 - Math.round((2 + i * 13 + noise((i + 1) * MIN, 821) * 9) * MIN);
    return { name: `${source.id}/${iso(at).slice(0, 19)}Z`, at };
  });
  const by = 'queue:refresh';
  return [
    ...sized(
      names.map((f) => ({ key: `raw/${f.name}.xml`, at: f.at, by })),
      bytes * 0.72,
      822,
    ),
    ...sized(
      names.map((f) => ({ key: `parsed/${f.name}.json`, at: f.at + 1_400, by })),
      bytes * 0.28,
      823,
    ),
  ];
};

/** More files than a count reads (`STORAGE_COUNT_MAX`), by month. */
const attachments = (): DemoFile[] =>
  Array.from({ length: STORAGE_COUNT_MAX + 2_400 }, (_, i) => {
    const at = T0 - 55 * DAY + Math.floor((i * 55 * DAY) / (STORAGE_COUNT_MAX + 2_400));
    const kind = ['photo.jpg', 'notes.pdf', 'scan.png', 'reply.eml'][i % 4]!;
    return {
      key: `${iso(at).slice(0, 7)}/${idOf(i)}-${kind}`,
      size: 8_000 + Math.floor(noise((i + 1) * MIN, 831) ** 3 * 900_000),
      at,
      by: 'route:POST /api/send',
    };
  });

const MADE: Readonly<Record<string, () => DemoFile[]>> = {
  'atlas/prod/covers': () => covers(8_884, 1.868e9),
  'atlas/prod/feeds': () => feeds(642, 412e6),
  'atlas/pr-41/covers': () => covers(1_906, 399e6),
  'atlas/pr-41/feeds': () => feeds(96, 62e6),
  'inbox/prod/attachments': attachments,
};

type Store = Pick<StoreRef, 'app' | 'stage' | 'store'>;
const nameOf = ({ app, stage, store }: Store) => `${app}/${stage}/${store}`;

/** Each store's files by key, in key order: made when first read, then as uploads and deletes leave them. */
const stores = new Map<string, Map<string, DemoFile>>();

/** Every store as the demo starts. */
export const resetFiles = (): void => stores.clear();

function filesOf(store: Store): Map<string, DemoFile> {
  const name = nameOf(store);
  let files = stores.get(name);
  if (!files) {
    files = byKey(MADE[name]?.() ?? []);
    stores.set(name, files);
  }
  return files;
}

const byKey = (files: Iterable<DemoFile>) =>
  new Map([...files].toSorted((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).map((f) => [f.key, f]));

/** Most bytes the demo keeps of what's uploaded to it. */
const UPLOADS_KEPT_BYTES = 64 * 1024 * 1024;

/** A PUT to an upload's URL: whether it was taken, or refused as S3 would (412: the key is taken). */
export function putFile(
  store: Store,
  key: string,
  bytes: Uint8Array,
  headers: Readonly<Record<string, string | undefined>>,
): 200 | 412 | 507 {
  const files = filesOf(store);
  if (headers['if-none-match'] === '*' && files.has(key)) return 412;
  const kept = [...stores.values()].reduce(
    (n, all) => n + [...all.values()].reduce((m, f) => m + (f.bytes?.byteLength ?? 0), 0),
    0,
  );
  if (kept + bytes.byteLength > UPLOADS_KEPT_BYTES) return 507;
  const { 'content-type': type, 'cache-control': cacheControl, 'x-amz-meta-plat-by': by } = headers;
  files.set(key, {
    key,
    size: bytes.byteLength,
    at: Date.now(),
    bytes,
    ...(type ? { type } : {}),
    ...(cacheControl ? { cacheControl } : {}),
    ...(by ? { by: decodeURIComponent(by) } : {}),
  });
  stores.set(nameOf(store), byKey(files.values()));
  return 200;
}

const hue = (key: string) => Buffer.from(key).reduce((n, byte) => (n * 31 + byte) % 360, 7);

/** What a file holds: the bytes uploaded, or something of its type. */
export function contentOf(
  store: Store,
  key: string,
): { readonly type: string; readonly bytes: Uint8Array } | undefined {
  const file = filesOf(store).get(key);
  if (!file) return undefined;
  const type = file.type ?? contentTypeFor(key);
  if (file.bytes) return { type, bytes: file.bytes };
  const text = (t: string, content: string) => ({ type: t, bytes: new TextEncoder().encode(content) });
  if (type.startsWith('image/')) {
    const h = hue(key);
    // A picture browsers draw, whatever the file's name says it is.
    return text(
      'image/svg+xml',
      `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 12 640 336"><rect width="640" height="360" fill="hsl(${h} 38% 62%)"/><circle cx="${120 + (h % 400)}" cy="${90 + (h % 180)}" r="${70 + (h % 90)}" fill="hsl(${(h + 40) % 360} 48% 74%)"/><path d="M0 ${230 + (h % 60)} Q160 ${150 + (h % 80)} 320 ${240 + (h % 40)} T640 ${210 + (h % 70)} V360 H0Z" fill="hsl(${(h + 320) % 360} 34% 42%)"/></svg>`,
    );
  }
  const [, source = ''] = key.split('/');
  const items = ITEMS.filter((i) => i.sourceId === source).slice(0, 12);
  const { title = source, feedUrl = '' } = SOURCES.find((s) => s.id === source) ?? {};
  if (key.endsWith('.json')) return text(type, JSON.stringify({ source, title, items }, null, 2));
  if (key.endsWith('.xml')) {
    const xml = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
    return text(
      type,
      `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0">\n  <channel>\n    <title>${xml(title)}</title>\n    <link>${xml(feedUrl ?? '')}</link>\n${items
        .map(
          (i) =>
            `    <item>\n      <title>${xml(i.title)}</title>\n      <link>${i.url}</link>\n      <pubDate>${new Date(i.publishedAt).toUTCString()}</pubDate>\n    </item>`,
        )
        .join('\n')}\n  </channel>\n</rss>\n`,
    );
  }
  return text('text/plain; charset=utf-8', `${key}\n`);
}

/** The demo's own URL for a file: its GET and PUT in place of a presigned one. */
const urlOf = (store: Store, key: string, saves = false) =>
  `/v1/demo/storage/${nameOf(store)}/${key.split('/').map(encodeURIComponent).join('/')}${saves ? '?download=1' : ''}`;

const infoOf = (f: DemoFile): StoredObjectInfo => ({ key: f.key, size: f.size, lastModified: iso(f.at) });
const PAGE_FILES = 100;

const listOf = (
  store: Store,
  { prefix = '', cursor, folders }: ListOptions,
  size = PAGE_FILES,
): StorageListing => {
  const objects: StoredObjectInfo[] = [];
  const under = new Set<string>();
  let last = '';
  for (const f of filesOf(store).values()) {
    if (!f.key.startsWith(prefix)) continue;
    const slash = folders ? f.key.indexOf('/', prefix.length) : -1;
    const name = slash === -1 ? f.key : f.key.slice(0, slash + 1);
    if (under.has(name) || (cursor !== undefined && name <= cursor)) continue;
    if (objects.length + under.size === size)
      return { objects, ...(folders ? { folders: [...under] } : {}), cursor: last };
    if (slash === -1) objects.push(infoOf(f));
    else under.add(name);
    last = name;
  }
  return { objects, ...(folders ? { folders: [...under] } : {}) };
};

/** The demo's stores behind the real endpoints. */
export const DemoFiles: Layer.Layer<AppFiles> = Layer.succeed(
  AppFiles,
  AppFiles.of({
    list: (store, options) =>
      Effect.gen(function* () {
        const whole = () => {
          const level = listOf(store, { prefix: options.prefix, folders: true }, STORAGE_COUNT_MAX);
          const { objects, folders = [], cursor } = level;
          return pageOfFolder({ objects, folders, exact: cursor === undefined }, options, PAGE_FILES);
        };
        const listing = readsWhole(options) ? whole() : listOf(store, options);
        if (listing === undefined) return yield* BadRequest.of('the cursor is not one this API gave out');
        const page = options.links
          ? yield* withLinks(listing, ({ key, lastModified = '' }) =>
              Effect.succeed(`${urlOf(store, key)}?at=${Date.parse(lastModified)}`),
            )
          : listing;
        return options.details
          ? {
              ...page,
              objects: page.objects.map((o) => {
                const { by, type } = filesOf(store).get(o.key)!;
                return { ...o, type: type ?? contentTypeFor(o.key), ...(by ? { writtenBy: by } : {}) };
              }),
            }
          : page;
      }),
    usage: (store, prefix = '') =>
      Effect.sync(() => {
        const all = [...filesOf(store).values()].filter((f) => f.key.startsWith(prefix));
        const exact = all.length <= STORAGE_COUNT_MAX;
        const counted = all.slice(0, STORAGE_COUNT_MAX);
        const sum = (files: ReadonlyArray<DemoFile>) => files.reduce((n, f) => n + f.size, 0);
        const folders = Map.groupBy(counted, ({ key }) => {
          const rest = key.slice(prefix.length);
          return rest.slice(0, rest.indexOf('/') + 1);
        });
        const newest = counted.reduce<DemoFile | undefined>(
          (last, f) => (last === undefined || f.at > last.at ? f : last),
          undefined,
        );
        return {
          total: { prefix, files: counted.length, bytes: sum(counted), exact },
          ...(exact && newest
            ? {
                lastWrite: {
                  key: newest.key,
                  at: iso(newest.at),
                  ...(newest.by ? { by: newest.by } : {}),
                },
              }
            : {}),
          folders: [...folders]
            .map(([folder, files]) => ({
              prefix: folder === '' ? '' : prefix + folder,
              files: files.length,
              bytes: sum(files),
              exact,
            }))
            .toSorted((a, b) => b.bytes - a.bytes)
            .slice(0, 50),
        };
      }),
    object: (store, key) =>
      Effect.suspend(() => {
        const file = filesOf(store).get(key);
        if (!file) return Effect.fail(NotFound.of(`${store.store}/${key}`));
        return Effect.succeed<StoredObject>({
          ...infoOf(file),
          type: file.type ?? contentTypeFor(key),
          ...(file.cacheControl ? { cacheControl: file.cacheControl } : {}),
          ...(file.by ? { writtenBy: file.by } : {}),
          ...(file.by === CONSOLE_WRITER ? {} : { rev: revAt(store.app, store.stage, file.at) }),
          url: `${urlOf(store, key)}?at=${file.at}`,
        });
      }),
    downloadUrl: (store, key, saves) => Effect.succeed(urlOf(store, key, saves)),
    upload: (store, { files, replace = false }) =>
      Effect.gen(function* () {
        const problem = files
          .map((f) => fileKeyError(f.key) ?? uploadLengthError(f.size))
          .find((p) => p !== undefined);
        if (problem) return yield* BadRequest.of(problem);
        const there = files.filter((f) => filesOf(store).has(f.key));
        if (!replace && there.length)
          return yield* new Conflict({
            code: 'exists',
            message: `${store.store} already has ${there.map((o) => o.key).join(', ')}: replace ${there.length === 1 ? 'it' : 'them'}, or pick other names`,
            current: there.map(({ key }) => infoOf(filesOf(store).get(key)!)),
          });
        return {
          uploads: files.map((f) => ({
            key: f.key,
            url: urlOf(store, f.key),
            headers: {
              'content-type': f.type || contentTypeFor(f.key),
              ...(f.cacheControl ? { 'cache-control': f.cacheControl } : {}),
              [`x-amz-meta-${OBJECT_WRITER_META}`]: objectWriter(CONSOLE_WRITER),
              ...(replace ? {} : { 'if-none-match': '*' }),
            },
          })),
        };
      }),
    present: (store, keys) =>
      Effect.sync(() =>
        keys.flatMap((key) => {
          const file = filesOf(store).get(key);
          return file ? [infoOf(file)] : [];
        }),
      ),
    remove: (store, keys) =>
      Effect.sync(() => {
        for (const key of keys) filesOf(store).delete(key);
      }),
    invalidate: () => Effect.void,
  }),
);
