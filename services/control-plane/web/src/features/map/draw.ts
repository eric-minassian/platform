/**
 * From what the page read to what it draws: the graph and its figures (`partsOf`), then where it all
 * stands in the room there is (`drawnMap`).
 */
import {
  type BreakdownResponse,
  type BreakdownRow,
  bucketPercentile,
  type DataCollections,
  type DeploymentRecord,
  type Issue,
  type IssuesResponse,
  type JobsResponse,
  nodeId,
  type ResolvedManifest,
  type StorageUsageResponse,
  type AnalyticsResponse,
  countedRange,
  type UptimePoint,
  type UsesResponse,
  type VitalsResponse,
} from '@ericminassian/platform-core';
import { AsyncResult } from 'effect/reactivity';
import type { NodeCost } from '#domain/cost';
import type { ApiFailure } from '#domain/errors';
import { failureOf } from '#domain/errors';
import { momentFormat } from '#domain/format';
import { issueWhere } from '#domain/issues';
import type { TimeSearch } from '#domain/time';
import { countedMinutes } from '#domain/uses';
import { drawnWindow, widenedWords } from '#domain/view';
import type { GetAppSummary } from '../../queries/apps.ts';
import type { GetLimits, GetRoutes, GetSeries } from '../../queries/observe.ts';
import { extraRoom } from './canvas.ts';
import type { MapFigures } from './figures.ts';
import { type MapGraph, mapGraph } from './graph.ts';
import {
  foldMap,
  layoutMap,
  leastWidth,
  type MapLayout,
  namedWidth,
  type PlacedMap,
  placeMap,
} from './layout.ts';
import { type Stretch, stretchesOf } from './lines.ts';
import { ghostNode, undeclaredPart } from './undeclared.ts';

type Read<A> = AsyncResult.AsyncResult<A, ApiFailure>;

/** The page's reads, by the names it gives its queries. */
export interface MapReads {
  readonly summary: Read<typeof GetAppSummary.success.Type>;
  readonly live: Read<DeploymentRecord>;
  readonly uses: Read<UsesResponse>;
  readonly routes: Read<typeof GetRoutes.success.Type>;
  readonly jobs: Read<JobsResponse>;
  readonly issues: Read<IssuesResponse>;
  readonly collections: Read<DataCollections>;
  readonly uptime: Read<ReadonlyArray<UptimePoint>>;
  readonly limits: Read<typeof GetLimits.success.Type>;
  readonly latency: Read<typeof GetSeries.success.Type>;
  readonly usage: Read<StorageUsageResponse>;
  readonly visitors: Read<AnalyticsResponse>;
  readonly pages: Read<BreakdownResponse>;
  readonly vitals: Read<VitalsResponse>;
  readonly costs: Read<{ readonly nodes: ReadonlyArray<NodeCost>; readonly monthToDateUsd: number }>;
}

const isUnread = (read: Read<unknown>): boolean => AsyncResult.isInitial(read);
const isRead = (read: Read<unknown>): boolean => AsyncResult.isSuccess(read);
const valueOf = <A>(result: Read<A>): A | undefined =>
  AsyncResult.isSuccess(result) ? result.value : undefined;

export const manifestOf = (live: Read<DeploymentRecord>): ResolvedManifest | undefined =>
  valueOf(live)?.manifest;

/**
 * The last call's answer, given again for the same inputs: the pointer moving redraws the map, and changes
 * none of them.
 */
const last = <A extends ReadonlyArray<unknown>, B>(of: (...inputs: A) => B): ((...inputs: A) => B) => {
  let kept: { readonly inputs: A; readonly answer: B } | undefined;
  return (...inputs) => {
    if (kept === undefined || kept.inputs.some((input, i) => !Object.is(input, inputs[i])))
      kept = { inputs, answer: of(...inputs) };
    return kept.answer;
  };
};

export interface MapParts {
  readonly graph: MapGraph;
  readonly figures: MapFigures;
  readonly extra: ReadonlyMap<string, number>;
  readonly now: number;
  readonly window: { readonly from: number; readonly to: number };
  /** What its counts cover: the whole buckets the window touches of the rows still kept. */
  readonly counted: ReturnType<typeof countedRange>;
}

const readParts = last(
  (
    summary: MapReads['summary'],
    live: MapReads['live'],
    uses: MapReads['uses'],
    routes: MapReads['routes'],
    jobs: MapReads['jobs'],
    issues: MapReads['issues'],
    collections: MapReads['collections'],
    uptime: MapReads['uptime'],
    limits: MapReads['limits'],
    latency: MapReads['latency'],
    usage: MapReads['usage'],
    visitors: MapReads['visitors'],
    pages: MapReads['pages'],
    vitals: MapReads['vitals'],
    costs: MapReads['costs'],
    order: ReadonlyArray<string> | undefined,
    range: string | undefined,
    from: number | undefined,
    to: number | undefined,
  ): MapParts | undefined => {
    // What says which parts there are has all answered, one way or the other: the map is drawn once.
    // Without the summary there's no telling which deployment is live, so nothing asked for it.
    const structure = [summary, uses, routes, jobs, issues, collections];
    if (structure.some(isUnread)) return undefined;
    if (AsyncResult.isSuccess(summary) && AsyncResult.isInitial(live)) return undefined;
    if (![live, uses, routes].some(isRead)) return undefined;

    const manifest = manifestOf(live);
    const answered = valueOf(routes);
    const stats = answered?.value ?? [];
    const tallies = valueOf(uses);
    const runs = valueOf(jobs);
    const held = valueOf(collections);
    const cost = valueOf(costs);
    const checks = valueOf(uptime);
    const seen = valueOf(visitors);
    const rows = valueOf(pages)?.rows;
    const now = answered?.now ?? Date.now();
    const window = drawnWindow({ range, from, to }, answered?.at ?? now);
    const counted = countedRange(window, now);
    const graph = mapGraph({
      manifest,
      routes: stats,
      jobs: runs?.jobs ?? [],
      collections: (held?.collections ?? []).map((each) => each.name),
      uses: tallies?.uses ?? [],
      edge: tallies?.edge ?? { requests: 0, stores: [] },
      order,
    });

    const buckets = valueOf(latency)?.value.histogram ?? [];
    const all = buckets.reduce<number[]>((sum, counts) => counts.map((n, i) => n + (sum[i] ?? 0)), []);
    const about = new Map<string, Issue[]>();
    for (const issue of valueOf(issues)?.issues ?? []) {
      const where = issueWhere(issue);
      if (where === undefined) continue;
      const of = about.get(where);
      if (of === undefined) about.set(where, [issue]);
      else of.push(issue);
    }
    const figures: MapFigures = {
      minutes: (counted.to - counted.from) / 60_000,
      tallied: tallies === undefined ? (counted.to - counted.from) / 60_000 : countedMinutes(tallies),
      routes: new Map(stats.map((r) => [nodeId('route', `${r.method} ${r.route}`), r])),
      jobs: runs === undefined ? undefined : new Map(runs.jobs.map((j) => [`${j.kind}:${j.name}`, j])),
      schedules: new Map([
        ...Object.entries(manifest?.crons ?? {}).map(([name, cron]) => [name, cron.schedule] as const),
        ...(runs?.crons ?? []).map((cron) => [cron.name, cron.schedule] as const),
      ]),
      requests: stats.reduce((n, r) => n + r.req, 0),
      failed: stats.reduce((n, r) => n + r.s5xx, 0),
      latency:
        all.length === 0
          ? undefined
          : {
              p50: bucketPercentile(all, 50),
              p95: bucketPercentile(all, 95),
              p99: bucketPercentile(all, 99),
            },
      collections:
        held === undefined
          ? undefined
          : new Map(held.collections.flatMap((c) => (c.size === undefined ? [] : [[c.name, c.size]]))),
      stores: new Map(valueOf(usage)?.stores.map((s) => [s.store, s.total])),
      edge: tallies?.edge,
      visiting: isUnread(visitors) && visitors.waiting,
      checking: isUnread(uptime) && uptime.waiting,
      visitors: seen === undefined ? undefined : { visitors: seen.totals.visitors, live: seen.live },
      pageErrors: rows === undefined ? undefined : pageErrorsOf(rows),
      lcp: valueOf(vitals)?.vitals.find((each) => each.vital === 'lcp')?.p75 ?? undefined,
      uptime:
        checks === undefined || checks.length === 0
          ? undefined
          : checks.filter((check) => check.ok).length / checks.length,
      denied: valueOf(limits)?.value.limits.reduce((n, limit) => n + limit.denied, 0),
      cost:
        cost === undefined
          ? undefined
          : {
              nodes: new Map(cost.nodes.map((node) => [node.id, node.usd])),
              total: cost.monthToDateUsd,
            },
      issues: about,
      incomplete: new Map(
        (held?.collections ?? []).flatMap((c) =>
          c.incomplete === undefined ? [] : [[nodeId('collection', c.name), c.incomplete]],
        ),
      ),
      wires: graph.wires,
    };
    return { graph, figures, extra: extraRoom(graph, figures), now, window, counted };
  },
);

const pageErrorsOf = (rows: ReadonlyArray<BreakdownRow>): NonNullable<MapFigures['pageErrors']> => {
  const threw = rows.filter((row) => (row.errors ?? 0) > 0);
  return {
    events: threw.reduce((n, row) => n + row.errors!, 0),
    page: threw.toSorted((a, b) => b.errors! - a.errors!)[0]?.value,
  };
};

/**
 * The graph and what its parts say; undefined until what decides its parts has been read, or when none of it
 * could be.
 */
export const partsOf = (
  reads: MapReads,
  time: TimeSearch,
  order: ReadonlyArray<string> | undefined,
): MapParts | undefined =>
  readParts(
    reads.summary,
    reads.live,
    reads.uses,
    reads.routes,
    reads.jobs,
    reads.issues,
    reads.collections,
    reads.uptime,
    reads.limits,
    reads.latency,
    reads.usage,
    reads.visitors,
    reads.pages,
    reads.vitals,
    reads.costs,
    order,
    time.range,
    time.from,
    time.to,
  );

/** Why there's no map to draw: every read that could have drawn one failed. */
export const readFailure = (reads: MapReads): ApiFailure | undefined => {
  const { summary, live, uses, routes, jobs, issues, collections } = reads;
  if ([summary, uses, routes, jobs, issues, collections].some(isUnread)) return undefined;
  if (AsyncResult.isSuccess(summary) && AsyncResult.isInitial(live)) return undefined;
  return [live, uses, routes].some(isRead)
    ? undefined
    : (failureOf(summary) ?? failureOf(uses) ?? failureOf(routes));
};

/** What the map can't show, said over it: a read that failed, calls nobody counts, or none in the range. */
export const noticeOf = (
  reads: MapReads,
  parts: MapParts,
  stage: string,
  utc: boolean,
): { readonly title: string; readonly failure: ApiFailure } | { readonly text: string } | undefined => {
  const failed = (
    [
      ['the calls between parts', reads.uses],
      ['the routes', reads.routes],
      ['the jobs', reads.jobs],
      ['the live config', reads.summary],
      ['the live config', reads.live],
      ['the collections', reads.collections],
      ['the issues', reads.issues],
    ] as const
  ).flatMap(([what, read]) => {
    // A refresh that fails keeps what's drawn; the top bar says the API is failing.
    const failure = isRead(read) ? undefined : failureOf(read);
    return failure === undefined ? [] : [{ title: `Couldn’t load ${what}`, failure }];
  })[0];
  if (failed !== undefined) return failed;
  const uses = valueOf(reads.uses);
  if (uses === undefined) return undefined;
  const { sdk } = uses;
  if (!sdk.counts)
    return {
      text: `Calls between parts are counted from version ${sdk.min} of the SDK. ${
        sdk.live === undefined
          ? `What’s live on ${stage} has an older one`
          : `What’s live on ${stage} has ${sdk.live}`
      }, so only its requests and runs show.`,
    };
  const { figures } = parts;
  const ran = [...(figures.jobs?.values() ?? [])].some((job) => job.ok + job.error > 0);
  if (uses.uses.length === 0 && figures.requests === 0 && uses.edge.requests === 0 && !ran)
    return { text: 'Nothing ran in this range. The parts are those the live deployment declares.' };
  const words = [
    widenedWords(parts.window, parts.now, utc),
    sdk.since && `Calls between parts are counted since ${momentFormat(utc, 'minute')(sdk.since)}.`,
  ].filter((each) => each !== undefined);
  return words.length === 0 ? undefined : { text: words.join(' ') };
};

/**
 * The scales the map opens at: the first that has every lane in view with its names whole. Any smaller,
 * its words couldn't be read.
 */
const OPENS_AT = [1, 0.9, 0.8, 0.75] as const;
/** The inspector's width (`--inspector`). */
const INSPECTOR = 420;
/** What the upright scrollbar takes of a map taller than its view. */
const SCROLLBAR = 12;

export interface DrawnMap {
  readonly layout: MapLayout;
  readonly placed: PlacedMap;
  readonly stretches: ReadonlyArray<Stretch>;
  readonly height: number;
  /** What the inspector lies over, at the right. */
  readonly cover: number;
  readonly scale: number;
  /** The scale that shows all of it. */
  readonly whole: number;
  /** Where the selection is, for the view to scroll to. */
  readonly shown: {
    readonly key: string;
    readonly left: number;
    readonly right: number;
    readonly top: number;
    readonly bottom: number;
    readonly start?: number;
  } | null;
}

const laidOut = last(
  (graph: MapGraph, order: ReadonlyArray<string> | undefined, extra: ReadonlyMap<string, number>) =>
    layoutMap(graph, { order, extra }),
);
/** Where the parts stand, whatever the window: what `drawnMap` draws from. */
export const layoutOf = ({ graph, extra }: MapParts, order: ReadonlyArray<string> | undefined): MapLayout =>
  laidOut(graph, order, extra);

const drawIn = last(
  (
    parts: MapParts,
    order: ReadonlyArray<string> | undefined,
    frame: number,
    room: number,
    beside: boolean,
    zoom: number | null,
    selected: string | undefined,
  ): DrawnMap => {
    const { graph } = parts;
    const layout = layoutOf(parts, order);
    // Beside the map, the inspector takes room the map had: lanes away from the selection fold, and
    // the scale stays, so nothing changes size as it opens. Lying over the map, it changes nothing.
    const open = selected !== undefined;
    const whole = Math.min(1, frame / leastWidth(layout), room / layout.height);
    const known =
      selected !== undefined &&
      (layout.boxes.has(selected) || layout.rows.has(selected) || layout.wires.has(selected));
    const across = (scale: number) => frame - (layout.height * scale > room ? SCROLLBAR : 0);
    const opened =
      zoom === null
        ? (OPENS_AT.find((scale) => namedWidth(layout) * scale <= across(scale)) ?? OPENS_AT.at(-1)!)
        : zoom === 0
          ? whole
          : zoom;
    const width = across(opened) - (open && beside ? INSPECTOR : 0);
    const lane = layout.lanes.findIndex(({ key }) => key === undeclaredPart(selected ?? '')?.lane);
    const drawn =
      open && beside && (known || lane !== -1)
        ? foldMap(graph, layout, selected, width / opened, lane === -1 ? undefined : lane)
        : layout;
    const scale =
      zoom === 0 && open && beside ? Math.min(1, width / leastWidth(drawn), room / layout.height) : opened;
    const placed = placeMap(drawn, width / scale);
    const ghost = selected === undefined ? undefined : ghostNode(selected, drawn, placed);
    return {
      layout: drawn,
      placed,
      stretches: stretchesOf(placed.wires),
      height: Math.max(placed.height, ghost === undefined ? 0 : ghost.y + ghost.h + 24),
      cover: open && !beside ? Math.min(INSPECTOR, frame - 40) : 0,
      scale,
      whole,
      shown: selected === undefined ? null : shownOf(selected, drawn, placed, ghost),
    };
  },
);

const shownOf = (
  selected: string,
  layout: MapLayout,
  placed: PlacedMap,
  ghost: ReturnType<typeof ghostNode>,
): DrawnMap['shown'] => {
  const start = layout.scrollTo === undefined ? {} : { start: layout.scrollTo };
  if (ghost !== undefined)
    return {
      key: selected,
      left: ghost.x - 12,
      right: ghost.x + ghost.w + 12,
      top: ghost.y - 12,
      bottom: ghost.y + ghost.h + 12,
      ...start,
    };
  const wire = placed.wires.get(selected);
  if (wire !== undefined) {
    const [xs, ys] = [wire.map(([x]) => x), wire.map(([, y]) => y)];
    return {
      key: selected,
      left: Math.min(...xs) - 12,
      right: Math.max(...xs) + 12,
      top: Math.min(...ys) - 24,
      bottom: Math.max(...ys) + 24,
      ...start,
    };
  }
  const row = layout.rows.get(selected);
  const lane =
    row === undefined
      ? layout.boxes.get(selected)?.lane
      : layout.lanes.findIndex((each) => each.key === 'server');
  const at = lane === undefined ? undefined : placed.lanes[lane];
  if (at === undefined) return null;
  const box = layout.boxes.get(selected);
  return {
    key: selected,
    left: at.x - 12,
    right: at.x + at.width + 12,
    top: (row === undefined ? (box?.y ?? 0) : row - 14) - 24,
    bottom: (row === undefined ? (box?.y ?? 0) + (box?.h ?? 0) : row + 14) + 24,
    ...start,
  };
};

/** The map in the room there is; undefined until that's measured. */
export const drawnMap = (
  parts: MapParts | undefined,
  options: {
    readonly view: { readonly width: number; readonly height: number } | null;
    /** The inspector stands beside the map, not over it. */
    readonly beside: boolean;
    readonly zoom: number | null;
    readonly order: ReadonlyArray<string> | undefined;
    readonly selected: string | undefined;
  },
): DrawnMap | undefined =>
  parts === undefined || options.view === null
    ? undefined
    : drawIn(
        parts,
        options.order,
        options.view.width,
        options.view.height,
        options.beside,
        options.zoom,
        options.selected,
      );
