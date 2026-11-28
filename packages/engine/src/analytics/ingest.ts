/**
 * The browser analytics ingest (core `analytics.ts`): what the router passes
 * `BEACON_PATH` and `REPLAY_PATH` to. One core over ports (`ports.ts`), run by
 * the foundation's `platform-analytics` function against AWS and by `plat dev`
 * against the AWS Emulator.
 *
 *   secret, app and stage   from the router's headers (403 without the secret)
 *   bots, webdriver         dropped (204)
 *   visitor                 HMAC-SHA256(day's salt, app · client network · user agent)
 *   view                    continues the visitor's session or starts one; answers `ViewResponse`
 *   lines                   core's telemetry schemas, into the stage's `browser` log group
 *   replay chunk            stored when its session is recorded, with a `replay` line
 *
 * Browser data is untrusted: everything is validated, capped and normalized,
 * and bad input is a 4xx, never a 5xx.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  ANALYTICS_APP_HEADER,
  ANALYTICS_EVENT_PATTERN,
  ANALYTICS_ORIGIN_HEADER,
  ANALYTICS_REPLAY_HEADER,
  ANALYTICS_STAGE_HEADER,
  APP_NAME_PATTERN,
  AUTH_COOKIES,
  BEACON_LIMITS,
  BEACON_PATH,
  type CallEvent,
  channelOf,
  type ErrorEvent,
  type ExposureEvent,
  evaluateFlag,
  evaluateFlags,
  FLAG_NAME_PATTERN,
  FLAGS_CACHE_MS,
  type FlagsDocument,
  type FlagUnit,
  fingerprint,
  flagBucket,
  type LeaveEvent,
  names,
  normalizePath,
  REPLAY_PATH,
  type ReplayEvent,
  SAMPLE_BUCKETS,
  SESSION_ID_PATTERN,
  SESSION_IDLE_MS,
  SESSION_MAX_MS,
  STAGE_NAME_PATTERN,
  SYSTEM_EVENTS,
  type TelemetryEvent,
  type TrackEvent,
  type Utm,
  utcDay,
  VARIANT_PATTERN,
  VIEWER_ADDRESS_HEADER,
  VIEWER_COUNTRY_HEADER,
  type ViewEvent,
  type ViewResponse,
} from '@ericminassian/platform-core';
import { Lru } from './lru.ts';
import { clientNetwork } from './network.ts';
import type { IngestStore, LogSink, ReplaySink, SessionKey, SessionRow, TokenVerifier } from './ports.ts';
import {
  browserFingerprint,
  formatStack,
  MAP_READS_PER_BEACON,
  type MapBudget,
  type MapSource,
  parseStack,
  StackMapper,
} from './stack.ts';
import { isBot, parseUserAgent, type UserAgentInfo } from './ua.ts';

export interface IngestRequest {
  method: string;
  /** The path the viewer asked for. */
  path: string;
  /** The raw query string, without `?`. */
  query: string;
  /** Lowercase names. */
  headers: Readonly<Record<string, string | undefined>>;
  body: Uint8Array;
}

export interface IngestResponse {
  status: number;
  headers: Record<string, string>;
  body?: string;
}

export interface IngestOptions {
  store: IngestStore;
  logs: LogSink;
  /** Source maps in the artifacts bucket, by key (`names.sourceMapKey`). */
  maps: MapSource;
  replays: ReplaySink;
  tokens: TokenVerifier;
  /** The secret the router sends (`ANALYTICS_ORIGIN_HEADER`); read once. */
  secret: () => Promise<string>;
  /** Sessions one stage records for replay per UTC day (`limits.replaySessionsPerDay`). */
  replaySessionsPerDay: number;
  /** Beacons and chunks one visitor may send one stage a minute, past a burst as big. */
  budgetPerMinute?: number;
  /** The same for a whole client network (an office behind one address has many visitors). */
  networkBudgetPerMinute?: number;
  now?: () => number;
  /** Something failed that isn't the client's fault (the answer is a 500). */
  onError?: (e: unknown) => void;
}

export type Ingest = (req: IngestRequest) => Promise<IngestResponse>;

/** A beacon's events may be this far in the past (client clocks); older ones are moved up to it. */
const MAX_AGE_MS = 10 * 60_000;
/** How long a warm ingest trusts what it read about a session, a user or a day's salt. */
const REMEMBER_MS = 60_000;
const DAY_MS = 86_400_000;
/** What one recorded session may store in all, and how many chunks a minute (the agent sends one every 10 s). */
export const REPLAY_SESSION_LIMITS = { bytes: 20_000_000, chunks: 720, perMinute: 30 } as const;

const VIEW_ID = /^[0-9a-f]{16}$/;
const TRACE_ID = /^[0-9a-f]{32}$/;
const REV = /^[0-9a-z]{1,40}$/;
const COUNTRY = /^[A-Z]{2}$/;
const HOST = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;
const METHOD = /^[A-Z]{1,10}$/;

const NO_STORE = { 'cache-control': 'no-store' };
const answer = (status: number, body?: string): IngestResponse => ({
  status,
  headers: body ? { ...NO_STORE, 'content-type': 'text/plain; charset=utf-8' } : NO_STORE,
  ...(body ? { body } : {}),
});

export function createIngest(opts: IngestOptions): Ingest {
  const now = opts.now ?? Date.now;
  const mapper = new StackMapper();
  const budgetPerMinute = opts.budgetPerMinute ?? 120;
  const networkBudgetPerMinute = opts.networkBudgetPerMinute ?? 1_200;
  let secret: Promise<Buffer> | undefined;

  const salts = new Lru<string, string | null>(4, Number.POSITIVE_INFINITY, REMEMBER_MS, now);
  const flagDocs = new Lru<string, FlagsDocument | null>(
    1_000,
    Number.POSITIVE_INFINITY,
    FLAGS_CACHE_MS,
    now,
  );
  const tokens = new Lru<string, Who | null>(5_000, Number.POSITIVE_INFINITY, 5 * 60_000, now);
  const usersSeen = new Lru<string, true>(20_000, Number.POSITIVE_INFINITY, DAY_MS, now);
  const engaged = new Lru<string, true>(20_000, Number.POSITIVE_INFINITY, DAY_MS, now);
  const recording = new Lru<string, { key: SessionKey; row: SessionRow } | null>(
    5_000,
    Number.POSITIVE_INFINITY,
    REMEMBER_MS,
    now,
  );
  const errorsPerView = new Lru<string, number>(20_000, Number.POSITIVE_INFINITY, DAY_MS, now);
  const budgets = new Lru<string, { tokens: number; at: number }>(20_000);
  const chunkRates = new Lru<string, { tokens: number; at: number }>(5_000);

  /** Every stage's salt is the day's: the hash also covers the app, and rows are per stage. */
  async function salt(day: string, create: boolean): Promise<string | undefined> {
    const hit = salts.get(day);
    if (hit) return hit;
    if (hit === null && !create) return undefined;
    const value = await opts.store.salt(
      day,
      create ? () => randomBytes(32).toString('base64url') : undefined,
    );
    salts.set(day, value ?? null);
    return value;
  }

  const visitorHash = (s: string, app: string, network: string, ua: string) =>
    createHmac('sha256', Buffer.from(s, 'base64url'))
      .update(`${app}\n${network}\n${ua}`)
      .digest('hex')
      .slice(0, 16);

  async function flagsOf(app: string, stage: string): Promise<FlagsDocument | undefined> {
    const key = `${app}/${stage}`;
    const hit = flagDocs.get(key);
    if (hit !== undefined) return hit ?? undefined;
    const doc = await opts.store.flags(app, stage);
    flagDocs.set(key, doc ?? null);
    return doc;
  }

  async function signedIn(cookieHeader: string | undefined): Promise<Who | undefined> {
    const token = cookieValue(cookieHeader, AUTH_COOKIES.id);
    if (!token || token.length > 8_192) return undefined;
    const hit = tokens.get(token);
    if (hit !== undefined) return hit ?? undefined;
    const claims = await opts.tokens.verify(token).catch(() => undefined);
    // The same hash the SDK writes on `req` lines.
    const who: Who | null = claims
      ? {
          user: fingerprint([claims.sub]),
          ...(claims.email ? { email: claims.email } : {}),
          ...(claims.expired ? { expired: true } : {}),
        }
      : null;
    tokens.set(token, who);
    return who ?? undefined;
  }

  /** A token bucket per key: `perMinute` a minute, past a burst as big. */
  function overBudget(
    buckets: Lru<string, { tokens: number; at: number }>,
    key: string,
    perMinute: number,
  ): boolean {
    const t = now();
    const b = buckets.get(key) ?? { tokens: perMinute, at: t };
    b.tokens = Math.min(perMinute, b.tokens + ((t - b.at) / 60_000) * perMinute);
    b.at = t;
    const over = b.tokens < 1;
    if (!over) b.tokens -= 1;
    buckets.set(key, b);
    return over;
  }

  async function authorized(req: IngestRequest): Promise<boolean> {
    const sent = req.headers[ANALYTICS_ORIGIN_HEADER];
    if (sent === undefined) return false;
    // A failed read isn't kept: the next request tries again.
    secret ??= opts.secret().then(digest, (e: unknown) => {
      secret = undefined;
      throw e;
    });
    // Compared as digests: equal lengths, and constant time.
    return timingSafeEqual(digest(sent), await secret);
  }

  return async (req) => {
    try {
      if (req.method !== 'POST') return answer(405);
      if (!(await authorized(req))) return answer(403);
      const app = req.headers[ANALYTICS_APP_HEADER] ?? '';
      const stage = req.headers[ANALYTICS_STAGE_HEADER] ?? '';
      if (!APP_NAME_PATTERN.test(app) || !STAGE_NAME_PATTERN.test(stage)) return answer(400, 'no stage');
      if (req.path !== BEACON_PATH && req.path !== REPLAY_PATH) return answer(404);
      const ua = (req.headers['user-agent'] ?? '').slice(0, 512);
      if (isBot(ua)) return answer(204);
      const network = clientNetwork(req.headers[VIEWER_ADDRESS_HEADER]);
      if (!network) return answer(400, 'no client address');
      // Per visitor (network and browser), and a bigger one per network: an office behind one
      // address has many visitors, and a flood can't get past by changing its user agent.
      if (
        overBudget(budgets, `${app}\n${stage}\n${network}`, networkBudgetPerMinute) ||
        overBudget(budgets, `${app}\n${stage}\n${network}\n${ua}`, budgetPerMinute)
      )
        return answer(429);
      const country = req.headers[VIEWER_COUNTRY_HEADER]?.trim().toUpperCase();
      const client: Client = {
        app,
        stage,
        network,
        ua,
        agent: parseUserAgent(ua),
        ...(country && COUNTRY.test(country) ? { country } : {}),
        pageHost: pageHost(req.headers),
      };
      return req.path === BEACON_PATH ? await beacon(req, client) : await chunk(req, client);
    } catch (e) {
      opts.onError?.(e);
      return answer(500);
    }
  };

  // ------------------------------------------------------------------ sessions

  /** The visitor's keys: today's hash, and yesterday's when its salt still exists. */
  async function visitorKeys(c: Client, t: number, create: boolean) {
    const today = await salt(utcDay(t), create);
    const yesterday = await salt(utcDay(t - DAY_MS), false);
    const key = (s: string): SessionKey => ({
      app: c.app,
      stage: c.stage,
      visitor: visitorHash(s, c.app, c.network, c.ua),
    });
    return { today: today ? key(today) : undefined, yesterday: yesterday ? key(yesterday) : undefined };
  }

  interface ViewSession {
    key: SessionKey;
    row: SessionRow;
    /** The visitor hadn't been seen today. */
    nv: boolean;
    /** This view took back the session's bounce. */
    unb: boolean;
  }

  /**
   * The session a view belongs to: the visitor's open one, else a new one.
   * Reads, then writes on condition the row is still what was read, and
   * goes again if another ingest got there first.
   */
  async function sessionForView(
    c: Client,
    t: number,
    view: { route: string; ref?: string; utm?: Utm; rev: string },
    replay: { share: number; gpc: boolean },
  ): Promise<ViewSession> {
    const keys = await visitorKeys(c, t, true);
    const today = keys.today!;
    for (let attempt = 0; attempt < 5; attempt++) {
      // A session in progress at midnight keeps the previous day's hash for its idle window.
      if (keys.yesterday && t - Math.floor(t / DAY_MS) * DAY_MS < SESSION_IDLE_MS) {
        const prev = await opts.store.getSession(keys.yesterday);
        if (isOpen(prev, t)) {
          if (await opts.store.continueSession(keys.yesterday, prev, { last: t, rev: view.rev }))
            return continued(keys.yesterday, prev, t, view.rev);
          continue;
        }
      }
      const cur = await opts.store.getSession(today);
      if (isOpen(cur, t)) {
        if (await opts.store.continueSession(today, cur, { last: t, rev: view.rev }))
          return continued(today, cur, t, view.rev);
        continue;
      }
      const sid = randomBytes(8).toString('hex');
      const rp = replay.share > 0 && !replay.gpc && flagBucket('replay', '', sid) < replay.share * 100;
      const row: SessionRow = {
        sid,
        start: t,
        last: t,
        n: 1,
        entry: view.route,
        ch: channelOf(view.ref, view.utm),
        sb: Number.parseInt(sid.slice(0, 8), 16) % SAMPLE_BUCKETS,
        rev: view.rev,
        ...(rp && (await opts.store.countReplay(c.app, c.stage, utcDay(t), opts.replaySessionsPerDay))
          ? { rp: true }
          : {}),
      };
      if (await opts.store.putSession(today, row, cur)) {
        return { key: today, row, nv: cur === undefined, unb: false };
      }
    }
    throw new Error(`the session row of a visitor of ${c.app}/${c.stage} kept changing under the ingest`);
  }

  function continued(key: SessionKey, before: SessionRow, t: number, rev: string): ViewSession {
    const unb = !before.eng;
    if (unb) engaged.set(`${key.app}/${key.stage}/${before.sid}`, true);
    return {
      key,
      row: { ...before, n: before.n + 1, last: t, rev, eng: true },
      nv: false,
      unb,
    };
  }

  /** Takes back a session's bounce for an event that isn't a view: `unb` (entry, channel, start) when this did. */
  async function engage(c: Client, sid: string, t: number, known?: SessionKey) {
    const id = `${c.app}/${c.stage}/${sid}`;
    if (engaged.has(id)) return undefined;
    const keys = known ? [known] : await visitorKeys(c, t, false).then((k) => [k.today, k.yesterday]);
    for (const key of keys) {
      if (!key) continue;
      const r = await opts.store.engage(key, sid);
      if (r === 'missing') continue;
      engaged.set(id, true);
      return r === 'already' ? undefined : { entry: r.row.entry, ch: r.row.ch, at: r.row.start };
    }
    return undefined;
  }

  // ------------------------------------------------------------------ beacons

  async function beacon(req: IngestRequest, c: Client): Promise<IngestResponse> {
    if (req.body.byteLength > BEACON_LIMITS.bytes) return answer(413);
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(req.body));
    } catch {
      return answer(400, 'not JSON');
    }
    if (!isObject(parsed) || parsed.v !== 1 || !Array.isArray(parsed.e)) return answer(400, 'not a beacon');
    if (typeof parsed.rev !== 'string' || !REV.test(parsed.rev)) return answer(400, 'no deployment');
    if (parsed.sid !== undefined && (typeof parsed.sid !== 'string' || !SESSION_ID_PATTERN.test(parsed.sid)))
      return answer(400, 'bad session');
    // CI's Playwright browsers and other automation.
    if (parsed.wd === true) return answer(204);
    const rev = parsed.rev;
    const t = now();
    const events = clampTimes(parsed.e.slice(0, BEACON_LIMITS.events).filter(isObject), t);
    if (!events.length) return answer(204);

    const who = await signedIn(req.headers.cookie);
    const maps: MapBudget = { reads: MAP_READS_PER_BEACON };
    const errors = { count: 0 };
    const lines: TelemetryEvent[] = [];
    let sid = parsed.sid;
    let sessionKey: SessionKey | undefined;
    let response: ViewResponse | undefined;
    let doc: FlagsDocument | undefined;
    const base = (ts: number, s?: string) => commonFields(c, rev, ts, s, who?.user);

    // Views first: they answer the session the page's other events belong to.
    for (const e of events) {
      if (e.t !== 'view') continue;
      const v = parseView(e);
      if (!v) continue;
      const share = Number(req.headers[ANALYTICS_REPLAY_HEADER] ?? 0);
      const s = await sessionForView(
        c,
        t,
        { route: v.route, ...(v.ref ? { ref: v.ref } : {}), ...(v.utm ? { utm: v.utm } : {}), rev },
        {
          share: Number.isFinite(share) && share > 0 && share <= 1 ? share : 0,
          gpc: req.headers['sec-gpc']?.trim() === '1',
        },
      );
      sid = s.row.sid;
      sessionKey = s.key;
      let nu = false;
      if (who) {
        const seen = `${c.app}/${c.stage}/${utcDay(t)}/${who.user}`;
        if (!usersSeen.has(seen)) {
          nu = await opts.store.firstUserOfDay(c.app, c.stage, utcDay(t), who.user);
          usersSeen.set(seen, true);
        }
      }
      const line: ViewEvent = {
        ...base(v.ts, sid),
        t: 'view',
        trace: v.trace,
        span: v.view,
        view: v.view,
        path: v.path,
        route: v.route,
        ...(v.ref ? { ref: v.ref } : {}),
        ch: s.row.ch,
        ...(v.utm?.source ? { us: v.utm.source } : {}),
        ...(v.utm?.medium ? { um: v.utm.medium } : {}),
        ...(v.utm?.campaign ? { uc: v.utm.campaign } : {}),
        vis: s.key.visitor,
        n: s.row.n,
        entry: s.row.entry,
        ...(s.nv ? { nv: true as const } : {}),
        ...(nu ? { nu: true as const } : {}),
        sb: s.row.sb,
        ...(v.sw !== undefined ? { sw: v.sw } : {}),
        ...(v.ttfb !== undefined ? { ttfb: v.ttfb } : {}),
        ...(v.fcp !== undefined ? { fcp: v.fcp } : {}),
        ...(s.unb ? { unb: { entry: s.row.entry, ch: s.row.ch, at: s.row.start } } : {}),
      };
      lines.push(line);
      doc = await flagsOf(c.app, c.stage);
      response = {
        sid,
        n: s.row.n,
        ...(doc ? { flags: evaluateFlags(doc, flagUnit(who, sid)) } : {}),
        ...(s.row.rp && t - s.row.start < BEACON_LIMITS.replayMs ? { replay: true as const } : {}),
      };
    }

    for (const e of events) {
      if (e.t === 'view') continue;
      const line = await eventLine(e, {
        c,
        rev,
        t,
        maps,
        errors,
        ...(sid ? { sid } : {}),
        ...(sessionKey ? { sessionKey } : {}),
        ...(who ? { who } : {}),
      });
      if (line) lines.push(line);
    }

    if (lines.length) {
      lines.sort((a, b) => a.ts - b.ts);
      await opts.logs.write(names.logGroup(c.app, c.stage, 'browser'), lines);
    }
    return response
      ? {
          status: 200,
          headers: { ...NO_STORE, 'content-type': 'application/json' },
          body: JSON.stringify(response),
        }
      : answer(204);
  }

  /** The line of a beacon's event other than a view; undefined for one that isn't valid. */
  async function eventLine(
    e: Record<string, unknown>,
    ctx: EventContext,
  ): Promise<TelemetryEvent | undefined> {
    const { c, rev, t, sid, sessionKey, who } = ctx;
    const view = id(e.view, VIEW_ID);
    const common = { ...commonFields(c, rev, e.ts as number, sid, who?.user), ...(view ? { view } : {}) };
    switch (e.t) {
      case 'leave': {
        const path = pagePath(e.path);
        const ms = int(e.ms, 0, SESSION_MAX_MS);
        if (!view || !path || ms === undefined) return undefined;
        const unb = e.engaged === true && sid ? await engage(c, sid, t, sessionKey) : undefined;
        const line: LeaveEvent = {
          ...common,
          t: 'leave',
          path,
          route: normalizePath(path),
          ms,
          ...optional('scroll', int(e.scroll, 0, 100)),
          ...optional('lcp', int(e.lcp, 0, 600_000)),
          ...optional('inp', int(e.inp, 0, 600_000)),
          ...optional('cls', score(e.cls)),
          ...optional('lcpEl', text(e.lcpEl)),
          ...optional('inpEl', text(e.inpEl)),
          ...optional('clsEl', text(e.clsEl)),
          ...optional('rage', int(e.rage, 0, 10_000)),
          ...optional('dead', int(e.dead, 0, 10_000)),
          ...(unb ? { unb } : {}),
        };
        return line;
      }
      case 'track': {
        const name = typeof e.name === 'string' ? e.name : '';
        const system = (SYSTEM_EVENTS as readonly string[]).includes(name);
        if (!system && !ANALYTICS_EVENT_PATTERN.test(name)) return undefined;
        const props = trackProps(e.props);
        if (props === null) return undefined;
        // Frustration signals aren't engagement: a page left after rage clicks still bounced.
        const unb = !system && sid ? await engage(c, sid, t, sessionKey) : undefined;
        const line: TrackEvent = {
          ...common,
          t: 'track',
          name,
          ...(props ? { props } : {}),
          src: 'browser',
          ...(unb ? { unb } : {}),
        };
        return line;
      }
      case 'err': {
        const name = text(e.name, 200) ?? 'Error';
        const message = text(e.message) ?? '';
        const path = pagePath(e.path);
        if (!path) return undefined;
        // At most `errorsPerView` a beacon, and a view across its beacons.
        if (++ctx.errors.count > BEACON_LIMITS.errorsPerView) return undefined;
        if (view) {
          const count = (errorsPerView.get(view) ?? 0) + 1;
          errorsPerView.set(view, count);
          if (count > BEACON_LIMITS.errorsPerView) return undefined;
        }
        const raw = typeof e.stack === 'string' ? e.stack.slice(0, BEACON_LIMITS.stack) : '';
        const frames = await mapper.map(
          parseStack(raw, c.pageHost),
          (file) => names.sourceMapKey(c.app, c.stage, rev, `${file}.map`),
          opts.maps,
          ctx.maps,
        );
        const line: ErrorEvent = {
          ...common,
          t: 'err',
          source: 'browser',
          name,
          message,
          ...(frames.length ? { stack: formatStack(name, message, frames) } : {}),
          route: normalizePath(path),
          path,
          fingerprint: browserFingerprint(name, message, frames),
        };
        return line;
      }
      case 'call': {
        const path = pagePath(e.path);
        const method = typeof e.method === 'string' ? e.method.toUpperCase() : '';
        const status = int(e.status, 0, 999);
        const ms = int(e.ms, 0, 3_600_000);
        const reason = e.reason;
        if (!path || !METHOD.test(method) || status === undefined || ms === undefined) return undefined;
        if (reason !== 'network' && reason !== 'abort' && reason !== 'timeout' && reason !== 'http')
          return undefined;
        const trace = id(e.trace, TRACE_ID);
        const line: CallEvent = {
          ...common,
          ...(trace ? { trace } : {}),
          t: 'call',
          method,
          route: normalizePath(path),
          status,
          ms,
          reason,
        };
        return line;
      }
      case 'exposure': {
        const flag = typeof e.flag === 'string' ? e.flag : '';
        const variant = typeof e.variant === 'string' ? e.variant : '';
        if (!FLAG_NAME_PATTERN.test(flag) || !VARIANT_PATTERN.test(variant)) return undefined;
        const evaluation = evaluateFlag(
          flag,
          (await flagsOf(c.app, c.stage))?.flags[flag],
          flagUnit(who, sid),
        );
        const line: ExposureEvent = {
          ...common,
          t: 'exposure',
          flag,
          variant,
          ...(evaluation.unit ? { unit: evaluation.unit } : {}),
          src: 'browser',
        };
        return line;
      }
      default:
        return undefined;
    }
  }

  // ------------------------------------------------------------------ replay chunks

  async function chunk(req: IngestRequest, c: Client): Promise<IngestResponse> {
    const q = new URLSearchParams(req.query);
    const sid = q.get('sid') ?? '';
    const seq = Number(q.get('seq'));
    const start = Number(q.get('start'));
    if (
      !SESSION_ID_PATTERN.test(sid) ||
      !Number.isInteger(seq) ||
      seq < 0 ||
      seq >= 1e9 ||
      !Number.isFinite(start)
    )
      return answer(400, 'bad chunk');
    if (req.body.byteLength === 0) return answer(400, 'empty chunk');
    if (req.body.byteLength > BEACON_LIMITS.replayChunkBytes) return answer(413);
    const t = now();
    const id = `${c.app}/${c.stage}/${sid}`;
    let found = recording.get(id);
    if (found === undefined) {
      found = null;
      const keys = await visitorKeys(c, t, false);
      for (const key of [keys.today, keys.yesterday]) {
        const row = key ? await opts.store.getSession(key) : undefined;
        if (key && row?.sid === sid) {
          found = { key, row };
          break;
        }
      }
      recording.set(id, found);
    }
    // Recording stops an hour into a session (the agent stops too).
    if (!found?.row.rp || t - found.row.start > BEACON_LIMITS.replayMs + 5 * 60_000)
      return answer(409, 'not recorded');
    if (overBudget(chunkRates, id, REPLAY_SESSION_LIMITS.perMinute)) return answer(429);
    const body = req.body;
    // Counted before it's stored, so racing ingests can't pass the session's total together.
    if (!(await opts.store.addReplayChunk(found.key, sid, body.byteLength, REPLAY_SESSION_LIMITS)))
      return answer(409, 'recording is full');
    const gzip = body[0] === 0x1f && body[1] === 0x8b;
    const key = names.replayKey(c.app, c.stage, utcDay(found.row.start), sid, seq);
    // A chunk is written once; a retry of one already stored has nothing to add.
    if ((await opts.replays.put(key, body, { gzip })) === 'exists') return answer(204);
    const who = await signedIn(req.headers.cookie);
    const line: ReplayEvent = {
      ...commonFields(c, found.row.rev, Math.min(Math.max(start, t - MAX_AGE_MS), t), sid, who?.user),
      t: 'replay',
      seq,
      bytes: body.byteLength,
    };
    await opts.logs.write(names.logGroup(c.app, c.stage, 'browser'), [line]);
    return answer(204);
  }
}

/** A session a view at `t` continues: within the idle window of its last view and its longest life. */
function isOpen(row: SessionRow | undefined, t: number): row is SessionRow {
  return (
    !!row && t - row.last <= SESSION_IDLE_MS && t - row.start <= SESSION_MAX_MS && row.last <= t + 60_000
  );
}

interface EventContext {
  c: Client;
  rev: string;
  t: number;
  /** The page's session: the beacon's, or its view's. */
  sid?: string;
  /** Where that session's row is, when this beacon's view found it. */
  sessionKey?: SessionKey;
  who?: Who;
  /** What the beacon may still spend on source maps, and the errors it had so far. */
  maps: MapBudget;
  errors: { count: number };
}

/** The signed-in user: their hash (`user` on lines), and whether their token has expired. */
interface Who {
  user: string;
  email?: string;
  expired?: true;
}

/**
 * Who flags are evaluated for. An expired token still attributes the page to
 * its user, but it isn't proof of who's there now: by its session, then.
 */
function flagUnit(who: Who | undefined, sid: string | undefined): FlagUnit {
  return who && !who.expired ? { user: who.user, email: who.email, sid } : { sid };
}

interface Client {
  app: string;
  stage: string;
  network: string;
  ua: string;
  agent: UserAgentInfo;
  country?: string;
  /** The host the page was on (the beacon's `Origin`), to tell its own scripts from others'. */
  pageHost: string | undefined;
}

function commonFields(c: Client, rev: string, ts: number, sid?: string, user?: string) {
  return {
    _p: 1 as const,
    ts,
    app: c.app,
    stage: c.stage,
    rev,
    ...(sid ? { sid } : {}),
    ...(user ? { user } : {}),
    ...(c.country ? { country: c.country } : {}),
    dev: c.agent.dev,
    br: c.agent.br,
    os: c.agent.os,
  };
}

// ---------------------------------------------------------------------- validation

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function digest(s: string): Buffer {
  return createHash('sha256').update(s).digest();
}

function cookieValue(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim() || undefined;
  }
  return undefined;
}

function pageHost(headers: Readonly<Record<string, string | undefined>>): string | undefined {
  for (const value of [headers.origin, headers.referer]) {
    if (!value) continue;
    try {
      return new URL(value).host;
    } catch {
      // Not a URL: try the next.
    }
  }
  return undefined;
}

/**
 * Client clocks are off by anything. A beacon is sent within seconds of its
 * newest event, so a newest event more than a minute off moves the whole
 * beacon to end now (keeping its events' spacing); then each is kept within
 * `MAX_AGE_MS` of now, as CloudWatch takes events only within a window too.
 */
function clampTimes(events: Array<Record<string, unknown>>, t: number): Array<Record<string, unknown>> {
  const valid = events.filter((e) => typeof e.ts === 'number' && Number.isFinite(e.ts));
  if (!valid.length) return [];
  const newest = Math.max(...valid.map((e) => e.ts as number));
  const shift = Math.abs(newest - t) > 60_000 ? t - newest : 0;
  return valid.map((e) => ({
    ...e,
    ts: Math.round(Math.min(t, Math.max(t - MAX_AGE_MS, (e.ts as number) + shift))),
  }));
}

const text = (v: unknown, max: number = BEACON_LIMITS.string): string | undefined =>
  typeof v === 'string' && v.length ? v.slice(0, max) : undefined;

const id = (v: unknown, pattern: RegExp): string | undefined =>
  typeof v === 'string' && pattern.test(v) ? v : undefined;

function int(v: unknown, min: number, max: number): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? Math.round(v) : undefined;
}

function score(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100
    ? Math.round(v * 10_000) / 10_000
    : undefined;
}

const optional = <K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } =>
  (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };

/** A page or call path, without its query and fragment. */
function pagePath(v: unknown): string | undefined {
  if (typeof v !== 'string' || !v.startsWith('/')) return undefined;
  return v.split(/[?#]/)[0]!.slice(0, BEACON_LIMITS.string);
}

function referrerHost(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const host = v.trim().toLowerCase().replace(/:\d+$/, '');
  return HOST.test(host) ? host : undefined;
}

function utmOf(v: unknown): Utm | undefined {
  if (!isObject(v)) return undefined;
  const utm: Record<string, string> = {};
  for (const k of ['source', 'medium', 'campaign', 'term', 'content'] as const) {
    const value = text(v[k], 200)?.trim();
    if (value) utm[k] = value;
  }
  return Object.keys(utm).length ? utm : undefined;
}

function parseView(e: Record<string, unknown>) {
  const view = id(e.view, VIEW_ID);
  const trace = id(e.trace, TRACE_ID);
  const path = pagePath(e.path);
  if (!view || !trace || !path) return undefined;
  const ref = referrerHost(e.ref);
  const utm = utmOf(e.utm);
  return {
    ts: e.ts as number,
    view,
    trace,
    path,
    route: normalizePath(path),
    ...(ref ? { ref } : {}),
    ...(utm ? { utm } : {}),
    sw: int(e.sw, 0, 20_000),
    ttfb: int(e.ttfb, 0, 600_000),
    fcp: int(e.fcp, 0, 600_000),
  };
}

/** `track()` props (flat, at most `BEACON_LIMITS.props` and `propsBytes`); null when they're not. */
function trackProps(v: unknown): Record<string, string | number | boolean> | undefined | null {
  if (v === undefined) return undefined;
  if (!isObject(v)) return null;
  const entries = Object.entries(v);
  if (entries.length > BEACON_LIMITS.props) return null;
  for (const [k, value] of entries) {
    const flat =
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value));
    if (k.length > 64 || !flat) return null;
  }
  if (new TextEncoder().encode(JSON.stringify(v)).byteLength > BEACON_LIMITS.propsBytes) return null;
  return entries.length ? (v as Record<string, string | number | boolean>) : undefined;
}
