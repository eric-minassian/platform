/**
 * What the control plane's API answers about browser analytics, flags and
 * experiments (`platform-api.ts`: `AnalyticsApi`, `FlagsApi`). The console
 * and `plat` read these.
 *
 * Unfiltered numbers come from rollups (`source: 'rollups'`). A filter, a
 * funnel, retention, sessions and experiment results run Logs Insights over
 * the stage's log groups (`source: 'insights'`); a query whose rows would
 * pass Insights' 10,000 sample sessions by their `sb` bucket and says so in
 * `sampled` (the share kept, 0–1).
 */
import { Schema } from 'effect';
import { VITALS } from './analytics.ts';
import { ExperimentGoal, FlagState } from './flags.ts';
import { BROWSER_DIMENSIONS, TelemetryEvent } from './telemetry.ts';

/**
 * Server-side, kept out of `analytics.ts` (which the browser agent bundles).
 * A stage's first funnel, from its live deployment's declared events: the
 * home page, then the first of them. None when it declares none (there's no
 * telling which pages lead where without counting).
 */
export function defaultFunnelSteps(
  declared: ReadonlyArray<string>,
): Array<{ kind: 'page'; route: string } | { kind: 'event'; name: string }> | undefined {
  const event = declared.find((e) => !e.startsWith('$'));
  return event
    ? [
        { kind: 'page', route: '/' },
        { kind: 'event', name: event },
      ]
    : undefined;
}

const optional = Schema.optional;
const Count = Schema.Finite;
const Source = Schema.Literals(['rollups', 'insights']);

/**
 * What a breakdown or filter is by: a session dimension (`BROWSER_DIMENSIONS`),
 * a page (`route`), or the session's entry page.
 */
export const AnalyticsDimension = Schema.Literals([
  'page',
  'entry',
  ...(Object.keys(BROWSER_DIMENSIONS) as (keyof typeof BROWSER_DIMENSIONS)[]),
]);
export type AnalyticsDimension = typeof AnalyticsDimension.Type;

/**
 * The dimensions a page's vitals are known by, which `leave` lines carry too: how a visit arrived
 * isn't on the line that reports them.
 */
export const VITAL_DIMENSIONS: ReadonlyArray<AnalyticsDimension> = [
  'page',
  'country',
  'device',
  'browser',
  'os',
];

/** Narrows every number on the Analytics, Vitals and Events pages; clicking a row adds one. */
export const AnalyticsFilter = Schema.Struct({ dim: AnalyticsDimension, value: Schema.String });
export type AnalyticsFilter = typeof AnalyticsFilter.Type;
export const AnalyticsFilters = Schema.Array(AnalyticsFilter);
export type AnalyticsFilters = typeof AnalyticsFilters.Type;

export const AnalyticsTotals = Schema.Struct({
  /** Visitor-days: a day's are distinct visitors, several days add up. */
  visitors: Count,
  views: Count,
  sessions: Count,
  bounces: Count,
  /** Ms pages were visible, summed: `visMs / sessions` is the average session's time. */
  visMs: Count,
  errors: Count,
});
export type AnalyticsTotals = typeof AnalyticsTotals.Type;

export const AnalyticsPoint = Schema.Struct({
  /** Bucket start, ISO. */
  t: Schema.String,
  visitors: Count,
  views: Count,
  sessions: Count,
  /** Of its sessions, those that saw one page and did nothing. */
  bounces: optional(Count),
  visMs: optional(Count),
});
export type AnalyticsPoint = typeof AnalyticsPoint.Type;

const Window = {
  stage: Schema.String,
  from: Schema.String,
  to: Schema.String,
  /** Bucket size of `series` (`1m`, `1h`, `1d`, or a sum of minutes). */
  res: Schema.String,
};

export const AnalyticsResponse = Schema.Struct({
  ...Window,
  totals: AnalyticsTotals,
  /** The same length of time just before `from`. */
  previous: AnalyticsTotals,
  series: Schema.Array(AnalyticsPoint),
  /** Visitors with a page view in the last 5 minutes (unfiltered). */
  live: Count,
  source: Source,
  sampled: optional(Schema.Finite),
});
export type AnalyticsResponse = typeof AnalyticsResponse.Type;

export const BreakdownRow = Schema.Struct({
  value: Schema.String,
  visitors: optional(Count),
  sessions: optional(Count),
  views: optional(Count),
  bounces: optional(Count),
  visMs: optional(Count),
  /** `by: 'page'`, unfiltered: the sessions that began on the page, and those of them that bounced. */
  entries: optional(Count),
  entryBounces: optional(Count),
  /** `by: 'page'`, unfiltered: JavaScript errors thrown on the page. */
  errors: optional(Count),
});
export type BreakdownRow = typeof BreakdownRow.Type;

export const BreakdownResponse = Schema.Struct({
  by: AnalyticsDimension,
  rows: Schema.Array(BreakdownRow),
  source: Source,
  sampled: optional(Schema.Finite),
});
export type BreakdownResponse = typeof BreakdownResponse.Type;

// ---------------------------------------------------------------------------
// Vitals
// ---------------------------------------------------------------------------

export const VitalName = Schema.Literals(VITALS);
const P = Schema.NullOr(Schema.Finite);

export const VitalSummary = Schema.Struct({
  vital: VitalName,
  /** Page loads that reported it. */
  count: Count,
  p75: P,
  /** Shares, 0–1, of good, needs-improvement and poor values. */
  good: Schema.Finite,
  needsImprovement: Schema.Finite,
  poor: Schema.Finite,
});
export type VitalSummary = typeof VitalSummary.Type;

/** p75 of each vital in a bucket, page or device (null when none reported it). */
const VitalP75s = { lcp: P, inp: P, cls: P, fcp: P, ttfb: P };

/** Shares, 0–1, of good, needs-improvement and poor values. */
export const VitalSplit = Schema.Struct({
  good: Schema.Finite,
  needsImprovement: Schema.Finite,
  poor: Schema.Finite,
});
export type VitalSplit = typeof VitalSplit.Type;

const perVital = <S extends Schema.Top>(value: S) =>
  Schema.Struct({
    lcp: optional(value),
    inp: optional(value),
    cls: optional(value),
    fcp: optional(value),
    ttfb: optional(value),
  });

export const VitalPage = Schema.Struct({
  route: Schema.String,
  views: Count,
  ...VitalP75s,
  /** How each vital's values split by rating, for the vitals the page's loads reported. */
  split: optional(perVital(VitalSplit)),
  /** How many values fell in each of a vital's buckets (`VITAL_SPECS`' bounds), from rollups alone. */
  hist: optional(perVital(Schema.Array(Count))),
});
export type VitalPage = typeof VitalPage.Type;

export const VitalsResponse = Schema.Struct({
  ...Window,
  vitals: Schema.Array(VitalSummary),
  series: Schema.Array(Schema.Struct({ t: Schema.String, ...VitalP75s })),
  pages: Schema.Array(VitalPage),
  devices: Schema.Array(Schema.Struct({ device: Schema.String, views: Count, ...VitalP75s })),
  source: Source,
});
export type VitalsResponse = typeof VitalsResponse.Type;

/** The elements and interactions behind a vital's poor values (web-vitals attribution). */
export const VitalElementsResponse = Schema.Struct({
  vital: Schema.Literals(['lcp', 'inp', 'cls']),
  rows: Schema.Array(
    Schema.Struct({ element: Schema.String, route: Schema.String, count: Count, p75: Schema.Finite }),
  ),
});
export type VitalElementsResponse = typeof VitalElementsResponse.Type;

/** A page's slowest visits by one vital, worst first, each session once: whose session to watch. */
export const VitalVisitsResponse = Schema.Struct({
  vital: VitalName,
  route: Schema.String,
  rows: Schema.Array(
    Schema.Struct({
      sid: Schema.String,
      /** When the value was reported: as the page loaded (TTFB, FCP), or as it was left. */
      ts: Schema.String,
      value: Schema.Finite,
      user: optional(Schema.String),
      country: optional(Schema.String),
      dev: optional(Schema.String),
      br: optional(Schema.String),
    }),
  ),
});
export type VitalVisitsResponse = typeof VitalVisitsResponse.Type;

// ---------------------------------------------------------------------------
// Events, funnels, retention
// ---------------------------------------------------------------------------

export const EventSummary = Schema.Struct({
  name: Schema.String,
  count: Count,
  previous: Count,
  /** In the live deployment's `analytics.events` (or one of the platform's `$` events). */
  declared: Schema.Boolean,
});
export type EventSummary = typeof EventSummary.Type;

export const EventsResponse = Schema.Struct({
  ...Window,
  events: Schema.Array(EventSummary),
  series: Schema.Array(Schema.Struct({ t: Schema.String, counts: Schema.Record(Schema.String, Count) })),
});
export type EventsResponse = typeof EventsResponse.Type;

export const EventPropsResponse = Schema.Struct({
  name: Schema.String,
  prop: Schema.String,
  rows: Schema.Array(Schema.Struct({ value: Schema.String, count: Count })),
  sampled: optional(Schema.Finite),
});
export type EventPropsResponse = typeof EventPropsResponse.Type;

/**
 * The props an event's latest lines carry, most often first, each with how
 * many of the `seen` lines had it: a prop to break the event down by.
 */
export const EventPropNamesResponse = Schema.Struct({
  name: Schema.String,
  props: Schema.Array(Schema.Struct({ prop: Schema.String, count: Count })),
  /** The event's lines looked at: its latest in the window, up to a few hundred. */
  seen: Count,
  /** The newest of those lines. `sid` and `user` are absent where the server tracked it without them. */
  latest: optional(
    Schema.Array(
      Schema.Struct({
        ts: Schema.String,
        sid: optional(Schema.String),
        user: optional(Schema.String),
        props: optional(
          Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Finite, Schema.Boolean])),
        ),
      }),
    ),
  ),
});
export type EventPropNamesResponse = typeof EventPropNamesResponse.Type;

/** One prop's value an event is narrowed to, as `EventPropsResponse` writes it. */
export const EventWhere = Schema.Struct({ prop: Schema.String, value: Schema.String });
export type EventWhere = typeof EventWhere.Type;

/** What a query's text can't hold: quotes, backslashes, control characters and line breaks. */
export const UNQUOTABLE = /["\\\p{Cc}\u2028\u2029]/u;
export const EVENT_VALUE_MAX_CHARS = 200;

/** Whether an event can be narrowed to this value: some of what an app tracks can't be put in a query. */
export const canNarrowTo = (value: string): boolean =>
  value.length <= EVENT_VALUE_MAX_CHARS && !UNQUOTABLE.test(value);

/**
 * One event over time, narrowed by a prop's value and split by a prop. `users` are distinct: signed-in
 * users, and the sessions of visitors who weren't.
 */
export const EventSeriesResponse = Schema.Struct({
  ...Window,
  name: Schema.String,
  count: Count,
  users: Count,
  /**
   * With `by`: its commonest values, then `null` for the lines without the prop. The rest add up to `count`.
   */
  groups: optional(Schema.Array(Schema.Struct({ value: Schema.NullOr(Schema.String), count: Count }))),
  series: Schema.Array(
    Schema.Struct({
      t: Schema.String,
      count: Count,
      users: Count,
      /** Each of `groups`' counts, in their order. */
      groups: optional(Schema.Array(Count)),
    }),
  ),
});
export type EventSeriesResponse = typeof EventSeriesResponse.Type;

/** How many did each event: signed-in users, and the sessions of visitors who weren't. */
export const EventUsersResponse = Schema.Struct({
  rows: Schema.Array(Schema.Struct({ name: Schema.String, users: Count })),
});
export type EventUsersResponse = typeof EventUsersResponse.Type;

/** A funnel step or retention event: a `track()` event, or a view of a page (route). */
export const AnalyticsStep = ExperimentGoal;
export type AnalyticsStep = typeof AnalyticsStep.Type;

/**
 * `session`: steps in order within one session (anyone). A time window:
 * steps in order by one signed-in user, each within that long of the first.
 */
export const FunnelWithin = Schema.Literals(['session', '1h', '1d', '7d', '30d']);
export type FunnelWithin = typeof FunnelWithin.Type;

export const FunnelRequest = Schema.Struct({
  stage: optional(Schema.String),
  from: optional(Schema.String),
  to: optional(Schema.String),
  range: optional(Schema.String),
  /**
   * Without steps, the stage's first funnel (`defaultFunnelSteps`), whose
   * steps the answer names: a console asks before it knows the stage's events.
   */
  steps: optional(Schema.Array(AnalyticsStep).check(Schema.isMinLength(2), Schema.isMaxLength(8))),
  within: FunnelWithin,
});
export type FunnelRequest = typeof FunnelRequest.Type;

export const FunnelResponse = Schema.Struct({
  unit: Schema.Literals(['session', 'user']),
  steps: Schema.Array(
    Schema.Struct({
      step: AnalyticsStep,
      count: Count,
      /** Share of the first step's units that reached it, 0–1. */
      conversion: Schema.Finite,
      /** Median ms from the previous step (null for the first). */
      medianMs: P,
    }),
  ),
  sampled: optional(Schema.Finite),
});
export type FunnelResponse = typeof FunnelResponse.Type;

export const RetentionPeriod = Schema.Literals(['day', 'week']);
export type RetentionPeriod = typeof RetentionPeriod.Type;

/** How long a retention period is. */
export const RETENTION_PERIOD_MS: Record<RetentionPeriod, number> = {
  day: 86_400_000,
  week: 7 * 86_400_000,
};

/** Signed-in users by the period they first did `start`, and how many did `return` in each period after. */
export const RetentionResponse = Schema.Struct({
  period: RetentionPeriod,
  cohorts: Schema.Array(
    Schema.Struct({
      start: Schema.String,
      size: Count,
      /** `returned[i]`: users of the cohort active `i` periods after (`returned[0]` is `size`). */
      returned: Schema.Array(Count),
    }),
  ),
  sampled: optional(Schema.Finite),
});
export type RetentionResponse = typeof RetentionResponse.Type;

// ---------------------------------------------------------------------------
// Sessions and replay
// ---------------------------------------------------------------------------

export const SessionFilters = Schema.Struct({
  /** Only sessions with a browser error. */
  errors: optional(Schema.Boolean),
  /** Only sessions recorded for replay. */
  replay: optional(Schema.Boolean),
  /** A user hash (`user` on lines). */
  user: optional(Schema.String),
  /** Sessions that viewed this page (route). */
  page: optional(Schema.String),
  country: optional(Schema.String),
  device: optional(Schema.String),
});
export type SessionFilters = typeof SessionFilters.Type;

export const SessionSummary = Schema.Struct({
  sid: Schema.String,
  start: Schema.String,
  end: Schema.String,
  /** Ms from its first line to its last. */
  durationMs: Count,
  pages: Count,
  entry: Schema.String,
  ch: optional(Schema.String),
  ref: optional(Schema.String),
  country: optional(Schema.String),
  dev: optional(Schema.String),
  br: optional(Schema.String),
  os: optional(Schema.String),
  user: optional(Schema.String),
  errors: Count,
  events: Count,
  replay: Schema.Boolean,
  /** The pages (routes) it saw in order, one seen again straight after itself once; its first few dozen. */
  path: optional(Schema.Array(Schema.String)),
});
export type SessionSummary = typeof SessionSummary.Type;

export const SessionsResponse = Schema.Struct({
  sessions: Schema.Array(SessionSummary),
  sampled: optional(Schema.Finite),
});
export type SessionsResponse = typeof SessionsResponse.Type;

/**
 * A session's lines in order: the browser's (views, leaves, events, errors,
 * failed calls, exposures, replay chunks) and the server's requests that
 * carried its `sid`, each linking its trace.
 */
export const SessionResponse = Schema.Struct({
  session: SessionSummary,
  items: Schema.Array(
    Schema.Struct({
      ts: Schema.String,
      stream: Schema.Literals(['browser', 'web', 'worker']),
      event: TelemetryEvent,
    }),
  ),
});
export type SessionResponse = typeof SessionResponse.Type;

/** A recorded session's chunks, each a presigned GET (gzipped rrweb events, JSON array). */
export const ReplayResponse = Schema.Struct({
  sid: Schema.String,
  chunks: Schema.Array(Schema.Struct({ seq: Count, bytes: Count, url: Schema.String })),
});
export type ReplayResponse = typeof ReplayResponse.Type;

// ---------------------------------------------------------------------------
// Flags and experiments
// ---------------------------------------------------------------------------

export const FlagSummary = Schema.Struct({
  name: Schema.String,
  /** What it's for, where the config says. */
  description: optional(Schema.String),
  /** Its variants; absent for an on/off flag. */
  variants: optional(Schema.Array(Schema.String)),
  /** Still in the live deployment's `flags` (an undeclared one is kept until it's deleted). */
  declared: Schema.Boolean,
  state: FlagState,
  updatedAt: optional(Schema.String),
  updatedBy: optional(Schema.String),
  /** Exposures over the last 24 hours, by variant. */
  exposures: Schema.Record(Schema.String, Count),
  /** The same by the hour, oldest first: `from` starts the first one. Absent without any. */
  exposureHours: optional(
    Schema.Struct({ from: Schema.String, counts: Schema.Record(Schema.String, Schema.Array(Count)) }),
  ),
});
export type FlagSummary = typeof FlagSummary.Type;

export const FlagsResponse = Schema.Struct({ stage: Schema.String, flags: Schema.Array(FlagSummary) });
export type FlagsResponse = typeof FlagsResponse.Type;

const Percent = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 }));

/** A change to a flag's rules; fields left out keep their value. A running experiment's split can't change. */
export const UpdateFlagRequest = Schema.Struct({
  enabled: optional(Schema.Boolean),
  rollout: optional(Percent),
  serve: optional(Schema.String),
  /** Replaces the overrides: email or user hash → variant (`true`/`false` for on/off flags). */
  users: optional(Schema.Record(Schema.String, Schema.String)),
});
export type UpdateFlagRequest = typeof UpdateFlagRequest.Type;

export const Experiment = Schema.Struct({
  id: Schema.String,
  flag: Schema.String,
  stage: Schema.String,
  goal: ExperimentGoal,
  variants: Schema.Array(Schema.String),
  split: Schema.Record(Schema.String, Schema.Finite),
  rollout: Schema.Finite,
  startedAt: Schema.String,
  startedBy: Schema.String,
  stoppedAt: optional(Schema.String),
  stoppedBy: optional(Schema.String),
  /** The variant everyone got when it stopped (absent: the flag was turned off). */
  shipped: optional(Schema.String),
  status: Schema.Literals(['running', 'stopped']),
});
export type Experiment = typeof Experiment.Type;

/** Starts an experiment on a flag: a new salt, the flag on, units split by weight (equal by default). */
export const StartExperimentRequest = Schema.Struct({
  goal: ExperimentGoal,
  split: optional(Schema.Record(Schema.String, Schema.Finite)),
  /** Share of units in the experiment; the rest get the default. Default 100. */
  rollout: optional(Percent),
});
export type StartExperimentRequest = typeof StartExperimentRequest.Type;

/** Stops it: `ship` serves that variant to everyone; without it the flag is turned off. */
export const StopExperimentRequest = Schema.Struct({ ship: optional(Schema.String) });
export type StopExperimentRequest = typeof StopExperimentRequest.Type;

export const VariantResult = Schema.Struct({
  variant: Schema.String,
  /** Units (users, else sessions) exposed to it. */
  exposed: Count,
  /** Of those, units that reached the goal after their first exposure. */
  converted: Count,
  /** converted / exposed. */
  rate: Schema.Finite,
  /** Relative to the control's rate (null for the control, or a control with no conversions). */
  lift: P,
  /** 95% interval of the difference in rate from the control (null for the control). */
  interval: Schema.NullOr(Schema.Struct({ low: Schema.Finite, high: Schema.Finite })),
  /** Probability its true rate beats the control's (normal approximation; null for the control). */
  chanceToBeatControl: P,
});
export type VariantResult = typeof VariantResult.Type;

/** What an experiment's exposures and conversions say so far. */
export const ExperimentOutcome = Schema.Struct({
  /** The control: the flag's default (`false`, or its first variant). */
  control: Schema.String,
  variants: Schema.Array(VariantResult),
  /** Some variant's chance to beat the control is above 95% or below 5%, with at least 100 units in each. */
  decided: Schema.Boolean,
  sampled: optional(Schema.Finite),
});
export type ExperimentOutcome = typeof ExperimentOutcome.Type;

export const ExperimentResults = Schema.Struct({ experiment: Experiment, ...ExperimentOutcome.fields });
export type ExperimentResults = typeof ExperimentResults.Type;

export const ListedExperiment = Schema.Struct({
  ...Experiment.fields,
  /**
   * A running experiment's results as of this read, so a flag's page shows them with the list
   * (absent for a stopped one, whose results are read when it's opened, or when they couldn't be read).
   */
  results: optional(ExperimentOutcome),
});
export type ListedExperiment = typeof ListedExperiment.Type;

export const ExperimentsResponse = Schema.Struct({ experiments: Schema.Array(ListedExperiment) });
export type ExperimentsResponse = typeof ExperimentsResponse.Type;
