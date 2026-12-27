/**
 * Everything changed on the app, newest first under a head for each day: deploys, and what people
 * did from the console or the CLI. A change opens in place to what it changed, field by field,
 * with the way to the thing itself and, while it still can be, Revert: a flag's on a preview at
 * once, with Undo, and anything else once its review is agreed to.
 */
import '../../../styles/activity.css';
import { ACTIVITY_GROUPS, ActivityEvent, ActivityGroup, PROD_STAGE } from '@ericminassian/platform-core';
import { StageName as StageNameSchema } from '@ericminassian/platform-core/platform-api';
import { absurd, Effect, Option, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Head, Mount, type Query, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import {
  ACTIVITY_LABEL,
  activityIcon,
  activityLines,
  activityText,
  groupOf,
  targetName,
  whoOf,
} from '#domain/activity';
import { type ApiFailure, failureMessage, failureOf } from '#domain/errors';
import { dayHeadFormat, fmtNum, momentFormat } from '#domain/format';
import { timeFormat } from '#domain/time';
import { ActivityLine, activityLink } from '../../../features/activity/ActivityLine.ts';
import { ActivityOpened, RevertDiff } from '../../../features/activity/Opened.ts';
import { stagesInOrder } from '../../../features/deployments/parts.ts';
import { hereOf, pageTitle, stageOf } from '../../../links.ts';
import { GetAppSummary } from '../../../queries/apps.ts';
import { ListActivity, RevertActivity } from '../../../queries/changes.ts';
import { AppRoute } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { Undo } from '../../../shell/undo.ts';
import { WorkKey, WorkMessage } from '../../../shell/WorkKey.ts';
import { ErrorState } from '../../../ui/ErrorState.ts';
import { ClearFilters, FilterChip, NoMatches } from '../../../ui/Filters.ts';
import { heldSections, HoldsSections } from '../../../ui/held.ts';
import { Icon } from '../../../ui/Icon.ts';
import { CountLoading, IndexTools } from '../../../ui/IndexTable.ts';
import { MenuButton, type MenuEntry } from '../../../ui/MenuButton.ts';
import { Page } from '../../../ui/Page.ts';
import {
  Badge,
  Button,
  EmptyState,
  QuietLink,
  Skeleton,
  SkeletonText,
  StageName,
} from '../../../ui/parts.ts';
import { ReviewDialog } from '../../../ui/Review.ts';
import { ShowMore } from '../../../ui/ShowMore.ts';

const ActivityRoute = AppRoute.subset(['Activity']);

const ActivityMessage = UiSchema.TaggedEnum({
  PickedStage: { value: Schema.String },
  PickedGroup: { value: Schema.String },
  PickedActor: { value: Schema.String },
  RemovedTarget: {},
  ClearedFilters: {},
  ToggledItem: { id: Schema.String },
  ClickedMore: {},
  ClickedRevert: { id: Schema.String },
  ConfirmedRevert: {},
  ClosedRevert: {},
  /** `by`: the change that reverted it, which Undo reverts in turn; none after a review. */
  Reverted: { title: Schema.String, by: Schema.NullOr(Schema.String) },
  FailedRevert: { reason: Schema.String, asked: Schema.Boolean },
});
type Msg = typeof ActivityMessage.Type;

/** What the page last had, its rows and its days' heads, is kept by all that chose them. */
const heldList = ({ params, search }: typeof ActivityRoute.Type, stage: string): string =>
  ['activity', params.app, search.all ? ALL : stage, search.group, search.by, search.q, search.item].join(
    '/',
  );

/** Every stage, in the stage menu; no stage's name has a star. */
const ALL = '*';

/** A change among what's listed, by its id. */
const eventIn = (
  result: AsyncResult.AsyncResult<{ readonly items: ReadonlyArray<ActivityEvent> }, unknown>,
  id: string | null,
): ActivityEvent | undefined =>
  AsyncResult.isSuccess(result) ? result.value.items.find((event) => event.id === id) : undefined;

/** The change that's open, its lines in view: the address may name one far down, or one at the fold. */
const InView = Mount.make('InView', {}, (opened: HTMLElement) =>
  Effect.sync(() => {
    opened.scrollIntoView({ block: 'nearest' });
    return Component.noop;
  }),
);

const GROUPS = Object.keys(ACTIVITY_GROUPS) as ReadonlyArray<ActivityGroup>;

export const ActivityPage = Html.component({
  name: 'ActivityPage',
  props: Schema.Struct({ route: ActivityRoute }),
  model: Schema.Struct({
    /** The change being asked about, itself: the list may be read again without it before it's agreed to. */
    reverting: Schema.NullOr(ActivityEvent),
    asking: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
  }),
  message: ActivityMessage,
  reads: { prefs: { owner: ConsoleKey, optional: true }, work: { owner: WorkKey, optional: true } },
  queries: {
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
    // Every change of the app, for what each choice in the menus would list, while they're one page.
    every: { query: ListActivity, args: ({ props }) => ({ app: props.route.params.app }) },
    activity: {
      query: ListActivity,
      args: ({ props }) => {
        const { search, params } = props.route;
        return {
          app: params.app,
          ...(search.all ? {} : { stage: stageOf(props.route) }),
          ...(search.group === undefined ? {} : { group: search.group }),
          ...(search.by === undefined ? {} : { actor: search.by }),
          ...(search.q === undefined ? {} : { target: search.q }),
        };
      },
    },
  },
  restore: (model) => ({ ...model, asking: false, reverting: null, error: null }),
}).make({
  init: () => ({ reverting: null, asking: false, error: null }),
  update: ($, message) => {
    const { route } = $.props;
    const patch = (
      search: Partial<typeof ActivityRoute.Type.search>,
      history: 'push' | 'replace' = 'replace',
    ) => $.run(Router.patchSearch(ActivityRoute, route, search, { history }).pipe(Command.asNoop));
    switch (message._tag) {
      case 'PickedStage':
        return message.value === ALL
          ? patch({ all: true, item: undefined })
          : patch({
              all: undefined,
              stage: message.value === PROD_STAGE ? undefined : StageNameSchema.make(message.value),
              item: undefined,
            });
      case 'PickedGroup':
        return patch({
          group: Option.getOrUndefined(Schema.decodeUnknownOption(ActivityGroup)(message.value)),
          item: undefined,
        });
      case 'PickedActor':
        return patch({ by: message.value === '' ? undefined : message.value, item: undefined });
      case 'RemovedTarget':
        return patch({ q: undefined });
      case 'ClearedFilters':
        return patch({ group: undefined, by: undefined, q: undefined, item: undefined });
      case 'ToggledItem':
        return patch({ item: route.search.item === message.id ? undefined : message.id });
      case 'ClickedMore':
        return $.loadMore('activity');
      case 'ClickedRevert': {
        const event = eventIn($.queries.activity, message.id);
        if (event === undefined) return $.model;
        // A preview's flag is small, and put back as easily.
        if (event.kind.startsWith('flag.') && event.stage !== undefined && event.stage !== PROD_STAGE)
          return $.run(
            RevertActivity.make({ app: route.params.app, id: event.id }).pipe(
              Command.match({
                onSuccess: ([by]) =>
                  ActivityMessage.Reverted({
                    title: `Reverted ${event.target ?? 'the flag'} on ${event.stage}`,
                    by: by?.id ?? null,
                  }),
                onFailure: (failure) =>
                  ActivityMessage.FailedRevert({ reason: failureMessage(failure), asked: false }),
              }),
            ),
          );
        return $.evolve({ reverting: event, asking: true, error: null });
      }
      case 'ClosedRevert':
        return $.evolve({ asking: false });
      case 'ConfirmedRevert': {
        const event = $.model.reverting;
        if (event === null) return $.evolve({ asking: false });
        return $.evolve({ error: null }).run(
          RevertActivity.make({ app: route.params.app, id: event.id }).pipe(
            Command.match({
              onSuccess: () =>
                ActivityMessage.Reverted({
                  title: `Reverted ${event.target ?? activityText(event)}`,
                  by: null,
                }),
              onFailure: (failure) =>
                ActivityMessage.FailedRevert({ reason: failureMessage(failure), asked: true }),
            }),
          ),
        );
      }
      case 'Reverted': {
        const done = $.evolve({ asking: false });
        const { by, title } = message;
        return by === null
          ? done.send(ToastProvider, {
              _tag: 'RequestedAdd',
              toast: { id: 'reverted', title, type: 'success' },
            })
          : done.send(
              WorkKey,
              WorkMessage.Offered({
                id: `activity:${by}`,
                title,
                done: 'Undone',
                undo: Undo.Reverts({ app: route.params.app, activity: by, stored: false }),
              }),
            );
      }
      case 'FailedRevert':
        return message.asked
          ? $.evolve({ error: message.reason })
          : $.send(ToastProvider, {
              _tag: 'RequestedAdd',
              toast: {
                id: 'reverted',
                title: 'Couldn’t revert it',
                description: message.reason,
                type: 'error',
              },
            });
      default:
        return absurd<never>(message);
    }
  },
  head: ({ props }) => [Head.title(pageTitle('Activity', props.route))],
  view: (h, model) => {
    const { route } = h.props;
    const { app } = route.params;
    const { group, by, q, item, all = false } = route.search;
    const stage = stageOf(route);
    const result = h.queries.activity;
    // None, held from the filters before, says nothing of these.
    const events =
      AsyncResult.isSuccess(result) && !(result.waiting && result.value.items.length === 0)
        ? result.value.items
        : undefined;
    const more: Query.More<ApiFailure> = AsyncResult.isSuccess(result) ? result.value.more : { _tag: 'End' };
    const failure = failureOf(result);
    const filtered = group !== undefined || by !== undefined || q !== undefined;
    const utc = h.reads.prefs?.utc === true;
    // What each choice would list, given the other two: known while every change is on one page.
    const every =
      AsyncResult.isSuccess(h.queries.every) && h.queries.every.value.more._tag === 'End'
        ? h.queries.every.value.items
        : undefined;
    const countOf = (pick: Partial<Shown>): string | undefined => {
      const shown: Shown = { stage: all ? undefined : stage, group, by, ...pick };
      return every && fmtNum(every.filter((event) => isShown(event, shown, q)).length);
    };
    const summary = AsyncResult.isSuccess(h.queries.summary) ? h.queries.summary.value : undefined;
    const stages = [
      ...new Set([
        ...stagesInOrder(summary?.stages ?? []).map((record) => record.stage),
        // One deleted since has a history still.
        ...(every ?? events ?? []).flatMap((event) => event.stage ?? []),
        stage,
      ]),
    ];
    // Those who changed anything; the one picked stays among them while the list is empty.
    const actors = [
      ...new Set([
        ...(by === undefined ? [] : [by]),
        ...[...(every ?? []), ...(events ?? [])].map((event) => event.actor),
      ]),
    ].toSorted((a, b) => Number(isMember(b)) - Number(isMember(a)) || a.localeCompare(b));
    const { reverting } = model;
    const none = (no: 'No' | 'No recent') => noneOf(no, { stage: all ? undefined : stage, group, by }, q);
    // Drawn while nothing is listed too: a page ends after so many changes, whether or not it found one.
    const further = ShowMore(h, {
      list: h.id('list'),
      count: events?.length ?? 0,
      more,
      noun: 'more changes',
      text: events?.length === 0 ? 'Look further back' : 'Show older',
      onMore: ActivityMessage.ClickedMore(),
    }).key('more');
    return Page(h, {
      title: 'Activity',
      children: [
        IndexTools(h, {
          children: [
            MenuButton(h, {
              key: 'stage',
              props: {
                look: 'button',
                size: 's',
                label: `Stage: ${all ? 'all' : stage}`,
                text: all ? 'All stages' : stage,
                stage: !all,
                ...(all ? { icon: 'layers' } : {}),
                entries: [
                  {
                    value: ALL,
                    label: 'All stages',
                    icon: 'layers',
                    selected: all,
                    ...detail(countOf({ stage: undefined })),
                  },
                  ...stages.map((each) => ({
                    value: each,
                    label: each,
                    stage: true,
                    selected: !all && each === stage,
                    ...detail(countOf({ stage: each })),
                  })),
                ],
              },
              onEmit: { Picked: ({ value }) => ActivityMessage.PickedStage({ value }) },
            }),
            MenuButton(h, {
              key: 'group',
              props: {
                look: 'button',
                size: 's',
                icon: group === undefined ? 'list' : ACTIVITY_LABEL[group].icon,
                label: `Changes: ${group === undefined ? 'all' : ACTIVITY_LABEL[group].label}`,
                text: group === undefined ? 'All changes' : ACTIVITY_LABEL[group].label,
                entries: [
                  {
                    value: 'all',
                    label: 'All changes',
                    icon: 'list',
                    selected: group === undefined,
                    ...detail(countOf({ group: undefined })),
                  },
                  ...GROUPS.map((each) => ({
                    value: each,
                    label: ACTIVITY_LABEL[each].label,
                    icon: ACTIVITY_LABEL[each].icon,
                    selected: each === group,
                    ...detail(countOf({ group: each })),
                  })),
                ],
              },
              onEmit: { Picked: ({ value }) => ActivityMessage.PickedGroup({ value }) },
            }),
            MenuButton(h, {
              key: 'by',
              props: {
                look: 'button',
                size: 's',
                icon: 'user',
                label: `By: ${by === undefined ? 'anyone' : whoOf(by)}`,
                text: by === undefined ? 'Anyone' : whoOf(by),
                entries: [
                  {
                    value: '',
                    label: 'Anyone',
                    icon: 'users',
                    selected: by === undefined,
                    ...detail(countOf({ by: undefined })),
                  },
                  ...actors.map((actor): MenuEntry => ({
                    value: actor,
                    label: whoOf(actor),
                    ...(isMember(actor)
                      ? { member: actor }
                      : { icon: actor === 'platform' ? 'mark' : 'git-branch' }),
                    selected: actor === by,
                    ...detail(countOf({ by: actor })),
                  })),
                ],
              },
              onEmit: { Picked: ({ value }) => ActivityMessage.PickedActor({ value }) },
            }),
            q === undefined
              ? null
              : FilterChip(h, { field: 'Target', value: q, onRemove: ActivityMessage.RemovedTarget() }),
            filtered && events?.length !== 0 ? ClearFilters(h, ActivityMessage.ClearedFilters()) : null,
          ],
          end:
            events === undefined || events.length === 0
              ? events === undefined && failure === undefined
                ? CountLoading(h)
                : undefined
              : h.span
                  .class('t-secondary tabular')
                  .children(
                    `${fmtNum(events.length)}${more._tag === 'End' ? '' : '+'} ${events.length === 1 ? 'change' : 'changes'}`,
                  ),
        }),
        ...(events === undefined
          ? [
              failure === undefined
                ? loading(h, heldList(route, stage))
                : ErrorState(h, {
                    key: 'failed',
                    props: { title: 'Couldn’t load the activity', failure, inline: true },
                  }),
            ]
          : events.length === 0
            ? [
                filtered
                  ? NoMatches(h, {
                      title: none(more._tag === 'End' ? 'No' : 'No recent'),
                      onClear: ActivityMessage.ClearedFilters(),
                    })
                  : EmptyState(h, {
                      icon: 'clock-arrow-up',
                      title: more._tag === 'End' ? `${none('No')} yet` : none('No recent'),
                      children: ['Deploys, and changes made from the console or the CLI, are listed here.'],
                    }),
                further,
              ]
            : [
                h.ul
                  .key('list')
                  .id(h.id('list'))
                  .class('activity')
                  .onMount(HoldsSections({ key: heldList(route, stage) }))
                  .attrs({
                    'aria-label': 'Changes',
                    'data-dimmed': AsyncResult.isSuccess(result) && result.waiting ? '' : undefined,
                  })
                  .children(
                    days(h, events, utc, (event) =>
                      row(h, { event, open: event.id === item, staged: all, utc }),
                    ),
                  ),
                further,
              ]),
        reverting === null
          ? null
          : ReviewDialog(h, {
              key: 'revert',
              open: model.asking,
              title: `Revert ${reverting.target ?? 'this change'}`,
              where:
                reverting.stage === undefined ? { app } : { app, stage: reverting.stage as typeof stage },
              body: [RevertDiff(h, reverting)],
              confirmLabel: `Revert ${targetName(reverting) ?? 'it'}`,
              running: h.isRunning(RevertActivity),
              error: model.error,
              returnTo: h.id('revert', reverting.id),
              onConfirm: ActivityMessage.ConfirmedRevert(),
              onClose: ActivityMessage.ClosedRevert(),
            }),
      ],
    });
  },
});

/** What the menus narrow the list to; undefined is any. */
interface Shown {
  readonly stage: string | undefined;
  readonly group: ActivityGroup | undefined;
  readonly by: string | undefined;
}

/** Whether a change is one the server would list for `shown`: a change to the app itself is on no stage. */
const isShown = (event: ActivityEvent, { stage, group, by }: Shown, target: string | undefined) =>
  (stage === undefined || event.stage === stage) &&
  (group === undefined || groupOf(event.kind) === group) &&
  (by === undefined || event.actor === by) &&
  (target === undefined ||
    event.target === target ||
    (target.endsWith('/') && event.target?.startsWith(target) === true));

const detail = (count: string | undefined) => (count === undefined ? {} : { detail: count });

const isMember = (actor: string) => actor !== 'platform' && !actor.startsWith('ci:');

/** "No secret changes by CI on prod". */
const noneOf = (no: 'No' | 'No recent', { stage, group, by }: Shown, target: string | undefined): string =>
  [
    no,
    group === undefined ? 'changes' : CHANGES[group],
    target === undefined ? undefined : `to ${target}`,
    by === undefined ? undefined : `by ${whoOf(by)}`,
    stage === undefined ? undefined : `on ${stage}`,
  ]
    .filter((part) => part !== undefined)
    .join(' ');

const CHANGES: Readonly<Record<ActivityGroup, string>> = {
  deploys: 'deploys',
  flags: 'flag changes',
  data: 'data changes',
  files: 'file changes',
  jobs: 'job changes',
  alerts: 'alert or issue changes',
  secrets: 'secret changes',
  access: 'access changes',
  settings: 'settings changes',
};

/** The changes under a head for each day: "Today", "Yesterday", then "Tue, Dec 1". */
const days = <A>(
  h: Html.H<Msg>,
  events: ReadonlyArray<ActivityEvent>,
  utc: boolean,
  draw: (event: ActivityEvent) => A,
) => {
  const day = dayHeadFormat(utc);
  let last: string | undefined;
  return events.flatMap((event) => {
    const name = day(event.ts);
    const head =
      name === last
        ? []
        : [
            h.li
              .key(`day:${name}`)
              .class('activity-day')
              .attrs({ 'data-group': '', 'data-held': 'day' })
              .children(h.h2(name)),
          ];
    last = name;
    return [...head, draw(event)];
  });
};

const row = (
  h: Html.H<Msg> & { readonly props: { readonly route: typeof ActivityRoute.Type } },
  options: {
    readonly event: ActivityEvent;
    readonly open: boolean;
    /** It says which stage it was on: the list has more than one. */
    readonly staged: boolean;
    readonly utc: boolean;
  },
) => {
  const { event, open, staged, utc } = options;
  const { route } = h.props;
  const link = activityLink(route.params.app, hereOf(route), event);
  const whole = momentFormat(utc)(event.ts);
  const revertable = event.revert === 'available' && activityLines(event, true).length > 0;
  return h.li
    .key(event.id)
    .class('activity-row')
    .attrs({ 'data-item': event.id, 'data-held': 'change', 'data-open': open ? '' : undefined })
    .children(
      h.button
        .class('activity-main')
        .attrs({ type: 'button', 'aria-expanded': open ? 'true' : 'false' })
        .on('click', ActivityMessage.ToggledItem({ id: event.id }))
        .children(
          h.time
            .class('activity-time tabular')
            .attrs({ datetime: event.ts, title: whole })
            .children(timeFormat(utc, { hour: '2-digit', minute: '2-digit' })(event.ts)),
          staged
            ? h.span
                .class('activity-stage')
                .children(event.stage === undefined ? 'App' : StageName(h, event.stage))
            : null,
          Icon(h, activityIcon(event), 's'),
          ActivityLine(h, event),
          event.revert === 'reverted' ? Badge(h, 'Reverted') : null,
          Icon(h, 'chevron-down', 's'),
        ),
      open
        ? h.div
            .class('activity-open')
            .onMount(InView({}))
            .children(
              ActivityOpened(h, event, utc),
              h.div.class('activity-acts').children(
                h.span.class('activity-when tabular').children(whole),
                link === undefined ? null : QuietLink(h, link.href, link.label),
                revertable
                  ? Button(h, { size: 'xs', variant: 'link', icon: 'undo-2' })
                      .attr('id', h.id('revert', event.id))
                      .on('click', ActivityMessage.ClickedRevert({ id: event.id }))
                      .children('Revert')
                  : null,
              ),
            )
        : null,
    );
};

/** Lines as long as most are. */
const READING = [
  'demo set new-ranking to 50% on prod was 25%',
  'CI deployed tasgq7dp to prod 4f2c1a9 Rank exact title matches first',
  'jo-marsh edited sources/src_31 status: ok → paused',
];

const loading = (h: Html.H<Msg>, held: string) =>
  h.ul
    .key('loading')
    .class('activity')
    .attrs({ 'aria-busy': 'true', 'aria-label': 'Changes' })
    .children(
      (heldSections(held) ?? FIRST_READ).map(({ title, height }, i) => {
        const room = { height: height === undefined ? undefined : `${height}px` };
        return title === 'day'
          ? h.li
              .key(String(i))
              .class('activity-day')
              .attr('data-group', '')
              .style(room)
              .children(Skeleton(h, 'h-3 w-12'))
          : h.li
              .key(String(i))
              .class('activity-row')
              .style(room)
              .children(
                h.div
                  .class('activity-main')
                  .children(
                    h.span.class('activity-time').children(SkeletonText(h, '00:00')),
                    Skeleton(h, 'icon size-3.5'),
                    h.span.class('activity-text').children(SkeletonText(h, READING[i % READING.length]!)),
                  ),
              );
      }),
    );
/** A day of changes, where this browser never listed them. */
const FIRST_READ: ReadonlyArray<{ readonly title: string; readonly height?: undefined }> = [
  { title: 'day' },
  ...Array.from({ length: 8 }, () => ({ title: 'change' })),
];
