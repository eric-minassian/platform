/**
 * Beside the name of the thing a page is about (a collection, a deployment, a
 * flag), the others of its list: a press lists them, J and K step to the next
 * and the previous. It reads the list itself, by the same query as the list's
 * own page, so it's there as soon as either has been read, and the page
 * doesn't have to hand its siblings to the bar above it.
 */
import {
  type AlertRule,
  type AppSummary,
  type DataCollections,
  type DeploymentRecord,
  type Issue,
  PROD_STAGE,
  type SessionSummary,
  type Vital,
  type VitalsResponse,
  type EventsResponse,
} from '@ericminassian/platform-core';
import { StageName } from '@ericminassian/platform-core/platform-api';
import { absurd, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Component, UiSchema } from 'effect/ui';
import { Html, HtmlKeyboard, HtmlSubscription } from 'effect/ui/html';
import { standing, stateRank } from '#domain/alerts';
import { deploymentTitle } from '#domain/deployments';
import { agoFormat, counted, fmtNum, shortId, visitorName } from '#domain/format';
import { ISSUE_KINDS, issueTitle } from '#domain/issues';
import { JOB_KINDS } from '#domain/jobs';
import { speedArgs, speedOrder, speedSub, speedTone } from '../features/analytics/ratings.ts';
import { deploymentTone } from '../features/deployments/parts.ts';
import { eventSub, eventsArgs } from '../features/events/parts.ts';
import {
  channelHref,
  collectionHref,
  eventsHref,
  compareHref,
  deploymentHref,
  flagHref,
  hereOf,
  issueHref,
  jobHref,
  orgHref,
  rulesHref,
  sessionHref,
  stageOf,
  storeHref,
  timeOf,
  trafficHref,
} from '../links.ts';
import { Navigate } from '../navigate.ts';
import { ListAlertRules } from '../queries/alerts.ts';
import { AnalyticsLive, GetVitals } from '../queries/analytics.ts';
import { GetAppSummary } from '../queries/apps.ts';
import { ListIssues } from '../queries/changes.ts';
import { DataLive, ListCollections, ListStores } from '../queries/data.ts';
import { ListDeployments } from '../queries/deployments.ts';
import { EventsLive, ListEvents } from '../queries/events.ts';
import { FlagsLive, ListFlags } from '../queries/flags.ts';
import { ListOrgs, OrgsLive } from '../queries/orgs.ts';
import { GetRealtime, RealtimeLive } from '../queries/realtime.ts';
import { ListSessions } from '../queries/sessions.ts';
import { ListJobStats, TracesLive } from '../queries/traces.ts';
import { windowArgs } from '../queries/window.ts';
import { Switcher, type SwitcherEntry } from '../ui/Switcher.ts';
import { ConsoleKey } from './ConsoleKey.ts';
import { ItemLook, itemOf, ItemRoute, switcherFace, switcherTrigger } from './item.ts';
import { documentsIn, type DocumentsQueued, placeOf } from './queued.ts';
import { type Work, WorkKey } from './WorkKey.ts';

/** Deployments past these are reached from the list: the switcher is for the ones at hand. */
const LATEST = 30;

type Siblings = ReadonlyArray<Omit<SwitcherEntry, 'current'>>;
type Read<A> = AsyncResult.AsyncResult<A, unknown>;

interface Reads {
  readonly issues: Read<{ readonly issues: ReadonlyArray<Issue> }>;
  readonly deployments: Read<ReadonlyArray<DeploymentRecord>>;
  readonly summary: Read<AppSummary>;
  readonly collections: Read<{ readonly collections: DataCollections['collections'] }>;
  readonly stores: Read<{ readonly stores: ReadonlyArray<string>; readonly public: ReadonlyArray<string> }>;
  readonly jobs: Read<{
    readonly jobs: ReadonlyArray<{
      readonly kind: 'queue' | 'event' | 'cron' | 'invoke';
      readonly name: string;
      readonly ok: number;
      readonly error: number;
    }>;
  }>;
  readonly realtime: Read<{ readonly channels: ReadonlyArray<string> }>;
  readonly sessions: Read<{ readonly sessions: ReadonlyArray<SessionSummary> }>;
  readonly flags: Read<{
    readonly flags: ReadonlyArray<{ readonly name: string; readonly description?: string | undefined }>;
  }>;
  readonly orgs: Read<ReadonlyArray<{ readonly name: string; readonly members: ReadonlyArray<unknown> }>>;
  readonly rules: Read<ReadonlyArray<AlertRule>>;
  readonly vitals: Read<VitalsResponse>;
  readonly events: Read<EventsResponse>;
}

/** How many documents a collection has, and the changes to them that wait in this tab. */
const collectionSub = ({ size, sampled }: DataCollections['collections'][number], changes: number) => {
  const documents = size?.documents ?? sampled;
  return [
    `${size?.exact === false ? '~' : ''}${counted(documents, 'document')}`,
    ...(changes === 0 ? [] : [`${counted(changes, 'change')} queued`]),
  ].join(' · ');
};

/** A deployment's own stage, whichever the page is on: the ones it stands among in the list. */
const stageOfDeployment = (route: ItemRoute & { readonly _tag: 'Deployment' }, reads: Reads): string =>
  AsyncResult.getOrElse(reads.deployments, () => []).find((d) => d.id === route.params.deployment)?.stage ??
  stageOf(route);

const NONE_QUEUED: DocumentsQueued = {};
/** The changes queued on each of the stage's collections, where those are what's listed. */
const queuedOn = (route: ItemRoute, work: Work | undefined): DocumentsQueued =>
  route._tag === 'Collection'
    ? documentsIn(work?.places, placeOf(route.params.app, stageOf(route)))
    : NONE_QUEUED;

/** The things of the route's list, in the order the list has them. */
const siblingsOf = (
  route: ItemRoute,
  reads: Reads,
  queued: DocumentsQueued,
  utc: boolean,
): Read<Siblings> => {
  const ago = agoFormat(utc);
  const here = hereOf(route);
  const of = <A>(read: Read<A>, entries: (value: A) => Siblings) => AsyncResult.map(read, entries);
  switch (route._tag) {
    case 'Issue':
      return of(reads.issues, ({ issues }) =>
        issues.map((issue) => ({
          value: issue.id,
          label: issueTitle(issue),
          href: issueHref(route.params.app, { ...here, stage: StageName.make(issue.stage) }, issue.id),
          sub: `${issue.status === 'firing' ? 'Firing · ' : ''}${issue.message ?? ISSUE_KINDS[issue.kind].label}`,
          icon: ISSUE_KINDS[issue.kind].icon,
          ...(issue.status === 'firing' ? { tone: 'bad' as const } : {}),
        })),
      );
    case 'Deployment':
      return of(reads.deployments, (all) => {
        const stage = stageOfDeployment(route, reads);
        return all
          .filter((d) => d.stage === stage)
          .slice(0, LATEST)
          .map((d) => ({
            value: d.id,
            label: deploymentTitle(d),
            href: deploymentHref(route.params.app, here, d.id),
            code: shortId(d.id),
            sub: ago(d.createdAt),
            tone: deploymentTone(d),
          }));
      });
    // Each preview against prod, and the other way round: what's live on each.
    case 'Compare':
      return of(reads.summary, ({ stages }) => {
        const live = stages.flatMap(({ stage, currentDeployment }) =>
          currentDeployment === undefined ? [] : [{ stage, id: currentDeployment }],
        );
        const prod = live.find(({ stage }) => stage === PROD_STAGE);
        return prod === undefined
          ? []
          : live
              .filter((each) => each !== prod)
              .flatMap((preview) => [[preview, prod] as const, [prod, preview] as const])
              .map(([head, base]) => ({
                value: `${head.id}:${base.id}`,
                label: `Compare ${head.stage} with ${base.stage}`,
                href: compareHref(route.params.app, here, base.id, head.id),
                sub: `${shortId(head.id)} against ${shortId(base.id)}`,
              }));
      });
    case 'Collection':
      return of(reads.collections, ({ collections }) =>
        collections.map((collection) => {
          const { name } = collection;
          const changes = queued[name]?.length ?? 0;
          return {
            value: name,
            label: name,
            href: collectionHref(route.params.app, here, name),
            mono: true,
            sub: collectionSub(collection, changes),
            ...(changes === 0 ? {} : { tone: 'warn' as const }),
          };
        }),
      );
    case 'Store':
      return of(reads.stores, ({ stores, public: open }) =>
        stores.map((name) => ({
          value: name,
          label: name,
          href: storeHref(route.params.app, here, name),
          mono: true,
          sub: open.includes(name) ? 'Public, served by the edge' : 'Private, links last 5 minutes',
          icon: open.includes(name) ? ('globe' as const) : ('lock' as const),
        })),
      );
    case 'Job':
      return of(reads.jobs, ({ jobs }) =>
        jobs.map((job) => ({
          value: `${job.kind}:${job.name}`,
          label: job.name,
          href: jobHref(route.params.app, here, job.kind, job.name),
          mono: true,
          sub: `${JOB_KINDS[job.kind].label} · ${fmtNum(job.ok + job.error)} ${job.ok + job.error === 1 ? 'run' : 'runs'}`,
          icon: JOB_KINDS[job.kind].icon,
        })),
      );
    case 'Channel':
      return of(reads.realtime, ({ channels }) =>
        channels.map((name) => ({
          value: name,
          label: name,
          href: channelHref(route.params.app, here, name),
          mono: true,
        })),
      );
    case 'Session':
      return of(reads.sessions, ({ sessions }) =>
        sessions.map((session) => ({
          value: session.sid,
          label: visitorName(session.sid, session.user),
          href: sessionHref(
            route.params.app,
            here,
            session.sid,
            Date.parse(session.start),
            session.replay,
            route.search.f,
          ),
          sub: [
            ago(session.start),
            counted(session.pages, 'page'),
            session.errors === 0 ? undefined : counted(session.errors, 'error'),
          ]
            .filter(Boolean)
            .join(' · '),
          ...(session.errors === 0 ? {} : { tone: 'bad' as const }),
        })),
      );
    case 'Flag':
      return of(reads.flags, ({ flags }) =>
        flags.map((flag) => ({
          value: flag.name,
          label: flag.name,
          href: flagHref(route.params.app, here, flag.name),
          mono: true,
          ...(flag.description === undefined ? {} : { sub: flag.description }),
        })),
      );
    case 'Org':
      return of(reads.orgs, (orgs) =>
        orgs.map((org) => ({
          value: org.name,
          label: org.name,
          href: orgHref(here, org.name),
          sub: counted(org.members.length, 'member'),
        })),
      );
    case 'Metrics':
      return of(reads.rules, (rules) =>
        rules
          .filter((rule) => rule.stage === stageOf(route))
          .toSorted((a, b) => stateRank(a) - stateRank(b) || a.name.localeCompare(b.name))
          .map((rule) => ({
            value: rule.id,
            label: rule.name,
            href: rulesHref(route.params.app, here, { rule: rule.id }),
            sub: standing(rule).label,
            tone: standing(rule).tone,
          })),
      );
    case 'Traffic':
      return of(reads.vitals, ({ pages }) => {
        const vital: Vital = route.search.vital ?? 'lcp';
        return speedOrder(pages, vital).map((page) => ({
          value: page.route,
          label: page.route,
          href: trafficHref(route.params.app, here, {
            tab: 'speed',
            f: route.search.f,
            vital: route.search.vital,
            page: page.route,
          }),
          mono: true,
          sub: speedSub(page, vital),
          ...speedTone(page, vital),
        }));
      });
    case 'Events':
      return of(reads.events, ({ events }) =>
        events
          .toSorted((a, b) => b.count - a.count)
          .map((event) => ({
            value: event.name,
            label: event.name,
            href: eventsHref(route.params.app, here, { event: event.name }),
            mono: true,
            sub: eventSub(event),
          })),
      );
    default:
      return absurd<never>(route);
  }
};

const ItemSwitcherMessage = UiSchema.TaggedEnum({
  /** `at`: when, on the event's clock. */
  PressedKey: { key: Schema.Literals(['j', 'k', 'g']), at: Schema.Finite },
});

/** The keys as the framework's shortcuts match them: not while typing, nor behind a dialog. */
const STEP_KEYS = HtmlKeyboard.shortcuts([
  { key: 'j', message: 'j' },
  { key: 'k', message: 'k' },
  { key: 'g', message: 'g' },
]);

/** How long `G` waits for its letter, as `HtmlSubscription.keySequences` does. */
const SEQUENCE_MS = 1000;

export const ItemSwitcher = Html.component({
  name: 'ItemSwitcher',
  props: Schema.Struct({
    route: ItemRoute,
    look: ItemLook,
    name: Schema.String,
    mono: Schema.Boolean,
  }),
  model: Schema.Struct({
    /** When `G` was pressed: the letter after it goes to a page. */
    went: Schema.NullOr(Schema.Finite),
  }),
  message: ItemSwitcherMessage,
  restore: false,
  reads: {
    prefs: ConsoleKey,
    work: { owner: WorkKey, optional: true },
  },
  queries: {
    issues: {
      query: ListIssues,
      args: ({ props: { route } }) =>
        route._tag === 'Issue' ? { app: route.params.app, status: 'open' as const } : undefined,
    },
    deployments: {
      query: ListDeployments,
      args: ({ props: { route } }) => (route._tag === 'Deployment' ? { app: route.params.app } : undefined),
    },
    summary: {
      query: GetAppSummary,
      args: ({ props: { route } }) => (route._tag === 'Compare' ? { app: route.params.app } : undefined),
    },
    collections: {
      query: ListCollections,
      args: ({ props: { route } }) =>
        route._tag === 'Collection' ? { app: route.params.app, stage: stageOf(route) } : undefined,
    },
    stores: {
      query: ListStores,
      args: ({ props: { route } }) =>
        route._tag === 'Store' ? { app: route.params.app, stage: stageOf(route) } : undefined,
    },
    jobs: {
      query: ListJobStats,
      args: ({ props: { route }, reads }) =>
        route._tag === 'Job'
          ? {
              app: route.params.app,
              stage: stageOf(route),
              window: windowArgs(timeOf(route), reads.prefs.refreshMs),
            }
          : undefined,
    },
    realtime: {
      query: GetRealtime,
      args: ({ props: { route }, reads }) =>
        route._tag === 'Channel'
          ? {
              app: route.params.app,
              stage: stageOf(route),
              window: windowArgs(timeOf(route), reads.prefs.refreshMs),
            }
          : undefined,
    },
    sessions: {
      query: ListSessions,
      args: ({ props: { route }, reads }) =>
        route._tag === 'Session'
          ? {
              app: route.params.app,
              stage: stageOf(route),
              window: windowArgs(timeOf(route), reads.prefs.refreshMs),
              f: route.search.f,
            }
          : undefined,
    },
    flags: {
      query: ListFlags,
      args: ({ props: { route } }) =>
        route._tag === 'Flag' ? { app: route.params.app, stage: stageOf(route) } : undefined,
    },
    orgs: { query: ListOrgs, args: ({ props: { route } }) => (route._tag === 'Org' ? {} : undefined) },
    rules: {
      query: ListAlertRules,
      args: ({ props: { route } }) => (route._tag === 'Metrics' ? { app: route.params.app } : undefined),
    },
    // As Speed's list reads them, so the two share one answer.
    vitals: {
      query: GetVitals,
      args: ({ props: { route }, reads }) =>
        route._tag === 'Traffic' ? speedArgs(route, reads.prefs.refreshMs) : undefined,
    },
    // As the events' list reads them.
    events: {
      query: ListEvents,
      args: ({ props: { route }, reads }) =>
        route._tag === 'Events' ? eventsArgs(route, reads.prefs.refreshMs) : undefined,
    },
  },
})
  .make({
    init: () => ({ went: null }),
    update: {
      PressedKey: ($, { key, at }) => {
        // `G` then `J` goes to Jobs (`AppShell`): that J isn't a step.
        if (key === 'g') return $.evolve({ went: at });
        const { went } = $.model;
        if (went !== null && at - went < SEQUENCE_MS) return $.evolve({ went: null });
        const siblings = AsyncResult.getOrElse(
          siblingsOf($.props.route, $.queries, queuedOn($.props.route, $.reads.work), $.reads.prefs.utc),
          (): Siblings => [],
        );
        const from = siblings.findIndex((entry) => entry.value === itemOf($.props.route).id);
        const next = from === -1 ? undefined : siblings[from + (key === 'j' ? 1 : -1)];
        return next === undefined ? $.model : $.run(Navigate.make({ href: next.href }));
      },
    },
    subscriptions: () => [
      HtmlSubscription.onDocument('keydown', (press) => {
        const key = STEP_KEYS(press);
        return key === undefined ? undefined : ItemSwitcherMessage.PressedKey({ key, at: press.timeStamp });
      }),
    ],
    view: (h) => {
      const { route, look } = h.props;
      const item = itemOf(route);
      const siblings = siblingsOf(route, h.queries, queuedOn(route, h.reads.work), h.reads.prefs.utc);
      return Switcher(h, {
        props: {
          trigger: switcherTrigger(item, look, h.props),
          keys: 'J K',
          heading:
            route._tag === 'Deployment'
              ? `Deployments to ${stageOfDeployment(route, h.queries)}`
              : route._tag === 'Compare'
                ? 'Stage pairs'
                : item.list.label,
          entries: AsyncResult.getOrElse(siblings, (): Siblings => []).map((entry) => ({
            ...entry,
            current: entry.value === item.id,
          })),
          find: `Find ${/^[aeiou]/.test(item.noun) ? 'an' : 'a'} ${item.noun}`,
          waiting: AsyncResult.match(siblings, {
            onInitial: () => 'Loading…',
            onFailure: () => 'Couldn’t load these',
            onSuccess: () => 'None yet',
          }),
          foot: { label: item.list.all, href: item.list.href },
        },
        slots: { face: switcherFace(h, look, h.props) },
      });
    },
  })
  .pipe(
    Component.provide([AnalyticsLive, DataLive, EventsLive, FlagsLive, OrgsLive, RealtimeLive, TracesLive]),
  );
