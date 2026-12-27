/**
 * The demo API's browser analytics, flags and experiments: page views,
 * sessions, vitals, events and replays of three of the sample apps, as pure
 * functions of time like the rest of `data.ts`, so every endpoint agrees with
 * every other one. atlas has replays, three flags and an experiment running
 * on its search layout; the incident shows here as a spike of browser errors
 * and failed calls on `/sources`, and a slow LCP there.
 */
import {
  type AnalyticsDimension,
  type AnalyticsFilters,
  type AnalyticsStep,
  autoQueryResolution,
  type BreakdownRow,
  type BrowserDimension,
  type ErrorGroup,
  type EventWhere,
  type Experiment,
  type FlagState,
  type FunnelWithin,
  type LogLine,
  QUERY_RESOLUTION_MS,
  type QueryResolution,
  REPLAY_SEQ_PER_PAGE,
  type RetentionPeriod,
  type SessionFilters,
  type SessionSummary,
  type TelemetryEvent,
  type TraceSummary,
  VITAL_SPECS,
  VITALS,
  type Vital,
  vitalAttr,
  storedHorizonMs,
} from '@ericminassian/platform-core';
import { EVENT_GROUPS, EVENT_LINES_SHOWN, sessionPath } from '../analytics/queries.ts';
import { vitalSpread, vitalSummaries } from '../analytics/rollups.ts';
import type { VariantCounts } from '../experiments.ts';
import { traceSummary } from '../insights.ts';
import { toLogLine } from '../logs.ts';
import { vitalPct } from '../telemetry/query.ts';
import { type DemoApp, diurnal, inIncident, lnCdf, noise, nowMinute, revAt, stageScale, T0 } from './data.ts';
import { passesTrace, type TracePicks } from './jobs.ts';
import { requestsAt, type Window } from './observe.ts';
import { recordingOf } from './recording.ts';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

// ---------------------------------------------------------------------------
// What each app measures
// ---------------------------------------------------------------------------

interface DemoPage {
  readonly route: string;
  /** Share of views. */
  readonly share: number;
  /** Share of sessions that start here. */
  readonly entry: number;
  /** Median LCP and INP (ms) and CLS. */
  readonly lcp: number;
  readonly inp: number;
  readonly cls: number;
}

interface DemoEvent {
  readonly name: string;
  /** Per page view. */
  readonly rate: number;
  readonly props?: Readonly<Record<string, ReadonlyArray<readonly [string, number]>>>;
}

export interface DemoAnalytics {
  /** Page views per minute at the daily peak. */
  readonly peak: number;
  readonly pagesPerSession: number;
  readonly bounceRate: number;
  /** Ms a page is visible, on average. */
  readonly visibleMs: number;
  readonly pages: ReadonlyArray<DemoPage>;
  readonly events: ReadonlyArray<DemoEvent>;
  /** Share of sessions recorded for replay. */
  readonly replay: number;
  /** Share of sessions signed in. */
  readonly signedIn: number;
  readonly flags: Readonly<
    Record<string, { readonly description?: string; readonly variants?: ReadonlyArray<string> }>
  >;
}

const dims = <T extends string>(...rows: ReadonlyArray<readonly [T, number]>) => rows;

/** Shares of sessions by each dimension's values, the same for every app (scaled by its traffic). */
const DIMENSIONS: Record<BrowserDimension, ReadonlyArray<readonly [string, number]>> = {
  channel: dims(
    ['direct', 0.38],
    ['search', 0.27],
    ['social', 0.12],
    ['referral', 0.1],
    ['ai', 0.07],
    ['email', 0.04],
    ['paid', 0.02],
  ),
  referrer: dims(
    ['www.google.com', 0.22],
    ['news.ycombinator.com', 0.07],
    ['github.com', 0.06],
    ['chatgpt.com', 0.05],
    ['duckduckgo.com', 0.04],
    ['bsky.app', 0.03],
    ['www.reddit.com', 0.03],
    ['claude.ai', 0.02],
  ),
  utm_source: dims(['newsletter', 0.04], ['bluesky', 0.02], ['talk', 0.01]),
  utm_medium: dims(['email', 0.04], ['social', 0.02], ['slides', 0.01]),
  utm_campaign: dims(['november-digest', 0.03], ['launch', 0.02], ['meetup', 0.01]),
  country: dims(
    ['US', 0.41],
    ['DE', 0.11],
    ['GB', 0.09],
    ['FR', 0.06],
    ['CA', 0.05],
    ['IN', 0.05],
    ['NL', 0.04],
    ['JP', 0.03],
    ['BR', 0.03],
    ['AU', 0.02],
  ),
  device: dims(['desktop', 0.64], ['mobile', 0.33], ['tablet', 0.03]),
  browser: dims(
    ['Chrome', 0.58],
    ['Safari', 0.24],
    ['Firefox', 0.09],
    ['Edge', 0.07],
    ['Samsung Internet', 0.02],
  ),
  os: dims(['macOS', 0.36], ['Windows', 0.25], ['iOS', 0.21], ['Android', 0.13], ['Linux', 0.05]),
};

const ANALYTICS: Record<string, DemoAnalytics> = {
  atlas: {
    peak: 19,
    pagesPerSession: 2.6,
    bounceRate: 0.38,
    visibleMs: 41_000,
    pages: [
      { route: '/', share: 0.22, entry: 0.52, lcp: 1250, inp: 90, cls: 0.02 },
      { route: '/search', share: 0.34, entry: 0.21, lcp: 1900, inp: 160, cls: 0.06 },
      { route: '/items/:id', share: 0.24, entry: 0.19, lcp: 1500, inp: 80, cls: 0.03 },
      { route: '/sources', share: 0.12, entry: 0.05, lcp: 2300, inp: 220, cls: 0.11 },
      { route: '/sources/:id', share: 0.05, entry: 0.02, lcp: 1700, inp: 140, cls: 0.04 },
      { route: '/settings', share: 0.03, entry: 0.01, lcp: 1100, inp: 70, cls: 0.01 },
    ],
    events: [
      {
        name: 'search.run',
        rate: 0.42,
        props: {
          results: [
            ['0', 0.08],
            ['1-10', 0.37],
            ['11-50', 0.41],
            ['51+', 0.14],
          ],
          layout: [
            ['list', 0.5],
            ['cards', 0.5],
          ],
        },
      },
      {
        name: 'item.saved',
        rate: 0.09,
        props: {
          from: [
            ['search', 0.61],
            ['item', 0.31],
            ['digest', 0.08],
          ],
        },
      },
      {
        name: 'source.added',
        rate: 0.012,
        props: {
          kind: [
            ['rss', 0.72],
            ['atom', 0.21],
            ['json', 0.07],
          ],
        },
      },
      {
        name: '$rage_click',
        rate: 0.006,
        props: {
          el: [
            ['button#refresh', 0.64],
            ['a.source-link', 0.36],
          ],
        },
      },
      {
        name: '$dead_click',
        rate: 0.011,
        props: {
          el: [
            ['span.badge', 0.7],
            ['h2.item-title', 0.3],
          ],
        },
      },
    ],
    replay: 0.25,
    signedIn: 0.34,
    flags: {
      'new-ranking': { description: 'Ranks results with api.example.net instead of by date' },
      'source-health': { description: 'Shows each source’s last fetch and failures in the list' },
      'search-layout': { variants: ['list', 'cards'], description: 'How search results are laid out' },
    },
  },
  notes: {
    peak: 8,
    pagesPerSession: 3.4,
    bounceRate: 0.22,
    visibleMs: 96_000,
    pages: [
      { route: '/', share: 0.24, entry: 0.48, lcp: 980, inp: 70, cls: 0.01 },
      { route: '/notes/:id', share: 0.66, entry: 0.4, lcp: 1350, inp: 120, cls: 0.02 },
      { route: '/shared/:id', share: 0.1, entry: 0.12, lcp: 1600, inp: 90, cls: 0.03 },
    ],
    events: [
      { name: 'note.created', rate: 0.07 },
      {
        name: 'note.shared',
        rate: 0.02,
        props: {
          via: [
            ['link', 0.8],
            ['email', 0.2],
          ],
        },
      },
      { name: '$dead_click', rate: 0.004, props: { el: [['div.cursor-label', 1]] } },
    ],
    replay: 0,
    signedIn: 0.71,
    flags: { 'cursor-trails': { description: 'Draws a fading trail behind other people’s cursors' } },
  },
  shortlinks: {
    peak: 0.6,
    pagesPerSession: 1.3,
    bounceRate: 0.71,
    visibleMs: 14_000,
    pages: [
      { route: '/', share: 0.55, entry: 0.8, lcp: 700, inp: 50, cls: 0.0 },
      { route: '/links', share: 0.3, entry: 0.12, lcp: 900, inp: 60, cls: 0.01 },
      { route: '/links/:id', share: 0.15, entry: 0.08, lcp: 850, inp: 55, cls: 0.01 },
    ],
    events: [],
    replay: 0,
    signedIn: 0.1,
    flags: {},
  },
};

/** What a demo app's `plat.config.ts` says of analytics and flags. */
export function manifestAnalytics(app: string) {
  const a = ANALYTICS[app];
  if (!a) return { flags: {} };
  return {
    analytics: {
      events: Object.fromEntries(a.events.filter((e) => !e.name.startsWith('$')).map((e) => [e.name, {}])),
      replay: a.replay || false,
    },
    flags: Object.fromEntries(
      Object.entries(a.flags).map(([name, { description, variants }]) => [
        name,
        { ...(description ? { description } : {}), ...(variants ? { variants: [...variants] } : {}) },
      ]),
    ),
  };
}

// ---------------------------------------------------------------------------
// Traffic
// ---------------------------------------------------------------------------

/** Page views in the minute starting at `ts`. */
export function viewsAt(a: DemoAnalytics, stage: string, ts: number): number {
  // The demo's clock runs, as the rest of its telemetry's does: there are views up to now.
  if (ts > nowMinute()) return 0;
  const rate = a.peak * diurnal(ts) * (0.75 + 0.5 * noise(ts, 401)) * stageScale(stage);
  return Math.max(0, Math.round(rate + noise(ts, 402) - 0.5));
}

/**
 * Page views over `[from, from + step)`: every minute up to half an hour, a scaled sample of about 30
 * beyond. The minutes sampled are the clock's (every fifth hour, say), not counted from `from`, so
 * the last seven days come to the same a minute later.
 */
export function viewsIn(a: DemoAnalytics, stage: string, from: number, step: number): number {
  const minutes = Math.max(1, Math.round(step / MIN));
  const stride = Math.ceil(minutes / 30) * MIN;
  const start = stride === MIN ? from : Math.ceil(from / stride) * stride;
  let views = 0;
  let sampled = 0;
  for (let t = start; t < from + minutes * MIN; t += stride) {
    views += viewsAt(a, stage, t);
    sampled++;
  }
  return Math.round((views * minutes) / Math.max(sampled, 1));
}

/** A share of a count, jittered per key so rows differ from period to period. */
const part = (n: number, share: number, salt: number, at = 0) =>
  Math.round(n * share * (0.88 + 0.24 * noise(at + salt * MIN, salt)));

const hashOf = (s: string) => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0) % 100_000;
};

/** The share of traffic a set of filters keeps (values of one dimension add up, dimensions multiply). */
export function filterShare(a: DemoAnalytics, filters: AnalyticsFilters | undefined): number {
  const byDim = new Map<AnalyticsDimension, string[]>();
  for (const f of filters ?? []) byDim.set(f.dim, [...(byDim.get(f.dim) ?? []), f.value]);
  let share = 1;
  for (const [dim, values] of byDim) {
    const table: ReadonlyArray<readonly [string, number]> =
      dim === 'page'
        ? a.pages.map((p) => [p.route, p.share] as const)
        : dim === 'entry'
          ? a.pages.map((p) => [p.route, p.entry] as const)
          : DIMENSIONS[dim];
    share *= values.reduce((s, v) => s + (table.find(([k]) => k === v)?.[1] ?? 0), 0);
  }
  return share;
}

interface Totals {
  visitors: number;
  views: number;
  sessions: number;
  bounces: number;
  visMs: number;
  errors: number;
}

/** Errors per page view: the incident broke `/sources` in the browser too. */
const errorRate = (ts: number) => (inIncident(ts) ? 0.035 : 0.0035);

/**
 * One bucket's counts, not rounded: a small share of it is less than one of anything, and rounded a
 * bucket at a time a day of them would add up to nothing. `whole` rounds what's shown.
 */
function totalsIn(a: DemoAnalytics, stage: string, from: number, step: number, share = 1): Totals {
  const views = viewsIn(a, stage, from, step) * share;
  const started = views / a.pagesPerSession;
  return {
    visitors: started * 0.83,
    views,
    sessions: started,
    bounces: started * a.bounceRate * (0.9 + 0.2 * noise(from, 411)),
    visMs: views * a.visibleMs * (0.85 + 0.3 * noise(from, 412)),
    errors: Math.round(views * errorRate(from + step / 2) + noise(from, 413) * 0.8),
  };
}

/** The starts of a window's buckets that have begun, as the API's (`seriesBuckets`): none at its end. */
function buckets(w: Window, res: QueryResolution): number[] {
  const step = QUERY_RESOLUTION_MS[res];
  const out: number[] = [];
  for (let t = Math.floor(w.from / step) * step; t < w.to && t <= nowMinute() && out.length < 2000; t += step)
    out.push(t);
  return out;
}

const addTotals = (into: Totals, t: Totals) => {
  for (const k of Object.keys(into) as Array<keyof Totals>) into[k] += t[k];
};

const whole = (t: Totals): Totals => ({
  visitors: Math.round(t.visitors),
  views: Math.round(t.views),
  sessions: Math.round(t.sessions),
  bounces: Math.round(t.bounces),
  visMs: Math.round(t.visMs),
  errors: t.errors,
});

const zero = (): Totals => ({ visitors: 0, views: 0, sessions: 0, bounces: 0, visMs: 0, errors: 0 });

export function summary(
  app: DemoApp,
  stage: string,
  w: Window,
  res: QueryResolution,
  filters: AnalyticsFilters | undefined,
) {
  const a = ANALYTICS[app.record.name];
  const step = QUERY_RESOLUTION_MS[res];
  const share = a ? filterShare(a, filters) : 0;
  const series = buckets(w, res).map((t) => {
    const b = a ? whole(totalsIn(a, stage, t, step, share)) : zero();
    return {
      t: iso(t),
      visitors: b.visitors,
      views: b.views,
      sessions: b.sessions,
      bounces: b.bounces,
      visMs: b.visMs,
    };
  });
  const sum = (from: number, to: number) => {
    const out = zero();
    if (!a) return out;
    for (const t of buckets({ from, to }, res)) addTotals(out, totalsIn(a, stage, t, step, share));
    return whole(out);
  };
  const length = w.to - w.from;
  const live = a ? Math.round(viewsIn(a, stage, nowMinute() - 5 * MIN, 5 * MIN) / a.pagesPerSession) : 0;
  return {
    stage,
    from: iso(w.from),
    to: iso(w.to),
    res,
    totals: sum(w.from, w.to),
    previous: sum(w.from - length, w.from - 1),
    series,
    live,
    source: filters?.length ? ('insights' as const) : ('rollups' as const),
  };
}

/** The sessions that began on a page, a view each so never more than its views, and those that bounced. */
const entriesOf = (
  a: DemoAnalytics,
  /** Every page's sessions, and this one's views. */
  of: { readonly sessions: number; readonly views: number },
  p: DemoPage,
  i: number,
  at: number,
) => {
  const entries = Math.min(part(of.sessions, p.entry, 60 + i, at), Math.round(of.views * 0.9));
  return { entries, entryBounces: Math.round(entries * a.bounceRate * (0.7 + 0.6 * noise(at, 70 + i))) };
};

/** The page the demo's browser errors are thrown on (`browserErrorGroups`). */
const erroredPage = (app: string) => (app === 'atlas' ? '/sources' : undefined);
/** A window's browser errors, by the hour, so an incident's are counted at its own rate. */
const errorsIn = (a: DemoAnalytics, stage: string, w: Window) =>
  buckets(w, '1h').reduce((n, t) => n + totalsIn(a, stage, t, HOUR).errors, 0);

export function breakdown(
  app: DemoApp,
  stage: string,
  w: Window,
  by: AnalyticsDimension,
  filters: AnalyticsFilters | undefined,
  limit: number,
) {
  const a = ANALYTICS[app.record.name];
  const source = filters?.length ? ('insights' as const) : ('rollups' as const);
  if (!a) return { by, rows: [], source };
  const others = filters?.filter((f) => f.dim !== by) ?? [];
  const total = totalsIn(a, stage, w.from, w.to - w.from, filterShare(a, others));
  // A value counts what the summary filtered to it does, so picking one shows the same figures.
  const res = autoQueryResolution(w.from, w.to, w.to, Infinity, 60);
  const counted = (value: string) => {
    const share = filterShare(a, [...others, { dim: by, value }]);
    const sum = zero();
    for (const t of buckets(w, res)) addTotals(sum, totalsIn(a, stage, t, QUERY_RESOLUTION_MS[res], share));
    return whole(sum);
  };
  const rows: BreakdownRow[] =
    by === 'page'
      ? a.pages.map((p, i) => {
          const seen = counted(p.route);
          return {
            value: p.route,
            views: seen.views,
            ...(source === 'rollups'
              ? {
                  visMs: seen.visMs,
                  ...entriesOf(a, { sessions: total.sessions, views: seen.views }, p, i, w.from),
                  errors: erroredPage(app.record.name) === p.route ? errorsIn(a, stage, w) : 0,
                }
              : { sessions: seen.sessions, visitors: seen.visitors }),
          };
        })
      : by === 'entry'
        ? a.pages.map((p, i) => {
            const { entries, entryBounces } = entriesOf(
              a,
              { sessions: total.sessions, views: total.views * p.share },
              p,
              i,
              w.from,
            );
            return { value: p.route, sessions: entries, bounces: entryBounces };
          })
        : DIMENSIONS[by].map(([value], i) => {
            const seen = counted(value);
            const rolledUp = by !== 'referrer' && !by.startsWith('utm_');
            return {
              value,
              sessions: seen.sessions,
              visitors: seen.visitors,
              ...(rolledUp || source === 'insights' ? { views: seen.views } : {}),
              ...(rolledUp && source === 'rollups'
                ? { bounces: Math.round(seen.sessions * a.bounceRate * (0.8 + 0.4 * noise(w.from, 100 + i))) }
                : {}),
            };
          });
  return {
    by,
    rows: rows
      .filter((r) => (r.views ?? 0) + (r.sessions ?? 0) > 0)
      .toSorted(
        (x, y) =>
          (y.visitors ?? 0) - (x.visitors ?? 0) ||
          (y.sessions ?? 0) - (x.sessions ?? 0) ||
          (y.views ?? 0) - (x.views ?? 0),
      )
      .slice(0, limit),
    source,
  };
}

// ---------------------------------------------------------------------------
// Vitals
// ---------------------------------------------------------------------------

/** How widely a page's loads spread: CLS is mostly near zero with a long tail, the timings less so. */
const spreadOf = (vital: Vital) => (vital === 'cls' ? 1.1 : 0.55);

/** `count` values of a vital spread log-normally around `median` over its buckets. */
export function vitalHistogramFor(vital: Vital, count: number, median: number): number[] {
  const { bounds } = VITAL_SPECS[vital];
  const sigma = spreadOf(vital);
  const mu = Math.log(Math.max(median, 1e-4));
  const edges = [0, ...bounds, Number.POSITIVE_INFINITY];
  return edges
    .slice(0, -1)
    .map((lo, i) => Math.round(count * (lnCdf(edges[i + 1]!, mu, sigma) - lnCdf(lo, mu, sigma))));
}

const DEVICE_FACTOR: Record<string, number> = { desktop: 0.85, mobile: 1.45, tablet: 1.15 };

/**
 * A page's median of a vital at `ts` on a device: `/sources` loaded slowly during the incident. It
 * wanders a little from one `wander` to the next.
 */
function medianOf(p: DemoPage, vital: Vital, ts: number, device = 1, wander = ts): number {
  const base =
    vital === 'lcp'
      ? p.lcp
      : vital === 'inp'
        ? p.inp
        : vital === 'cls'
          ? p.cls || 0.005
          : vital === 'fcp'
            ? p.lcp * 0.62
            : p.lcp * 0.21;
  const slow = p.route === '/sources' && vital === 'lcp' && inIncident(ts) ? 1.9 : 1;
  return base * device * slow * (0.9 + 0.2 * noise(wander, 120 + p.route.length));
}

/** One load's value: its page's median, spread as `vitalHistogramFor` spreads them all. */
function loadOf(p: DemoPage, vital: Vital, ts: number, dev: DemoSession['dev']): number {
  const u = Math.min(0.999, Math.max(0.001, noise(ts, 230 + VITALS.indexOf(vital))));
  // The logistic's quantile, scaled to the normal's.
  const z = Math.log(u / (1 - u)) / 1.7;
  return medianOf(p, vital, ts, DEVICE_FACTOR[dev]) * Math.exp(spreadOf(vital) * z);
}

function vitalHistograms(
  a: DemoAnalytics,
  stage: string,
  from: number,
  step: number,
  pages = a.pages,
  device = 1,
) {
  const views = viewsIn(a, stage, from, step);
  const middle = from + step / 2;
  // A window's own medians hold still while it slides by the minute, for as long as it is, or a day.
  const held = Math.min(step, DAY);
  const wander = Math.floor(middle / held) * held;
  return Object.fromEntries(
    VITALS.map((vital) => {
      const hist = Array.from({ length: VITAL_SPECS[vital].bounds.length + 1 }, () => 0);
      // INP needs an interaction; about two thirds of views have one.
      const reported = vital === 'inp' ? 0.64 : vital === 'ttfb' || vital === 'fcp' ? 0.4 : 0.92;
      for (const p of pages) {
        const h = vitalHistogramFor(
          vital,
          views * p.share * reported,
          medianOf(p, vital, middle, device, wander),
        );
        h.forEach((n, i) => (hist[i]! += n));
      }
      return [vital, hist];
    }),
  ) as Record<Vital, number[]>;
}

const p75s = (h: Record<Vital, number[]>) =>
  Object.fromEntries(VITALS.map((v) => [v, vitalPct(v, h[v], 75)])) as Record<Vital, number | null>;

export function vitals(
  app: DemoApp,
  stage: string,
  w: Window,
  res: QueryResolution,
  filters: AnalyticsFilters | undefined,
) {
  const a = ANALYTICS[app.record.name];
  const step = QUERY_RESOLUTION_MS[res];
  const pageFilter = filters?.filter((f) => f.dim === 'page').map((f) => f.value);
  const deviceFilter = filters?.find((f) => f.dim === 'device')?.value;
  const pages = a ? a.pages.filter((p) => !pageFilter?.length || pageFilter.includes(p.route)) : [];
  const device = deviceFilter ? (DEVICE_FACTOR[deviceFilter] ?? 1) : 1;
  const source = filters?.length ? ('insights' as const) : ('rollups' as const);
  if (!a)
    return {
      stage,
      from: iso(w.from),
      to: iso(w.to),
      res,
      vitals: [],
      series: [],
      pages: [],
      devices: [],
      source,
    };
  const all = vitalHistograms(a, stage, w.from, w.to - w.from, pages, device);
  const views =
    viewsIn(a, stage, w.from, w.to - w.from) *
    filterShare(
      a,
      filters?.filter((f) => f.dim !== 'page'),
    );
  return {
    stage,
    from: iso(w.from),
    to: iso(w.to),
    res,
    vitals: vitalSummaries(all),
    series: buckets(w, res).map((t) => ({
      t: iso(t),
      ...p75s(vitalHistograms(a, stage, t, step, pages, device)),
    })),
    pages: pages.map((p) => {
      const h = vitalHistograms(a, stage, w.from, w.to - w.from, [p], device);
      const { split, hist } = vitalSpread(h);
      return {
        route: p.route,
        views: Math.round(views * p.share),
        ...p75s(h),
        split,
        ...(source === 'rollups' ? { hist } : {}),
      };
    }),
    devices: DIMENSIONS.device
      .filter(([d]) => !deviceFilter || d === deviceFilter)
      .map(([d, share]) => ({
        device: d,
        views: Math.round(views * share),
        ...p75s(vitalHistograms(a, stage, w.from, w.to - w.from, pages, DEVICE_FACTOR[d] ?? 1)),
      })),
    source,
  };
}

const ELEMENTS: Record<
  string,
  Record<'lcp' | 'inp' | 'cls', ReadonlyArray<readonly [string, string, number]>>
> = {
  atlas: {
    lcp: [
      ['main > section.results > article:nth-child(1) > img', '/search', 0.46],
      ['main > table.sources', '/sources', 0.34],
      ['main > article > header > img.cover', '/items/:id', 0.2],
    ],
    inp: [
      ['button#refresh', '/sources', 0.52],
      ['input[name="q"]', '/search', 0.31],
      ['button.save', '/items/:id', 0.17],
    ],
    cls: [
      ['div.health-banner', '/sources', 0.58],
      ['section.results', '/search', 0.42],
    ],
  },
  notes: {
    lcp: [['main > div.editor', '/notes/:id', 1]],
    inp: [
      ['div.editor[contenteditable]', '/notes/:id', 0.8],
      ['button.share', '/notes/:id', 0.2],
    ],
    cls: [['div.cursors', '/notes/:id', 1]],
  },
};

export function vitalElements(
  app: DemoApp,
  stage: string,
  w: Window,
  vital: 'lcp' | 'inp' | 'cls',
  limit: number,
) {
  const a = ANALYTICS[app.record.name];
  const rows = a ? (ELEMENTS[app.record.name]?.[vital] ?? []) : [];
  const poor = a
    ? Math.round(viewsIn(a, stage, w.from, w.to - w.from) * (vital === 'inp' ? 0.03 : 0.045))
    : 0;
  return {
    vital,
    rows: rows.slice(0, limit).map(([element, route, share], i) => ({
      element,
      route,
      count: part(poor, share, 140 + i, w.from),
      p75:
        Math.round(
          VITAL_SPECS[vital].poor * (1.35 + 0.4 * noise(w.from, 150 + i)) * (vital === 'cls' ? 1000 : 1),
        ) / (vital === 'cls' ? 1000 : 1),
    })),
  };
}

/** How many sessions back the demo looks for a page's slowest visits. */
const VISITS_LOOKED_THROUGH = 3_000;

/**
 * The page's slowest visits: the values its sessions' own lines report (`sessionItems`), each session once.
 */
export function vitalVisits(
  app: DemoApp,
  stage: string,
  w: Window,
  o: {
    readonly vital: Vital;
    readonly route: string;
    readonly filters: AnalyticsFilters;
    readonly limit: number;
  },
) {
  const a = ANALYTICS[app.record.name];
  const kept = (dim: AnalyticsDimension, value: string) => {
    const wanted = o.filters.filter((f) => f.dim === dim).map((f) => f.value);
    return wanted.length === 0 || wanted.includes(value);
  };
  const line = o.vital === 'ttfb' || o.vital === 'fcp' ? 'view' : 'leave';
  const rows: Array<{
    sid: string;
    ts: string;
    value: number;
    user?: string;
    country: string;
    dev: string;
    br: string;
  }> = [];
  let looked = 0;
  if (a)
    for (const s of sessionsBack(a, stage, w)) {
      if (++looked > VISITS_LOOKED_THROUGH) break;
      if (!s.pages.some((p) => p.route === o.route)) continue;
      if (
        !kept('country', s.country) ||
        !kept('device', s.dev) ||
        !kept('browser', s.br) ||
        !kept('os', s.os)
      )
        continue;
      const worst = sessionItems(app, stage, s)
        .flatMap(({ ts, event }) =>
          event.t === line && 'route' in event && event.route === o.route
            ? [{ ts, value: (event as Partial<Record<Vital, number>>)[o.vital] }]
            : [],
        )
        .flatMap(({ ts, value }) => (value === undefined ? [] : [{ ts, value }]))
        .toSorted((x, y) => y.value - x.value)[0];
      if (worst)
        rows.push({
          sid: s.sid,
          ...worst,
          ...(s.user ? { user: s.user } : {}),
          country: s.country,
          dev: s.dev,
          br: s.br,
        });
    }
  return {
    vital: o.vital,
    route: o.route,
    rows: rows.toSorted((x, y) => y.value - x.value).slice(0, o.limit),
  };
}

// ---------------------------------------------------------------------------
// Events, funnels, retention
// ---------------------------------------------------------------------------

export function events(app: DemoApp, stage: string, w: Window, res: QueryResolution) {
  const a = ANALYTICS[app.record.name];
  const step = QUERY_RESOLUTION_MS[res];
  const list = a?.events ?? [];
  const count = (e: DemoEvent, from: number) => eventCount(a!, stage, e, from, step);
  // A window's count is its buckets', as the rollups add them: the table agrees with the chart.
  const total = (e: DemoEvent, from: number, to: number) =>
    buckets({ from, to }, res).reduce((n, t) => n + count(e, t), 0);
  const length = w.to - w.from;
  return {
    stage,
    from: iso(w.from),
    to: iso(w.to),
    res,
    events: list
      .map((e) => ({
        name: e.name,
        count: total(e, w.from, w.to),
        previous: total(e, w.from - length, w.from - 1),
        declared: true,
      }))
      .toSorted((x, y) => y.count - x.count),
    series: buckets(w, res).map((t) => ({
      t: iso(t),
      counts: Object.fromEntries(list.map((e) => [e.name, count(e, t)])),
    })),
  };
}

/** An event's count in a bucket, dithered rather than rounded, so a quiet stage's rare events still add up. */
const eventCount = (a: DemoAnalytics, stage: string, e: DemoEvent, from: number, step: number) =>
  Math.floor(
    viewsIn(a, stage, from, step) * e.rate * (0.85 + 0.3 * noise(from, e.name.length)) +
      noise(from, 600 + e.name.length),
  );

/** An event's count over a window, by the buckets a chart of the window would use, so the two agree. */
const eventTotal = (a: DemoAnalytics, stage: string, e: DemoEvent, w: Window) => {
  const res = autoQueryResolution(w.from, w.to, Date.now(), storedHorizonMs('1m'));
  return buckets(w, res).reduce((n, t) => n + eventCount(a, stage, e, t, QUERY_RESOLUTION_MS[res]), 0);
};

const eventOf = (app: DemoApp, name: string) => {
  const a = ANALYTICS[app.record.name];
  const e = a?.events.find((x) => x.name === name);
  return a && e ? { a, e } : undefined;
};

/** Who did an event `count` times: fewer than the times it was done, in a bucket as in a window. */
const peopleOf = (count: number, share: number) => (count ? Math.max(1, Math.round(count * share)) : 0);

/** How many sessions back the demo looks for an event's newest lines. */
const LINES_LOOKED_THROUGH = 4_000;

/** The props an event's latest lines carry (the demo's events carry every one of theirs), and the newest. */
export function eventPropNames(app: DemoApp, stage: string, w: Window, name: string) {
  const found = eventOf(app, name);
  const seen = found ? Math.min(500, eventTotal(found.a, stage, found.e, w)) : 0;
  const latest: Array<{
    ts: string;
    sid: string;
    user?: string;
    props?: Readonly<Record<string, string>>;
  }> = [];
  if (found && seen) {
    let looked = 0;
    for (const s of sessionsBack(found.a, stage, w)) {
      if (latest.length >= EVENT_LINES_SHOWN || ++looked > LINES_LOOKED_THROUGH) break;
      for (const line of s.events)
        if (line.name === name && line.at <= Math.min(w.to, Date.now()))
          latest.push({
            ts: iso(line.at),
            sid: s.sid,
            ...(s.user ? { user: s.user } : {}),
            ...(line.props ? { props: line.props } : {}),
          });
    }
  }
  return {
    name,
    props: seen ? Object.keys(found?.e.props ?? {}).map((prop) => ({ prop, count: seen })) : [],
    seen,
    latest: latest.toSorted((x, y) => y.ts.localeCompare(x.ts)),
  };
}

export function eventProps(
  app: DemoApp,
  stage: string,
  w: Window,
  name: string,
  prop: string,
  limit: number,
) {
  const found = eventOf(app, name);
  const total = found ? eventTotal(found.a, stage, found.e, w) : 0;
  return {
    name,
    prop,
    rows: (found?.e.props?.[prop] ?? [])
      .map(([value, share]) => ({ value, count: Math.round(total * share) }))
      .toSorted((x, y) => y.count - x.count)
      .slice(0, limit),
  };
}

/** One event over time, narrowed by a prop's value and split by a prop: a share of its count each. */
export function eventSeries(
  app: DemoApp,
  stage: string,
  w: Window,
  res: QueryResolution,
  o: { readonly name: string; readonly by: string | undefined; readonly where: EventWhere | undefined },
) {
  const found = eventOf(app, o.name);
  const kept =
    o.where === undefined
      ? 1
      : (found?.e.props?.[o.where.prop]?.find(([value]) => value === o.where?.value)?.[1] ?? 0);
  // Narrowed to one of its own values, a prop has only that one.
  const values =
    o.by === undefined
      ? undefined
      : (found?.e.props?.[o.by] ?? [])
          .map(
            ([value, share]) =>
              [value, o.where?.prop === o.by ? Number(value === o.where?.value) : share] as const,
          )
          .filter(([, share]) => share > 0)
          .toSorted((x, y) => y[1] - x[1])
          .slice(0, EVENT_GROUPS);
  const series = buckets(w, res).map((t) => {
    const all = found ? eventCount(found.a, stage, found.e, t, QUERY_RESOLUTION_MS[res]) : 0;
    const count = kept === 1 ? all : Math.floor(all * kept + noise(t, 610));
    // Dithered as the counts are, and never more than are left.
    let left = count;
    const groups = values?.map(([, share], i) => {
      const hits = Math.min(left, share === 1 ? count : Math.floor(count * share + noise(t, 611 + i)));
      left -= hits;
      return hits;
    });
    return { t: iso(t), count, users: peopleOf(count, 0.82), ...(groups ? { groups } : {}) };
  });
  const count = series.reduce((n, b) => n + b.count, 0);
  return {
    stage,
    from: iso(w.from),
    to: iso(w.to),
    res,
    name: o.name,
    count,
    users: peopleOf(count, 0.46),
    ...(values
      ? {
          groups: values.map(([value], i) => ({
            value,
            count: series.reduce((n, b) => n + (b.groups?.[i] ?? 0), 0),
          })),
        }
      : {}),
    series,
  };
}

/** Who did each event over a window, as its series counts them. */
export function eventUsers(app: DemoApp, stage: string, w: Window) {
  const a = ANALYTICS[app.record.name];
  return {
    rows: (a?.events ?? [])
      .map((e) => ({ name: e.name, users: peopleOf(eventTotal(a!, stage, e, w), 0.46) }))
      .filter((r) => r.users > 0)
      .toSorted((x, y) => y.users - x.users),
  };
}

/** How often a step happens per page view: a page's share of views, or an event's rate. */
const stepRate = (a: DemoAnalytics, s: AnalyticsStep) =>
  s.kind === 'page'
    ? (a.pages.find((p) => p.route === s.route)?.share ?? 0)
    : (a.events.find((e) => e.name === s.name)?.rate ?? 0);

export function funnel(
  app: DemoApp,
  stage: string,
  w: Window,
  steps: ReadonlyArray<AnalyticsStep>,
  within: FunnelWithin,
) {
  const a = ANALYTICS[app.record.name];
  const unit = within === 'session' ? ('session' as const) : ('user' as const);
  const views = a ? viewsIn(a, stage, w.from, w.to - w.from) : 0;
  const units = a
    ? unit === 'session'
      ? views / a.pagesPerSession
      : (views / a.pagesPerSession) * a.signedIn * 0.35
    : 0;
  const longer = { session: 1, '1h': 1.1, '1d': 1.3, '7d': 1.5, '30d': 1.6 }[within];
  let count = 0;
  return {
    unit,
    steps: steps
      .map((step, i) => {
        const key = step.kind === 'page' ? step.route : step.name;
        const reach = a ? Math.min(1, stepRate(a, step) * (i === 0 ? a.pagesPerSession : 1.4) * longer) : 0;
        count =
          i === 0
            ? Math.round(units * reach)
            : Math.round(
                count * Math.min(0.85, Math.max(0.04, reach * (0.75 + 0.5 * noise(hashOf(key) * MIN, 170)))),
              );
        const first = i === 0 ? count : undefined;
        return {
          step,
          count,
          conversion: i === 0 ? (first ? 1 : 0) : 0,
          medianMs:
            i === 0
              ? null
              : Math.round((8_000 + 160_000 * noise(hashOf(key) * MIN, 171)) * (unit === 'user' ? 6 : 1)),
        };
      })
      .map((s, _, all) => ({
        ...s,
        conversion: all[0]!.count ? Math.round((s.count / all[0]!.count) * 10_000) / 10_000 : 0,
      })),
  };
}

export function retention(app: DemoApp, stage: string, w: Window, period: RetentionPeriod) {
  const a = ANALYTICS[app.record.name];
  const size = period === 'week' ? 7 * DAY : DAY;
  const origin = period === 'week' ? 4 * DAY : 0;
  const first = Math.floor((w.from - origin) / size);
  const last = Math.floor((Math.min(w.to, nowMinute()) - origin) / size);
  const cohorts = [];
  for (let p = first; p <= last; p++) {
    const start = p * size + origin;
    const people = a
      ? Math.round((viewsIn(a, stage, start, size) / a.pagesPerSession) * a.signedIn * 0.12)
      : 0;
    const keep = period === 'week' ? 0.46 : 0.31;
    cohorts.push({
      start: iso(start),
      size: people,
      returned: Array.from({ length: last - p + 1 }, (_, i) =>
        i === 0 ? people : Math.round(people * keep * 0.84 ** (i - 1) * (0.85 + 0.3 * noise(start, 180 + i))),
      ),
    });
  }
  return { period, cohorts };
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

/** Odd, so multiplying by it modulo a power of two can be undone, by its inverse there. */
const SID_BITS = 40n;
const SID_FACTOR = 0x9e3779b97fn;
const SID_INVERSE = (() => {
  // Newton's iteration: each step doubles the bits that are right.
  let inverse = 1n;
  for (let i = 0; i < 6; i++)
    inverse = BigInt.asUintN(Number(SID_BITS), inverse * (2n - SID_FACTOR * inverse));
  return inverse;
})();
/** The most sessions one minute starts. */
const SID_MINUTE = 1_296;

/**
 * Session ids that encode their start minute and index, so a session can be rebuilt from its id, but
 * mixed, so no two that follow each other look alike.
 */
const sidOf = (minute: number, index: number) =>
  `${BigInt.asUintN(
    Number(SID_BITS),
    (BigInt(minute / MIN) * BigInt(SID_MINUTE) + BigInt(index)) * SID_FACTOR,
  )
    .toString(16)
    .padStart(10, '0')}demo`;

export function decodeSid(sid: string): { minute: number; index: number } | undefined {
  const m = /^([0-9a-f]{10})demo$/.exec(sid);
  if (!m) return undefined;
  const packed = Number(BigInt.asUintN(Number(SID_BITS), BigInt(`0x${m[1]!}`) * SID_INVERSE));
  return { minute: Math.floor(packed / SID_MINUTE) * MIN, index: packed % SID_MINUTE };
}

const pick = (table: ReadonlyArray<readonly [string, number]>, r: number) => {
  const total = table.reduce((s, [, w]) => s + w, 0);
  let at = r * total;
  for (const [v, w] of table) {
    at -= w;
    if (at <= 0) return v;
  }
  return table.at(-1)![0];
};

interface DemoSession {
  readonly sid: string;
  readonly start: number;
  readonly pages: ReadonlyArray<{
    readonly route: string;
    readonly path: string;
    readonly at: number;
    readonly ms: number;
  }>;
  readonly ch: string;
  readonly ref?: string;
  readonly country: string;
  readonly dev: 'desktop' | 'mobile' | 'tablet';
  readonly br: string;
  readonly os: string;
  readonly user?: string;
  readonly errors: number;
  readonly events: ReadonlyArray<{
    readonly name: string;
    readonly at: number;
    readonly props?: Readonly<Record<string, string>>;
  }>;
  readonly replay: boolean;
  readonly end: number;
}

const pathOf = (route: string, salt: number) =>
  route.replace(':id', String(1000 + Math.floor(noise(salt * MIN, 191) * 9000)));

/** Every session of a stage as a pure function of its id. */
export function sessionOf(a: DemoAnalytics, sid: string): DemoSession | undefined {
  const d = decodeSid(sid);
  if (!d) return undefined;
  // `noise` reads whole minutes, so each session of a minute draws from minutes of its own.
  const r = (k: number) => noise(d.minute + (d.index + 1) * 7_919 * MIN, 200 + k);
  const start = d.minute + Math.floor(r(0) * 59_000);
  const bounced = r(1) < a.bounceRate;
  const count = bounced
    ? 1
    : Math.min(9, 2 + Math.floor(-Math.log(Math.max(r(2), 1e-6)) * (a.pagesPerSession - 1.4)));
  const shown = a.flags['source-health'] !== undefined && start >= HEALTH_SHOWN;
  // The list is opened minutes after it first shows a source's health, whatever the hour the demo starts at.
  const opened =
    shown && d.index === 0 && d.minute >= HEALTH_SHOWN + 3 * MIN && d.minute < HEALTH_SHOWN + 6 * MIN;
  const entry = opened
    ? '/sources'
    : pick(
        a.pages.map((p) => [p.route, p.entry] as const),
        r(3),
      );
  const pages: Array<DemoSession['pages'][number]> = [];
  let at = start;
  for (let i = 0; i < count; i++) {
    const route =
      i === 0
        ? entry
        : pick(
            a.pages.map((p) => [p.route, p.share] as const),
            r(10 + i),
          );
    const ms = bounced
      ? Math.round(3_000 + r(20) * 6_000)
      : Math.round(a.visibleMs * (0.3 + 1.4 * r(30 + i)));
    pages.push({ route, path: pathOf(route, d.index * 31 + i), at, ms });
    at += ms + Math.round(400 + r(40 + i) * 2_500);
  }
  const ch = pick(DIMENSIONS.channel, r(4));
  const ref =
    ch === 'search'
      ? r(5) < 0.8
        ? 'www.google.com'
        : 'duckduckgo.com'
      : ch === 'social'
        ? r(5) < 0.5
          ? 'news.ycombinator.com'
          : 'bsky.app'
        : ch === 'ai'
          ? r(5) < 0.6
            ? 'chatgpt.com'
            : 'claude.ai'
          : ch === 'referral'
            ? 'github.com'
            : undefined;
  const dev = pick(DIMENSIONS.device, r(6)) as DemoSession['dev'];
  const os =
    dev === 'mobile'
      ? r(7) < 0.6
        ? 'iOS'
        : 'Android'
      : dev === 'tablet'
        ? 'iOS'
        : pick(
            DIMENSIONS.os.filter(([o]) => o !== 'iOS' && o !== 'Android'),
            r(7),
          );
  const br =
    os === 'iOS'
      ? 'Safari'
      : pick(
          DIMENSIONS.browser.filter(([b]) => b !== 'Safari' || os === 'macOS'),
          r(8),
        );
  const tracked = bounced
    ? []
    : a.events.flatMap((e, i) =>
        r(60 + i) < Math.min(0.9, e.rate * count)
          ? [
              {
                name: e.name,
                at: pages[Math.floor(r(70 + i) * pages.length)]!.at + 2_000 + Math.floor(r(80 + i) * 9_000),
                ...(e.props
                  ? {
                      props: Object.fromEntries(
                        Object.entries(e.props).map(([prop, values], k) => [
                          prop,
                          pick(values, r(90 + i * 4 + k)),
                        ]),
                      ),
                    }
                  : {}),
              },
            ]
          : [],
      );
  // The sources' list has thrown on some of its rows since it showed their health, and nothing else has.
  const broken = shown ? pages.find((p) => p.route === '/sources') : undefined;
  const errors = (
    shown ? broken !== undefined && (opened || r(9) < 0.12) : r(9) < errorRate(start) * count * 2.5
  )
    ? 1
    : 0;
  if (broken !== undefined && errors > 0 && r(15) < 0.4)
    tracked.push({ name: '$rage_click', at: broken.at + 4_200, props: { el: 'button#add' } });
  const end = Math.max(at, ...tracked.map((e) => e.at));
  return {
    sid,
    start,
    pages,
    ch,
    ...(ref ? { ref } : {}),
    country: pick(DIMENSIONS.country, r(11)),
    dev,
    br,
    os,
    ...(r(12) < a.signedIn
      ? { user: (Math.floor(r(13) * 0xffffffff) >>> 0).toString(16).padStart(8, '0') }
      : {}),
    errors,
    events: tracked,
    replay: !bounced && r(14) < a.replay,
    end,
  };
}

/**
 * Sessions starting in the minute at `minute`, rounded up or down by chance:
 * a quiet stage (under one session a minute) still lists the sessions its
 * totals count.
 */
const sessionsAt = (a: DemoAnalytics, stage: string, minute: number) =>
  Math.floor(viewsAt(a, stage, minute) / a.pagesPerSession + noise(minute, 404));

const toSummary = (s: DemoSession): SessionSummary => ({
  sid: s.sid,
  start: iso(s.start),
  end: iso(s.end),
  durationMs: s.end - s.start,
  pages: s.pages.length,
  entry: s.pages[0]!.route,
  ch: s.ch,
  ...(s.ref ? { ref: s.ref } : {}),
  country: s.country,
  dev: s.dev,
  br: s.br,
  os: s.os,
  ...(s.user ? { user: s.user } : {}),
  errors: s.errors,
  events: s.events.length,
  replay: s.replay,
  path: sessionPath(s.pages.map((p) => p.route)),
});

/**
 * A stage's sessions, newest first, back to the window's start: up to now, as its page views are (`viewsAt`).
 */
function* sessionsBack(a: DemoAnalytics, stage: string, w: Window): Generator<DemoSession> {
  const end = Math.min(w.to, Date.now());
  for (let m = Math.floor(end / MIN) * MIN; m >= w.from; m -= MIN)
    yield* Array.from({ length: sessionsAt(a, stage, m) }, (_, i) => sessionOf(a, sidOf(m, i))!)
      .filter((s) => s.start <= end)
      .toSorted((x, y) => y.start - x.start);
}

export function sessions(
  app: DemoApp,
  stage: string,
  w: Window,
  f: SessionFilters | undefined,
  limit: number,
) {
  const a = ANALYTICS[app.record.name];
  if (!a) return { sessions: [] };
  const out: SessionSummary[] = [];
  for (const s of sessionsBack(a, stage, w)) {
    if (out.length >= limit) break;
    if (f?.errors && !s.errors) continue;
    if (f?.replay && !s.replay) continue;
    if (f?.user && s.user !== f.user) continue;
    if (f?.page && !s.pages.some((p) => p.route === f.page)) continue;
    if (f?.country && s.country !== f.country) continue;
    if (f?.device && s.dev !== f.device) continue;
    out.push(toSummary(s));
  }
  return { sessions: out };
}

const TRACE_VIEW = 0xfe;

/** A page view's trace id: its session's minute and index and the page, under a route index no request uses. */
const viewTrace = (sid: string, page: number) => {
  const d = decodeSid(sid)!;
  return `${Math.floor(d.minute / MIN)
    .toString(16)
    .padStart(
      10,
      '0',
    )}${TRACE_VIEW.toString(16)}${((d.index << 4) | page).toString(16).padStart(4, '0')}${'0'.repeat(16)}`;
};
const viewSpan = (trace: string) => trace.slice(0, 16);

/** The events of a demo session, oldest first, with the stream each was written to. */
export function sessionItems(app: DemoApp, stage: string, s: DemoSession): SessionItem[] {
  return remember(itemsCache, `${app.record.name}/${stage}/${s.sid}`, () => buildItems(app, stage, s));
}

type SessionItem = { ts: string; stream: 'browser' | 'web' | 'worker'; event: TelemetryEvent };

/** Results the logs and traces endpoints ask for again and again (every stats bucket reads its minutes). */
const itemsCache = new Map<string, SessionItem[]>();
const linesCache = new Map<string, LogLine[]>();
const remember = <A>(cache: Map<string, A>, key: string, make: () => A): A => {
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  if (cache.size >= 20_000) cache.clear();
  const value = make();
  cache.set(key, value);
  return value;
};

function buildItems(app: DemoApp, stage: string, s: DemoSession): SessionItem[] {
  const a = ANALYTICS[app.record.name]!;
  const name = app.record.name;
  const rev = revAt(name, stage, s.start);
  const who = {
    sid: s.sid,
    country: s.country,
    dev: s.dev,
    br: s.br,
    os: s.os,
    ...(s.user ? { user: s.user } : {}),
  };
  const base = (ts: number) => ({ _p: 1 as const, ts, app: name, stage, rev });
  const items: SessionItem[] = [];
  const push = (stream: 'browser' | 'web', event: TelemetryEvent) =>
    items.push({ ts: iso(event.ts), stream, event });
  s.pages.forEach((p, i) => {
    const trace = viewTrace(s.sid, i);
    const span = viewSpan(trace);
    const page = a.pages.find((x) => x.route === p.route)!;
    push('browser', {
      ...base(p.at),
      ...who,
      t: 'view',
      trace,
      span,
      view: span,
      path: p.path,
      route: p.route,
      ...(i === 0 && s.ref ? { ref: s.ref } : {}),
      ch: s.ch,
      vis: `v${s.sid.slice(1, 9)}`,
      n: i + 1,
      entry: s.pages[0]!.route,
      ...(i === 0 ? { nv: true as const } : {}),
      sb: hashOf(s.sid) % 100,
      sw: s.dev === 'mobile' ? 390 : 1440,
      ...(i === 0
        ? {
            ttfb: Math.round(loadOf(page, 'ttfb', p.at, s.dev)),
            fcp: Math.round(loadOf(page, 'fcp', p.at, s.dev)),
          }
        : {}),
      ...(i === 1 ? { unb: { entry: s.pages[0]!.route, ch: s.ch, at: s.start } } : {}),
    });
    // The page's API calls share its trace, below the view.
    const calls = requestsAt(app, stage, Math.floor(p.at / MIN) * MIN, 2).slice(0, 1 + (i % 2));
    calls.forEach((c, k) =>
      push('web', {
        ...base(p.at + 180 + k * 140 + c.dur),
        t: 'req',
        trace,
        span: `${trace.slice(2, 16)}${k.toString(16).padStart(2, '0')}`,
        parent: span,
        method: c.route.method,
        route: c.route.route,
        status: c.status,
        dur: c.dur,
        sid: s.sid,
        ...(s.user ? { user: s.user } : {}),
        ...(c.recorded ? {} : { calls: c.calls, callMs: Math.round(c.dur * 0.6) }),
      }),
    );
    push('browser', {
      ...base(p.at + p.ms),
      ...who,
      t: 'leave',
      view: span,
      path: p.path,
      route: p.route,
      ms: p.ms,
      scroll: Math.round(30 + 70 * noise(p.at, 210)),
      lcp: Math.round(loadOf(page, 'lcp', p.at, s.dev)),
      ...(i % 2 === 0 ? { inp: Math.round(loadOf(page, 'inp', p.at, s.dev)) } : {}),
      cls: Math.round(loadOf(page, 'cls', p.at, s.dev) * 1000) / 1000,
      ...(s.pages.length === 1 && p.ms >= 10_000 ? { unb: { entry: p.route, ch: s.ch, at: s.start } } : {}),
    });
    if (name === 'atlas' && i === 0) {
      const layout = noise(hashOf(s.user ?? s.sid) * MIN, 220) < 0.5 ? 'list' : 'cards';
      push('browser', {
        ...base(p.at + 900),
        ...who,
        t: 'exposure',
        view: span,
        flag: 'search-layout',
        variant: layout,
        unit: s.user ? 'user' : 'session',
        src: 'browser',
      });
    }
  });
  for (const e of s.events)
    push('browser', {
      ...base(e.at),
      ...who,
      t: 'track',
      name: e.name,
      src: 'browser',
      ...(e.props ? { props: e.props } : {}),
    });
  if (s.errors) {
    const p = erredOn(s);
    const trace = viewTrace(s.sid, s.pages.indexOf(p));
    const span = viewSpan(trace);
    push('browser', {
      ...base(p.at + THREW_MS),
      ...who,
      t: 'err',
      source: 'browser',
      trace,
      view: span,
      path: p.path,
      route: p.route,
      ...(s.start >= HEALTH_SHOWN ? NO_HEALTH : NO_ANSWER),
    });
    push('browser', {
      ...base(p.at + 1_300),
      ...who,
      t: 'call',
      trace,
      view: span,
      method: 'GET',
      route: '/api/sources',
      status: inIncident(p.at) ? 502 : 0,
      ms: inIncident(p.at) ? 30_000 : 4_200,
      reason: inIncident(p.at) ? 'http' : 'network',
    });
  }
  if (s.replay) {
    // Each chunk is flushed 10 s in, and the last as the page goes, with the session's last line.
    for (let i = 0; i < replayChunks(s); i++)
      push('browser', {
        ...base(Math.min(s.start + (i + 1) * 10_000, s.end)),
        ...who,
        t: 'replay',
        seq: REPLAY_SEQ_PER_PAGE + i,
        bytes: chunkBytes(s, i),
      });
  }
  return items.toSorted((x, y) => x.event.ts - y.event.ts);
}

/** What the sources' list has thrown since it showed their health. */
const NO_HEALTH = {
  name: 'TypeError',
  message: "Cannot read properties of null (reading 'health')",
  stack: `TypeError: Cannot read properties of null (reading 'health')
    at SourceRow (src/web/sources/row.tsx:41:23)
    at renderWithHooks (react-dom.production.js:1:44521)
    at SourceList (src/web/sources/list.tsx:18:9)`,
  fingerprint: 'fp_health',
};
/** What a page threw before then, when the call for what it lists failed. */
const NO_ANSWER = {
  name: 'TypeError',
  message: "Cannot read properties of undefined (reading 'map')",
  stack: `TypeError: Cannot read properties of undefined (reading 'map')
    at List (src/web/list.tsx:12:20)
    at renderWithHooks (react-dom.production.js:1:44521)`,
  fingerprint: 'fp_noanswer',
};
/** How long after a page opened it threw. */
const THREW_MS = 1_400;
/** The page of a session that threw. */
const erredOn = (s: DemoSession) => s.pages.find((x) => x.route.startsWith('/sources')) ?? s.pages[0]!;

export function session(app: DemoApp, stage: string, sid: string) {
  const a = ANALYTICS[app.record.name];
  const s = a ? sessionOf(a, sid) : undefined;
  if (!s || s.start > Date.now()) return undefined;
  return { session: toSummary(s), items: sessionItems(app, stage, s) };
}

/**
 * A page view's trace: the view, the calls its page made while it loaded and
 * their spans, for the trace endpoint. Undefined for any other trace.
 */
export function viewTraceEvents(app: DemoApp, stage: string, trace: string): TelemetryEvent[] | undefined {
  if (!/^[0-9a-f]{10}fe[0-9a-f]{4}0{16}$/.test(trace)) return undefined;
  const minute = Number.parseInt(trace.slice(0, 10), 16) * MIN;
  const packed = Number.parseInt(trace.slice(12, 16), 16);
  const sid = sidOf(minute, packed >> 4);
  const found = session(app, stage, sid);
  if (!found) return [];
  return found.items.map((i) => i.event).filter((e) => e.trace === trace);
}

// ---------------------------------------------------------------------------
// Replays
// ---------------------------------------------------------------------------

/** A recording's chunks: one per 10 s, an hour at most. */
const replayChunks = (s: DemoSession) => Math.max(1, Math.min(360, Math.ceil((s.end - s.start) / 10_000)));
const chunkBytes = (s: DemoSession, seq: number) =>
  (seq === 0 ? 18_400 : 2_100) + Math.floor(noise(s.start + seq * MIN, 230) * 3_000);

export function replay(app: DemoApp, stage: string, sid: string) {
  const a = ANALYTICS[app.record.name];
  const s = a ? sessionOf(a, sid) : undefined;
  if (!s || !s.replay || s.start > Date.now()) return undefined;
  return {
    sid,
    // The apps are single-page: one recording, started by the session's first view (`n` 1).
    chunks: Array.from({ length: replayChunks(s) }, (_, i) => ({
      seq: REPLAY_SEQ_PER_PAGE + i,
      bytes: chunkBytes(s, i),
      url: `/v1/demo/replay/${app.record.name}/${encodeURIComponent(stage)}/${sid}/${REPLAY_SEQ_PER_PAGE + i}`,
    })),
  };
}

/**
 * One chunk of a demo recording: rrweb events as JSON, as a browser reads a real chunk (the ingest
 * stores them gzip-encoded, so a fetch decodes them): what was recorded in its 10 s. Like a real
 * recording, it ends when the session does: the last chunk is flushed as the page goes.
 */
export function replayChunk(app: DemoApp, sid: string, chunk: number): Uint8Array | undefined {
  const a = ANALYTICS[app.record.name];
  const s = a ? sessionOf(a, sid) : undefined;
  const seq = chunk - REPLAY_SEQ_PER_PAGE;
  if (!s || !s.replay || !Number.isInteger(seq) || seq < 0 || seq >= replayChunks(s)) return undefined;
  const from = s.start + seq * 10_000;
  const to = seq === replayChunks(s) - 1 ? s.end + 1 : from + 10_000;
  const recorded = recordingOf(app.record.name, s, (key) => noise(s.start + key * MIN, 240));
  return new TextEncoder().encode(
    JSON.stringify(recorded.filter(({ timestamp }) => timestamp >= from && timestamp < to)),
  );
}

// ---------------------------------------------------------------------------
// Flags and experiments
// ---------------------------------------------------------------------------

export interface DemoFlag {
  readonly app: string;
  readonly stage: string;
  readonly name: string;
  state: FlagState;
  updatedAt: string;
  updatedBy: string;
}

const flag = (
  app: string,
  name: string,
  state: FlagState,
  at: number,
  by = 'demo',
  stage = 'prod',
): DemoFlag => ({
  app,
  stage,
  name,
  state,
  updatedAt: iso(at),
  updatedBy: by,
});

export const EXPERIMENT_START = T0 - 9 * DAY - 3 * HOUR;
/**
 * new-ranking went to half of prod soon after the deployment that changed the ranking, and timeouts began.
 */
export const RANKING_RAISED = T0 - 3 * HOUR + 15 * MIN;
/** source-health was turned back on once a deployment showed it in the list, whose rows then broke. */
export const HEALTH_SHOWN = T0 - 2.2 * DAY + 13 * MIN;
/** The preview's flags were turned on soon after its last deployment. */
export const PREVIEW_FLAGS = T0 - 5.8 * HOUR;

/** The demo's flags as it starts. */
const initialFlags = (): Array<readonly [string, DemoFlag]> =>
  [
    flag(
      'atlas',
      'new-ranking',
      {
        enabled: true,
        rollout: 50,
        users: { 'demo@example.com': 'true', 'jo-marsh@example.com': 'true' },
        salt: '5f1c09ab2e7d4c61',
      },
      RANKING_RAISED,
    ),
    flag(
      'atlas',
      'source-health',
      { enabled: true, rollout: 100, serve: 'true', salt: '91d3e0c2b7a8f415' },
      HEALTH_SHOWN,
    ),
    flag(
      'atlas',
      'search-layout',
      {
        variants: ['list', 'cards'],
        enabled: true,
        rollout: 100,
        split: { list: 50, cards: 50 },
        salt: 'c84a1e7f30b9d256',
        experiment: {
          id: 'x_layout',
          goal: { kind: 'event', name: 'item.saved' },
          startedAt: EXPERIMENT_START,
        },
      },
      EXPERIMENT_START,
    ),
    // The deploy that broke refreshes took it out of plat.config.ts; its rules wait to be deleted or
    // declared again.
    flag(
      'atlas',
      'digest-preview',
      { enabled: true, rollout: 10, users: { 'ada@example.com': 'true' }, salt: '0a7e3d915cf284b6' },
      T0 - 30 * DAY,
    ),
    flag(
      'atlas',
      'source-health',
      { enabled: true, rollout: 100, salt: '3b90d7e15fc2a846' },
      PREVIEW_FLAGS,
      'jo-marsh',
      'pr-41',
    ),
    flag(
      'atlas',
      'new-ranking',
      { enabled: true, rollout: 100, users: { 'demo@example.com': 'false' }, salt: '6ce1f48a07b93d25' },
      PREVIEW_FLAGS + 4 * MIN,
      'demo',
      'pr-41',
    ),
    flag(
      'atlas',
      'search-layout',
      {
        variants: ['list', 'cards'],
        enabled: true,
        rollout: 100,
        serve: 'cards',
        salt: 'e2750b9cd68f1a34',
      },
      PREVIEW_FLAGS + 6 * MIN,
      'demo',
      'pr-41',
    ),
    flag('notes', 'cursor-trails', { enabled: false, rollout: 0, salt: '7b2f84c0e19ad653' }, T0 - 6 * DAY),
  ].map((f) => [`${f.app}/${f.stage}/${f.name}`, f] as const);

/** The demo's flag rules as it starts (its writes change them in its state table). */
export const demoFlagsAtStart = (): DemoFlag[] => initialFlags().map(([, f]) => f);

const EXPERIMENTS: ReadonlyArray<Experiment & { readonly app: string }> = [
  {
    app: 'atlas',
    id: 'x_layout',
    flag: 'search-layout',
    stage: 'prod',
    goal: { kind: 'event' as const, name: 'item.saved' },
    variants: ['list', 'cards'],
    split: { list: 50, cards: 50 },
    rollout: 100,
    startedAt: iso(EXPERIMENT_START),
    startedBy: 'demo',
    status: 'running' as const,
  },
  {
    app: 'atlas',
    id: 'x_health',
    flag: 'source-health',
    stage: 'prod',
    goal: { kind: 'page' as const, route: '/sources/:id' },
    variants: ['false', 'true'],
    split: { false: 50, true: 50 },
    rollout: 100,
    startedAt: iso(T0 - 26 * DAY),
    startedBy: 'demo',
    stoppedAt: iso(T0 - 12 * DAY),
    stoppedBy: 'demo',
    shipped: 'true',
    status: 'stopped' as const,
  },
];

/** The demo's experiments, running and past, as it starts (its writes add and stop them). */
export const demoExperimentsAtStart = (): Array<Experiment & { readonly app: string }> => [...EXPERIMENTS];

/** What a flag served before its demo rules did, where that shows in the last day's exposures. */
const servedBefore = (app: string, stage: string, name: string): FlagState | undefined =>
  app === 'atlas' && stage === 'prod' && name === 'new-ranking'
    ? { enabled: true, rollout: 25, salt: '5f1c09ab2e7d4c61' }
    : undefined;

/**
 * A flag's exposures by variant in each hour from the one holding `from` up to `to`, by the rules
 * the stage had then: `rule` since it was set, and before that what the demo started with.
 */
export function flagExposures(
  app: string,
  stage: string,
  name: string,
  rule: { readonly state: FlagState; readonly updatedAt?: string | undefined },
  from: number,
  to: number,
): Record<string, number[]> {
  const a = ANALYTICS[app];
  if (!a || !(name in a.flags)) return {};
  const start = initialFlags().find(([key]) => key === `${app}/${stage}/${name}`)?.[1];
  const stateAt = (t: number): FlagState | undefined => {
    const set = rule.updatedAt === undefined ? 0 : Date.parse(rule.updatedAt);
    if (t >= set) return rule.state;
    return start !== undefined && t >= Date.parse(start.updatedAt)
      ? start.state
      : servedBefore(app, stage, name);
  };
  const first = Math.floor(from / HOUR);
  const hours = Math.floor((to - 1) / HOUR) - first + 1;
  const out: Record<string, number[]> = {};
  for (let i = 0; i < hours; i++) {
    const t = (first + i) * HOUR;
    const state = stateAt(t + HOUR / 2);
    if (state === undefined || !state.enabled) continue;
    const variants = state.variants ?? ['false', 'true'];
    const reads = viewsIn(a, stage, t, HOUR) * (name === 'source-health' ? 0.12 : 0.6);
    const share = state.rollout / 100;
    const served = state.serve ?? variants[1] ?? variants[0]!;
    const weights = state.split ?? { [served]: 1 };
    const total = Object.values(weights).reduce((sum, weight) => sum + weight, 0) || 1;
    const shares = new Map<string, number>([[variants[0]!, 1 - share]]);
    for (const [variant, weight] of Object.entries(weights))
      shares.set(variant, (shares.get(variant) ?? 0) + (share * weight) / total);
    for (const [variant, of] of shares) {
      const count = of === 0 ? 0 : part(reads, of, 250 + variants.indexOf(variant), t);
      if (count > 0) (out[variant] ??= Array.from({ length: hours }, () => 0))[i] = count;
    }
  }
  return out;
}

/**
 * An experiment's counts per variant over `from`..`to`, split evenly as the
 * demo's are: `cards` converts better.
 */
export function experimentCounts(
  app: string,
  stage: string,
  variants: ReadonlyArray<string>,
  from: number,
  to: number,
): Record<string, VariantCounts> {
  const a = ANALYTICS[app];
  if (!a) return {};
  const units = Math.round((viewsIn(a, stage, from, to - from) / a.pagesPerSession) * 0.8);
  const rates: Record<string, number> = { list: 0.081, cards: 0.093, false: 0.142, true: 0.171 };
  return Object.fromEntries(
    variants.map((v, i) => {
      const exposed = part(units, 1 / variants.length, 260 + i, from);
      return [v, { exposed, converted: Math.round(exposed * (rates[v] ?? 0.1)) }];
    }),
  );
}

/** Page views that started traces in `w`, newest first, as the trace list shows them. */
export function viewTraceSummaries(app: DemoApp, stage: string, w: Window, picks: TracePicks, limit: number) {
  const a = ANALYTICS[app.record.name];
  const out: TraceSummary[] = [];
  if (!a) return out;
  const end = Math.min(w.to, Date.now());
  const stride = Math.max(1, Math.floor((end - w.from) / MIN / 400));
  for (let m = Math.floor(end / MIN) * MIN; m >= w.from && out.length < limit; m -= stride * MIN) {
    for (let i = Math.min(sessionsAt(a, stage, m), 2) - 1; i >= 0; i--) {
      const s = sessionOf(a, sidOf(m, i))!;
      if (s.start > Date.now()) continue;
      const items = sessionItems(app, stage, s);
      const view = items.find((it) => it.event.t === 'view' && it.event.trace === viewTrace(s.sid, 0))?.event;
      const row = view && traceSummary(view);
      if (row && passesTrace(row, picks)) out.push(row);
    }
  }
  return out;
}

/** The sessions of a minute whose lines the logs have, and how long after it. */
const sampled = (a: DemoAnalytics, stage: string, minute: number): ReadonlyArray<DemoSession> =>
  Array.from({ length: Math.min(sessionsAt(a, stage, minute), 2) }, (_, i) =>
    sessionOf(a, sidOf(minute, i))!,
  ).toReversed();
const LISTED_MS = 5 * MIN;

/** The browser's log lines of the minute at `minute`: a sample of the sessions active in it. */
export function browserLines(app: DemoApp, stage: string, minute: number): LogLine[] {
  return remember(linesCache, `${app.record.name}/${stage}/${minute}`, () => buildLines(app, stage, minute));
}

function buildLines(app: DemoApp, stage: string, minute: number): LogLine[] {
  const a = ANALYTICS[app.record.name];
  if (!a) return [];
  const lines: LogLine[] = [];
  for (let m = minute - LISTED_MS; m <= minute; m += MIN) {
    for (const s of sampled(a, stage, m)) {
      if (s.end < minute || s.start > Date.now()) continue;
      for (const item of sessionItems(app, stage, s)) {
        if (item.stream !== 'browser' || item.event.ts < minute || item.event.ts >= minute + MIN) continue;
        lines.push(toLogLine('browser', item.event.ts, JSON.stringify(item.event)));
      }
    }
  }
  return lines;
}

/**
 * The sessions `NO_HEALTH` was thrown in on prod, oldest first, and when: the ones the logs have lines of.
 * Kept for the minute.
 */
let healthCache: { readonly minute: number; readonly thrown: ReadonlyArray<HealthThrown> } | undefined;
interface HealthThrown {
  readonly at: number;
  readonly s: DemoSession;
}
const healthThrown = (a: DemoAnalytics): ReadonlyArray<HealthThrown> => {
  const minute = nowMinute();
  if (healthCache?.minute !== minute) {
    const thrown: HealthThrown[] = [];
    for (let m = Math.floor(HEALTH_SHOWN / MIN) * MIN; m <= minute; m += MIN)
      for (const s of sampled(a, 'prod', m)) {
        const at = erredOn(s).at + THREW_MS;
        const listed = at < m + LISTED_MS + MIN && at <= Date.now();
        if (s.errors > 0 && s.start >= HEALTH_SHOWN && listed) thrown.push({ at, s });
      }
    healthCache = { minute, thrown: thrown.toSorted((x, y) => x.at - y.at) };
  }
  return healthCache.thrown;
};

/** When a browser error group's events happened. */
export const browserErrorTimes = (app: DemoApp): number[] => {
  const a = ANALYTICS[app.record.name];
  return a === undefined ? [] : healthThrown(a).map(({ at }) => at);
};

/** Browser error groups: a page of atlas failed to render a source's health. */
export function browserErrorGroups(app: DemoApp, stage: string): ErrorGroup[] {
  const a = ANALYTICS[app.record.name];
  if (app.record.name !== 'atlas' || a === undefined || stage !== 'prod') return [];
  const thrown = healthThrown(a);
  const last = thrown.at(-1);
  if (last === undefined) return [];
  const { fingerprint, name, message, stack } = NO_HEALTH;
  const err = sessionItems(app, stage, last.s).find((i) => i.event.t === 'err')?.event;
  return [
    {
      fingerprint,
      stage,
      name,
      message,
      source: 'browser',
      count: thrown.length,
      firstSeen: iso(thrown[0]!.at),
      lastSeen: iso(last.at),
      status: 'open',
      sample: {
        stack,
        route: '/sources',
        rev: revAt('atlas', 'prod', last.at),
        ...(err && err.t === 'err'
          ? {
              ...(err.path ? { path: err.path } : {}),
              ...(err.sid ? { sid: err.sid } : {}),
              ...(err.view ? { view: err.view } : {}),
              ...(err.trace ? { trace: err.trace } : {}),
              ...(err.br ? { br: err.br } : {}),
              ...(err.os ? { os: err.os } : {}),
              ...(err.dev ? { dev: err.dev } : {}),
            }
          : {}),
      },
    },
  ];
}

// ---------------------------------------------------------------------------
// Browser metrics, as the Metrics page and alert previews read them
// ---------------------------------------------------------------------------

/** Failed calls per page view: the incident's `/sources` calls failed in the browser too. */
const failedCallRate = (ts: number) => (inIncident(ts) ? 0.02 : 0.0012);

/**
 * A stage's browser rollup row (`b#`) of the bucket `from`..`from + step`,
 * from the same functions the analytics pages read (`totalsIn`,
 * `vitalHistograms`): Metrics agrees with Analytics and Vitals. None for a
 * bucket without views, or an app without analytics.
 */
export function browserRow(
  app: DemoApp,
  stage: string,
  from: number,
  step: number,
): Readonly<Record<string, number>> | undefined {
  const a = ANALYTICS[app.record.name];
  if (!a) return undefined;
  const t = whole(totalsIn(a, stage, from, step));
  if (t.views === 0) return undefined;
  const hists = vitalHistograms(a, stage, from, step);
  return {
    views: t.views,
    sessions: t.sessions,
    bounces: t.bounces,
    visitors: t.visitors,
    errors: t.errors,
    visMs: t.visMs,
    calls: Math.floor(viewsIn(a, stage, from, step) * failedCallRate(from + step / 2) + noise(from, 414)),
    ...Object.fromEntries(VITALS.flatMap((v) => hists[v].map((n, i) => [vitalAttr(v, i), n] as const))),
  };
}

/** Each declared event's count in the bucket `from`..`from + step` (`be#`), as Events reads them. */
export function eventRows(
  app: DemoApp,
  stage: string,
  from: number,
  step: number,
): ReadonlyArray<{ readonly name: string; readonly count: number }> {
  const a = ANALYTICS[app.record.name];
  if (!a) return [];
  return a.events
    .map((e) => ({ name: e.name, count: eventCount(a, stage, e, from, step) }))
    .filter((e) => e.count > 0);
}
