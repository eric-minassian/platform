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
  type BreakdownRow,
  type BrowserDimension,
  type ErrorGroup,
  type Experiment,
  type FlagState,
  type FunnelWithin,
  type LogLine,
  QUERY_RESOLUTION_MS,
  type QueryResolution,
  REPLAY_SEQ_PER_PAGE,
  type RetentionPeriod,
  type SeriesLine,
  type SeriesQuery,
  type SeriesResponse,
  seriesUnit,
  type SessionFilters,
  type SessionSummary,
  type TelemetryEvent,
  type TraceSummary,
  VITAL_SPECS,
  VITALS,
  type Vital,
  vitalShares,
} from '@ericminassian/platform-core';
import type { VariantCounts } from '../experiments.ts';
import { traceSummary } from '../insights.ts';
import { toLogLine } from '../logs.ts';
import { vitalPct } from '../telemetry/query.ts';
import { type DemoApp, diurnal, inIncident, noise, nowMinute, T0 } from './data.ts';
import { requestsAt, revAt, type Window } from './observe.ts';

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
  readonly flags: Readonly<Record<string, { readonly variants?: ReadonlyArray<string> }>>;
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
      'new-ranking': {},
      'source-health': {},
      'search-layout': { variants: ['list', 'cards'] },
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
    flags: { 'cursor-trails': {} },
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

export const analyticsOf = (app: string): DemoAnalytics | undefined => ANALYTICS[app];

/** What a demo deployment's manifest says of analytics and flags. */
export function manifestAnalytics(app: string) {
  const a = ANALYTICS[app];
  if (!a) return { flags: {} };
  return {
    analytics: {
      events: a.events.filter((e) => !e.name.startsWith('$')).map((e) => e.name),
      replay: a.replay,
    },
    flags: Object.fromEntries(
      Object.entries(a.flags).map(([name, f]) => [name, f.variants ? { variants: [...f.variants] } : {}]),
    ),
  };
}

const scaleFor = (stage: string) => (stage === 'prod' ? 1 : 0.04);

// ---------------------------------------------------------------------------
// Traffic
// ---------------------------------------------------------------------------

/** Page views in the minute starting at `ts`. */
export function viewsAt(a: DemoAnalytics, stage: string, ts: number): number {
  // The demo's clock runs, as the rest of its telemetry's does: there are views up to now.
  if (ts > nowMinute()) return 0;
  const rate = a.peak * diurnal(ts) * (0.75 + 0.5 * noise(ts, 401)) * scaleFor(stage);
  return Math.max(0, Math.round(rate + noise(ts, 402) - 0.5));
}

/** Page views over `[from, from + step)`: every minute up to an hour, a scaled sample of 30 beyond. */
export function viewsIn(a: DemoAnalytics, stage: string, from: number, step: number): number {
  const minutes = Math.max(1, Math.round(step / MIN));
  const sample = Math.min(minutes, 30);
  const stride = minutes / sample;
  let views = 0;
  for (let i = 0; i < sample; i++) views += viewsAt(a, stage, from + Math.floor(i * stride) * MIN);
  return Math.round(views * stride);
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

function totalsIn(a: DemoAnalytics, stage: string, from: number, step: number, share = 1): Totals {
  const views = Math.round(viewsIn(a, stage, from, step) * share);
  const started = Math.round(views / a.pagesPerSession);
  return {
    visitors: Math.round(started * 0.83),
    views,
    sessions: started,
    bounces: Math.round(started * a.bounceRate * (0.9 + 0.2 * noise(from, 411))),
    visMs: Math.round(views * a.visibleMs * (0.85 + 0.3 * noise(from, 412))),
    errors: Math.round(views * errorRate(from + step / 2) + noise(from, 413) * 0.8),
  };
}

function buckets(w: Window, res: QueryResolution): number[] {
  const step = QUERY_RESOLUTION_MS[res];
  const out: number[] = [];
  for (
    let t = Math.floor(w.from / step) * step;
    t <= Math.min(w.to, nowMinute()) && out.length < 2000;
    t += step
  )
    out.push(t);
  return out;
}

const addTotals = (into: Totals, t: Totals) => {
  for (const k of Object.keys(into) as Array<keyof Totals>) into[k] += t[k];
};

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
    const b = a ? totalsIn(a, stage, t, step, share) : zero();
    return { t: iso(t), visitors: b.visitors, views: b.views, sessions: b.sessions };
  });
  const sum = (from: number, to: number) => {
    const out = zero();
    if (!a) return out;
    for (const t of buckets({ from, to }, res)) addTotals(out, totalsIn(a, stage, t, step, share));
    return out;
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
  const total = totalsIn(
    a,
    stage,
    w.from,
    w.to - w.from,
    filterShare(
      a,
      filters?.filter((f) => f.dim !== by),
    ),
  );
  const rows: BreakdownRow[] =
    by === 'page'
      ? a.pages.map((p, i) => ({
          value: p.route,
          views: part(total.views, p.share, 20 + i, w.from),
          ...(source === 'rollups' ? { visMs: part(total.visMs, p.share, 30 + i, w.from) } : {}),
          ...(source === 'insights'
            ? {
                sessions: part(total.sessions, p.share * 1.3, 40 + i, w.from),
                visitors: part(total.visitors, p.share * 1.3, 50 + i, w.from),
              }
            : {}),
        }))
      : by === 'entry'
        ? a.pages.map((p, i) => {
            const started = part(total.sessions, p.entry, 60 + i, w.from);
            return {
              value: p.route,
              sessions: started,
              bounces: Math.round(started * a.bounceRate * (0.7 + 0.6 * noise(w.from, 70 + i))),
            };
          })
        : DIMENSIONS[by].map(([value, share], i) => {
            const started = part(total.sessions, share, 80 + i, w.from);
            const counted = by !== 'referrer' && !by.startsWith('utm_');
            return {
              value,
              sessions: started,
              visitors: Math.round(started * 0.83),
              ...(counted || source === 'insights'
                ? { views: part(total.views, share, 90 + i, w.from) }
                : {}),
              ...(counted && source === 'rollups'
                ? { bounces: Math.round(started * a.bounceRate * (0.8 + 0.4 * noise(w.from, 100 + i))) }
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

function erf(x: number): number {
  const s = Math.sign(x);
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  return (
    s *
    (1 -
      ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
        t *
        Math.exp(-x * x))
  );
}

/** `count` values of a vital spread log-normally around `median` over its buckets. */
export function vitalHistogramFor(vital: Vital, count: number, median: number): number[] {
  const { bounds } = VITAL_SPECS[vital];
  // CLS is mostly near zero with a long tail; the timings spread less.
  const sigma = vital === 'cls' ? 1.1 : 0.55;
  const mu = Math.log(Math.max(median, 1e-4));
  const cdf = (x: number) => (x <= 0 ? 0 : 0.5 * (1 + erf((Math.log(x) - mu) / (sigma * Math.SQRT2))));
  const edges = [0, ...bounds, Number.POSITIVE_INFINITY];
  return edges.slice(0, -1).map((lo, i) => {
    const hi = edges[i + 1]!;
    return Math.round(count * ((hi === Number.POSITIVE_INFINITY ? 1 : cdf(hi)) - cdf(lo)));
  });
}

const DEVICE_FACTOR: Record<string, number> = { desktop: 0.85, mobile: 1.45, tablet: 1.15 };

/** A page's median of a vital at `ts` on a device: `/sources` loaded slowly during the incident. */
function medianOf(p: DemoPage, vital: Vital, ts: number, device = 1): number {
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
  return base * device * slow * (0.9 + 0.2 * noise(ts, 120 + p.route.length));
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
  return Object.fromEntries(
    VITALS.map((vital) => {
      const hist = Array.from({ length: VITAL_SPECS[vital].bounds.length + 1 }, () => 0);
      // INP needs an interaction; about two thirds of views have one.
      const reported = vital === 'inp' ? 0.64 : vital === 'ttfb' || vital === 'fcp' ? 0.4 : 0.92;
      for (const p of pages) {
        const h = vitalHistogramFor(
          vital,
          views * p.share * reported,
          medianOf(p, vital, from + step / 2, device),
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
  const views = viewsIn(a, stage, w.from, w.to - w.from);
  return {
    stage,
    from: iso(w.from),
    to: iso(w.to),
    res,
    vitals: VITALS.map((vital) => {
      const shares = vitalShares(vital, all[vital]);
      const r = (x: number) => Math.round(x * 10_000) / 10_000;
      return {
        vital,
        count: all[vital].reduce((s, n) => s + n, 0),
        p75: vitalPct(vital, all[vital], 75),
        good: shares ? r(shares.good) : 0,
        needsImprovement: shares ? r(shares.needsImprovement) : 0,
        poor: shares ? r(shares.poor) : 0,
      };
    }),
    series: buckets(w, res).map((t) => ({
      t: iso(t),
      ...p75s(vitalHistograms(a, stage, t, step, pages, device)),
    })),
    pages: pages.map((p) => ({
      route: p.route,
      views: Math.round(views * p.share),
      ...p75s(vitalHistograms(a, stage, w.from, w.to - w.from, [p], device)),
    })),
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

/** The props an event's latest lines carry: the demo's events carry every one of theirs on each line. */
export function eventPropNames(app: DemoApp, stage: string, w: Window, name: string) {
  const a = ANALYTICS[app.record.name];
  const e = a?.events.find((x) => x.name === name);
  const seen = a && e ? Math.min(500, Math.round(viewsIn(a, stage, w.from, w.to - w.from) * e.rate)) : 0;
  return {
    name,
    props: seen ? Object.keys(e?.props ?? {}).map((prop) => ({ prop, count: seen })) : [],
    seen,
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
  const a = ANALYTICS[app.record.name];
  const e = a?.events.find((x) => x.name === name);
  const values = e?.props?.[prop] ?? [];
  const total = a && e ? Math.round(viewsIn(a, stage, w.from, w.to - w.from) * e.rate) : 0;
  return {
    name,
    prop,
    rows: values
      .map(([value, share], i) => ({ value, count: part(total, share, 160 + i, w.from) }))
      .toSorted((x, y) => y.count - x.count)
      .slice(0, limit),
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

/** Session ids that encode their start minute and index, so a session can be rebuilt from its id. */
const sidOf = (minute: number, index: number) =>
  `s${Math.floor(minute / MIN).toString(36)}${index.toString(36).padStart(2, '0')}demo`;

export function decodeSid(sid: string): { minute: number; index: number } | undefined {
  const m = /^s([0-9a-z]+)([0-9a-z]{2})demo$/.exec(sid);
  if (!m) return undefined;
  return { minute: Number.parseInt(m[1]!, 36) * MIN, index: Number.parseInt(m[2]!, 36) };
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
  readonly events: ReadonlyArray<{ readonly name: string; readonly at: number }>;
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
  const entry = pick(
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
              },
            ]
          : [],
      );
  const errors = r(9) < errorRate(start) * count * 2.5 ? 1 : 0;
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
});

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
  // Up to now: the demo's clock runs, as its page views' does (`viewsAt`).
  const now = Date.now();
  for (let m = Math.floor(Math.min(w.to, now) / MIN) * MIN; m >= w.from && out.length < limit; m -= MIN) {
    for (let i = sessionsAt(a, stage, m) - 1; i >= 0 && out.length < limit; i--) {
      const s = sessionOf(a, sidOf(m, i))!;
      if (s.start > Math.min(w.to, now)) continue;
      if (f?.errors && !s.errors) continue;
      if (f?.replay && !s.replay) continue;
      if (f?.user && s.user !== f.user) continue;
      if (f?.page && !s.pages.some((p) => p.route === f.page)) continue;
      if (f?.country && s.country !== f.country) continue;
      if (f?.device && s.dev !== f.device) continue;
      out.push(toSummary(s));
    }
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
        ? { ttfb: Math.round(medianOf(page, 'ttfb', p.at)), fcp: Math.round(medianOf(page, 'fcp', p.at)) }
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
      lcp: Math.round(medianOf(page, 'lcp', p.at, DEVICE_FACTOR[s.dev])),
      ...(i % 2 === 0 ? { inp: Math.round(medianOf(page, 'inp', p.at, DEVICE_FACTOR[s.dev])) } : {}),
      cls: Math.round(medianOf(page, 'cls', p.at) * 1000) / 1000,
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
    push('browser', { ...base(e.at), ...who, t: 'track', name: e.name, src: 'browser' });
  if (s.errors) {
    const p = s.pages.find((x) => x.route.startsWith('/sources')) ?? s.pages[0]!;
    const trace = viewTrace(s.sid, s.pages.indexOf(p));
    const span = viewSpan(trace);
    push('browser', {
      ...base(p.at + 1_400),
      ...who,
      t: 'err',
      source: 'browser',
      trace,
      view: span,
      path: p.path,
      route: p.route,
      name: 'TypeError',
      message: "Cannot read properties of null (reading 'health')",
      stack: BROWSER_STACK,
      fingerprint: 'fp_health',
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

export const BROWSER_STACK = `TypeError: Cannot read properties of null (reading 'health')
    at SourceRow (src/web/sources/row.tsx:41:23)
    at renderWithHooks (react-dom.production.js:1:44521)
    at SourceList (src/web/sources/list.tsx:18:9)`;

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

/** rrweb's serialized node types and event types, as `@rrweb/record` writes them. */
const NODE = { document: 0, doctype: 1, element: 2, text: 3 } as const;
const EVENT = { fullSnapshot: 2, incremental: 3, meta: 4 } as const;
const SOURCE = { mouseMove: 1, mouseInteraction: 2, scroll: 3, input: 5 } as const;

/**
 * One chunk of a demo recording: rrweb events as JSON, as a browser reads a
 * real chunk (the ingest stores them gzip-encoded, so a fetch decodes them).
 * The first holds the page's snapshot; the rest move the pointer, scroll and
 * click. Like a real recording, it ends when the session does: the last
 * chunk is flushed as the page goes.
 */
export function replayChunk(app: DemoApp, sid: string, chunk: number): Uint8Array | undefined {
  const a = ANALYTICS[app.record.name];
  const s = a ? sessionOf(a, sid) : undefined;
  const seq = chunk - REPLAY_SEQ_PER_PAGE;
  if (!s || !s.replay || !Number.isInteger(seq) || seq < 0 || seq >= replayChunks(s)) return undefined;
  let id = 1;
  const el = (tagName: string, attributes: Record<string, string>, childNodes: unknown[] = []) => ({
    type: NODE.element,
    tagName,
    attributes,
    childNodes,
    id: id++,
  });
  const text = (textContent: string) => ({ type: NODE.text, textContent, id: id++ });
  const t0 = s.start + seq * 10_000;
  const recorded: Array<{ type: number; data: unknown; timestamp: number }> = [];
  if (seq === 0) {
    const style = el('style', {}, [
      text(
        'body{font:14px system-ui;margin:0;color:#111}header{padding:12px 20px;border-bottom:1px solid #eee;font-weight:600}' +
          'main{padding:20px}input{width:360px;padding:8px;border:1px solid #ccc;border-radius:6px}' +
          'article{padding:12px 0;border-bottom:1px solid #f0f0f0}article h2{font-size:15px;margin:0 0 4px}',
      ),
    ]);
    const items = [
      'Release notes for 0.6',
      'Indexing feeds faster',
      'A smaller search index',
      'Notes from the meetup',
    ];
    const doc = {
      type: NODE.document,
      id: id++,
      childNodes: [
        { type: NODE.doctype, name: 'html', publicId: '', systemId: '', id: id++ },
        el('html', { lang: 'en' }, [
          el('head', {}, [style]),
          el('body', {}, [
            el('header', {}, [text(app.record.name)]),
            el('main', {}, [
              el('input', { type: 'search', name: 'q', placeholder: 'Search items', value: '' }),
              ...items.map((title) =>
                el('article', {}, [
                  el('h2', {}, [text(title)]),
                  el('p', {}, [text('example.org · 3 h ago')]),
                ]),
              ),
            ]),
          ]),
        ]),
      ],
    };
    recorded.push({
      type: EVENT.meta,
      data: { href: `https://${app.record.name}.example.com${s.pages[0]!.path}`, width: 1280, height: 800 },
      timestamp: t0,
    });
    recorded.push({
      type: EVENT.fullSnapshot,
      data: { node: doc, initialOffset: { left: 0, top: 0 } },
      timestamp: t0 + 5,
    });
  }
  for (let i = 0; i < 8; i++) {
    const at = t0 + 400 + i * 1_200;
    const x = Math.round(200 + 700 * noise(at, 240));
    const y = Math.round(120 + 500 * noise(at, 241));
    recorded.push({
      type: EVENT.incremental,
      data: { source: SOURCE.mouseMove, positions: [{ x, y, id: 1, timeOffset: 0 }] },
      timestamp: at,
    });
    if (i % 3 === 2)
      recorded.push({
        type: EVENT.incremental,
        data: { source: SOURCE.mouseInteraction, type: 2, id: 1, x, y },
        timestamp: at + 300,
      });
    if (i % 4 === 3)
      recorded.push({
        type: EVENT.incremental,
        data: { source: SOURCE.scroll, id: 1, x: 0, y: Math.round(400 * noise(at, 242)) },
        timestamp: at + 500,
      });
  }
  if (seq === 0)
    recorded.push({
      type: EVENT.incremental,
      data: { source: SOURCE.input, id: 9, text: '*****', isChecked: false },
      timestamp: t0 + 3_000,
    });
  const kept = recorded.filter((e) => e.type !== EVENT.incremental || e.timestamp <= s.end);
  if (seq === replayChunks(s) - 1)
    kept.push({
      type: EVENT.incremental,
      data: { source: SOURCE.mouseMove, positions: [{ x: 640, y: 400, id: 1, timeOffset: 0 }] },
      timestamp: s.end,
    });
  return new TextEncoder().encode(JSON.stringify(kept));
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

const flag = (app: string, name: string, state: FlagState, at: number, by = 'demo'): DemoFlag => ({
  app,
  stage: 'prod',
  name,
  state,
  updatedAt: iso(at),
  updatedBy: by,
});

export const EXPERIMENT_START = T0 - 9 * DAY - 3 * HOUR;

/** The demo's flags as it starts. */
const initialFlags = (): Array<readonly [string, DemoFlag]> =>
  [
    flag('atlas', 'new-ranking', { enabled: true, rollout: 50, salt: '5f1c09ab2e7d4c61' }, T0 - 2 * DAY),
    flag(
      'atlas',
      'source-health',
      { enabled: true, rollout: 100, serve: 'true', salt: '91d3e0c2b7a8f415' },
      T0 - 12 * DAY,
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
    // Removed from plat.config.ts two deploys ago; its rules wait to be deleted or declared again.
    flag(
      'atlas',
      'digest-preview',
      { enabled: true, rollout: 10, users: { 'ada@example.com': 'true' }, salt: '0a7e3d915cf284b6' },
      T0 - 30 * DAY,
    ),
    flag('notes', 'cursor-trails', { enabled: false, rollout: 0, salt: '7b2f84c0e19ad653' }, T0 - 6 * DAY),
  ].map((f) => [`${f.app}/${f.stage}/${f.name}`, f] as const);

/** Flags' rules, kept in memory: the demo's writes change them. */
export const demoFlags = new Map<string, DemoFlag>(initialFlags());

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

/** Experiments, running and past, kept in memory: the demo's writes add and stop them. */
export const demoExperiments = new Map<string, Experiment & { readonly app: string }>(
  EXPERIMENTS.map((x) => [`${x.app}/${x.stage}/${x.id}`, x]),
);

/** Flags and experiments as the demo starts, undoing its writes. */
export function resetFlags(): void {
  demoFlags.clear();
  for (const [key, f] of initialFlags()) demoFlags.set(key, f);
  demoExperiments.clear();
  for (const x of EXPERIMENTS) demoExperiments.set(`${x.app}/${x.stage}/${x.id}`, x);
}

/** Exposures of a stage's flags over the last 24 hours, by variant. */
export function flagExposures(
  app: string,
  stage: string,
  name: string,
  state: FlagState,
): Record<string, number> {
  const a = ANALYTICS[app];
  if (!a || !(name in a.flags) || !state.enabled) return {};
  const views = viewsIn(a, stage, T0 - DAY, DAY);
  const variants = state.variants ?? ['false', 'true'];
  const reads = views * (name === 'source-health' ? 0.12 : 0.6);
  if (state.split) {
    const total = Object.values(state.split).reduce((s, w) => s + w, 0) || 1;
    return Object.fromEntries(
      Object.entries(state.split).map(([v, w], i) => [
        v,
        part(reads * (state.rollout / 100), w / total, 250 + i, T0),
      ]),
    );
  }
  const served = state.serve ?? variants[1] ?? variants[0]!;
  const inRollout = Math.round(reads * (state.rollout / 100));
  const counts: Array<readonly [string, number]> = [
    [served, inRollout],
    [variants[0]!, Math.round(reads - inRollout)],
  ];
  return Object.fromEntries(counts.filter(([, n]) => n > 0));
}

/** An experiment's counts per variant since it started: `cards` converts better. */
export function experimentCounts(app: string, x: Experiment): Record<string, VariantCounts> {
  const a = ANALYTICS[app];
  if (!a) return {};
  const from = Date.parse(x.startedAt);
  const to = x.stoppedAt ? Date.parse(x.stoppedAt) : T0;
  const units = Math.round(
    (viewsIn(a, x.stage, from, to - from) / a.pagesPerSession) * (x.rollout / 100) * 0.8,
  );
  const total = Object.values(x.split).reduce((s, w) => s + w, 0) || 1;
  const rates: Record<string, number> = { list: 0.081, cards: 0.093, false: 0.142, true: 0.171 };
  return Object.fromEntries(
    x.variants.map((v, i) => {
      const exposed = part(units, (x.split[v] ?? 0) / total, 260 + i, from);
      return [v, { exposed, converted: Math.round(exposed * (rates[v] ?? 0.1)) }];
    }),
  );
}

/** Page views that started traces in `w`, newest first, as the trace list shows them. */
export function viewTraceSummaries(app: DemoApp, stage: string, w: Window, limit: number) {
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
      if (row) out.push(row);
    }
  }
  return out;
}

/** The browser's log lines of the minute at `minute`: a sample of the sessions active in it. */
export function browserLines(app: DemoApp, stage: string, minute: number): LogLine[] {
  return remember(linesCache, `${app.record.name}/${stage}/${minute}`, () => buildLines(app, stage, minute));
}

function buildLines(app: DemoApp, stage: string, minute: number): LogLine[] {
  const a = ANALYTICS[app.record.name];
  if (!a) return [];
  const lines: LogLine[] = [];
  for (let m = minute - 5 * MIN; m <= minute; m += MIN) {
    for (let i = Math.min(sessionsAt(a, stage, m), 2) - 1; i >= 0; i--) {
      const s = sessionOf(a, sidOf(m, i))!;
      if (s.end < minute || s.start > Date.now()) continue;
      for (const item of sessionItems(app, stage, s)) {
        if (item.stream !== 'browser' || item.event.ts < minute || item.event.ts >= minute + MIN) continue;
        lines.push(toLogLine('browser', item.event.ts, JSON.stringify(item.event)));
      }
    }
  }
  return lines;
}

/** Browser error groups: a page of atlas failed to render a source's health. */
export function browserErrorGroups(app: DemoApp, stage: string): ErrorGroup[] {
  if (app.record.name !== 'atlas' || stage !== 'prod') return [];
  const [example] = sessions(app, stage, { from: T0 - 12 * HOUR, to: T0 }, { errors: true }, 1).sessions;
  const s = example && ANALYTICS.atlas ? sessionOf(ANALYTICS.atlas, example.sid) : undefined;
  const err = s ? sessionItems(app, stage, s).find((i) => i.event.t === 'err')?.event : undefined;
  return [
    {
      fingerprint: 'fp_health',
      stage,
      name: 'TypeError',
      message: "Cannot read properties of null (reading 'health')",
      source: 'browser',
      count: 63,
      firstSeen: iso(T0 - 6 * DAY),
      lastSeen: err ? iso(err.ts) : iso(T0 - 25 * MIN),
      status: 'open',
      sample: {
        stack: BROWSER_STACK,
        route: '/sources',
        rev: revAt('atlas', 'prod', err?.ts ?? T0),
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

/** The metrics apps with `analytics` measure in browsers: the analytics demo answers their series. */
export const BROWSER_METRICS: ReadonlySet<SeriesQuery['metric']> = new Set([
  'visitors',
  'sessions',
  'browser_views',
  'browser_errors',
  'failed_calls',
  'vitals',
  'events',
]);

/**
 * A browser metric's series, from the same buckets the analytics pages read
 * (`totalsIn`, `vitalHistograms`, `eventCount`): Metrics agrees with
 * Analytics, Vitals and Events.
 */
export function browserSeries(
  app: DemoApp,
  stage: string,
  q: SeriesQuery,
  w: Window,
  res: QueryResolution,
): SeriesResponse {
  const a = ANALYTICS[app.record.name];
  const step = QUERY_RESOLUTION_MS[res];
  const starts = buckets(w, res);
  const per = q.stat === 'rate' ? 1000 / step : 1;
  const line = (key: string, value: (t: number) => number | null): SeriesLine => ({
    key,
    values: starts.map((t) => {
      const v = value(t);
      return v === null ? null : v * per;
    }),
  });
  const lines = (): SeriesLine[] => {
    if (!a) return [];
    switch (q.metric) {
      case 'visitors':
        return [line('all', (t) => totalsIn(a, stage, t, step).visitors)];
      case 'sessions':
        return [line('all', (t) => totalsIn(a, stage, t, step).sessions)];
      case 'browser_views':
        return [line('all', (t) => totalsIn(a, stage, t, step).views)];
      case 'browser_errors':
        return [line('all', (t) => totalsIn(a, stage, t, step).errors)];
      case 'failed_calls':
        return [
          line('all', (t) =>
            Math.floor(viewsIn(a, stage, t, step) * failedCallRate(t + step / 2) + noise(t, 414)),
          ),
        ];
      case 'vitals': {
        const vital = q.filter?.vital ?? 'lcp';
        const p = Number(q.stat.slice(1)) || 75;
        return [line('all', (t) => vitalPct(vital, vitalHistograms(a, stage, t, step)[vital], p))];
      }
      case 'events': {
        const names = q.filter?.names;
        const list = a.events.filter((e) => !names?.length || names.includes(e.name));
        if (q.groupBy === 'name')
          return list.map((e) => line(e.name, (t) => eventCount(a, stage, e, t, step)));
        return [line('all', (t) => list.reduce((n, e) => n + eventCount(a, stage, e, t, step), 0))];
      }
      // The server's metrics: `series` in observe.ts answers them.
      case 'requests':
      case 'page_views':
      case 'edge_requests':
      case 'latency':
      case 'cold_starts':
      case 'jobs':
      case 'job_duration':
      case 'custom':
      case 'rate_limit':
      case 'realtime':
        break;
    }
    return [];
  };
  return { res, timestamps: starts.map(iso), unit: seriesUnit(q), series: lines() };
}
