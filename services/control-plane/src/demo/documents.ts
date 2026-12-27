/**
 * The documents in the demo's apps' own tables, written as the apps would write them: atlas's
 * sources, items and readers, inbox's threads and subscribers, notes sealed by their readers'
 * browsers, and shortlinks' links, from before the SDK reported how collections are defined. The
 * real data browser reads and writes them in memory.
 */
import {
  type CollectionDefinition,
  documentJsonSchema,
  documentMapper,
  names,
  RESOLUTION_TTL_DAYS,
  telemetryKeys,
} from '@ericminassian/platform-core';
import { Schema } from 'effect';
import type { MemoryDynamo } from '../aws/memory.ts';
import type { Row } from '../repos/telemetry.ts';
import { reportedRow } from '../telemetry/definitions.ts';
import { type DemoApp, deploymentsOf, noise, T0 } from './data.ts';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
/** An id's random part, the same on every start. */
const suffix = (n: number, length = 6) =>
  Array.from(
    { length },
    (_, i) => '0123456789abcdefghjkmnpqrstvwxyz'[Math.floor(noise((n + 1) * MIN, 601 + i) * 32)],
  ).join('');

// ---------------------------------------------------------------------------
// Definitions, as the running apps report them
// ---------------------------------------------------------------------------

const text = (description: string) => Schema.String.annotate({ description });
const filled = (description: string) => text(description).check(Schema.isNonEmpty());
const url = (description: string) => Schema.String.annotate({ description, format: 'uri' });
const email = (description: string) => Schema.String.annotate({ description, format: 'email' });
const time = (description: string) => Schema.String.annotate({ description, format: 'date-time' });
const number = (description: string) => Schema.Finite.annotate({ description });

const Source = Schema.Struct({
  id: text('src_ and a slug, or a number for sources added in the app'),
  title: filled('Name shown in the app'),
  feedUrl: url('RSS or Atom feed the refresh job fetches'),
  status: Schema.Literals(['ok', 'failing', 'paused']).annotate({
    description: 'Set by the refresh job; paused sources are skipped',
  }),
  lastFetchedAt: Schema.NullOr(time('Last successful fetch')),
  itemCount: number('Items indexed from this source'),
  etag: Schema.NullOr(text('Sent as If-None-Match on the next fetch')),
  failures: number('Failed fetches in a row'),
}).annotate({ identifier: 'Source' });

const Item = Schema.Struct({
  sourceId: text('The source it came from'),
  publishedAt: time('From the feed entry'),
  id: text('itm_ and a random id; names its cover in covers/items/'),
  title: text('Entry title, searchable'),
  url: url('Link to the article'),
  tag: text('First tag; byTag’s partition'),
  tags: Schema.Array(Schema.String).annotate({ description: 'Topic tags from the classifier' }),
  score: number('Points on the source when last fetched'),
  expiresAt: Schema.optional(number('Deleted after this time (epoch seconds)')),
}).annotate({ identifier: 'Item' });

const Note = Schema.Struct({
  id: text('note_ and a number'),
  owner: text('Who wrote it'),
  title: text('Sealed in the browser'),
  body: text('Sealed in the browser'),
  updatedAt: time('Last edit'),
}).annotate({ identifier: 'Note' });

const Subscriber = Schema.Struct({
  email: email('Where the digest goes'),
  status: Schema.Literals(['active', 'unsubscribed']).annotate({
    description: 'Only active ones get the digest',
  }),
  subscribedAt: time('When they confirmed'),
}).annotate({ identifier: 'Subscriber' });

const Thread = Schema.Struct({
  id: text('thr_ and a number'),
  subject: text('From the first reply'),
  from: email('Who replied'),
  replies: number('Messages in it'),
  lastReplyAt: time('Latest message'),
  read: Schema.Boolean.annotate({ description: 'Opened in the app' }),
}).annotate({ identifier: 'Thread' });

/** The app's schema in the form the SDK reports it. */
const reported = (of: Parameters<typeof documentJsonSchema>[0]) => ({ schema: documentJsonSchema(of) });

const DEFINITIONS: Readonly<Record<string, ReadonlyArray<CollectionDefinition>>> = {
  atlas: [
    { name: 'sources', partition: ['id'], sort: [], indexes: [], ...reported(Source) },
    {
      name: 'items',
      partition: ['sourceId'],
      sort: ['publishedAt'],
      indexes: [{ name: 'byTag', slot: 1, partition: ['tag'], sort: ['publishedAt'] }],
      ttl: 'expiresAt',
      ...reported(Item),
    },
    // Its schema can't be written as JSON Schema, so the app reports its key alone.
    { name: 'users', partition: ['id'], sort: [], indexes: [] },
  ],
  notes: [
    {
      name: 'notes',
      partition: ['owner'],
      sort: ['id'],
      indexes: [{ name: 'byUpdated', slot: 1, partition: ['owner'], sort: ['updatedAt'] }],
      sealed: ['title', 'body'],
      ...reported(Note),
    },
  ],
  inbox: [
    {
      name: 'subscribers',
      partition: ['email'],
      sort: [],
      indexes: [{ name: 'byStatus', slot: 1, partition: ['status'], sort: ['subscribedAt'] }],
      ...reported(Subscriber),
    },
    { name: 'threads', partition: ['id'], sort: [], indexes: [], ...reported(Thread) },
  ],
};

/** How shortlinks keys its links: its SDK doesn't say, so the console can't know. */
const LINKS: CollectionDefinition = { name: 'links', partition: ['slug'], sort: [], indexes: [] };

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------

/** What readers saved from Hacker News, newest first. */
const TITLES: ReadonlyArray<readonly [title: string, tags: readonly string[]]> = [
  ['Show HN: A SQLite extension for vector search in 400 lines', ['show-hn', 'sqlite', 'search']],
  ['The hidden cost of retries in distributed queues', ['queues', 'reliability']],
  ['Rust 1.92.0 is out', ['rust', 'release']],
  ['Why we moved our search index off Elasticsearch', ['search', 'databases']],
  ['PostgreSQL 19 Beta 1 released', ['postgres', 'release']],
  ['A visual guide to DynamoDB single-table design', ['dynamodb', 'databases']],
  ['Ask HN: How do you keep side projects cheap when idle?', ['ask-hn', 'cloud']],
  ['Zig’s new async I/O, explained', ['zig', 'compilers']],
  ['The unreasonable effectiveness of exact title matches', ['search', 'ranking']],
  ['Ten years of running a feed reader', ['rss', 'essay']],
  ['WebKit ships CSS anchor positioning', ['css', 'web']],
  ['Show HN: A terminal UI for browsing S3 buckets', ['show-hn', 'aws', 'cli']],
  ['Lessons from rewriting our ranking function', ['ranking', 'ml']],
  ['The 6.19 merge window, part 1', ['linux', 'kernel']],
  ['How RSS quietly survived', ['rss', 'web']],
  ['B-trees and database indexes, interactively', ['databases', 'explainer']],
  ['Postmortem: a cache stampede at 3 AM', ['postmortem', 'caching']],
  ['Go 1.26 release notes', ['go', 'release']],
  ['The case for boring technology, revisited', ['essay', 'engineering']],
  ['Show HN: A typed job runner for TypeScript', ['show-hn', 'typescript']],
  ['Designing idempotent webhooks', ['api', 'reliability']],
  ['What I learned building a PaaS for one person', ['cloud', 'essay']],
  ['OpenTelemetry database conventions are now stable', ['observability']],
  ['A gentle introduction to CRDTs for live cursors', ['crdt', 'realtime']],
  ['Firefox 147 ships a faster JavaScript parser', ['browsers', 'javascript']],
  ['Benchmarking the HTTP stack in Node.js 26', ['node', 'performance']],
  ['Why your p95 is lying to you', ['observability', 'performance']],
  ['The economics of scale-to-zero', ['cloud', 'cost']],
  ['Ask HN: Which RSS reader do you use in 2026?', ['ask-hn', 'rss']],
  ['TypeScript 6.2: isolated declarations by default', ['typescript', 'release']],
  ['Inside S3’s strong consistency', ['aws', 'distributed']],
  ['Show HN: A static site generator in 300 lines of Lua', ['show-hn', 'lua']],
  ['Dead letter queues are a design smell', ['queues', 'reliability']],
  ['HTTP 429 and the art of backing off', ['http', 'reliability']],
  ['Reading 10,000 feeds an hour on one Lambda', ['aws', 'rss']],
  ['How SQLite is tested', ['sqlite', 'testing']],
  ['View Transitions reach Baseline', ['web', 'css']],
  ['An oral history of the tilde', ['history']],
  ['Show HN: Local-first notes with live cursors', ['show-hn', 'local-first']],
  ['How we cut our AWS bill by 80% without moving', ['aws', 'cost']],
  ['On-call without burnout', ['ops', 'essay']],
  ['Async Rust in practice: two years in', ['rust', 'async']],
  ['A field guide to ETags', ['http', 'caching']],
  ['WebAssembly components land in Node.js', ['wasm', 'node']],
  ['We stopped using microservices for side projects', ['architecture']],
  ['Understanding INP, the newest Core Web Vital', ['web', 'performance']],
  ['Ask HN: How do you test cron jobs?', ['ask-hn', 'testing']],
  ['Show HN: A diff viewer for JSON documents', ['show-hn', 'json']],
  ['Compilers for the curious: register allocation', ['compilers']],
  ['The last mile of full-text search', ['search']],
];

const FEEDS: ReadonlyArray<readonly [id: string, title: string, feedUrl?: string]> = [
  ['src_hn', 'Hacker News', 'https://news.ycombinator.com/rss'],
  ['src_lobsters', 'Lobsters', 'https://lobste.rs/rss'],
  ['src_verge', 'The Verge', 'https://www.theverge.com/rss/index.xml'],
  ['src_ars', 'Ars Technica', 'https://feeds.arstechnica.com/arstechnica/index'],
  ['src_lwn', 'LWN.net', 'https://lwn.net/headlines/rss'],
  ['src_register', 'The Register', 'https://www.theregister.com/headlines.atom'],
  ['src_infoq', 'InfoQ', 'https://feed.infoq.com/'],
  ['src_acm', 'ACM Queue', 'https://queue.acm.org/rss/feeds/queuecontent.xml'],
  ['src_9', 'Rust Blog', 'https://blog.rust-lang.org/feed.xml'],
  ['src_10', 'Go Blog', 'https://go.dev/blog/feed.atom'],
  ['src_11', 'Python Insider', 'https://blog.python.org/feeds/posts/default'],
  ['src_12', 'Node.js Blog', 'https://nodejs.org/en/feed/blog.xml'],
  ['src_13', 'TypeScript Blog', 'https://devblogs.microsoft.com/typescript/feed/'],
  ['src_14', 'WebKit Blog', 'https://webkit.org/feed/'],
  ['src_15', 'Mozilla Hacks', 'https://hacks.mozilla.org/feed/'],
  ['src_16', 'Chromium Blog', 'https://blog.chromium.org/feeds/posts/default'],
  ['src_17', 'Cloudflare Blog', 'https://blog.cloudflare.com/rss/'],
  ['src_18', 'Fly.io Blog', 'https://fly.io/blog/feed.xml'],
  ['src_19', 'Quanta Magazine'],
  ['src_20', 'Tailscale Blog', 'https://tailscale.com/blog/index.xml'],
  ['src_21', 'AWS News Blog', 'https://aws.amazon.com/blogs/aws/feed/'],
  ['src_22', 'Netflix TechBlog', 'https://netflixtechblog.com/feed'],
  ['src_23', 'GitHub Changelog', 'https://github.blog/changelog/feed/'],
  ['src_24', 'PostgreSQL News', 'https://www.postgresql.org/news.rss'],
  ['src_25', 'Kubernetes Blog', 'https://kubernetes.io/feed.xml'],
  ['src_26', 'Deno Blog', 'https://deno.com/feed'],
  ['src_27', 'Example News', 'https://news.example.org/rss'],
  ['src_28', 'web.dev', 'https://web.dev/static/blog/feed.xml'],
  ['src_29', 'Stripe Blog', 'https://stripe.com/blog/feed.rss'],
  ['src_30', 'OpenTelemetry Blog', 'https://opentelemetry.io/blog/index.xml'],
  ['src_31', 'Example Weekly', 'https://weekly.example.com/feed.xml'],
  ['src_32', 'Vercel Changelog', 'https://vercel.com/atom'],
  ['src_33', 'Ink & Switch', 'https://www.inkandswitch.com/index.xml'],
  ['src_34', 'SQLite News', 'https://sqlite.org/news.rss'],
  ['src_35', 'Zig News', 'https://ziglang.org/news/index.xml'],
  ['src_36', 'Bun Blog', 'https://bun.sh/rss.xml'],
  ['src_37', 'Kotlin Blog', 'https://blog.jetbrains.com/kotlin/feed/'],
  ['src_38', 'Swift.org Blog', 'https://www.swift.org/atom.xml'],
  ['src_39', 'Android Developers', 'https://android-developers.googleblog.com/atom.xml'],
  ['src_40', 'Hugging Face Blog', 'https://huggingface.co/blog/feed.xml'],
  ['src_41', 'Grafana Labs Blog', 'https://grafana.com/blog/index.xml'],
  ['src_42', 'Honeycomb Blog', 'https://www.honeycomb.io/feed'],
];

/** Every item atlas keeps, which its sources' counts add up to; the demo's table holds the latest. */
export const ITEM_COUNT = 48_210;
/** Their size, as the console shows it. */
export const ITEM_BYTES = 61_400_000;

/**
 * atlas's sources: one from before they had to have a feed URL (the incident's), one rate-limited now, one
 * paused.
 */
export const SOURCES = (() => {
  const counts = FEEDS.map(([id], i) =>
    id === 'src_hn' ? 1204 : id === 'src_19' ? 0 : Math.round(120 + noise((i + 1) * MIN, 611) * 1500),
  );
  const rest = counts.reduce((n, c) => n + c, 0) - 1204;
  const k = (ITEM_COUNT - 1204) / rest;
  const scaled = counts.map((c, i) => (FEEDS[i]![0] === 'src_hn' ? c : Math.round(c * k)));
  scaled[1]! += ITEM_COUNT - scaled.reduce((n, c) => n + c, 0);
  return FEEDS.map(([id, title, feedUrl], i) => {
    const at = (i + 1) * MIN;
    return {
      id,
      title,
      ...(feedUrl === undefined ? {} : { feedUrl }),
      status:
        id === 'src_19' || id === 'src_27'
          ? ('failing' as const)
          : id === 'src_31'
            ? ('paused' as const)
            : ('ok' as const),
      lastFetchedAt:
        id === 'src_19'
          ? null
          : iso(id === 'src_31' ? T0 - 9 * DAY - 3 * HOUR : T0 - Math.round((1 + noise(at, 612) * 38) * MIN)),
      itemCount: scaled[i]!,
      etag: id === 'src_19' || noise(at, 613) < 0.22 ? null : `W/"${suffix(i, 4)}-${suffix(i + 100)}"`,
      failures: id === 'src_19' ? 2 : id === 'src_27' ? 7 : 0,
    };
  });
})();

const USERS = [
  {
    id: 'usr_01jd8q4c',
    login: 'demo',
    email: 'demo@example.com',
    createdAt: iso(T0 - 58 * DAY),
    prefs: { digest: 'daily', tags: ['rust', 'databases'], layout: 'compact' },
  },
  {
    id: 'usr_01je3mz7',
    login: 'ana',
    email: 'ana@example.com',
    createdAt: iso(T0 - 41 * DAY),
    prefs: { digest: 'weekly', tags: ['web'], layout: 'list' },
  },
  {
    id: 'usr_01jf7kp2',
    login: 'lee',
    email: 'lee@example.com',
    createdAt: iso(T0 - 12 * DAY),
    prefs: { digest: 'off', tags: [], layout: 'compact' },
  },
];

const TOPICS = ['caching', 'search', 'queues', 'databases', 'web', 'performance', 'testing', 'observability'];
const HEADLINES: ReadonlyArray<(topic: string) => string> = [
  (t) => `What changed in ${t} this month`,
  (t) => `A short guide to ${t}`,
  (t) => `Lessons from a year of ${t}`,
  (t) => `Release notes: ${t}`,
  (t) => `Three mistakes we made with ${t}`,
  (t) => `${t[0]!.toUpperCase()}${t.slice(1)}, explained`,
  (t) => `How we think about ${t}`,
];

/** An item of `source`'s, its `i`th newest. */
function itemOf(source: (typeof SOURCES)[number], sourceIndex: number, i: number, at: number) {
  const n = sourceIndex * 1_000 + i;
  const topic = TOPICS[Math.floor(noise((n + 1) * MIN, 621) * TOPICS.length)]!;
  const headline = HEADLINES[Math.floor(noise((n + 1) * MIN, 622) * HEADLINES.length)]!;
  const [title, tags] = source.id === 'src_hn' ? TITLES[i]! : ([headline(topic), [topic]] as const);
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  return {
    sourceId: source.id,
    publishedAt: iso(at),
    id: `itm_${suffix(n)}`,
    title,
    url: `https://reads.example.com/${slug}`,
    tag: tags[0]!,
    tags: [...tags],
    score: Math.round(8 + noise((n + 1) * MIN, 623) ** 2.2 * 880),
    expiresAt: Math.floor((at + 90 * DAY) / 1000),
  };
}

/** Each source's newest items: Hacker News's last fifty, thirty of each other. */
export const ITEMS = SOURCES.flatMap((source, s) => {
  let at = T0 - Math.round((3 + noise((s + 1) * MIN, 631) * 50) * MIN);
  return Array.from(
    { length: source.id === 'src_hn' ? TITLES.length : Math.min(30, source.itemCount) },
    (_, i) => {
      const item = itemOf(source, s, i, at);
      at -= Math.round((14 + noise((s * 1_000 + i + 1) * MIN, 632) * 300) * MIN);
      return item;
    },
  );
});

/** Who the newsletter goes to: inbox's mail is sent to these. */
export const SUBSCRIBERS = (() => {
  const first = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'j', 'k', 'l', 'm', 'n', 'p', 'r', 's', 't', 'v'];
  const last = ['nguyen', 'patel', 'garcia', 'kim', 'silva', 'novak', 'haas', 'berg', 'costa', 'moreau'];
  const at = ['example.com', 'example.org', 'example.net'];
  return Array.from({ length: 38 }, (_, i) => ({
    email:
      i === 0
        ? 'bounced@example.net'
        : i === 1
          ? 'k.wright@example.com'
          : `${first[i % first.length]}.${last[(i * 7) % last.length]}@${at[i % at.length]}`,
    status: i % 13 === 12 ? 'unsubscribed' : 'active',
    // The first two were there before the digests that suppressed them.
    subscribedAt: iso(T0 - (3 + (i < 2 ? 38 + i : i) * 1.4) * DAY),
  }));
})();

const THREADS = Array.from({ length: 24 }, (_, i) => {
  const subjects = ['the reading list for January', 'what should we read next?', 'a correction', 'thank you'];
  return {
    id: `thr_${i + 1}`,
    subject: `Re: ${subjects[i % subjects.length]}`,
    from: SUBSCRIBERS[(i * 5 + 2) % SUBSCRIBERS.length]!.email,
    replies: 1 + Math.floor(noise((i + 1) * MIN, 641) * 6),
    lastReplyAt: iso(T0 - Math.round((i * 5 + noise((i + 1) * MIN, 642) * 4) * HOUR)),
    read: i > 2,
  };
});

/**
 * A sealed value's form (core vault.ts): `sealed1.<kid>.<iv ‖ ciphertext ‖ tag>`, here of made-up
 * bytes, `plain` long.
 */
const sealed = (seed: number, plain: number) => {
  let bin = '';
  for (let i = 0; i < 12 + plain + 16; i++) bin += String.fromCharCode((seed * 131 + i * 197) % 256);
  return `sealed1.q3F0bWFrZXk.${btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
};

const NOTES = Array.from({ length: 120 }, (_, i) => ({
  id: `note_${i + 1}`,
  owner: `user_${(i % 3) + 1}`,
  title: sealed(i * 2, 24 + (i % 5) * 6),
  body: sealed(i * 2 + 1, 180 + (i % 23) * 37),
  updatedAt: iso(T0 - i * 53 * MIN),
}));

const SHORT = Array.from({ length: 52 }, (_, i) => ({
  slug: suffix(i + 5_000, 5),
  url: `https://talks.example.com/${2024 + (i % 3)}/${i + 1}`,
  clicks: Math.floor(noise((i + 1) * MIN, 651) ** 3 * 4_000),
  createdAt: iso(T0 - (2 + i * 1.1) * DAY),
}));

/** A stage's documents by collection; a preview has a few of prod's. */
function documentsOf(app: string, stage: string): ReadonlyArray<readonly [string, ReadonlyArray<object>]> {
  switch (app) {
    case 'atlas':
      return stage === 'prod'
        ? [
            ['sources', SOURCES],
            ['items', ITEMS],
            ['users', USERS],
          ]
        : [
            ['sources', SOURCES.slice(0, 12)],
            ['items', ITEMS.filter((i) => i.sourceId === 'src_hn')],
            ['users', USERS.slice(0, 1)],
          ];
    case 'notes':
      return [['notes', NOTES]];
    case 'inbox':
      return [
        ['subscribers', SUBSCRIBERS],
        ['threads', THREADS],
      ];
    case 'shortlinks':
      return [['links', SHORT]];
    default:
      return [];
  }
}

/** A document's key in its table, by its collection. */
export function documentKey(app: string, collection: string, document: Record<string, unknown>) {
  const definition = DEFINITIONS[app]?.find((d) => d.name === collection);
  if (!definition) throw new Error(`${app} defines no ${collection}`);
  return documentMapper(definition).primaryKey(document);
}

/**
 * How a stage's collections are defined, as deployment `rev`'s processes report it when they start at `at`.
 */
export const reportsOf = (app: string, stage: string, rev: string, at: number): ReadonlyArray<Row> =>
  (DEFINITIONS[app] ?? []).map((definition) =>
    reportedRow(
      { pk: telemetryKeys.collections(app, stage), sk: definition.name },
      { rev, at, def: JSON.stringify(definition) },
      Math.floor(at / 1000) + RESOLUTION_TTL_DAYS['1d'] * 86_400,
    ),
  );

/** Writes an app's documents to its stages' tables, and how they're defined to the telemetry table. */
export function seedDocuments(db: MemoryDynamo, telemetryTable: string, app: DemoApp): void {
  const { name } = app.record;
  const definitions = DEFINITIONS[name] ?? [];
  for (const stage of app.stages) {
    for (const [collection, documents] of documentsOf(name, stage)) {
      const mapper = documentMapper(definitions.find((d) => d.name === collection) ?? LINKS);
      for (const document of documents) db.put(names.table(name, stage), mapper.toItem({ ...document }));
    }
    const live = deploymentsOf(name, stage).find((d) => d.status === 'succeeded');
    if (!live) continue;
    for (const row of reportsOf(name, stage, live.id, Date.parse(live.createdAt)))
      db.put(telemetryTable, row);
  }
}
