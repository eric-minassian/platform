/**
 * Synthetic telemetry for the demo API (`src/demo/server.ts`): four sample
 * apps (and one that has never deployed) whose traffic, latency, jobs and
 * logs are pure functions of time, so every endpoint agrees with every other
 * one and a page looks the same on every load. One incident is built in: a deploy of atlas 14½ hours before
 * the server started broke a route until a fix shipped 80 minutes later;
 * and atlas's refresh jobs are failing now (`THROTTLED`). Telemetry runs up
 * to the reader's now, not the server's start: logs, traces, alerts and
 * charts keep moving while it runs.
 */
import {
  type AppRecord,
  type BuildStep,
  type DeploymentRecord,
  LATENCY_BUCKETS_MS,
  latencyBucket,
  percentile,
  type StageRecord,
  wentLive,
} from '@ericminassian/platform-core';
import { countsUses } from '../telemetry/query.ts';

/** When the demo server started: deployments and incidents are placed relative to it. */
export const T0 = Math.floor(Date.now() / 60_000) * 60_000;
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

/** The start of the minute now falls in: the last one any telemetry is read for. */
export const nowMinute = (): number => Math.floor(Date.now() / MIN) * MIN;

/**
 * How much of prod's traffic and jobs a stage sees: a preview gets a few
 * people's clicks. Applied minute by minute (`routeMinute`, `jobRunsAt`), so
 * a preview's buckets of any size, its routes and its totals add up alike.
 */
export const stageScale = (stage: string): number => (stage === 'prod' ? 1 : 0.04);

export const INCIDENT = { from: T0 - 14.5 * HOUR, to: T0 - 13.2 * HOUR } as const;

/** A deterministic hash of a number to [0, 1). */
export function noise(n: number, salt = 0): number {
  let x = Math.imul((n / MIN) ^ (salt * 0x9e3779b1), 0x85ebca6b);
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35);
  x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
}

/** Busier in the afternoon (UTC), quiet at night. */
export function diurnal(ts: number): number {
  const h = (ts % DAY) / HOUR;
  return 0.25 + 0.75 * (0.5 + 0.5 * Math.cos(((h - 20) / 24) * 2 * Math.PI)) ** 1.6;
}

export const inIncident = (ts: number) => ts >= INCIDENT.from && ts < INCIDENT.to;

/**
 * A second, smaller incident that's still going on: a feed host has been
 * rate-limiting atlas's refresh jobs since 50 minutes before the server
 * started, so most of them fail. It's why "Refresh jobs failing" is firing.
 */
export const THROTTLED = { from: T0 - 50 * MIN, to: Number.POSITIVE_INFINITY } as const;

export const inThrottled = (ts: number) => ts >= THROTTLED.from && ts < THROTTLED.to;

// ---------------------------------------------------------------------------
// Apps
// ---------------------------------------------------------------------------

export interface DemoRoute {
  readonly method: string;
  readonly route: string;
  /** Share of the app's requests. */
  readonly share: number;
  /** Median latency, ms. */
  readonly median: number;
  /** p95 / median. */
  readonly spread: number;
  /** Fails during the incident. */
  readonly broken?: boolean;
}

export interface DemoApp {
  readonly record: AppRecord;
  /** Requests per minute at the daily peak. */
  readonly peak: number;
  readonly routes: readonly DemoRoute[];
  readonly jobs: ReadonlyArray<{
    kind: 'queue' | 'event' | 'cron';
    name: string;
    /** Runs an hour; a cron runs on its `schedule` instead. */
    perHour: number;
    median: number;
    /** A cron's schedule, UTC: `cronRuns` reads `M H * * D` with numbers or `*`. */
    schedule?: string;
  }>;
  readonly metrics: ReadonlyArray<{ name: string; unit?: string; perMinute: number; value?: number }>;
  readonly limits: readonly string[];
  readonly email: boolean;
  readonly realtime: boolean;
  readonly db: boolean;
  readonly storage: readonly string[];
  /** Those of `storage` the edge serves to anyone. */
  readonly publicStorage?: readonly string[];
  /** What each of its secrets is for. */
  readonly secrets?: Readonly<Record<string, string>>;
  /** Its realtime channels. */
  readonly channels?: readonly string[];
  /** Its live deployments' SDK: one before `USES_SDK_VERSION` says nothing of calls or collections. */
  readonly sdk: string;
  readonly stages: readonly string[];
  /** Its hosts in platform.config.ts `hosts`, which prod is visited at. */
  readonly hosts?: readonly string[];
}

/**
 * An app's record as the demo starts, in its first org. Which org it's in
 * changes with moves, and its owners are that org's members: the API reads
 * both from `orgs.ts`.
 */
const record = (
  name: string,
  description: string,
  org = 'demo',
  createdBy = 'demo',
  createdAt = T0 - 60 * DAY,
): AppRecord => ({
  name,
  repo: `example/${name}`,
  description,
  org,
  owners: [],
  createdBy,
  createdAt: new Date(createdAt).toISOString(),
});

export const APPS: readonly DemoApp[] = [
  {
    record: record('atlas', 'Reads feeds and keeps a searchable index of their items'),
    peak: 54,
    routes: [
      { method: 'GET', route: '/api/search', share: 0.44, median: 120, spread: 2.3 },
      { method: 'GET', route: '/api/items/:id', share: 0.29, median: 32, spread: 2.2 },
      { method: 'GET', route: '/', share: 0.1, median: 18, spread: 2 },
      {
        method: 'POST',
        route: '/api/sources/:id/refresh',
        share: 0.075,
        median: 520,
        spread: 2.6,
        broken: true,
      },
      { method: 'GET', route: '/api/sources', share: 0.06, median: 40, spread: 2.2 },
      { method: 'GET', route: '/api/me', share: 0.025, median: 14, spread: 2 },
    ],
    jobs: [
      { kind: 'queue', name: 'refresh', perHour: 70, median: 1600 },
      { kind: 'cron', name: 'digest', perHour: 1 / 24, median: 410, schedule: '0 7 * * *' },
      { kind: 'event', name: 'source.updated', perHour: 22, median: 90 },
    ],
    metrics: [
      { name: 'items_indexed', perMinute: 9 },
      { name: 'feed_bytes', unit: 'KB', perMinute: 1.2, value: 180 },
    ],
    limits: ['search-per-user'],
    email: false,
    realtime: false,
    db: true,
    storage: ['covers', 'feeds'],
    publicStorage: ['covers'],
    secrets: {
      FEED_TOKEN: 'Read access to the partner feeds',
      RANKING_KEY: 'Signs requests to api.example.net/rank',
    },
    sdk: '0.15.0',
    stages: ['prod', 'pr-41'],
  },
  {
    record: record('notes', 'Shared notes with live cursors', 'kestrel', 'rin-okada'),
    peak: 22,
    routes: [
      { method: 'GET', route: '/api/notes/:id', share: 0.5, median: 28, spread: 2.1 },
      { method: 'PUT', route: '/api/notes/:id', share: 0.3, median: 44, spread: 2.4 },
      { method: 'GET', route: '/', share: 0.2, median: 16, spread: 2 },
    ],
    jobs: [{ kind: 'cron', name: 'compact', perHour: 1, median: 2300, schedule: '15 * * * *' }],
    metrics: [{ name: 'notes_saved', perMinute: 4 }],
    limits: [],
    email: false,
    realtime: true,
    db: true,
    storage: [],
    channels: ['notes/*', 'announcements'],
    sdk: '0.15.0',
    stages: ['prod'],
  },
  {
    record: record('inbox', 'Collects replies to the newsletter and sends the digest'),
    peak: 6,
    routes: [
      { method: 'GET', route: '/api/threads', share: 0.6, median: 60, spread: 2.2 },
      { method: 'POST', route: '/api/send', share: 0.4, median: 210, spread: 2.5 },
    ],
    jobs: [
      { kind: 'queue', name: 'send', perHour: 2.4, median: 380 },
      { kind: 'cron', name: 'weekly-digest', perHour: 1 / 168, median: 9000, schedule: '0 8 * * 1' },
    ],
    metrics: [],
    limits: ['send-per-hour'],
    email: true,
    realtime: false,
    db: true,
    storage: ['attachments'],
    secrets: { UNSUBSCRIBE_KEY: 'Signs the unsubscribe links' },
    sdk: '0.15.0',
    stages: ['prod'],
  },
  {
    record: record('shortlinks', 'Short links for talks and posts'),
    hosts: ['go.example.com', 'go.example.org'],
    peak: 1.5,
    routes: [
      { method: 'GET', route: '/:slug', share: 0.95, median: 9, spread: 1.8 },
      { method: 'POST', route: '/api/links', share: 0.05, median: 35, spread: 2 },
    ],
    jobs: [],
    metrics: [],
    limits: [],
    email: false,
    realtime: false,
    db: true,
    storage: [],
    sdk: '0.9.2',
    stages: ['prod'],
  },
  // Registered, and never deployed.
  {
    record: record(
      'moodboard',
      'Reference images for the lab’s projects',
      'design-lab',
      'sam-ferris',
      T0 - 25 * MIN,
    ),
    peak: 0,
    routes: [],
    jobs: [],
    metrics: [],
    limits: [],
    email: false,
    realtime: false,
    db: true,
    storage: ['images'],
    sdk: '0.15.0',
    stages: [],
  },
];

export const findApp = (name: string): DemoApp | undefined => APPS.find((a) => a.record.name === name);

export const STAGE_DEPLOYMENTS: Record<
  string,
  ReadonlyArray<{
    at: number;
    commit: string;
    message: string;
    status?: DeploymentRecord['status'];
    /** Its SDK, when it isn't the one the app now has. */
    sdk?: string;
    /** Who ran `plat deploy`, when CI (or a preview's author) didn't. */
    actor?: string;
  }>
> = {
  'atlas/prod': [
    { at: T0 - 3 * HOUR, commit: '4f2c1a90e1', message: 'Rank exact title matches first' },
    { at: INCIDENT.to, commit: 'c27d4b8a31', message: 'Guard missing feed URL' },
    { at: INCIDENT.from, commit: '9ab31e07c2', message: 'Refresh sources in parallel' },
    { at: T0 - 2.2 * DAY, commit: '16a0f3e9d4', message: 'Show source health in the list' },
    { at: T0 - 5 * DAY, commit: '7d9e2b1f05', message: 'Bump SDK to 0.15.0', actor: 'jo-marsh' },
    {
      at: T0 - 16 * DAY,
      commit: '3be9907d5c',
      message: 'Index items by tag',
      sdk: '0.14.1',
      status: 'rolled_back',
    },
    { at: T0 - 19 * DAY, commit: 'a2c6f10e94', message: 'Store covers as WebP', sdk: '0.14.1' },
  ],
  'atlas/pr-41': [
    { at: T0 - 6 * HOUR, commit: 'e81b2d04aa', message: 'Add source health column' },
    { at: T0 - 26 * HOUR, commit: '77c0a1f3b2', message: 'Try a wider search index', status: 'failed' },
    { at: T0 - 50 * HOUR, commit: '5f1d77ab0c', message: 'Record when a source last answered' },
  ],
  'notes/prod': [
    { at: T0 - 9 * HOUR, commit: 'b3c91d2e77', message: 'Debounce cursor updates' },
    { at: T0 - 3 * DAY, commit: '5a0e44c9f1', message: 'Keep notes in one table' },
    { at: T0 - 11 * DAY, commit: '8d20b6f4aa', message: 'Show who else is editing', sdk: '0.14.1' },
  ],
  'inbox/prod': [
    { at: T0 - 30 * HOUR, commit: '2c7f0e1a9b', message: 'Retry sends on throttling' },
    { at: T0 - 20 * DAY, commit: '91e4d0c3b8', message: 'Send the digest on Mondays' },
  ],
  'shortlinks/prod': [{ at: T0 - 12 * DAY, commit: '0d5be8c412', message: 'Count clicks per link' }],
};

/** When atlas went back from 'Index items by tag' to the deployment before it, until the next one. */
export const ROLLED_BACK = {
  app: 'atlas',
  stage: 'prod',
  at: T0 - 16 * DAY + 40 * MIN,
  by: 'jo-marsh',
} as const;

/** The parts the CLI built, at once, with how long each took. */
function buildOf(app: DemoApp, at: number): BuildStep[] {
  const ms = (median: number, salt: number) => Math.round(median * (0.8 + 0.5 * noise(at, salt)));
  const around = (n: number, salt: number) => (n * (0.97 + 0.06 * noise(at, salt))).toFixed(1);
  const files = 24 + app.record.name.length * 3;
  return [
    {
      name: 'server',
      ms: ms(640, 302),
      note: `${around(1.4, 303)} MB of code, ${around(412, 304)} kB zipped`,
    },
    ...(app.jobs.length
      ? [
          {
            name: 'worker',
            ms: ms(520, 305),
            note: `${around(1.2, 306)} MB of code, ${around(368, 307)} kB zipped`,
          },
        ]
      : []),
    { name: 'static', ms: ms(4_800, 308), note: `${files} files, ${around(1.7, 309)} MB zipped` },
  ];
}

const CROCKFORD = '0123456789abcdefghjkmnpqrstvwxyz';

/** The day the demo's ids count time from, so an id is the same on every start of the server. */
const ID_EPOCH = Date.UTC(2026, 10, 20);

/**
 * An id shaped like a real one (`newDeploymentId`: `d`, ten characters of time, sixteen random),
 * with the deployment's offset from T0 for its time and a hash of where it sits for the rest, so
 * tests and screenshots can name it.
 */
function demoDeploymentId(app: string, stage: string, index: number, at: number): string {
  let ts = Math.floor(ID_EPOCH + at - T0);
  let time = '';
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[ts % 32]! + time;
    ts = Math.floor(ts / 32);
  }
  // FNV-1a over the place, then xorshift for each character.
  let h = 0x811c9dc5;
  for (const c of `${app}/${stage}/${index}`) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193);
  let rand = '';
  for (let i = 0; i < 16; i++) {
    h ^= h << 13;
    h ^= h >>> 17;
    h ^= h << 5;
    rand += CROCKFORD[(h >>> 0) % 32];
  }
  return `d${time}${rand}`;
}

const BUILD_FAILURE = 'build failed: search index exceeds the 10 MB bundle limit';

export function deploymentsOf(app: string, stage?: string): DeploymentRecord[] {
  const stages = stage ? [stage] : (findApp(app)?.stages ?? []);
  return stages
    .flatMap((s) =>
      (STAGE_DEPLOYMENTS[`${app}/${s}`] ?? []).map((d, i) => ({
        id: demoDeploymentId(app, s, i, d.at),
        app,
        stage: s,
        status: d.status ?? 'succeeded',
        actor: d.actor ?? (s === 'prod' ? `ci:example/${app}` : 'demo'),
        commit: d.commit,
        ref: s === 'prod' ? 'refs/heads/main' : `refs/pull/${s.slice(3)}/merge`,
        message: d.message,
        sdk: d.sdk ?? findApp(app)!.sdk,
        // A CLI times its build since the release whose SDK counts its uses.
        ...(countsUses(d.sdk ?? findApp(app)!.sdk) ? { build: buildOf(findApp(app)!, d.at) } : {}),
        compute: app === 'shortlinks' || s !== 'prod' ? ('request' as const) : ('instance' as const),
        url: `https://${s === 'prod' ? app : `${app}--${s}`}.example.com`,
        events: [
          { ts: d.at - 70_000, level: 'info' as const, msg: 'artifacts uploaded' },
          // A failure is the last thing in its log, and the route stays where it was.
          ...(d.status === 'failed'
            ? [{ ts: d.at - 40_000, level: 'error' as const, msg: BUILD_FAILURE }]
            : [
                {
                  ts: d.at - 40_000,
                  level: 'info' as const,
                  msg: 'server updated',
                  resource: `function ${app}--${s}`,
                },
                { ts: d.at - 5_000, level: 'info' as const, msg: 'route switched' },
              ]),
        ],
        createdAt: new Date(d.at - 90_000).toISOString(),
        startedAt: new Date(d.at - 80_000).toISOString(),
        finishedAt: new Date(d.at).toISOString(),
        ...(d.status === 'failed' ? { error: BUILD_FAILURE } : {}),
      })),
    )
    .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * A stage's deployments that went live, newest first, with when each did. Every request line
 * asks for its `rev`, so these are built once rather than as records each time (no new one is
 * deployed while the demo runs), and a rollback made in it is put before them.
 */
const liveDeployments = new Map<
  string,
  ReadonlyArray<{ readonly at: number; readonly deployment: DeploymentRecord }>
>();

/** What the stage serves from `at` on: a rollback's target, until the demo is seeded again. */
export function serveFrom(app: string, stage: string, id: string, at: number): void {
  const deployment = deploymentsOf(app, stage).find((d) => d.id === id);
  // Asked first, so the ones before are there to put it before.
  liveAt(app, stage, at);
  const key = `${app}/${stage}`;
  if (deployment) liveDeployments.set(key, [{ at, deployment }, ...liveDeployments.get(key)!]);
}

/** Every stage serves its newest deployment again. */
export const resetServed = (): void => liveDeployments.clear();

/** The deployment live at `ts`; none before the first. */
export function liveAt(app: string, stage: string, ts: number): DeploymentRecord | undefined {
  const key = `${app}/${stage}`;
  let live = liveDeployments.get(key);
  if (!live) {
    live = deploymentsOf(app, stage)
      .filter(wentLive)
      .map((d) => ({ at: Date.parse(d.finishedAt ?? d.createdAt), deployment: d }));
    const { at } = ROLLED_BACK;
    const back = live.findIndex((d) => d.at <= at);
    if (app === ROLLED_BACK.app && stage === ROLLED_BACK.stage)
      live = live.toSpliced(back, 0, { at, deployment: live[back + 1]!.deployment });
    liveDeployments.set(key, live);
  }
  return live.find((d) => d.at <= ts)?.deployment;
}

/** The live deployment's id at `ts`, for `rev` fields. */
export const revAt = (app: string, stage: string, ts: number): string =>
  liveAt(app, stage, ts)?.id ?? 'dep_unknown';

export function stagesOf(app: DemoApp): StageRecord[] {
  return app.stages.map((s) => {
    const deps = deploymentsOf(app.record.name, s);
    const [live, before] = deps.filter((d) => d.status === 'succeeded');
    const host = s === 'prod' ? `${app.record.name}.example.com` : `${app.record.name}--${s}.example.com`;
    return {
      app: app.record.name,
      stage: s,
      host,
      url: `https://${host}`,
      status: 'active',
      preview: s !== 'prod',
      ...(live ? { currentDeployment: live.id } : {}),
      ...(before ? { previousDeployment: before.id } : {}),
      compute: app.record.name === 'shortlinks' || s !== 'prod' ? 'request' : 'instance',
      // A preview is made by its first deployment.
      createdAt: (s === 'prod' ? undefined : deps.at(-1)?.createdAt) ?? app.record.createdAt,
      updatedAt: live?.finishedAt ?? app.record.createdAt,
    };
  });
}

// ---------------------------------------------------------------------------
// Traffic
// ---------------------------------------------------------------------------

const EDGES = [0, ...LATENCY_BUCKETS_MS, Number.POSITIVE_INFINITY];

function erf(x: number): number {
  const s = Math.sign(x);
  const a = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * a);
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-a * a);
  return s * y;
}

/** The share of a log-normal spread at or below `x`. */
export const lnCdf = (x: number, mu: number, sigma: number) =>
  x <= 0
    ? 0
    : x === Number.POSITIVE_INFINITY
      ? 1
      : 0.5 * (1 + erf((Math.log(x) - mu) / (sigma * Math.SQRT2)));

/** Requests up to this many are each drawn from the distribution; more are spread by expected share. */
const SAMPLED_UP_TO = 64;

/**
 * `count` requests spread over the latency buckets for a median and
 * p95/median spread. With a `seed`, a handful of requests are each drawn
 * from the distribution (Box–Muller over `noise`), so a quiet route's
 * minutes land across the buckets as real ones do; rounding expected shares
 * would put every lone request in the likeliest bucket and pin an hour's
 * p95 to that bucket's bound. More requests than that, or no seed, are
 * spread by share, the largest remainders taking what rounding down leaves,
 * so the buckets always add up to `count`.
 */
export function histogramFor(
  count: number,
  median: number,
  spread: number,
  seed?: { readonly ts: number; readonly salt: number },
): number[] {
  const mu = Math.log(median);
  const sigma = Math.log(spread) / 1.645;
  if (seed && count <= SAMPLED_UP_TO) {
    const hist = Array.from({ length: EDGES.length - 1 }, () => 0);
    for (let i = 0; i < count; i++) {
      const u = 1 - noise(seed.ts, seed.salt + 2 * i);
      const v = noise(seed.ts, seed.salt + 2 * i + 1);
      const ms = Math.exp(mu + sigma * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v));
      hist[latencyBucket(ms)]!++;
    }
    return hist;
  }
  const shares = EDGES.slice(0, -1).map(
    (lo, i) => count * (lnCdf(EDGES[i + 1]!, mu, sigma) - lnCdf(lo, mu, sigma)),
  );
  const hist = shares.map(Math.floor);
  const left = count - hist.reduce((n, c) => n + c, 0);
  shares
    .map((share, i) => ({ i, rest: share - Math.floor(share) }))
    .toSorted((a, b) => b.rest - a.rest)
    .slice(0, left)
    .forEach(({ i }) => hist[i]!++);
  return hist;
}

export interface MinuteRoute {
  readonly req: number;
  readonly s2xx: number;
  readonly s3xx: number;
  readonly s4xx: number;
  readonly s5xx: number;
  readonly hist: number[];
  readonly cold: number;
}

const DEPLOY_TIMES = Object.values(STAGE_DEPLOYMENTS).flatMap((ds) => ds.map((d) => d.at));

/**
 * One route's requests on `stage` in the minute starting at `ts`; `hist` is
 * left empty unless `withHist`.
 */
export function routeMinute(
  app: DemoApp,
  route: DemoRoute,
  ts: number,
  stage: string,
  withHist = true,
): MinuteRoute {
  const salt = route.route.length * 31 + route.method.length;
  const rate = app.peak * stageScale(stage) * route.share * diurnal(ts) * (0.75 + 0.5 * noise(ts, salt));
  const req = Math.max(0, Math.round(rate + noise(ts, salt + 1) - 0.5));
  const broken = route.broken && inIncident(ts);
  const s5xx = broken
    ? Math.round(req * (0.45 + 0.3 * noise(ts, salt + 2)))
    : noise(ts, salt + 3) < 0.001 * req
      ? 1
      : 0;
  const s4xx = Math.min(req - s5xx, noise(ts, salt + 4) < 0.02 * req ? 1 : 0);
  const s3xx = route.route === '/' ? Math.round((req - s5xx - s4xx) * 0.1) : 0;
  const slow = broken ? 2.3 : inIncident(ts) && route.route === '/api/search' ? 3 : 1;
  const median = route.median * slow * (0.9 + 0.2 * noise(ts, salt + 5));
  const deployed = DEPLOY_TIMES.some((at) => ts >= at && ts < at + 3 * MIN);
  return {
    req,
    s2xx: req - s5xx - s4xx - s3xx,
    s3xx,
    s4xx,
    s5xx,
    hist: withHist
      ? histogramFor(req, median, route.spread * (broken ? 1.4 : 1), { ts, salt: salt + 100 })
      : [],
    cold: req > 0 && (deployed || noise(ts, salt + 6) < 0.01) ? 1 : 0,
  };
}

export function sumMinutes(parts: readonly MinuteRoute[]): MinuteRoute {
  const hist = Array.from({ length: EDGES.length - 1 }, (_, i) =>
    parts.reduce((n, p) => n + (p.hist[i] ?? 0), 0),
  );
  const sum = (k: 'req' | 's2xx' | 's3xx' | 's4xx' | 's5xx' | 'cold') => parts.reduce((n, p) => n + p[k], 0);
  return {
    req: sum('req'),
    s2xx: sum('s2xx'),
    s3xx: sum('s3xx'),
    s4xx: sum('s4xx'),
    s5xx: sum('s5xx'),
    cold: sum('cold'),
    hist,
  };
}

/**
 * A stage's traffic in a bucket: each minute is summed for buckets up to an
 * hour; longer ones sample 30 minutes and scale, which keeps a 30-day query
 * fast.
 */
export function bucketTraffic(
  app: DemoApp,
  routes: readonly DemoRoute[],
  from: number,
  step: number,
  stage: string,
): MinuteRoute {
  const minutes = Math.max(1, Math.round(step / MIN));
  // Buckets up to an hour are read minute by minute: sampling them would miss a preview's rare 5xx,
  // so its hourly 5xx rate would read 0% beside counts that show them.
  const sample = Math.min(minutes, 60);
  const stride = minutes / sample;
  const parts: MinuteRoute[] = [];
  const last = nowMinute();
  for (let i = 0; i < sample; i++) {
    const ts = from + Math.floor(i * stride) * MIN;
    if (ts > last) break;
    for (const r of routes) parts.push(routeMinute(app, r, ts, stage));
  }
  const total = sumMinutes(parts);
  if (stride === 1) return total;
  const scale = (n: number) => Math.round(n * stride);
  return {
    req: scale(total.req),
    s2xx: scale(total.s2xx),
    s3xx: scale(total.s3xx),
    s4xx: scale(total.s4xx),
    s5xx: scale(total.s5xx),
    cold: scale(total.cold),
    hist: total.hist.map(scale),
  };
}

/**
 * The router serves a page's files as well as its API calls: about this many edge requests for
 * each the server handles, and `PAGE_VIEW_SHARE` of those load a page.
 */
export const EDGE_PER_SERVER_REQUEST = 4;
export const PAGE_VIEW_SHARE = 0.15;

export const pct = (hist: readonly number[], p: number) => percentile(hist, p);

/**
 * When a demo cron fires in `from`..`to` (up to now), oldest first. Its
 * schedule is `M H * * D`, each of the three a number or `*`: enough for the
 * demo's daily, hourly and weekly crons.
 */
export function cronRuns(schedule: string, from: number, to: number): number[] {
  const [minute, hour, , , weekday] = schedule.split(' ');
  const matches = (field: string | undefined, value: number) => field === '*' || Number(field) === value;
  const out: number[] = [];
  const end = Math.min(to, nowMinute() + MIN);
  for (let t = Math.ceil(from / HOUR) * HOUR - HOUR; t < end; t += HOUR) {
    const at = t + Number(minute) * MIN;
    const d = new Date(at);
    if (at >= from && at < end && matches(hour, d.getUTCHours()) && matches(weekday, d.getUTCDay()))
      out.push(at);
  }
  return out;
}

type DemoJob = DemoApp['jobs'][number];

/** A job's runs in a window, and how many of them failed. */
export interface JobRuns {
  readonly ok: number;
  readonly error: number;
}

/**
 * A run's chance of failing at `ts`. Only atlas's refresh fails: through the
 * incident, while the feed host is rate-limiting it, and now and then at
 * other times (the host's 429s, the Errors page's `fp_fetch429`).
 */
function failShare(job: DemoJob, ts: number): number {
  if (job.name !== 'refresh') return 0;
  if (inIncident(ts)) return 0.4;
  return inThrottled(ts) ? 0.8 : 0.002;
}

/**
 * One run of a job: when it finished, whether it failed, and how long it took (ms); and which of
 * the minute's runs it is, which its trace is made from.
 */
export interface JobRun {
  readonly at: number;
  readonly failed: boolean;
  readonly dur: number;
  readonly index: number;
}

/**
 * A job's runs on `stage` in the minute starting at `ts`, up to now, oldest
 * first: a cron's when its schedule says, the rest about `perHour`, busier
 * some hours than others; a preview runs a few of prod's (`stageScale`).
 * Each run has its own duration, so a run is as long in a day's figure as in
 * its chart's bucket. Every jobs answer, log line and alert reads these, so
 * a day's total, its buckets and the failed-runs chart agree.
 */
export function jobRunsAt(job: DemoJob, ts: number, stage: string): JobRun[] {
  if (ts > nowMinute()) return [];
  const salt = job.name.length * 17;
  const k = stageScale(stage);
  if (k < 1 && noise(ts, job.name.length + 40) >= k) return [];
  let runs: number;
  if (job.schedule) runs = cronRuns(job.schedule, ts, ts + MIN).length;
  else {
    const rate = (job.perHour / 60) * (0.7 + 0.6 * noise(Math.floor(ts / HOUR) * HOUR, salt));
    runs = Math.floor(rate) + (noise(ts, salt + 1) < rate - Math.floor(rate) ? 1 : 0);
  }
  const share = failShare(job, ts);
  const sigma = Math.log(2.4) / 1.645;
  const now = Date.now();
  return Array.from({ length: runs }, (_, i) => {
    const failed = noise(ts, salt + 2 + 3 * i) < share;
    // Box–Muller over two hashes; failed runs wait out their retries, so they take longer.
    const u = 1 - noise(ts, salt + 60 + 2 * i);
    const v = noise(ts, salt + 61 + 2 * i);
    const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    return {
      at: ts + Math.floor(noise(ts, salt + 3 + 3 * i) * 59_000),
      failed,
      dur: Math.max(1, Math.round(job.median * (failed ? 1.8 : 1) * Math.exp(sigma * z))),
      index: i,
    };
  })
    .filter((r) => r.at <= now)
    .toSorted((a, b) => a.at - b.at);
}

export function jobMinute(job: DemoJob, ts: number, stage: string): JobRuns {
  const runs = jobRunsAt(job, ts, stage);
  const error = runs.filter((r) => r.failed).length;
  return { ok: runs.length - error, error };
}

/** The minutes of `from`..`to` a job may have run in: a cron's few, or every one. */
function jobMinutes(job: DemoJob, from: number, to: number): number[] {
  const end = Math.min(to, nowMinute() + MIN);
  return job.schedule
    ? cronRuns(job.schedule, from, end)
    : Array.from({ length: Math.max(0, Math.ceil((end - from) / MIN)) }, (_, i) => from + i * MIN);
}

/**
 * A job's runs on `stage` in `from`..`from + step` (up to now): how many
 * succeeded and failed, their durations' histogram, those summed (`dur`) and
 * when the last one finished (`last`, 0 for none), as the platform's job
 * rollups keep them.
 */
export function jobBucket(
  job: DemoJob,
  from: number,
  step: number,
  stage: string,
): JobRuns & { hist: number[]; dur: number; last: number } {
  let ok = 0;
  let error = 0;
  let dur = 0;
  let last = 0;
  const hist = Array.from({ length: EDGES.length - 1 }, () => 0);
  for (const t of jobMinutes(job, from, from + step)) {
    for (const run of jobRunsAt(job, t, stage)) {
      if (run.failed) error++;
      else ok++;
      dur += run.dur;
      last = Math.max(last, run.at);
      hist[latencyBucket(run.dur)]!++;
    }
  }
  return { ok, error, hist, dur, last };
}

/** When a job's runs on `stage` failed in `from`..`to`, oldest first. */
export function jobFailures(job: DemoJob, from: number, to: number, stage: string): number[] {
  return jobMinutes(job, from, to).flatMap((t) =>
    jobRunsAt(job, t, stage)
      .filter((r) => r.failed && r.at < to)
      .map((r) => r.at),
  );
}

// ---------------------------------------------------------------------------
// Cost
// ---------------------------------------------------------------------------

/**
 * Each app's server compute a month in either mode (the Cost page's
 * estimates, before the free tier) and the rest of its cost a day (table,
 * storage, mail). An app's days are the mode it runs in plus the rest, so its
 * month to date is in line with the estimate it's shown beside.
 */
export const APP_COSTS: Readonly<Record<string, { request: number; instance: number; rest: number }>> = {
  atlas: { request: 3.9, instance: 2.6, rest: 0.02 },
  notes: { request: 2.9, instance: 2.5, rest: 0.012 },
  inbox: { request: 0.55, instance: 2.45, rest: 0.02 },
  shortlinks: { request: 0.04, instance: 2.1, rest: 0.001 },
};

/** The mode an app's prod runs in: shortlinks is quiet enough for request mode, the rest keep an instance. */
export const prodCompute = (app: string): 'request' | 'instance' =>
  app === 'shortlinks' ? 'request' : 'instance';

/** Until this month began, atlas's search read its whole table each time: what that cost on `day`. */
const scansUsd = (app: string, day: number): number => {
  const now = new Date();
  return app === 'atlas' && day < Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)
    ? 0.035 * (0.9 + 0.2 * noise(day, 5))
    : 0;
};

/** What an app cost on the UTC day starting at `day`, in USD. */
export function appCostUsd(app: string, day: number): number {
  const c = APP_COSTS[app];
  const base = c ? c[prodCompute(app)] / 30 + c.rest : 0.01;
  return Math.round((base * (0.8 + 0.4 * noise(day, 3)) + scansUsd(app, day)) * 1000) / 1000;
}

/** The shared platform's cost on a day: its table, bucket, functions and edge. */
export const sharedCostUsd = (day: number): number => Math.round(appCostUsd('platform', day) * 25_000) / 1000;

/** The apps AWS bills for: one that never deployed has nothing running. */
const billed = () => APPS.filter((a) => a.stages.length > 0);

/** The account's cost on a day: the platform's and every app's, so the parts add up. */
export const accountCostUsd = (day: number): number =>
  Math.round((sharedCostUsd(day) + billed().reduce((n, a) => n + appCostUsd(a.record.name, day), 0)) * 1000) /
  1000;

/** Where an app's cost beyond its compute goes, as shares by Cost Explorer's service names. */
const REST_OF: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  atlas: {
    'Amazon DynamoDB': 0.4,
    'Amazon Simple Storage Service': 0.27,
    AmazonCloudWatch: 0.18,
    'Amazon Simple Queue Service': 0.1,
    'Amazon EventBridge': 0.05,
  },
  notes: { 'Amazon DynamoDB': 0.55, 'AWS AppSync': 0.45 },
  inbox: {
    'Amazon DynamoDB': 0.2,
    'Amazon Simple Storage Service': 0.45,
    'Amazon Simple Email Service': 0.35,
  },
  shortlinks: { 'Amazon DynamoDB': 1 },
};
const REST_OF_PLATFORM = {
  AmazonCloudWatch: 0.38,
  'Amazon CloudFront': 0.27,
  'Amazon DynamoDB': 0.14,
  'Amazon Simple Storage Service': 0.09,
  'Amazon Route 53': 0.07,
  'AWS Key Management Service': 0.05,
};

const split = (usd: number, shares: Readonly<Record<string, number>>) =>
  Object.fromEntries(
    Object.entries(shares).map(([service, share]) => [service, Math.round(usd * share * 10_000) / 10_000]),
  );

/** An app's cost on a day by AWS service: its compute, and the rest as it uses them. */
export function appCostServices(app: string, day: number): Record<string, number> {
  const scans = Math.round(scansUsd(app, day) * 10_000) / 10_000;
  const usd = appCostUsd(app, day) - scans;
  const c = APP_COSTS[app];
  if (!c) return split(usd, { 'Amazon DynamoDB': 1 });
  const compute = c[prodCompute(app)] / 30;
  const share = compute / (compute + c.rest);
  const rest = split(usd * (1 - share), REST_OF[app] ?? { 'Amazon DynamoDB': 1 });
  return {
    ...split(usd, { 'AWS Lambda': share }),
    ...rest,
    ...(scans === 0 ? {} : { 'Amazon DynamoDB': (rest['Amazon DynamoDB'] ?? 0) + scans }),
  };
}

export const sharedCostServices = (day: number): Record<string, number> =>
  split(sharedCostUsd(day), REST_OF_PLATFORM);

/** The account's cost by service: the platform's and every app's, added up. */
export function accountCostServices(day: number): Record<string, number> {
  const all: Record<string, number> = {};
  const parts = [sharedCostServices(day), ...billed().map((a) => appCostServices(a.record.name, day))];
  for (const [service, usd] of parts.flatMap(Object.entries<number>))
    all[service] = Math.round(((all[service] ?? 0) + usd) * 10_000) / 10_000;
  return all;
}
