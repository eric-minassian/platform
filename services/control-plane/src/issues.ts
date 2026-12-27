/**
 * What needs someone's attention on an app (core issues.ts), assembled from where each kind lives:
 * error groups, alert rules, the dead-letter queue, the secrets a live deployment declares, and the
 * uptime pinger's last word. Only mutes are stored, so an issue is over when its cause is gone; what
 * closed it is then read from what was recorded: the rules' history, the app's activity.
 */
import {
  ACTIVITY_GROUPS,
  type ActivityEvent,
  type ActivityGroup,
  type AlertEvent,
  type AlertRule,
  type DeadLetterItem,
  type ErrorGroup,
  type ErrorStatus,
  type Issue,
  type IssueDetail,
  type IssueKind,
  type IssueMute,
  type IssueResolution,
  type IssueStatus,
  type IssueSuspect,
  ISSUE_RESOLVED_DAYS,
  nodeId,
  type NodeKind,
  parseNodeId,
  PROD_STAGE,
  type ResolvedManifest,
  type SeriesFilter,
  type SeriesMetric,
  stageHost,
  type UpdateIssueRequest,
  type Use,
  wentLiveAt,
} from '@ericminassian/platform-core';
import { BadRequest, Conflict, NotFound } from '@ericminassian/platform-core/platform-api';
import { absurd, Clock, Context, Effect, Layer, Option } from 'effect';
import { publicSummary } from './api/access.ts';
import { Settings } from './config.ts';
import { countOf, failingCall, measuredBy, ownFrame } from './issue-words.ts';
import { AppQueues } from './jobs/queues.ts';
import { Logs, seenOf } from './logs.ts';
import type { AppItem, DeploymentSummary, MuteItem, StageItem } from './records.ts';
import { Activity } from './repos/activity.ts';
import { AlertRules } from './repos/alert-rules.ts';
import { Deployments } from './repos/deployments.ts';
import { type IssueCounts, keepCounts, lastCounts } from './repos/issue-counts.ts';
import { Mutes } from './repos/mutes.ts';
import { TelemetryTable } from './repos/telemetry.ts';
import { AppSecrets } from './secrets.ts';
import { TelemetryQuery } from './telemetry/query.ts';

const HOUR = 3_600_000;
/** Hours an issue's trend covers, and its calls. */
const TREND_HOURS = 24;
/** A list doesn't wait longer than this for trends the error groups' own rows don't tell. */
const TREND_TIMEOUT = '3 seconds';
/** How long before an issue's first event a change is still worth a look, and how many are listed. */
const SUSPECT_HOURS = 6;
const SUSPECTS_MAX = 3;
/** A change to another part takes effect at once: what begins later than this isn't its doing. */
const ELSEWHERE_MINUTES = 60;
/** An error first seen within this long of a deployment going live says so in its row. */
const JUST_DEPLOYED_MINUTES = 60;
/** Deployments looked through for the one that first declared a secret, or an error began after. */
const DEPLOYMENTS_READ = 20;
/** A count that takes longer is left to the next: every page of the console waits for the apps' list. */
const COUNT_TIMEOUT = '2 seconds';
/** Changes looked through for what closed issues lately. */
const CLOSED_READ = 200;

/** An issue's id: its kind's prefix and what it's about. */
export const issueId = {
  error: (fingerprint: string) => `err:${fingerprint}`,
  alert: (rule: string) => `alert:${rule}`,
  dead: (kind: DeadLetterItem['kind'], name: string) => `dead:${kind}:${name}`,
  secret: (name: string) => `secret:${name}`,
  down: 'down',
};

/** A part of the stage a rule's filter names, when it names one (pure). */
export function whereOf(filter: SeriesFilter | undefined): string | undefined {
  const [route, ...routes] = filter?.routes ?? [];
  if (route !== undefined && routes.length === 0) return nodeId('route', route);
  const [job, ...jobs] = filter?.jobs ?? [];
  return job !== undefined && jobs.length === 0 && parseNodeId(job) ? job : undefined;
}

/** Where an error happens (pure): a job, a route, or a page of the browser's. */
export function whereOfError({ source, sample }: Pick<ErrorGroup, 'source' | 'sample'>): string | undefined {
  if (source === 'browser')
    return sample.path || sample.route ? `page:${sample.route ?? sample.path}` : undefined;
  if (sample.job) return parseNodeId(sample.job) ? sample.job : undefined;
  return sample.route ? nodeId('route', sample.route) : undefined;
}

/**
 * A group's events in each of the last 24 hours, when its own row tells (pure): none since, or all
 * of them within one hour. Undefined when only the logs would say.
 */
export function trendOf(
  g: Pick<ErrorGroup, 'firstSeen' | 'lastSeen' | 'count'>,
  now: number,
): ReadonlyArray<number> | undefined {
  const first = Math.floor(now / HOUR) - (TREND_HOURS - 1);
  const hour = (iso: string) => Math.floor(Date.parse(iso) / HOUR) - first;
  const zeros = Array.from({ length: TREND_HOURS }, () => 0);
  const last = hour(g.lastSeen);
  if (last < 0) return zeros;
  return hour(g.firstSeen) === last ? zeros.with(Math.min(last, TREND_HOURS - 1), g.count) : undefined;
}

/** When something happened, counted by hour over the last 24 (pure). */
export function byHour(times: ReadonlyArray<string>, now: number): ReadonlyArray<number> {
  const first = Math.floor(now / HOUR) - (TREND_HOURS - 1);
  const counts = Array.from({ length: TREND_HOURS }, () => 0);
  for (const time of times) {
    const hour = Math.floor(Date.parse(time) / HOUR) - first;
    if (hour >= 0 && hour < TREND_HOURS) counts[hour]! += 1;
  }
  return counts;
}

/** A secret the live deployment declares and nothing sets. */
export interface MissingSecret {
  readonly name: string;
  /** Prod sets it, for its own stage alone. */
  readonly onProd: boolean;
  /** Since when, and by what: the deployment that first declared it, or its removal. */
  readonly began?: { readonly at: string; readonly by: IssueSuspect } | undefined;
}

/** What one stage's issues are made from. */
export interface StageFacts {
  readonly stage: string;
  readonly host: string;
  readonly errors: ReadonlyArray<ErrorGroup>;
  readonly rules: ReadonlyArray<AlertRule>;
  readonly letters: ReadonlyArray<DeadLetterItem>;
  readonly missing: ReadonlyArray<MissingSecret>;
  readonly manifest?: ResolvedManifest | undefined;
  /** Since when the pinger has found the stage down. */
  readonly down?: { readonly since?: string | undefined } | undefined;
}

type Found = Omit<Issue, 'status' | 'mute'> & { readonly status: IssueStatus };

const withWhere = (where: string | undefined) => (where === undefined ? {} : { where });
const withMessage = (message: string | undefined) => (message === undefined ? {} : { message });

const thrownIn = (g: ErrorGroup) => {
  const frame = ownFrame(g.sample.stack);
  return frame && `In ${frame}`;
};

const errorIssue = (stage: string, g: ErrorGroup): Found => ({
  id: issueId.error(g.fingerprint),
  kind: 'error',
  stage,
  // `ignored` is how consoles before issues muted a group.
  status: g.status === 'resolved' ? 'resolved' : g.status === 'ignored' ? 'muted' : 'open',
  title: g.message ? `${g.name}: ${g.message}` : g.name,
  ...withMessage(thrownIn(g)),
  ...withWhere(whereOfError(g)),
  firstSeen: g.firstSeen,
  lastSeen: g.lastSeen,
  count: g.count,
});

/** What the server answers with: a rule over these that names no route is about all of it. */
const OF_THE_SERVER: ReadonlySet<SeriesMetric> = new Set([
  'requests',
  'latency',
  'cold_starts',
  'rate_limit',
]);

const alertIssue = (stage: string, r: AlertRule): Found => ({
  id: issueId.alert(r.id),
  kind: 'alert',
  stage,
  status: 'firing',
  title: r.name,
  ...withMessage(measuredBy(r)),
  ...withWhere(whereOf(r.query.filter) ?? (OF_THE_SERVER.has(r.query.metric) ? 'route' : undefined)),
  ...(r.stateSince ? { firstSeen: r.stateSince } : {}),
  ...(r.evaluatedAt ? { lastSeen: r.evaluatedAt } : {}),
});

const secretIssue = (stage: string, { name, onProd, began }: MissingSecret): Found => ({
  id: issueId.secret(name),
  kind: 'secret',
  stage,
  status: 'open',
  title: name,
  message: onProd ? `Set on prod, not on ${stage}` : 'The live deployment declares it and nothing sets it',
  ...(began ? { firstSeen: began.at } : {}),
});

const deadIssues = (stage: string, letters: ReadonlyArray<DeadLetterItem>): Found[] =>
  [...Map.groupBy(letters, (l) => issueId.dead(l.kind, l.name))].map(([id, all]) => {
    const failed = all.flatMap((l) => (l.failedAt === null ? [] : [l.failedAt])).toSorted();
    const { kind, name, error } = all.find((l) => l.failedAt === failed.at(-1)) ?? all[0]!;
    return {
      id,
      kind: 'dead',
      stage,
      status: 'open',
      title: name || 'Unknown message',
      message: error.message ? `${error.name}: ${error.message}` : error.name,
      ...withWhere(kind === 'unknown' ? undefined : nodeId(kind, name)),
      ...(failed[0] ? { firstSeen: failed[0], lastSeen: failed.at(-1)! } : {}),
      count: all.length,
    };
  });

/** Every issue of a stage, whatever its status (pure). */
export function issuesOf(facts: StageFacts): ReadonlyArray<Found> {
  const { stage } = facts;
  return [
    ...(facts.down
      ? [
          {
            id: issueId.down,
            kind: 'down',
            stage,
            status: 'firing',
            title: facts.host,
            ...(facts.down.since ? { firstSeen: facts.down.since } : {}),
          } satisfies Found,
        ]
      : []),
    ...facts.rules.filter((r) => r.enabled && r.state === 'alarm').map((r) => alertIssue(stage, r)),
    ...facts.missing.map((secret) => secretIssue(stage, secret)),
    ...deadIssues(stage, facts.letters),
    ...facts.errors.map((g) => errorIssue(stage, g)),
  ];
}

/** What was recorded of a stage's last `ISSUE_RESOLVED_DAYS`, newest first. */
export interface StagePast {
  readonly events: ReadonlyArray<ActivityEvent>;
  readonly alerts: ReadonlyArray<AlertEvent>;
  /** Secrets set for the first time since the live deployment declared them. */
  readonly firstSet: ReadonlyArray<ActivityEvent>;
}

const jobKindOf = (manifest: ResolvedManifest | undefined, name: string) =>
  manifest?.queues[name]
    ? 'queue'
    : manifest?.events.includes(name)
      ? 'event'
      : manifest?.crons[name]
        ? 'cron'
        : 'invoke';

/** An event as what closed an issue. */
const closedBy = (e: ActivityEvent, how: IssueResolution['how']): Pick<Found, 'resolved'> => ({
  resolved: { at: e.ts, by: e.actor, how },
});

/**
 * What stopped being an issue lately, beside the error groups someone resolved (pure): rules that
 * recovered, dead letters redriven or discarded, secrets set, a stage that answers again. Each is
 * told of once, by its last time.
 */
export function closedOf(
  { stage, host, rules, manifest }: Pick<StageFacts, 'stage' | 'host' | 'rules' | 'manifest'>,
  { events, alerts, firstSet }: StagePast,
  upSince: string | undefined,
): ReadonlyArray<Found> {
  const dead = events.filter(
    (e) => (e.kind === 'dead.redrive' || e.kind === 'dead.discard') && e.stage === stage && e.target,
  );
  return [
    ...rules
      .filter((r) => r.enabled && r.state !== 'alarm')
      .flatMap((r): Found[] => {
        const { value: _value, stateSince: _since, evaluatedAt: _at, ...rule } = r;
        const over = alerts.find((e) => e.rule === r.id && e.from === 'alarm');
        const began = over && alerts.find((e) => e.rule === r.id && e.to === 'alarm' && e.ts < over.ts);
        if (!over) return [];
        return [
          {
            ...alertIssue(stage, { ...rule, value: began?.value ?? null }),
            status: 'resolved',
            ...(began ? { firstSeen: began.ts } : {}),
            lastSeen: over.ts,
            resolved: { at: over.ts, how: 'recovered' },
          },
        ];
      }),
    ...[...Map.groupBy(dead, (e) => e.target!)].map(([name, [last]]): Found => {
      const kind = jobKindOf(manifest, name);
      return {
        id: issueId.dead(kind, name),
        kind: 'dead',
        stage,
        status: 'resolved',
        title: name,
        where: nodeId(kind, name),
        ...(last!.count === undefined ? {} : { count: last!.count }),
        ...closedBy(last!, last!.kind === 'dead.redrive' ? 'redriven' : 'discarded'),
      };
    }),
    ...firstSet.map((e): Found => ({
      id: issueId.secret(e.target!),
      kind: 'secret',
      stage,
      status: 'resolved',
      title: e.target!,
      ...closedBy(e, 'set'),
    })),
    ...(upSince
      ? [
          {
            id: issueId.down,
            kind: 'down',
            stage,
            status: 'resolved',
            title: host,
            resolved: { at: upSince, how: 'recovered' },
          } satisfies Found,
        ]
      : []),
  ];
}

const muteOf = ({ by, at, until }: IssueMute): IssueMute => ({ by, at, ...(until ? { until } : {}) });

/** An issue with its mute, if it has one; a resolved one is resolved, muted or not (pure). */
export const withMute = (issue: Found, mute: IssueMute | undefined): Issue =>
  mute && issue.status !== 'resolved' ? { ...issue, status: 'muted', mute: muteOf(mute) } : issue;

/** Firing first, then the latest seen; what says no time comes before what does: it holds now (pure). */
export const byUrgency = (a: Issue, b: Issue): number =>
  Number(b.status === 'firing') - Number(a.status === 'firing') ||
  (b.lastSeen ?? '9').localeCompare(a.lastSeen ?? '9') ||
  a.id.localeCompare(b.id);

/** The latest closed first; an error whose closing wasn't recorded goes by when it was last seen (pure). */
const byClosing = (a: Issue, b: Issue): number =>
  (b.resolved?.at ?? b.lastSeen ?? '').localeCompare(a.resolved?.at ?? a.lastSeen ?? '');

/** The changes that could have led to something: not the ones about issues and alerts themselves. */
const SUSPECT_KINDS = (Object.keys(ACTIVITY_GROUPS) as ActivityGroup[]).flatMap((group) =>
  group === 'alerts' ? [] : [...ACTIVITY_GROUPS[group]],
);

/**
 * The parts a kind of change is to, by the kind's first word; a flag's, a secret's and the app's own aren't
 * known.
 */
const PARTS_CHANGED: Readonly<Record<string, ReadonlyArray<NodeKind>>> = {
  data: ['collection'],
  storage: ['store'],
  job: ['queue', 'event', 'invoke'],
  cron: ['cron'],
  dead: ['queue', 'event', 'cron'],
  email: ['email'],
  realtime: ['channel'],
};

/** Whether a change was to one of `parts`, by their ids on the map (pure). */
const isTo = ({ kind, target = '' }: ActivityEvent, parts: ReadonlyArray<string>): boolean =>
  parts.some((id) => {
    const part = parseNodeId(id);
    if (!part || !PARTS_CHANGED[kind.slice(0, kind.indexOf('.'))]?.includes(part.kind)) return false;
    // `items/itm_1` is a document of items; a channel's own name has slashes.
    const name = part.kind === 'channel' ? target : target.split('/')[0];
    return part.kind === 'email' || part.name === name;
  });

/**
 * Of what changed in the hours before an issue, what could have led to it, latest first: deployments,
 * changes to the parts it involves, and any other change made shortly before (pure).
 */
export const likelySuspects = (
  before: ReadonlyArray<IssueSuspect>,
  parts: ReadonlyArray<string>,
): ReadonlyArray<IssueSuspect> =>
  before
    .filter((s) => s.kind === 'deploy' || s.minutes <= ELSEWHERE_MINUTES || isTo(s.event, parts))
    .toSorted((a, b) => a.minutes - b.minutes)
    .slice(0, SUSPECTS_MAX);

/** An app by its name, and since when it has it: activity from before then is another app's. */
type NamedApp = Pick<AppItem, 'name' | 'createdAt'>;

/** From when to read an app's activity, asked for from `since` (ISO 8601). */
const ownFrom = (app: NamedApp, since: string): string => (since > app.createdAt ? since : app.createdAt);

export class Issues extends Context.Service<
  Issues,
  {
    /**
     * The issues of `stages` that aren't resolved, or those that are: the resolved error groups, and
     * what else closed in the last `ISSUE_RESOLVED_DAYS`. With trends.
     */
    list(
      app: NamedApp,
      stages: ReadonlyArray<StageItem>,
      status: 'open' | 'closed',
    ): Effect.Effect<ReadonlyArray<Issue>>;
    /**
     * How many need attention on an app's `stages`, muted ones aside; of those, how many are firing,
     * and how many are unset secrets; and each stage's own. Up to a minute old, unless something was
     * changed since; older when they can't be counted in `COUNT_TIMEOUT`.
     */
    count(app: string, stages: ReadonlyArray<StageItem>): Effect.Effect<IssueCounts>;
    /** One issue: what it was made from, what changed before it began, and the calls around it. */
    detail(app: NamedApp, stage: StageItem, id: string): Effect.Effect<IssueDetail, NotFound>;
    /**
     * Mutes, unmutes, resolves or reopens an issue, and answers it before and after; refused for
     * what its kind or status doesn't take.
     */
    update(
      app: NamedApp,
      stage: StageItem,
      id: string,
      action: UpdateIssueRequest,
      by: string,
    ): Effect.Effect<{ readonly before: Issue; readonly after: Issue }, BadRequest | Conflict | NotFound>;
  }
>()('@ericminassian/platform-control-plane/Issues') {
  static readonly layer = Layer.effect(
    Issues,
    Effect.gen(function* () {
      const activity = yield* Activity;
      const alertRules = yield* AlertRules;
      const deployments = yield* Deployments;
      const logs = yield* Logs;
      const mutes = yield* Mutes;
      const queues = yield* AppQueues;
      const secrets = yield* AppSecrets;
      const { platform } = yield* Settings;
      const telemetry = yield* TelemetryQuery;
      const table = yield* TelemetryTable;

      const manifestOf = (app: string, stage: StageItem): Effect.Effect<ResolvedManifest | undefined> =>
        stage.currentDeployment
          ? Effect.map(deployments.getWithManifest(app, stage.currentDeployment), (d) =>
              Option.isSome(d) ? d.value.manifest : undefined,
            )
          : Effect.undefined;

      /**
       * Since when a declared secret has been missing: its removal, or the deployment that first
       * declared it, among the latest `DEPLOYMENTS_READ`; undefined when neither says.
       */
      const missingSince = (
        name: string,
        stage: string,
        deployed: ReadonlyArray<DeploymentSummary>,
        removals: ReadonlyArray<ActivityEvent>,
      ): MissingSecret['began'] => {
        const live = deployed.filter((d) => wentLiveAt(d) !== undefined);
        const declared =
          live.find((d) =>
            d.changes?.some((c) => c.what === 'secret' && c.change === 'added' && c.name === name),
          ) ?? (deployed.length < DEPLOYMENTS_READ ? live.at(-1) : undefined);
        const removed = removals.find(
          (e) => e.target === name && (e.stage === undefined || e.stage === stage),
        );
        if (removed && removed.ts > (declared?.finishedAt ?? ''))
          return { at: removed.ts, by: { kind: 'change', event: removed, minutes: 0 } };
        return declared
          ? {
              at: declared.finishedAt!,
              by: { kind: 'deploy', deployment: publicSummary(declared), minutes: 0 },
            }
          : undefined;
      };

      /** The names of declared secrets that neither the stage nor the app sets. */
      const missingNames = Effect.fnUntraced(function* (
        app: string,
        stage: string,
        manifest: ResolvedManifest | undefined,
      ) {
        if (!manifest?.secrets.length) return [];
        const set = new Set((yield* secrets.list(app, stage)).map((s) => s.name));
        return manifest.secrets.filter((name) => !set.has(name));
      });

      /** Those secrets, with since when and why each is missing. */
      const missingSecrets = Effect.fnUntraced(function* (
        { name: app, createdAt }: NamedApp,
        stage: string,
        manifest: ResolvedManifest | undefined,
      ) {
        const missing = yield* missingNames(app, stage, manifest);
        if (missing.length === 0) return [];
        const [prods, deployed, removals] = yield* Effect.all(
          [
            stage === PROD_STAGE ? Effect.succeed([]) : secrets.list(app, PROD_STAGE),
            deployments.list(app, DEPLOYMENTS_READ, stage),
            activity.list(app, { kinds: ['secret.remove'], from: createdAt, limit: missing.length * 5 }),
          ],
          { concurrency: 'unbounded' },
        );
        return missing.map((name): MissingSecret => ({
          name,
          onProd: prods.some((s) => s.name === name),
          began: missingSince(name, stage, deployed, removals.events),
        }));
      });

      const deadLetters = (app: string, stage: string, manifest: ResolvedManifest | undefined) =>
        manifest?.worker ? Effect.map(queues.deadLetters(app, stage), (d) => d.items) : Effect.succeed([]);

      const downOf = (stage: StageItem): StageFacts['down'] =>
        stage.up === false ? { since: stage.upChangedAt } : undefined;

      /** How an app's unset secrets are read: with why, or their names alone. */
      type SecretsOf = (
        app: string,
        stage: string,
        manifest: ResolvedManifest | undefined,
      ) => Effect.Effect<ReadonlyArray<MissingSecret>>;

      const factsOf = Effect.fnUntraced(function* (
        app: string,
        stage: StageItem,
        rules: ReadonlyArray<AlertRule>,
        secretsOf: SecretsOf,
      ) {
        const manifest = yield* manifestOf(app, stage);
        const [errors, letters, missing] = yield* Effect.all(
          [
            telemetry.errors(app, stage.stage),
            deadLetters(app, stage.stage, manifest),
            secretsOf(app, stage.stage, manifest),
          ],
          { concurrency: 'unbounded' },
        );
        return {
          stage: stage.stage,
          host: stageHost(app, stage.stage, platform.domain),
          errors,
          rules: rules.filter((r) => r.stage === stage.stage),
          letters,
          missing,
          manifest,
          down: downOf(stage),
        } satisfies StageFacts;
      });

      const live = (stages: ReadonlyArray<StageItem>) =>
        stages.filter((s) => s.currentDeployment && s.status !== 'destroyed' && s.status !== 'destroying');

      const assemble = Effect.fnUntraced(function* (
        app: string,
        stages: ReadonlyArray<StageItem>,
        secretsOf: SecretsOf,
      ) {
        const [rules, muted] = yield* Effect.all([alertRules.list(app), mutes.list(app)], {
          concurrency: 'unbounded',
        });
        const facts = yield* Effect.forEach(live(stages), (s) => factsOf(app, s, rules, secretsOf), {
          concurrency: 4,
        });
        const muteFor = new Map(muted.map((m: MuteItem) => [`${m.stage} ${m.issue}`, m]));
        const issues = facts
          .flatMap(issuesOf)
          .map((i) => withMute(i, muteFor.get(`${i.stage} ${i.id}`)))
          .toSorted(byUrgency);
        return { facts, issues };
      });

      /** Each group's events by hour, where its row doesn't say: one scan of the stage's last day of logs. */
      const trendsOf = Effect.fnUntraced(function* (
        app: string,
        stage: string,
        groups: ReadonlyArray<ErrorGroup>,
        now: number,
      ) {
        const trends = new Map<string, ReadonlyArray<number>>();
        const unknown: ErrorGroup[] = [];
        for (const g of groups) {
          const trend = trendOf(g, now);
          if (trend) trends.set(g.fingerprint, trend);
          else unknown.push(g);
        }
        if (unknown.length === 0) return trends;
        const from = (Math.floor(now / HOUR) - (TREND_HOURS - 1)) * HOUR;
        const counted = yield* logs
          .errorsOccurrences({
            app,
            stage,
            from,
            to: now,
            res: '1h',
            seen: unknown.map(seenOf),
          })
          .pipe(
            Effect.map((r) => (r.res === '1h' ? r.groups : [])),
            Effect.timeout(TREND_TIMEOUT),
            // A list without some trends says all it has to.
            Effect.catchCause((cause) => Effect.as(Effect.logDebug('trends were not read', cause), [])),
          );
        for (const { fingerprint, counts } of counted) trends.set(fingerprint, counts.slice(-TREND_HOURS));
        return trends;
      });

      /**
       * Issues at the routes their errors name, as the map's nodes: an error line says its route's
       * pattern without the method, which the day's traffic does. The failing method of two is it.
       */
      const placed = Effect.fnUntraced(function* (
        app: string,
        stage: string,
        issues: ReadonlyArray<Issue>,
        now: number,
      ) {
        const patternOf = (i: Issue) =>
          i.kind === 'error' && i.where?.startsWith('route:/') ? i.where.slice('route:'.length) : undefined;
        if (!issues.some(patternOf)) return issues;
        const range = { from: now - TREND_HOURS * HOUR, to: now, res: '1h' } as const;
        const traffic = (yield* telemetry.routes(app, stage, range)).toSorted(
          (a, b) => b.s5xx - a.s5xx || b.req - a.req,
        );
        return issues.map((i) => {
          const found = traffic.find((r) => r.route === patternOf(i));
          return found ? { ...i, where: nodeId('route', `${found.method} ${found.route}`) } : i;
        });
      });

      const dayOf = (now: number) => ({
        from: (Math.floor(now / HOUR) - (TREND_HOURS - 1)) * HOUR,
        to: now,
      });

      const usesOver = (app: string, stage: string, now: number) =>
        Effect.map(telemetry.uses(app, stage, dayOf(now), undefined), ({ uses }) => uses);

      /** What a firing rule measured in each of the last 24 hours. */
      const watchedBy = (app: string, { stage, query }: AlertRule, now: number) =>
        telemetry.series(app, stage, query, { ...dayOf(now), res: '1h' }).pipe(
          Effect.map(({ res, series }) =>
            res === '1h' ? series[0]?.values.slice(-TREND_HOURS).map((v) => v ?? 0) : undefined,
          ),
          Effect.timeout(TREND_TIMEOUT),
          Effect.catchCause((cause) =>
            Effect.as(Effect.logDebug('a rule’s day was not read', cause), undefined),
          ),
        );

      /**
       * A stage's issues with their day by hour, where each is on the map, and what else is known of
       * it: the call that fails where a rule fires, the deployment an error was first seen right after.
       */
      const told = Effect.fnUntraced(function* (
        app: string,
        { stage, errors, letters, rules }: StageFacts,
        found: ReadonlyArray<Issue>,
        now: number,
        /** The stage's calls over the day, by a caller that reads them anyway. */
        calls: Effect.Effect<ReadonlyArray<Use>> = usesOver(app, stage, now),
      ) {
        const has = (id: string) => found.some((i) => i.id === id && i.status !== 'resolved');
        const listed = new Set(found.map((i) => i.id));
        const firing = rules.filter((r) => has(issueId.alert(r.id)));
        const [issues, trends, watched, uses, deployed] = yield* Effect.all(
          [
            placed(app, stage, found, now),
            trendsOf(
              app,
              stage,
              errors.filter((g) => listed.has(issueId.error(g.fingerprint))),
              now,
            ),
            Effect.forEach(
              firing,
              (rule) =>
                Effect.map(
                  watchedBy(app, rule, now),
                  (trend) => [issueId.alert(rule.id), { rule, trend }] as const,
                ),
              { concurrency: 4 },
            ),
            firing.some((r) => whereOf(r.query.filter)) ? calls : Effect.succeed([]),
            errors.some((g) => has(issueId.error(g.fingerprint)))
              ? deployments.list(app, DEPLOYMENTS_READ, stage)
              : Effect.succeed([]),
          ],
          { concurrency: 'unbounded' },
        );
        const byRule = new Map(watched);
        /** The deployment that went live shortly before an error was first seen, and how long before. */
        const after = (firstSeen: string | undefined) => {
          if (firstSeen === undefined) return undefined;
          const began = Date.parse(firstSeen);
          const last = deployed.find((d) => (wentLiveAt(d) ?? Number.POSITIVE_INFINITY) <= began);
          const minutes = last && Math.round((began - wentLiveAt(last)!) / 60_000);
          return minutes !== undefined && minutes <= JUST_DEPLOYED_MINUTES
            ? `first seen ${minutes < 1 ? 'as' : `${minutes} min after`} deployment ${last!.id.slice(-8)}${minutes < 1 ? ' went live' : ''}`
            : undefined;
        };
        return issues.map((i): Issue => {
          switch (i.kind) {
            case 'error': {
              const trend = trends.get(i.id.slice('err:'.length));
              const since = i.status === 'resolved' ? undefined : after(i.firstSeen);
              const said = [i.message, since].filter((part) => part !== undefined).join(', ');
              return {
                ...i,
                ...(said ? { message: `${said[0]!.toUpperCase()}${said.slice(1)}` } : {}),
                ...(trend ? { trend } : {}),
              };
            }
            case 'alert': {
              const { rule, trend } = byRule.get(i.id) ?? {};
              const fails = i.where && i.status !== 'resolved' ? failingCall(i.where, uses) : undefined;
              const said = [i.message, fails].filter((part) => part !== undefined).join(' · ');
              return {
                ...i,
                ...(said ? { message: said } : {}),
                ...(rule && trend ? { trend, ...countOf(rule.query, trend) } : {}),
              };
            }
            case 'dead':
              return i.status === 'resolved'
                ? i
                : {
                    ...i,
                    trend: byHour(
                      letters.flatMap((l) =>
                        issueId.dead(l.kind, l.name) === i.id && l.failedAt !== null ? [l.failedAt] : [],
                      ),
                      now,
                    ),
                  };
            case 'secret':
            case 'down':
              return i;
            default:
              return absurd<never>(i.kind);
          }
        });
      });

      /** What closed lately on a stage, and who or what closed the error groups that are resolved. */
      const closedOn = Effect.fnUntraced(function* (
        owner: NamedApp,
        stage: StageItem,
        facts: Pick<StageFacts, 'stage' | 'host' | 'rules' | 'manifest'>,
        now: number,
      ) {
        const app = owner.name;
        const from = now - ISSUE_RESOLVED_DAYS * 24 * HOUR;
        const [{ events }, alerts, current] = yield* Effect.all(
          [
            activity.list(app, {
              kinds: ['issue.resolve', 'dead.redrive', 'dead.discard', 'secret.set'],
              from: ownFrom(owner, new Date(from).toISOString()),
              limit: CLOSED_READ,
            }),
            facts.rules.length ? alertRules.history(app, facts.stage, from, now) : Effect.succeed([]),
            stage.currentDeployment
              ? Effect.map(deployments.get(stage.currentDeployment), Option.getOrUndefined)
              : Effect.undefined,
          ],
          { concurrency: 'unbounded' },
        );
        // Set while the live deployment was already asking for it: missing until then, unless it only
        // replaced a value set before.
        const sets = events.filter(
          (e) =>
            e.kind === 'secret.set' &&
            e.target !== undefined &&
            (e.stage === undefined || e.stage === facts.stage) &&
            facts.manifest?.secrets.includes(e.target) &&
            current?.finishedAt !== undefined &&
            e.ts > current.finishedAt,
        );
        const firstSet = yield* Effect.filter(
          [...new Map(sets.map((e) => [e.target, e])).values()],
          (e) =>
            Effect.map(
              activity.list(app, {
                kinds: ['secret.set'],
                target: e.target!,
                from: owner.createdAt,
                limit: CLOSED_READ,
              }),
              (all) =>
                !all.events.some((x) => x.ts < e.ts && (x.stage === undefined || x.stage === facts.stage)),
            ),
          { concurrency: 2 },
        );
        const resolved = new Map(
          events
            .toReversed()
            .filter((e) => e.kind === 'issue.resolve' && e.stage === facts.stage)
            .map((e) => [e.target, closedBy(e, 'resolved')] as const),
        );
        return {
          others: closedOf(
            facts,
            { events, alerts, firstSet },
            stage.up === true && stage.upChangedAt && stage.upChangedAt >= new Date(from).toISOString()
              ? stage.upChangedAt
              : undefined,
          ),
          /** An error group's resolving, when it was recorded. */
          resolvingOf: (id: string) => resolved.get(id),
        };
      });

      const list = Effect.fn('Issues.list')(function* (
        owner: NamedApp,
        stages: ReadonlyArray<StageItem>,
        status: 'open' | 'closed',
      ) {
        const app = owner.name;
        const { facts, issues } = yield* assemble(app, stages, (_, stage, manifest) =>
          missingSecrets(owner, stage, manifest),
        );
        const now = yield* Clock.currentTimeMillis;
        const wanted = yield* Effect.forEach(
          facts,
          Effect.fnUntraced(function* (f) {
            const own = issues.filter((i) => i.stage === f.stage);
            const open = own.filter((i) => i.status !== 'resolved');
            if (status === 'open') return yield* told(app, f, open, now);
            const stage = stages.find((s) => s.stage === f.stage)!;
            const { others, resolvingOf } = yield* closedOn(owner, stage, f, now);
            const closed = [
              ...own.filter((i) => i.status === 'resolved').map((i) => ({ ...i, ...resolvingOf(i.id) })),
              // One that's an issue again is told of there.
              ...others.filter((i) => !open.some((o) => o.id === i.id)),
            ];
            return yield* told(app, f, closed, now);
          }),
          { concurrency: 2 },
        );
        return wanted.flat().toSorted(status === 'open' ? byUrgency : byClosing);
      });

      /** Missing secrets for a count: since when and why each is takes far more reads than that it is. */
      const missingOnly = (app: string, stage: string, manifest: ResolvedManifest | undefined) =>
        Effect.map(missingNames(app, stage, manifest), (missing) =>
          missing.map((name): MissingSecret => ({ name, onProd: false })),
        );

      const counted = Effect.fnUntraced(function* (app: string, stages: ReadonlyArray<StageItem>) {
        const began = yield* Clock.currentTimeMillis;
        const { issues } = yield* assemble(app, stages, missingOnly).pipe(Effect.timeout(COUNT_TIMEOUT));
        const attention = issues.filter((i) => i.status === 'firing' || i.status === 'open');
        const tally = (of: ReadonlyArray<{ readonly status: Issue['status'] }>) => ({
          open: of.length,
          firing: of.filter((i) => i.status === 'firing').length,
        });
        const counts: IssueCounts = {
          ...tally(attention),
          secrets: attention.filter((i) => i.kind === 'secret').length,
          stages: Object.fromEntries(
            [...new Set(attention.map((i) => i.stage))].map((stage) => [
              stage,
              tally(attention.filter((i) => i.stage === stage)),
            ]),
          ),
        };
        yield* keepCounts(table, app, counts, began);
        return counts;
      });

      const count = Effect.fn('Issues.count')(function* (app: string, stages: ReadonlyArray<StageItem>) {
        const last = yield* lastCounts(table, app);
        if (last?.fresh) return last.counts;
        const now = counted(app, stages);
        return yield* last
          ? Effect.catchCause(now, (cause) =>
              Effect.as(
                Effect.logWarning('issues were not counted: the last count stands', cause),
                last.counts,
              ),
            )
          : now;
      }, Effect.orDie);

      /** One issue read on its own, with what it's made from. */
      const find = Effect.fnUntraced(function* (owner: NamedApp, stage: StageItem, id: string) {
        const app = owner.name;
        const [prefix, ...rest] = id.split(':');
        const about = rest.join(':');
        const facts: { -readonly [K in keyof StageFacts]: StageFacts[K] } = {
          stage: stage.stage,
          host: stageHost(app, stage.stage, platform.domain),
          errors: [],
          rules: [],
          letters: [],
          missing: [],
        };
        switch (prefix) {
          case 'err':
            facts.errors = Option.toArray(yield* telemetry.error(app, stage.stage, about));
            break;
          case 'alert':
            facts.rules = Option.toArray(yield* alertRules.get(app, about)).filter(
              (r) => r.stage === stage.stage,
            );
            break;
          case 'dead':
            facts.manifest = yield* manifestOf(app, stage);
            facts.letters = (yield* deadLetters(app, stage.stage, facts.manifest)).filter(
              (l) => issueId.dead(l.kind, l.name) === id,
            );
            break;
          case 'secret':
            facts.manifest = yield* manifestOf(app, stage);
            facts.missing = (yield* missingSecrets(owner, stage.stage, facts.manifest)).filter(
              ({ name }) => name === about,
            );
            break;
          case 'down':
            facts.down = downOf(stage);
            break;
          case undefined:
            break;
        }
        const current = issuesOf(facts).find((i) => i.id === id);
        const closed =
          current === undefined || current.status === 'resolved'
            ? yield* closedOn(owner, stage, facts, yield* Clock.currentTimeMillis)
            : undefined;
        const found = current
          ? { ...current, ...closed?.resolvingOf(id) }
          : closed?.others.find((i) => i.id === id);
        if (!found)
          return yield* new NotFound({
            code: 'not_found',
            message: `${app}/${stage.stage} has no issue ${id}: what caused it may be gone`,
          });
        const mute = yield* mutes.get(app, stage.stage, id);
        return { facts, found, issue: withMute(found, Option.getOrUndefined(mute)) };
      });

      /** Deploys that went live, and changes made, in the hours before `began` (epoch ms). */
      const changesBefore = Effect.fnUntraced(function* (app: NamedApp, stage: string, began: number) {
        const from = began - SUSPECT_HOURS * HOUR;
        const [deployed, changed] = yield* Effect.all(
          [
            deployments.list(app.name, 20, stage),
            activity.list(app.name, {
              kinds: SUSPECT_KINDS,
              from: ownFrom(app, new Date(from).toISOString()),
              to: new Date(began).toISOString(),
              limit: 50,
            }),
          ],
          { concurrency: 'unbounded' },
        );
        const minutes = (at: number) => Math.round((began - at) / 60_000);
        return [
          ...deployed.flatMap((d) => {
            const at = wentLiveAt(d);
            return at !== undefined && at >= from && at <= began
              ? [{ kind: 'deploy' as const, deployment: publicSummary(d), minutes: minutes(at) }]
              : [];
          }),
          ...changed.events
            // A change to the app itself counts on every stage.
            .filter((e) => e.stage === undefined || e.stage === stage)
            .map((event) => ({ kind: 'change' as const, event, minutes: minutes(Date.parse(event.ts)) })),
        ];
      });

      const detail = Effect.fn('Issues.detail')(function* (owner: NamedApp, stage: StageItem, id: string) {
        const app = owner.name;
        const { facts, issue: found } = yield* find(owner, stage, id);
        const now = yield* Clock.currentTimeMillis;
        const calls = yield* Effect.cached(usesOver(app, stage.stage, now));
        // An unset secret didn't begin after a change: it began with one.
        const secret = found.kind === 'secret';
        const [before, [issue = found]] = yield* Effect.all(
          [
            found.firstSeen && !secret
              ? changesBefore(owner, found.stage, Date.parse(found.firstSeen))
              : Effect.succeed([]),
            told(app, facts, [found], now, calls),
          ],
          { concurrency: 'unbounded' },
        );
        const { where } = issue;
        const uses = (where && parseNodeId(where) ? yield* calls : []).filter(
          (u) => u.from === where || u.to === where,
        );
        const suspects = secret
          ? facts.missing.flatMap(({ began }) => (began ? [began.by] : []))
          : likelySuspects(before, where === undefined ? [] : [where, ...uses.map((u) => u.to)]);
        const [error] = facts.errors;
        const [rule] = facts.rules;
        return {
          issue,
          ...(error ? { error } : {}),
          ...(rule ? { rule } : {}),
          ...(facts.letters.length ? { deadLetters: facts.letters } : {}),
          suspects: suspects satisfies ReadonlyArray<IssueSuspect>,
          uses,
        } satisfies IssueDetail;
      });

      const refuse = (issue: Issue, message: string) =>
        new Conflict({ code: 'changed', message: `${issue.title} ${message}` });

      /** What resolves a kind of issue, for whoever tries to by hand. */
      const RESOLVED_BY: Record<Exclude<IssueKind, 'error'>, string> = {
        alert: 'resolves when its rule recovers',
        dead: 'resolves when its dead letters run again or are discarded',
        secret: 'resolves when the secret is set',
        down: 'resolves when the stage answers again',
      };

      const update = Effect.fn('Issues.update')(function* (
        owner: NamedApp,
        stage: StageItem,
        id: string,
        request: UpdateIssueRequest,
        by: string,
      ) {
        const app = owner.name;
        const { found, issue } = yield* find(owner, stage, id);
        const fingerprint = id.slice('err:'.length);
        const now = yield* Clock.currentTimeMillis;
        if (request.action === 'mute') {
          const until = request.until === undefined ? undefined : Date.parse(request.until);
          if (until !== undefined && !(until > now))
            return yield* BadRequest.of('until must be a time ahead of now, in ISO 8601');
          if (issue.status === 'resolved')
            return yield* refuse(issue, 'is resolved: there is nothing to mute');
          const mute: IssueMute = {
            by,
            at: new Date(now).toISOString(),
            ...(until === undefined ? {} : { until: new Date(until).toISOString() }),
          };
          yield* mutes.put({ app, stage: stage.stage, issue: id, ...mute });
          return { before: issue, after: withMute(found, mute) };
        }
        if (request.action === 'unmute') {
          if (issue.status !== 'muted') return yield* refuse(issue, 'isn’t muted');
          yield* mutes.remove(app, stage.stage, id);
          if (found.status !== 'muted') return { before: issue, after: found };
          yield* telemetry.setErrorStatus(app, stage.stage, fingerprint, 'open');
          return { before: issue, after: { ...found, status: 'open' as const } };
        }
        if (issue.kind !== 'error') return yield* refuse(issue, RESOLVED_BY[issue.kind]);
        const status: ErrorStatus = request.action === 'resolve' ? 'resolved' : 'open';
        if ((issue.status === 'resolved') === (status === 'resolved'))
          return yield* refuse(issue, status === 'resolved' ? 'is resolved already' : 'isn’t resolved');
        yield* telemetry.setErrorStatus(app, stage.stage, fingerprint, status);
        // One that comes back is a new problem: it isn't muted for the old one's sake.
        yield* mutes.remove(app, stage.stage, id);
        return { before: issue, after: { ...found, status } };
      });

      return Issues.of({ list, count, detail, update });
    }),
  );
}
