/**
 * Browser analytics (`plat.config.ts` `analytics`): the agent the deploy
 * injects into every HTML page, the beacons it sends to the app's own host,
 * and what the shared ingest function (`platformNames.analyticsFunction`)
 * makes of them. Shared by the SDK's agent, the engine, the router, the
 * ingest, `plat dev` and the control plane, so it stays isomorphic and free
 * of Effect.
 *
 *   page    <script async src="/__platform/page.<hash>.js" data-rev=… data-flags=…>
 *   agent   POST /__platform/page         a `Beacon` (text/plain JSON, ≤ 64 KB)
 *           POST /__platform/page/frames  one gzipped replay chunk (`?sid=&seq=&start=`)
 *   router  → the ingest's function URL, with `ANALYTICS_ORIGIN_HEADER` and the stage from the route
 *   ingest  → telemetry lines (`view`, `leave`, `track`, `err`, `call`, `exposure`, `replay`) in the
 *             stage's `browser` log group; a view answers `ViewResponse`
 *
 * Paths and file names avoid every word ad-block lists match on (analytics,
 * collect, track, rum, telemetry, stats, web-vitals, rrweb): EasyPrivacy
 * blocks paths on any domain, so same-origin alone isn't enough.
 */

/** The agent's script, by content hash: `/__platform/page.<hash>.js`. */
export const AGENT_PATH_PREFIX = '/__platform/page.';
/** Where the router finds an agent file in the sites bucket: `_platform/page.<hash>.js` (no app name starts with `_`). */
export const AGENT_SITES_PREFIX = '_platform/';
/** Beacons. */
export const BEACON_PATH = '/__platform/page';
/**
 * Replay chunks: `?sid=<sid>&seq=<seq>&start=<epoch ms of the chunk's first event>`, the body a
 * gzipped JSON array of rrweb events. `seq` is `n * 1000 + i`: `n` is `ViewResponse.n` of the view
 * whose page started recording, `i` the chunk's place in that page's recording (0-998), so the pages
 * of a multi-page session never reuse one and sort in order.
 */
export const REPLAY_PATH = '/__platform/page/frames';
/** A recording's chunk numbers per page: `seq` is `n * REPLAY_SEQ_PER_PAGE + i`. */
export const REPLAY_SEQ_PER_PAGE = 1000;

/**
 * The router's `x-platform-host` for an agent file, in place of the host: its
 * key is the same for every app, so every host shares one cache entry. No
 * routed host has this value.
 */
export const AGENT_CACHE_HOST = '__agent';

/** The agent script's URL path for a content hash. */
export const agentPath = (hash: string): string => `${AGENT_PATH_PREFIX}${hash}.js`;
/** Its key in the sites bucket. */
export const agentSitesKey = (hash: string): string => `${AGENT_SITES_PREFIX}page.${hash}.js`;

/**
 * The value the router sends the ingest with every beacon, from the
 * `ANALYTICS_KVS_KEY` entry: the ingest's function URL takes requests from
 * anyone, so it answers 403 to any without it. A viewer's copy is deleted first.
 */
export const ANALYTICS_ORIGIN_HEADER = 'x-platform-origin';
/** The app and stage a beacon is for, set by the router from the route record (viewer copies are replaced). */
export const ANALYTICS_APP_HEADER = 'x-platform-app';
export const ANALYTICS_STAGE_HEADER = 'x-platform-stage';
/** The stage's replay share (`RouteRecord.an.r`), when it records replays. */
export const ANALYTICS_REPLAY_HEADER = 'x-platform-replay';

/**
 * The route store entry the router reads for beacons: the ingest's function
 * URL domain and the secret it expects. Written by the platform deploy.
 */
export const ANALYTICS_KVS_KEY = '__platform/analytics';
export interface AnalyticsKvsEntry {
  /** The ingest function URL's domain. */
  o: string;
  /** The secret (`ANALYTICS_ORIGIN_HEADER`). */
  k: string;
}

/**
 * Sent by the agent on every same-origin call, with a W3C `traceparent`: the
 * SDK writes it on the call's `req` line (`sid`), so a session's timeline
 * reads its API calls from the server's own lines.
 */
export const SESSION_HEADER = 'x-platform-session';
/** A session id (`ViewResponse.sid`, `SESSION_HEADER`): 16 lowercase hex characters. */
export const SESSION_ID_PATTERN = /^[0-9a-f]{16}$/;

/** A page view more than this long after the session's last one starts a new session. */
export const SESSION_IDLE_MS = 30 * 60_000;
/** No session lasts longer. */
export const SESSION_MAX_MS = 24 * 3_600_000;
/** A session stops counting as a bounce once a page has been visible this long. */
export const BOUNCE_ENGAGED_MS = 10_000;
/** Sessions are split into this many sample buckets (`sb` on view lines), so big queries can sample. */
export const SAMPLE_BUCKETS = 100;

/** Beacon limits, enforced by the agent and again by the ingest. */
export const BEACON_LIMITS = {
  /** Bytes per beacon (the browser's keepalive quota is 64 KiB in flight). */
  bytes: 60_000,
  events: 50,
  /** `track()` props per event, and their JSON size. */
  props: 20,
  propsBytes: 1_024,
  /** Characters kept of any string (paths, messages, selectors). */
  string: 1_000,
  /** Characters kept of a stack. */
  stack: 8_000,
  /** Errors per page view. */
  errorsPerView: 20,
  /** Replay: bytes per chunk, and the longest a session is recorded. */
  replayChunkBytes: 1_000_000,
  replayMs: 3_600_000,
} as const;

/** Event names `track()` takes: declared in `analytics.events`. Names starting with `$` are the platform's. */
export const ANALYTICS_EVENT_PATTERN = /^[a-zA-Z][a-zA-Z0-9._:-]{0,63}$/;
export const ANALYTICS_EVENT_MESSAGE =
  'must be 1-64 chars of letters, digits, . _ : -, starting with a letter';
/** The platform's own events (frustration signals), counted like declared ones. */
export const SYSTEM_EVENTS = ['$rage_click', '$dead_click'] as const;

export type TrackProps = Readonly<Record<string, string | number | boolean>>;

// ---------------------------------------------------------------------------
// Beacons (agent → ingest)
// ---------------------------------------------------------------------------

export interface Utm {
  source?: string;
  medium?: string;
  campaign?: string;
  term?: string;
  content?: string;
}

/** A page loaded or an SPA route changed. */
export interface BeaconView {
  t: 'view';
  ts: number;
  /** This view's id (16 hex), also its span id in `trace`. */
  view: string;
  /** The view's trace (32 hex): API calls made while it loads share it. */
  trace: string;
  /** Path without query or fragment. */
  path: string;
  /** The referrer's host, only when it isn't this site. */
  ref?: string;
  utm?: Utm;
  /** Screen width in CSS px. */
  sw?: number;
  /** Navigation timing of a page load (not SPA views), ms. */
  ttfb?: number;
  fcp?: number;
}

/**
 * Time on a view: sent when it ends (the next route change, or pagehide),
 * each time the page is hidden (mobile browsers may never fire pagehide),
 * and once it passes `BOUNCE_ENGAGED_MS` visible. A view can so have several,
 * which add up: `ms`, `rage` and `dead` count since the view's previous
 * leave, `scroll` is the deepest so far, and each vital comes at most once
 * per view (in the first leave after web-vitals reports it, other than the
 * `engaged` one).
 */
export interface BeaconLeave {
  t: 'leave';
  ts: number;
  view: string;
  path: string;
  /** Ms the page was visible since the view's previous leave. */
  ms: number;
  /** Deepest scroll reached in the view so far, 0–100. */
  scroll?: number;
  lcp?: number;
  inp?: number;
  cls?: number;
  /** CSS selectors of what each vital points at (web-vitals attribution). */
  lcpEl?: string;
  inpEl?: string;
  clsEl?: string;
  /** Rage and dead clicks since the view's previous leave (each also a `$rage_click`/`$dead_click` track with `el`). */
  rage?: number;
  dead?: number;
  /** This view passed `BOUNCE_ENGAGED_MS` visible (the agent says so once per view). */
  engaged?: true;
}

export interface BeaconTrack {
  t: 'track';
  ts: number;
  view?: string;
  name: string;
  props?: TrackProps;
}

export interface BeaconError {
  t: 'err';
  ts: number;
  view?: string;
  path: string;
  name: string;
  message: string;
  stack?: string;
  /** `window.onerror`, `unhandledrejection` or `captureError()`. */
  via: 'error' | 'rejection' | 'capture';
}

/** A same-origin call that failed in the browser. */
export interface BeaconCall {
  t: 'call';
  ts: number;
  view?: string;
  method: string;
  path: string;
  /** HTTP status, or 0 when no response arrived. */
  status: number;
  ms: number;
  reason: 'network' | 'abort' | 'timeout' | 'http';
  trace?: string;
}

/** A flag was read in the browser (once per view and flag). */
export interface BeaconExposure {
  t: 'exposure';
  ts: number;
  view?: string;
  flag: string;
  variant: string;
}

export type BeaconEvent = BeaconView | BeaconLeave | BeaconTrack | BeaconError | BeaconCall | BeaconExposure;

/** The body of `POST BEACON_PATH`, sent as `text/plain` JSON. */
export interface Beacon {
  v: 1;
  /** The deployment the page came from (`data-rev` on the script tag). */
  rev: string;
  /** The session the page is in, once a view answered one. */
  sid?: string;
  /** `navigator.webdriver`: an automated browser (CI's Playwright), whose beacons are dropped. */
  wd?: true;
  e: readonly BeaconEvent[];
}

/** What the ingest answers a beacon holding a view (else 204). */
export interface ViewResponse {
  sid: string;
  /** The view's place in its session (1 = it started the session). */
  n: number;
  /** Every declared flag's value for this session or user. */
  flags?: Record<string, boolean | string>;
  /** Record this session's replay (the stage records replays and the session is sampled). */
  replay?: true;
}

// ---------------------------------------------------------------------------
// Attribution
// ---------------------------------------------------------------------------

export const CHANNELS = ['direct', 'search', 'social', 'ai', 'email', 'paid', 'referral'] as const;
export type Channel = (typeof CHANNELS)[number];

const SEARCH =
  /(^|\.)(google|bing|duckduckgo|yahoo|baidu|yandex|ecosia|startpage|qwant|search\.brave|kagi)\./;
const SOCIAL =
  /(^|\.)(facebook|fb|instagram|twitter|x|t|linkedin|lnkd|reddit|youtube|tiktok|pinterest|threads|bsky|mastodon|news\.ycombinator|discord|whatsapp|telegram)\.(com|co|in|app|social|net|me|org)$/;
const AI =
  /(^|\.)(chatgpt\.com|chat\.openai\.com|perplexity\.ai|claude\.ai|gemini\.google\.com|copilot\.microsoft\.com|you\.com|phind\.com)$/;
const PAID_MEDIUM = /^(cpc|ppc|paid|paidsearch|paid_search|paid-social|paidsocial|display|cpm|banner|ads?)$/i;
const EMAIL = /^(e-?mail|newsletter)$/i;

/**
 * The channel a session came from, as PostHog and GA name them: UTM tags
 * first, then the referrer's host. `ref` is absent for direct visits (and
 * for the site's own pages, which the agent leaves out).
 */
export function channelOf(ref: string | undefined, utm: Utm | undefined): Channel {
  const medium = utm?.medium ?? '';
  if (PAID_MEDIUM.test(medium)) return 'paid';
  if (EMAIL.test(medium) || EMAIL.test(utm?.source ?? '')) return 'email';
  const host = (ref ?? '').toLowerCase();
  if (!host) return utm?.source ? 'referral' : 'direct';
  if (AI.test(host)) return 'ai';
  if (SEARCH.test(host)) return 'search';
  if (SOCIAL.test(host)) return 'social';
  if (/(^|\.)mail\./.test(host) || host.startsWith('outlook.')) return 'email';
  return 'referral';
}

// ---------------------------------------------------------------------------
// Web vitals
// ---------------------------------------------------------------------------

export const VITALS = ['lcp', 'inp', 'cls', 'fcp', 'ttfb'] as const;
export type Vital = (typeof VITALS)[number];

export interface VitalSpec {
  /** Upper bounds of the histogram's buckets; the last bucket is open-ended. Includes both thresholds. */
  bounds: readonly number[];
  /** Good up to this value (inclusive). */
  good: number;
  /** Poor above this value. */
  poor: number;
  unit: 'ms' | 'score';
}

/**
 * Fixed histogram buckets per vital, so rollups add with DynamoDB `ADD`
 * (as latency's do). Each includes Google's thresholds, so the good,
 * needs-improvement and poor shares are exact.
 */
export const VITAL_SPECS: Record<Vital, VitalSpec> = {
  lcp: {
    bounds: [500, 1000, 1500, 2000, 2500, 3000, 3500, 4000, 5000, 6000, 8000, 10000, 15000, 20000],
    good: 2500,
    poor: 4000,
    unit: 'ms',
  },
  inp: {
    bounds: [50, 100, 150, 200, 250, 300, 400, 500, 600, 800, 1000, 1500, 2000, 4000],
    good: 200,
    poor: 500,
    unit: 'ms',
  },
  cls: {
    bounds: [0.01, 0.025, 0.05, 0.075, 0.1, 0.15, 0.2, 0.25, 0.3, 0.4, 0.5, 0.75, 1, 2],
    good: 0.1,
    poor: 0.25,
    unit: 'score',
  },
  fcp: {
    bounds: [500, 1000, 1500, 1800, 2000, 2500, 3000, 3500, 4000, 5000, 6000, 8000, 10000, 15000],
    good: 1800,
    poor: 3000,
    unit: 'ms',
  },
  ttfb: {
    bounds: [100, 200, 300, 400, 500, 600, 800, 1000, 1200, 1500, 1800, 2500, 4000, 6000],
    good: 800,
    poor: 1800,
    unit: 'ms',
  },
};

/** Index of the histogram bucket holding `value`. */
export function vitalBucket(vital: Vital, value: number): number {
  const { bounds } = VITAL_SPECS[vital];
  for (let i = 0; i < bounds.length; i++) if (value <= bounds[i]!) return i;
  return bounds.length;
}

/** The rollup attribute of a vital's histogram bucket: `lcp3`. */
export const vitalAttr = (vital: Vital, bucket: number): string => `${vital}${bucket}`;

export type VitalRating = 'good' | 'needs-improvement' | 'poor';

export function vitalRating(vital: Vital, value: number): VitalRating {
  const s = VITAL_SPECS[vital];
  return value <= s.good ? 'good' : value <= s.poor ? 'needs-improvement' : 'poor';
}

/**
 * A percentile from a vital's histogram (`hist[i]` = count in bucket i),
 * interpolated linearly inside the bucket that holds it; null when empty.
 */
export function vitalPercentile(vital: Vital, hist: readonly number[], p: number): number | null {
  const { bounds } = VITAL_SPECS[vital];
  const total = hist.reduce((a, b) => a + b, 0);
  if (total === 0) return null;
  const target = (p / 100) * total;
  let seen = 0;
  for (let i = 0; i <= bounds.length; i++) {
    const n = hist[i] ?? 0;
    if (n > 0 && seen + n >= target) {
      const lo = i === 0 ? 0 : bounds[i - 1]!;
      const hi = bounds[i] ?? lo * 2;
      return lo + (hi - lo) * ((target - seen) / n);
    }
    seen += n;
  }
  return bounds[bounds.length - 1]! * 2;
}

/** The good, needs-improvement and poor shares (0–1) of a vital's histogram; null when empty. */
export function vitalShares(
  vital: Vital,
  hist: readonly number[],
): { good: number; needsImprovement: number; poor: number } | null {
  const { bounds, good, poor } = VITAL_SPECS[vital];
  const total = hist.reduce((a, b) => a + b, 0);
  if (total === 0) return null;
  let g = 0;
  let p = 0;
  for (let i = 0; i <= bounds.length; i++) {
    const upper = bounds[i] ?? Number.POSITIVE_INFINITY;
    const n = hist[i] ?? 0;
    if (upper <= good) g += n;
    else if (i > 0 && bounds[i - 1]! >= poor) p += n;
  }
  return { good: g / total, needsImprovement: (total - g - p) / total, poor: p / total };
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

const ID_SEGMENT =
  /^(\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{12,}|[0-9a-hjkmnp-tv-z]{26}|(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{16,})$/i;

/**
 * `/api/todos/42` → `/api/todos/:id`: a path with its ids replaced, for rows
 * keyed by route (server requests without a matched pattern, browser pages).
 */
export function normalizePath(path: string): string {
  return path
    .split('/')
    .map((seg) => (seg && ID_SEGMENT.test(seg) ? ':id' : seg))
    .join('/');
}

/** UTC day of an epoch ms, `YYYY-MM-DD`: the visitor salt's and the daily counters' key. */
export const utcDay = (ts: number): string => new Date(ts).toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// The agent's tag
// ---------------------------------------------------------------------------

const escapeAttr = (v: string): string =>
  v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * The `<script>` the engine puts in every static HTML page and the SDK in
 * server-rendered ones. The agent reads `data-rev` (the deployment) and
 * `data-flags` (declared flags' defaults, for when it can't reach the ingest)
 * from its own tag (`document.currentScript`), and `data-mask="text"` on an
 * `e2ee` stage, whose replays record no text.
 */
export function agentScriptTag(opts: {
  path: string;
  rev: string;
  flags?: Record<string, boolean | string>;
  nonce?: string;
  /** Replays record no text (`e2ee`). */
  maskText?: boolean;
}): string {
  const attrs = [
    'async',
    `src="${escapeAttr(opts.path)}"`,
    `data-rev="${escapeAttr(opts.rev)}"`,
    ...(opts.maskText ? ['data-mask="text"'] : []),
    ...(opts.flags && Object.keys(opts.flags).length
      ? [`data-flags="${escapeAttr(JSON.stringify(opts.flags))}"`]
      : []),
    ...(opts.nonce ? [`nonce="${escapeAttr(opts.nonce)}"`] : []),
  ];
  return `<script ${attrs.join(' ')}></script>`;
}

/** Declared flags' defaults: `false`, or the first variant. */
export function flagDefaults(flags: Readonly<Record<string, { readonly variants?: readonly string[] }>>) {
  return Object.fromEntries(
    Object.entries(flags).map(([name, f]) => [name, f.variants?.[0] ?? false]),
  ) as Record<string, boolean | string>;
}

/**
 * The agent's tag goes in a page's first 64 KB or not at all, so a server
 * streaming a page holds at most this much of it.
 */
export const AGENT_TAG_WITHIN_BYTES = 65_536;

// Pure: the browser agent bundles this module, and leaves out what it doesn't use.
const LT = 0x3c;
const GT = 0x3e;
const SLASH = 0x2f;
const BANG = 0x21;
const QUESTION = 0x3f;
const DASH = 0x2d;
const EQUALS = 0x3d;

/**
 * Elements whose content a browser reads as text up to their own end tag, not
 * as markup (raw text and RCDATA, and `noscript` as a page with scripts reads
 * it): a `<body>` or `</head>` inside one isn't a tag.
 */
const TEXT_ELEMENTS = /* @__PURE__ */ new Set([
  'script',
  'style',
  'title',
  'textarea',
  'noscript',
  'xmp',
  'iframe',
  'noembed',
  'noframes',
]);

/** ASCII letters lowercased; every other byte as it is. */
const lower = (b: number) => (b >= 0x41 && b <= 0x5a ? b | 0x20 : b);
const isLetter = (b: number) => lower(b) >= 0x61 && lower(b) <= 0x7a;
const isSpace = (b: number) => b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0c || b === 0x0d;
/** Where a tag or attribute name stops. */
const endsName = (b: number) => isSpace(b) || b === SLASH || b === GT;

/**
 * Bytes `[from, to)` as lowercase ASCII, for names: only the first 16 bytes,
 * more than any name compared with has, so a longer name matches none.
 */
function nameOf(bytes: Uint8Array, from: number, to: number): string {
  let s = '';
  for (let k = from; k < to && k < from + 16; k++) s += String.fromCharCode(lower(bytes[k]!));
  return s;
}

/** Whether `bytes` at `i` start with `prefix` (exact bytes). */
function hasPrefix(bytes: Uint8Array, i: number, prefix: Uint8Array): boolean {
  for (let k = 0; k < prefix.length; k++) if (bytes[i + k] !== prefix[k]) return false;
  return true;
}

/**
 * The `>` that ends the tag whose name ends at `from`, past its attributes as
 * a browser reads them (so a `>` in a quoted value doesn't end it), and
 * whether its `src` starts with `srcPrefix`; undefined when the bytes end first.
 */
function tagEnd(
  bytes: Uint8Array,
  from: number,
  srcPrefix?: Uint8Array,
): { gt: number; hasSrc: boolean } | undefined {
  let hasSrc = false;
  let i = from;
  for (;;) {
    const b = bytes[i];
    if (b === undefined) return undefined;
    if (isSpace(b) || b === SLASH) {
      i++;
      continue;
    }
    if (b === GT) return { gt: i, hasSrc };
    // An attribute: its name (which may start with `=`), then maybe `=` and a value.
    const name = i;
    i++;
    while (bytes[i] !== undefined && !endsName(bytes[i]!) && bytes[i] !== EQUALS) i++;
    const nameEnd = i;
    while (bytes[i] !== undefined && isSpace(bytes[i]!)) i++;
    if (bytes[i] === undefined) return undefined;
    if (bytes[i] !== EQUALS) continue;
    i++;
    while (bytes[i] !== undefined && isSpace(bytes[i]!)) i++;
    const q = bytes[i];
    if (q === undefined) return undefined;
    let value: number;
    if (q === 0x22 || q === 0x27) {
      value = i + 1;
      i = bytes.indexOf(q, value);
      if (i === -1) return undefined;
      i++;
    } else {
      value = i;
      while (bytes[i] !== undefined && !isSpace(bytes[i]!) && bytes[i] !== GT) i++;
    }
    if (srcPrefix && nameOf(bytes, name, nameEnd) === 'src' && hasPrefix(bytes, value, srcPrefix))
      hasSrc = true;
  }
}

/**
 * Where the end tag `</name` closing a text element (`TEXT_ELEMENTS`) starts,
 * from `from`; -1 when the bytes end first.
 */
function textEnd(bytes: Uint8Array, from: number, name: string): number {
  for (let i = bytes.indexOf(LT, from); i !== -1; i = bytes.indexOf(LT, i + 1)) {
    if (bytes[i + 1] !== SLASH) continue;
    const after = bytes[i + 2 + name.length];
    if (after === undefined) return -1;
    if (nameOf(bytes, i + 2, i + 2 + name.length) === name && endsName(after)) return i;
  }
  return -1;
}

/**
 * Where the agent's tag goes in the start of an HTML page, as UTF-8 bytes:
 * before the head's end tag, or after the body's start tag when that comes
 * first (a page without a head). The page is read as a browser tokenizes it,
 * so a `<body>` or `</head>` in a comment, a script, a style, a title or an
 * attribute's value isn't taken for the tag. Matching is on bytes, so a split
 * multi-byte character is never touched.
 *
 * - `{ at }`: insert the tag at that byte.
 * - `{ wait }`: undecided; scan again from `wait` once more bytes arrive.
 * - undefined: leave the page alone: it has an agent tag already, it's a
 *   fragment (neither), or neither is in its first `AGENT_TAG_WITHIN_BYTES`.
 *
 * `final` says no more bytes are coming, so an unfinished tag at the end is no match.
 */
export function agentTagPlace(
  bytes: Uint8Array,
  from = 0,
  final = false,
): { at: number } | { wait: number } | undefined {
  const found = findAgentTagPlace(bytes, from);
  if (found === null) return undefined;
  if (typeof found === 'number') return found > AGENT_TAG_WITHIN_BYTES ? undefined : { at: found };
  if (final || bytes.length >= AGENT_TAG_WITHIN_BYTES) return undefined;
  return found;
}

/**
 * `agentTagPlace`'s scan from `from`, which is always outside any tag,
 * comment or text element: the place, `{ wait }` at the start of what the
 * bytes end inside of (or at their end), or null when no place can follow.
 * Not modeled: the escape a script's text opens with `<!--<script>`, within
 * which a `</script>` doesn't end the script.
 */
function findAgentTagPlace(bytes: Uint8Array, from: number): number | { wait: number } | null {
  const limit = Math.min(bytes.length, AGENT_TAG_WITHIN_BYTES);
  const agentSrc = new TextEncoder().encode(AGENT_PATH_PREFIX);
  let i = from;
  while (i < limit) {
    i = bytes.indexOf(LT, i);
    if (i === -1 || i >= limit) return { wait: limit };
    const start = i;
    const next = bytes[i + 1];
    if (next === undefined) return { wait: start };
    if (next === BANG) {
      if (bytes[i + 2] === DASH && bytes[i + 3] === DASH) {
        // A comment: `<!-->` and `<!--->` end at once, the rest at `-->` or `--!>`.
        const a = bytes[i + 4];
        const b = bytes[i + 5];
        if (a === undefined || (a === DASH && b === undefined)) return { wait: start };
        if (a === GT) {
          i += 5;
          continue;
        }
        if (a === DASH && b === GT) {
          i += 6;
          continue;
        }
        let close = -1;
        for (let d = bytes.indexOf(DASH, i + 4); d !== -1; d = bytes.indexOf(DASH, d + 1)) {
          if (bytes[d + 1] !== DASH) continue;
          if (bytes[d + 2] === GT) close = d + 3;
          else if (bytes[d + 2] === BANG && bytes[d + 3] === GT) close = d + 4;
          if (close !== -1) break;
        }
        if (close === -1) return { wait: start };
        i = close;
        continue;
      }
      if (bytes[i + 2] === undefined || (bytes[i + 2] === DASH && bytes[i + 3] === undefined))
        return { wait: start };
      // A doctype, CDATA or bogus comment: to the next `>`.
      const gt = bytes.indexOf(GT, i + 2);
      if (gt === -1) return { wait: start };
      i = gt + 1;
      continue;
    }
    if (next === QUESTION) {
      const gt = bytes.indexOf(GT, i + 2);
      if (gt === -1) return { wait: start };
      i = gt + 1;
      continue;
    }
    if (next === SLASH) {
      const first = bytes[i + 2];
      if (first === undefined) return { wait: start };
      if (first === GT) {
        i += 3;
        continue;
      }
      if (!isLetter(first)) {
        const gt = bytes.indexOf(GT, i + 2);
        if (gt === -1) return { wait: start };
        i = gt + 1;
        continue;
      }
      let n = i + 3;
      while (bytes[n] !== undefined && !endsName(bytes[n]!)) n++;
      const end = tagEnd(bytes, n);
      if (!end) return { wait: start };
      if (nameOf(bytes, i + 2, n) === 'head') return start;
      i = end.gt + 1;
      continue;
    }
    if (!isLetter(next)) {
      i++;
      continue;
    }
    let n = i + 2;
    while (bytes[n] !== undefined && !endsName(bytes[n]!)) n++;
    const name = nameOf(bytes, i + 1, n);
    const end = tagEnd(bytes, n, name === 'script' ? agentSrc : undefined);
    if (!end) return { wait: start };
    // The page's own agent tag (an old deploy's, or one the app wrote).
    if (end.hasSrc) return null;
    if (name === 'body') return end.gt + 1;
    // Everything after it is text.
    if (name === 'plaintext') return null;
    if (TEXT_ELEMENTS.has(name)) {
      const close = textEnd(bytes, end.gt + 1, name);
      if (close === -1) return { wait: start };
      i = close;
      continue;
    }
    i = end.gt + 1;
  }
  return { wait: limit };
}

/**
 * `html` with `tag` inserted where `agentTagPlace` says: before `</head>`,
 * else after the opening `<body>`. A fragment (neither), a page whose head
 * runs past `AGENT_TAG_WITHIN_BYTES`, and a page that already has an agent
 * tag are left alone.
 */
export function injectAgentTag(html: string, tag: string): string {
  const bytes = new TextEncoder().encode(html);
  const place = agentTagPlace(bytes, 0, true);
  if (!place || !('at' in place)) return html;
  // The place is at an ASCII byte, so the prefix decodes whole: its length is the string index.
  const i = new TextDecoder().decode(bytes.subarray(0, place.at)).length;
  return html.slice(0, i) + tag + html.slice(i);
}
