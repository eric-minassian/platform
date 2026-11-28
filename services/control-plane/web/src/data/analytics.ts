/**
 * Query atoms of the analytics and flags pages, keyed structurally (`family`),
 * so the Overview's figures and the Analytics page share one request. Flag
 * and experiment writes name `flagsChanged`, which refetches every flag and
 * experiment read of the stage.
 */
import type {
  AnalyticsDimension,
  AnalyticsFilters,
  AnalyticsStep,
  FunnelWithin,
  QueryResolution,
  RetentionPeriod,
  SessionFilters,
} from '@ericminassian/platform-core';
import { ApiClient, fresh, timeToLive } from '../client.ts';
import { apiTime, type TimeSearch } from '../lib/time.ts';
import { family } from './atoms.ts';

interface Scope {
  readonly app: string;
  readonly stage: string;
  readonly time: TimeSearch;
}

/**
 * A read with a series: its buckets are the page's (`viewResolution`), as every
 * chart of the range draws them, so a day is 48 half hours here as in Metrics.
 */
interface SeriesScope extends Scope {
  readonly res: QueryResolution;
}

const filtersQuery = (f: AnalyticsFilters | undefined) => (f?.length ? { f } : {});

/** No filters keys one read, whether the page passes `[]` or nothing: the Overview's and Analytics' are one. */
const unfiltered = <K extends { readonly f?: AnalyticsFilters | undefined }>(k: K): K =>
  k.f !== undefined && k.f.length === 0 ? { ...k, f: undefined } : k;

const summaryFamily = family((k: SeriesScope & { readonly f?: AnalyticsFilters | undefined }) =>
  fresh(
    ApiClient.query('analytics', 'summary', {
      params: { app: k.app },
      query: { stage: k.stage, ...apiTime(k.time), res: k.res, ...filtersQuery(k.f) },
      timeToLive,
    }),
    // The live count moves by the minute.
    { staleTime: '30 seconds', every: '60 seconds' },
  ),
);

export const summaryAtom = (k: SeriesScope & { readonly f?: AnalyticsFilters | undefined }) =>
  summaryFamily(unfiltered(k));

const breakdownFamily = family(
  (k: Scope & { readonly by: AnalyticsDimension; readonly f?: AnalyticsFilters | undefined }) =>
    fresh(
      ApiClient.query('analytics', 'breakdown', {
        params: { app: k.app },
        query: { stage: k.stage, ...apiTime(k.time), by: k.by, ...filtersQuery(k.f), limit: 50 },
        timeToLive,
      }),
      { staleTime: '1 minute' },
    ),
);

export const breakdownAtom = (
  k: Scope & { readonly by: AnalyticsDimension; readonly f?: AnalyticsFilters | undefined },
) => breakdownFamily(unfiltered(k));

const vitalsFamily = family((k: SeriesScope & { readonly f?: AnalyticsFilters | undefined }) =>
  fresh(
    ApiClient.query('analytics', 'vitals', {
      params: { app: k.app },
      query: { stage: k.stage, ...apiTime(k.time), res: k.res, ...filtersQuery(k.f) },
      timeToLive,
    }),
    { staleTime: '1 minute' },
  ),
);

export const vitalsAtom = (k: SeriesScope & { readonly f?: AnalyticsFilters | undefined }) =>
  vitalsFamily(unfiltered(k));

export const vitalElementsAtom = family((k: Scope & { readonly vital: 'lcp' | 'inp' | 'cls' }) =>
  fresh(
    ApiClient.query('analytics', 'vitalElements', {
      params: { app: k.app },
      query: { stage: k.stage, ...apiTime(k.time), vital: k.vital, limit: 20 },
      timeToLive,
    }),
    { staleTime: '2 minutes' },
  ),
);

export const eventsAtom = family((k: SeriesScope) =>
  fresh(
    ApiClient.query('analytics', 'events', {
      params: { app: k.app },
      query: { stage: k.stage, ...apiTime(k.time), res: k.res },
      timeToLive,
    }),
    { staleTime: '1 minute' },
  ),
);

export const eventPropNamesAtom = family((k: Scope & { readonly name: string }) =>
  fresh(
    ApiClient.query('analytics', 'eventPropNames', {
      params: { app: k.app, name: k.name },
      query: { stage: k.stage, ...apiTime(k.time) },
      timeToLive,
    }),
    { staleTime: '2 minutes' },
  ),
);

export const eventPropsAtom = family((k: Scope & { readonly name: string; readonly prop: string }) =>
  fresh(
    ApiClient.query('analytics', 'eventProps', {
      params: { app: k.app, name: k.name },
      query: { stage: k.stage, ...apiTime(k.time), prop: k.prop, limit: 20 },
      timeToLive,
    }),
    { staleTime: '2 minutes' },
  ),
);

/** A funnel's conversion; without `steps`, the stage's first funnel, its steps named in the answer. */
export const funnelAtom = family(
  (k: Scope & { readonly steps: readonly AnalyticsStep[] | undefined; readonly within: FunnelWithin }) =>
    fresh(
      ApiClient.query('analytics', 'funnel', {
        params: { app: k.app },
        payload: {
          stage: k.stage,
          ...apiTime(k.time),
          ...(k.steps ? { steps: k.steps } : {}),
          within: k.within,
        },
        timeToLive,
      }),
      { staleTime: '2 minutes' },
    ),
);

export const retentionAtom = family(
  (
    k: Scope & {
      readonly period: RetentionPeriod;
      readonly start?: AnalyticsStep | undefined;
      readonly return?: AnalyticsStep | undefined;
    },
  ) =>
    fresh(
      ApiClient.query('analytics', 'retention', {
        params: { app: k.app },
        query: {
          stage: k.stage,
          ...apiTime(k.time),
          period: k.period,
          ...(k.start ? { start: k.start } : {}),
          ...(k.return ? { return: k.return } : {}),
        },
        timeToLive,
      }),
      { staleTime: '5 minutes' },
    ),
);

export const sessionsAtom = family((k: Scope & { readonly f?: SessionFilters | undefined }) =>
  fresh(
    ApiClient.query('analytics', 'sessions', {
      params: { app: k.app },
      query: {
        stage: k.stage,
        ...apiTime(k.time),
        ...(k.f && Object.keys(k.f).length ? { f: k.f } : {}),
        limit: 100,
      },
      timeToLive,
    }),
    { staleTime: '1 minute' },
  ),
);

/** A session's window: the range that covers it, as the endpoints need it. */
export interface SessionWindow {
  readonly from: number;
  readonly to: number;
}

export const sessionAtom = family(
  (k: { readonly app: string; readonly stage: string; readonly sid: string } & SessionWindow) =>
    fresh(
      ApiClient.query('analytics', 'session', {
        params: { app: k.app, sid: k.sid },
        query: { stage: k.stage, from: String(k.from), to: String(k.to) },
        timeToLive,
      }),
      { staleTime: '1 minute' },
    ),
);

/**
 * Read once while the player is open: a refetch would hand it new presigned
 * links and restart it, and it has loaded every chunk by the time they expire.
 */
export const replayAtom = family(
  (k: { readonly app: string; readonly stage: string; readonly sid: string } & SessionWindow) =>
    ApiClient.query('analytics', 'replay', {
      params: { app: k.app, sid: k.sid },
      query: { stage: k.stage, from: String(k.from), to: String(k.to) },
      // Gone soon after the player closes, so a later visit gets fresh links.
      timeToLive: '30 seconds',
    }),
);

// ---------------------------------------------------------------------------
// Flags and experiments
// ---------------------------------------------------------------------------

/** Reactivity key of a stage's flags and experiments. */
export const flagsChanged = (app: string, stage: string) => [`flags:${app}:${stage}`];

export const flagsAtom = family((k: { readonly app: string; readonly stage: string }) =>
  fresh(
    ApiClient.query('flags', 'list', {
      params: { app: k.app },
      query: { stage: k.stage },
      reactivityKeys: flagsChanged(k.app, k.stage),
      timeToLive,
    }),
    { every: '60 seconds' },
  ),
);

/** The stage's experiments, the running ones with their results: read again as often as `experimentAtom`. */
export const experimentsAtom = family((k: { readonly app: string; readonly stage: string }) =>
  fresh(
    ApiClient.query('flags', 'experiments', {
      params: { app: k.app },
      query: { stage: k.stage },
      reactivityKeys: flagsChanged(k.app, k.stage),
      timeToLive,
    }),
    {
      staleTime: '1 minute',
      every: (r) => (r.experiments.some((x) => x.status === 'running') ? '2 minutes' : undefined),
    },
  ),
);

/** An experiment's results; a running one's also come with `experimentsAtom`. */
export const experimentAtom = family(
  (k: { readonly app: string; readonly stage: string; readonly id: string }) =>
    fresh(
      ApiClient.query('flags', 'experiment', {
        params: { app: k.app, id: k.id },
        query: { stage: k.stage },
        reactivityKeys: flagsChanged(k.app, k.stage),
        timeToLive,
      }),
      { staleTime: '1 minute', every: '2 minutes' },
    ),
);

export const updateFlagAtom = ApiClient.mutation('flags', 'update');
export const removeFlagAtom = ApiClient.mutation('flags', 'remove');
export const startExperimentAtom = ApiClient.mutation('flags', 'startExperiment');
export const stopExperimentAtom = ApiClient.mutation('flags', 'stopExperiment');
