/**
 * An app's deployments by stage: prod first, then its previews, each stage
 * with its status, domain, compute and age over what was deployed to it,
 * newest first (state and id, message and commit, branch, when and by whom).
 * A search, a stage and a status narrow the list. A row opens the deployment
 * in the inspector (`deployment` in the URL, so a link, Back or a reload
 * keeps it open); its menu inspects it, reads its logs, visits it, or rolls
 * the stage back to it. A stage's own menu opens it, reads its logs, visits
 * it, or destroys it when it's a preview. The list follows a running
 * deployment closely (`ListDeployments`).
 */
import type { AppSummary, DeploymentRecord, StageRecord } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { absurd, Effect, Option, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, Subscription, UiSchema } from 'effect/ui';
import { Html, HtmlCommand, HtmlSubscription } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { failureMessage, failureOf } from '#domain/errors';
import { fmtDateTime, relTime, shortId } from '#domain/format';
import { isProtected, statusTone } from '#domain/status';
import { DestroyStage } from '../../../features/deployments/commands.ts';
import { DeploymentDetail } from '../../../features/deployments/DeploymentDetail.ts';
import { Listed, listedMemory, RememberListed } from '../../../features/deployments/listed.ts';
import {
  ActorMark,
  actorLabel,
  COMPUTE_LABEL,
  DeploymentState,
  deploymentName,
  inProgress,
  RefMark,
  STAGE_LABEL,
  tookOf,
} from '../../../features/deployments/parts.ts';
import { RollbackDialog } from '../../../features/deployments/RollbackDialog.ts';
import { deploymentHref, type Here, hereOf, logsHref, pageHref, pageTitle } from '../../../links.ts';
import { GetAppSummary, ListApps } from '../../../queries/apps.ts';
import { ListDeployments } from '../../../queries/deployments.ts';
import { AppRoute } from '../../../routes.ts';
import { ConfirmDialog } from '../../../ui/Confirm.ts';
import { ErrorState } from '../../../ui/ErrorState.ts';
import { Icon } from '../../../ui/Icon.ts';
import { MenuButton, type MenuEntry } from '../../../ui/MenuButton.ts';
import { Page } from '../../../ui/Page.ts';
import { Badge, EmptyState, Ghost, PageHeader, Panel, Skeleton, SkeletonText } from '../../../ui/parts.ts';
import { ListRow, RowControls } from '../../../ui/rows.ts';
import { SplitPanel } from '../../../ui/SplitPanel.ts';
import { Term } from '../../../ui/Term.ts';

const DeploymentsRoute = AppRoute.subset(['Deployments']);

/** A record's stage as the API's name for it (always one: the API wrote it). */
const stageNameOf = (stage: string) => Option.getOrUndefined(Schema.decodeOption(StageName)(stage));

/** Prod first, then the others, newest first; destroyed previews last. */
const ordered = (stages: ReadonlyArray<StageRecord>) =>
  stages.toSorted(
    (a, b) =>
      Number(a.stage !== 'prod') - Number(b.stage !== 'prod') ||
      Number(a.status === 'destroyed') - Number(b.status === 'destroyed') ||
      b.createdAt.localeCompare(a.createdAt),
  );

/** The status filter's choices: what a deployment's state reads as. */
const STATUS_FILTERS = [
  { value: 'ready', label: 'Ready', matches: (d: DeploymentRecord) => d.status === 'succeeded' },
  { value: 'error', label: 'Error', matches: (d: DeploymentRecord) => d.status === 'failed' },
  { value: 'building', label: 'Building', matches: (d: DeploymentRecord) => inProgress.has(d.status) },
  {
    value: 'rolled_back',
    label: 'Rolled back',
    matches: (d: DeploymentRecord) => d.status === 'rolled_back',
  },
] as const;

/** Whether a deployment is what the search names: its id, commit, branch or message. */
const found = (d: DeploymentRecord, needle: string) =>
  needle === '' ||
  [d.id, d.commit ?? '', d.ref ?? '', d.message ?? ''].some((v) => v.toLowerCase().includes(needle));

/**
 * A stage's places when every stage is listed: a busier one shows its newest `SHOWN - 1` and, in the
 * last place, how many more it has. Any stage with that many is then one height, read or not, and a
 * busy prod never pushes its previews out of sight.
 */
const SHOWN = 5;

/** How many places a stage of `rows` deployments takes (`capped`: every stage is listed, unfiltered). */
const placesOf = (rows: number, capped: boolean) => (capped ? Math.min(rows, SHOWN) : rows);

/**
 * A first visit's guess at a stage's rows, from its summary: prod with a deployment before the live
 * one is busy (as many as its places); a preview with one, a couple; else the one.
 */
const guessedRows = (s: StageRecord) => (s.previousDeployment === undefined ? 1 : s.preview ? 2 : SHOWN);

/**
 * The stages' counts from the deployments alone, when they're read before the stages: prod first,
 * then the others, the newest first (as `ordered` puts them, a stage's first deployment standing for
 * when it was made).
 */
const listedFrom = (deployments: ReadonlyArray<DeploymentRecord>): Listed => {
  const first = new Map<string, { rows: number; since: string }>();
  for (const d of deployments) {
    const was = first.get(d.stage);
    first.set(d.stage, {
      rows: (was?.rows ?? 0) + 1,
      since: was === undefined || d.createdAt < was.since ? d.createdAt : was.since,
    });
  }
  return [...first]
    .toSorted(
      ([a, x], [b, y]) => Number(a !== 'prod') - Number(b !== 'prod') || y.since.localeCompare(x.since),
    )
    .map(([stage, { rows }]) => ({ stage, rows }));
};

/** A deployment's way in from the keyboard: the first of a stage's shown in full takes focus. */
const OpenLink = Html.ref('DeploymentOpen', 'a');
/** A stage's "Show N more" (or "Show fewer"), by stage: kept in view as its list folds back. */
const MoreButton = Html.ref('DeploymentsMore', 'button');

const DeploymentsMessage = UiSchema.TaggedEnum({
  ReadRemembered: { app: Schema.String, listed: Schema.NullOr(Listed) },
  /** The stages or their deployments answered: what the list shows is remembered. */
  Answered: {},
  EditedSearch: { value: Schema.String },
  PickedStage: { value: Schema.String },
  PickedStatus: { value: Schema.String },
  ClickedDeployment: { id: Schema.String },
  ClosedPanel: {},
  PickedAction: { id: Schema.String, value: Schema.String },
  PickedStageAction: { stage: Schema.String, value: Schema.String },
  /** "Show N more": the stage's deployments in full, focus on the first that was hidden. */
  ClickedMore: { stage: Schema.String, first: Schema.String },
  /** "Show fewer": the stage's newest again, focus kept on the button, which becomes "Show N more". */
  ClickedFewer: { stage: Schema.String },
  ClosedRollback: {},
  ClickedConfirmDestroy: {},
  RequestedCloseDestroy: {},
  SucceededDestroy: { stage: Schema.String, gone: Schema.Boolean },
  FailedDestroy: { reason: Schema.String },
});

type Msg = typeof DeploymentsMessage.Type;

/** The filters' value for "all of them": stage names and statuses are never empty. */
const ANY = '';

const rememberedOf = (app: string) => {
  const listed = listedMemory.read(app);
  return listed === null ? null : { app, listed };
};

export const DeploymentsPage = Html.component({
  name: 'DeploymentsPage',
  props: Schema.Struct({ route: DeploymentsRoute }),
  model: Schema.Struct({
    search: Schema.String,
    /** The one stage listed, or every stage (`ANY`). */
    stage: Schema.String,
    status: Schema.String,
    /**
     * The deployment a rollback is being asked about. Questions are kept while they close (`open`
     * false), so they fade out with the words they had.
     */
    rollback: Schema.NullOr(Schema.Struct({ id: Schema.String, open: Schema.Boolean })),
    /** The preview a destroy is being asked about, at its host, and why the last try failed. */
    destroy: Schema.NullOr(
      Schema.Struct({ stage: Schema.String, host: Schema.String, open: Schema.Boolean }),
    ),
    destroyError: Schema.NullOr(Schema.String),
    /** The open inspector's entry was pushed here: closing it goes back to the one before. */
    pushed: Schema.Boolean,
    /** What the list showed of the app last time (`app` is whose). */
    remembered: Schema.NullOr(Schema.Struct({ app: Schema.String, listed: Listed })),
    /** The stages shown in full ("Show N more"), while every stage is listed. */
    expanded: Schema.Array(Schema.String),
    /**
     * The deployment a folded stage keeps in its last place, open or not: the one opened when the
     * stage was folded over it (a link to it, or "Show fewer"). Closing it, or opening one of the
     * newest, leaves it where it is rather than swapping rows under the pointer.
     */
    pinned: Schema.NullOr(Schema.String),
  }),
  message: DeploymentsMessage,
  queries: {
    summary: {
      query: GetAppSummary,
      args: ({ props }) => ({ app: props.route.params.app }),
      onChange: () => DeploymentsMessage.Answered(),
    },
    list: {
      query: ListDeployments,
      args: ({ props }) => ({ app: props.route.params.app }),
      onChange: () => DeploymentsMessage.Answered(),
    },
    // The apps list (the navigation's read) carries each app's stages: the page draws them from it
    // until its own summary answers.
    apps: { query: ListApps, args: () => ({}) },
  },
  restore: (model) => ({ ...model, rollback: null, destroy: null, destroyError: null }),
}).make({
  init: ({ props }) => ({
    search: '',
    stage: ANY,
    status: ANY,
    rollback: null,
    destroy: null,
    destroyError: null,
    pushed: false,
    remembered: rememberedOf(props.route.params.app),
    expanded: [],
    pinned: props.route.search.deployment ?? null,
  }),
  subscriptions: ({ props }) => [
    Subscription.make('remembered', props.route.params.app, (app) =>
      Stream.fromEffect(
        Effect.sync(() => DeploymentsMessage.ReadRemembered({ app, listed: listedMemory.read(app) })),
      ),
    ),
    ...(props.route.search.deployment === undefined
      ? []
      : [HtmlSubscription.shortcuts([{ key: 'Escape', message: DeploymentsMessage.ClosedPanel() }])]),
  ],
  update: ($, message) => {
    const app = $.props.route.params.app;
    switch (message._tag) {
      case 'ReadRemembered':
        return message.listed === null || $.model.remembered?.app === message.app
          ? $.model
          : $.evolve({ remembered: { app: message.app, listed: message.listed } });
      case 'Answered': {
        const summary = $.queries.summary;
        const list = $.queries.list;
        if (!AsyncResult.isSuccess(summary) || !AsyncResult.isSuccess(list)) return $.model;
        const listed = ordered(summary.value.stages).map((s) => ({
          stage: s.stage,
          rows: list.value.filter((d) => d.stage === s.stage).length,
        }));
        return $.model.remembered?.app === app &&
          JSON.stringify($.model.remembered.listed) === JSON.stringify(listed)
          ? $.model
          : $.evolve({ remembered: { app, listed } }).run(
              RememberListed.make({ app, listed }).pipe(Command.asNoop),
            );
      }
      case 'EditedSearch':
        return $.evolve({ search: message.value });
      case 'PickedStage':
        return $.evolve({ stage: message.value });
      case 'PickedStatus':
        return $.evolve({ status: message.value });
      // Opening the inspector is a step Back undoes (Back closes it, not the page); moving to
      // another deployment in it replaces that entry rather than adding more. Closing one this
      // page opened goes back to the entry before it, so Back never lands on the page as it is;
      // one the page was opened with (a link to it) closes in place.
      case 'ClickedDeployment': {
        const opening = $.props.route.search.deployment === undefined;
        return $.evolve({ pushed: opening || $.model.pushed }).run(
          Router.patchSearch(
            DeploymentsRoute,
            $.props.route,
            { deployment: message.id },
            { history: opening ? 'push' : 'replace' },
          ).pipe(Command.asNoop),
        );
      }
      case 'ClosedPanel': {
        const open = $.props.route.search.deployment;
        // Focus back to the closed one's row (it stays, pinned or not): from the panel's Close or an
        // Escape inside it, focus would fall to the body with the panel, and Tab would start over.
        const back =
          open === undefined ? [] : [HtmlCommand.Focus.make({ ref: OpenLink.at(open) }).pipe(Command.asNoop)];
        return $.model.pushed
          ? $.evolve({ pushed: false }).run(Router.Back.make({}).pipe(Command.asNoop), ...back)
          : $.run(
              Router.patchSearch(
                DeploymentsRoute,
                $.props.route,
                { deployment: undefined },
                { history: 'replace' },
              ).pipe(Command.asNoop),
              ...back,
            );
      }
      case 'PickedAction':
        // The other entries are links.
        return message.value === 'rollback'
          ? $.evolve({ rollback: { id: message.id, open: true } })
          : $.model;
      case 'PickedStageAction': {
        // The other entries are links.
        const summary = $.queries.summary;
        const record = AsyncResult.isSuccess(summary)
          ? summary.value.stages.find((s) => s.stage === message.stage)
          : undefined;
        return message.value === 'destroy' && record !== undefined
          ? $.evolve({ destroy: { stage: record.stage, host: record.host, open: true }, destroyError: null })
          : $.model;
      }
      case 'ClickedMore':
        return $.evolve({ expanded: (e) => [...e, message.stage], pinned: null }).run(
          HtmlCommand.Focus.make({ ref: OpenLink.at(message.first) }).pipe(Command.asNoop),
        );
      case 'ClickedFewer':
        return $.evolve({
          expanded: (e) => e.filter((x) => x !== message.stage),
          pinned: $.props.route.search.deployment ?? null,
        }).run(
          HtmlCommand.ScrollIntoView.make({
            ref: MoreButton.at(message.stage),
            options: { block: 'nearest' },
          }).pipe(Command.asNoop),
        );
      case 'ClosedRollback':
        return $.evolve({ rollback: (r) => (r === null ? null : { ...r, open: false }) });
      case 'RequestedCloseDestroy':
        return $.evolve({ destroy: (d) => (d === null ? null : { ...d, open: false }), destroyError: null });
      case 'ClickedConfirmDestroy': {
        const asked = $.model.destroy;
        const stage = asked === null || !asked.open ? undefined : stageNameOf(asked.stage);
        return stage === undefined
          ? $.model
          : $.evolve({ destroyError: null }).run(
              DestroyStage.make({ app, stage }).pipe(
                Command.match({
                  onSuccess: (r) =>
                    DeploymentsMessage.SucceededDestroy({ stage, gone: r.status === 'destroyed' }),
                  onFailure: (failure) =>
                    DeploymentsMessage.FailedDestroy({ reason: failureMessage(failure) }),
                }),
              ),
            );
      }
      case 'SucceededDestroy':
        return $.evolve({ destroy: (d) => (d === null ? null : { ...d, open: false }) }).send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: {
            id: `destroy:${app}:${message.stage}`,
            title: message.gone ? `${message.stage} was already gone` : `Destroying ${message.stage}`,
            type: 'success',
          },
        });
      case 'FailedDestroy':
        return $.evolve({ destroyError: message.reason });
      default:
        return absurd<never>(message);
    }
  },
  head: ({ props }) => [Head.title(pageTitle('Deployments', props.route))],
  view: (h, model) => {
    const { route } = h.props;
    const app = route.params.app;
    const here = hereOf(route);
    const summary = AsyncResult.isSuccess(h.queries.summary)
      ? h.queries.summary.value
      : AsyncResult.isSuccess(h.queries.apps)
        ? h.queries.apps.value.find((a) => a.app.name === app)
        : undefined;
    const list = h.queries.list;
    const deployments = AsyncResult.isSuccess(list) ? list.value : [];
    const openId = route.search.deployment ?? null;
    const open = openId === null ? undefined : deployments.find((d) => d.id === openId);
    const asking = deployments.find((d) => d.id === model.rollback?.id);
    const askingStage = asking === undefined ? undefined : stageNameOf(asking.stage);
    const destroying = model.destroy;
    const stages = summary === undefined ? [] : ordered(summary.stages);
    const needle = model.search.trim().toLowerCase();
    const status = STATUS_FILTERS.find((f) => f.value === model.status);
    const matching = deployments.filter(
      (d) =>
        (model.stage === ANY || d.stage === model.stage) &&
        (status === undefined || status.matches(d)) &&
        found(d, needle),
    );
    const filtering = needle !== '' || status !== undefined;
    const shownStages = stages.filter((s) => model.stage === ANY || s.stage === model.stage);
    const loading = AsyncResult.isInitial(list) || summary === undefined;
    const remembered = model.remembered?.app === app ? model.remembered.listed : null;
    // Every stage listed, unfiltered: each takes `SHOWN` places at most (filters start clear, so a
    // load always draws them so).
    const capped = model.stage === ANY && !filtering;
    return Page(h, {
      children: [
        PageHeader(h, {
          title: 'Deployments',
          description:
            'Every deployment of each stage, newest first. Roll back to an earlier one from its menu.',
        }),
        h.div.class('deploy-toolbar').children(
          h.div.class('ctl-wrap w-72 max-sm:w-full').children(
            Icon(h, 'search', 's'),
            h.input
              .class('ctl')
              .attrs({
                type: 'search',
                'aria-label': 'Filter deployments',
                placeholder: 'Branch, commit or message',
                autocomplete: 'off',
              })
              .value(model.search)
              .on('input', ({ value }) => DeploymentsMessage.EditedSearch({ value })),
          ),
          MenuButton(h, {
            key: 'stage',
            props: {
              entries: [
                { value: ANY, label: 'All stages', selected: model.stage === ANY },
                ...stages.map((s) => ({
                  value: s.stage,
                  label: s.stage,
                  detail: s.preview ? 'Preview' : 'Production',
                  selected: s.stage === model.stage,
                })),
              ],
              text: model.stage === ANY ? 'All stages' : model.stage,
              label: 'Stage filter',
              look: 'picker',
            },
            onEmit: { Picked: ({ value }) => DeploymentsMessage.PickedStage({ value }) },
          }),
          MenuButton(h, {
            key: 'status',
            props: {
              entries: [
                { value: ANY, label: 'Any status', selected: status === undefined },
                ...STATUS_FILTERS.map((f) => ({ value: f.value, label: f.label, selected: f === status })),
              ],
              text: status?.label ?? 'Any status',
              label: 'Status filter',
              look: 'picker',
            },
            onEmit: { Picked: ({ value }) => DeploymentsMessage.PickedStatus({ value }) },
          }),
          // A count only of a list that was read: a failed one has none to count.
          loading || !AsyncResult.isSuccess(list)
            ? null
            : h.span
                .class('deploy-count')
                .attr('aria-live', 'polite')
                .children(matching.length === 1 ? '1 deployment' : `${matching.length} deployments`),
        ),
        loading
          ? // Each stage's card as the summary (or the apps list) has it, its rows as many as last
            // time, else guessed from it; before either, the cards as last time or as the
            // deployments count them; on a first visit, prod's card, busy.
            summary !== undefined && AsyncResult.isInitial(list)
            ? h.ul
                .class('stage-groups')
                .attr('aria-busy', 'true')
                .children(
                  shownStages.map((s) =>
                    stageGroup(h, {
                      app,
                      here,
                      summary,
                      stage: s,
                      deployments: placesOf(
                        remembered?.find((r) => r.stage === s.stage)?.rows ?? guessedRows(s),
                        capped,
                      ),
                      filtering,
                      capped,
                      expanded: false,
                      dimmed: false,
                      open: openId,
                      pinned: model.pinned,
                    }),
                  ),
                )
            : groupsLoading(
                h,
                // The deployments, when they're read before the stages, count each stage's rows.
                (AsyncResult.isSuccess(list) ? listedFrom(list.value) : remembered)?.filter(
                  (r) => model.stage === ANY || r.stage === model.stage,
                ) ?? null,
                capped,
              )
          : !AsyncResult.isSuccess(list)
            ? Panel(h, {
                label: 'Deployments',
                children: [
                  ErrorState(h, {
                    key: 'error',
                    props: {
                      title: "Couldn't load the deployments",
                      waiting: list.waiting,
                      ...(failureOf(list) === undefined ? {} : { failure: failureOf(list)! }),
                    },
                  }),
                ],
              })
            : stages.length === 0
              ? Panel(h, {
                  label: 'Stages',
                  children: [
                    EmptyState(h, {
                      icon: 'layers',
                      title: 'No deployments yet',
                      children: [
                        'Push to main, open a pull request, or run ',
                        h.code.class('mono').children('plat deploy'),
                        '.',
                      ],
                    }),
                  ],
                })
              : h.ul
                  .class('stage-groups')
                  .attr('aria-label', 'Stages')
                  .children(
                    shownStages.map((s) =>
                      stageGroup(h, {
                        app,
                        here,
                        summary,
                        stage: s,
                        deployments: matching.filter((d) => d.stage === s.stage),
                        filtering,
                        capped,
                        expanded: model.expanded.includes(s.stage),
                        dimmed: list.waiting,
                        open: openId,
                        pinned: model.pinned,
                      }),
                    ),
                  ),
        asking === undefined || askingStage === undefined
          ? null
          : RollbackDialog(h, {
              key: `rollback:${asking.id}`,
              props: {
                app,
                stage: askingStage,
                deployment: asking,
                open: model.rollback?.open === true,
                returnTo: h.id('deploy-menu', asking.id),
              },
              onEmit: { Closed: () => DeploymentsMessage.ClosedRollback() },
            }),
        destroying === null
          ? null
          : ConfirmDialog(h, {
              key: `destroy:${destroying.stage}`,
              open: destroying.open,
              title: `Destroy ${destroying.stage}?`,
              description: `Removes the preview at ${destroying.host} and everything it created: its data, files and secrets. Its deployments stay listed.`,
              confirmLabel: `Destroy ${destroying.stage}`,
              danger: true,
              running: h.isRunning(DestroyStage),
              error: model.destroyError,
              returnTo: h.id('stage-menu', destroying.stage),
              onConfirm: DeploymentsMessage.ClickedConfirmDestroy(),
              onClose: DeploymentsMessage.RequestedCloseDestroy(),
            }),
      ],
      split:
        openId === null
          ? undefined
          : [
              SplitPanel(h, {
                key: 'deployment',
                props: { title: shortId(openId), label: 'Deployment' },
                onEmit: { RequestedClose: () => DeploymentsMessage.ClosedPanel() },
                slots: {
                  actions: h.span.class('flex items-center gap-1').children(
                    open !== undefined &&
                      summary?.stages.find((s) => s.stage === open.stage)?.currentDeployment === open.id
                      ? Badge(h, 'Current')
                      : null,
                    h.a
                      .class('btn')
                      .attrs({
                        href: deploymentHref(app, here, openId),
                        'data-variant': 'icon',
                        'aria-label': 'Open page',
                        title: 'Open page',
                      })
                      .children(Icon(h, 'expand')),
                  ),
                  body: DeploymentDetail(h, {
                    key: openId,
                    props: { app, id: openId, here, layout: 'panel' },
                  }),
                },
              }),
            ],
    });
  },
});

/** A deployment's row while it's read: each of its parts' room, as tall as the row it holds. */
const rowLoading = <M>(h: Html.H<M>, i: number) =>
  h.li
    .key(`loading:${i}`)
    .class('deploy-row')
    .attr('aria-hidden', 'true')
    .children(
      h.div.class('deploy-row-state').children(Skeleton(h, 'h-4 w-16')),
      h.div.class('deploy-row-id').children(Skeleton(h, 'h-4 w-20')),
      h.div
        .class('deploy-row-what')
        .children(
          h.span.class('deploy-row-message').children(SkeletonText(h, 'Xxxx xxxxx xxxxx xxxxx xxxx')),
          h.span.class('t-small').children(SkeletonText(h, 'xxxxxxx · 1m 20s')),
        ),
      h.div.class('deploy-row-ref').children(Skeleton(h, 'h-3.5 w-16')),
      h.div.class('deploy-row-when').children(Skeleton(h, 'h-3.5 w-14'), Skeleton(h, 'size-6 rounded-full')),
      // The menu button's box: a phone's stacked row is as tall as its id line with it.
      h.div.class('deploy-row-menu').children(h.span.class('size-7')),
    );

/**
 * A stage's head before its summary is read, in the real head's parts so it wraps where they will
 * (three lines on a phone).
 */
const stageHeadLoading = <M>(h: Html.H<M>, stage: string) =>
  h.div
    .class('stage-head')
    .attr('aria-hidden', 'true')
    .children(
      h.span
        .class('stage-head-name')
        .children(
          h.span.class('dot'),
          h.span.class('mono font-medium').children(SkeletonText(h, stage)),
          Ghost(h, 'rounded-full', [Badge(h, stage === 'prod' ? 'Production' : 'Preview')]),
        ),
      h.span.class('stage-head-host').children(SkeletonText(h, 'xxxxx.example.com')),
      h.span
        .class('stage-head-meta')
        .children(SkeletonText(h, 'Instance mode'), SkeletonText(h, 'updated 3h ago')),
      h.span.class('stage-head-menu').children(h.span.class('size-7')),
    );

/**
 * The stages' places before their summary is read: each card as it was last time (or as the
 * deployments count them), else prod's card, busy.
 */
const groupsLoading = (h: Html.H<Msg>, remembered: Listed | null, capped: boolean) =>
  h.ul
    .class('stage-groups')
    .attr('aria-busy', 'true')
    .children(
      (remembered ?? [{ stage: 'prod', rows: SHOWN }]).map((g) =>
        h.li
          .key(g.stage)
          .class('panel stage-group')
          .children(
            stageHeadLoading(h, g.stage),
            g.rows === 0
              ? h.p.class('stage-empty').children(SkeletonText(h, `No deployments to ${g.stage} yet.`))
              : h.ul
                  .class('deploy-list')
                  .children(Array.from({ length: placesOf(g.rows, capped) }, (_, i) => rowLoading(h, i))),
          ),
      ),
    );

/** A stage over its deployments: its status, name, domain, compute and age, and its menu. */
const stageGroup = (
  h: Html.H<Msg>,
  g: {
    readonly app: AppName;
    readonly here: Here;
    readonly summary: AppSummary;
    readonly stage: StageRecord;
    /** Its deployments; while they're read, how many rows to hold. */
    readonly deployments: ReadonlyArray<DeploymentRecord> | number;
    readonly filtering: boolean;
    /** Every stage is listed, unfiltered: a busy one shows its newest and how many more. */
    readonly capped: boolean;
    /** Shown in full anyway ("Show N more"). */
    readonly expanded: boolean;
    readonly dimmed: boolean;
    readonly open: string | null;
    /** Kept in a folded stage's last place (the page's `pinned`). */
    readonly pinned: string | null;
  },
) => {
  const s = g.stage;
  const name = stageNameOf(s.stage);
  const destroyed = s.status === 'destroyed';
  // Destroying a preview waits in its menu, as rolling back does in a deployment's: a red button
  // at rest in a list's header would read as an alarm.
  const stageEntries: ReadonlyArray<MenuEntry> = [
    ...(name === undefined || destroyed
      ? []
      : [
          {
            value: 'overview',
            label: 'Open overview',
            icon: 'grid-view',
            href: pageHref(g.app, 'Overview', { time: g.here.time, stage: name }),
          },
        ]),
    ...(name === undefined
      ? []
      : [
          {
            value: 'logs',
            label: 'View logs',
            icon: 'script',
            href: logsHref(g.app, { ...g.here, stage: name }, {}),
          },
        ]),
    ...(destroyed ? [] : [{ value: 'visit', label: 'Visit', icon: 'external', href: s.url, external: true }]),
    ...(s.preview && s.status !== 'destroying' && !destroyed
      ? [{ value: 'destroy', label: `Destroy ${s.stage}…`, icon: 'remove', danger: true, separated: true }]
      : []),
  ];
  return h.li
    .key(s.stage)
    .class('panel stage-group')
    .attr('data-destroyed', destroyed ? '' : undefined)
    .children(
      h.div.class('stage-head').children(
        // The name leads the row's words: "pr-41, Preview, …".
        h.span.class('stage-head-name').children(
          h.span.class('dot').attrs({ 'data-tone': statusTone(s.status), 'aria-hidden': 'true' }),
          name === undefined || destroyed
            ? h.span.class('mono font-medium').children(s.stage)
            : h.a
                .class('mono font-medium')
                .attrs({
                  href: pageHref(g.app, 'Overview', { time: g.here.time, stage: name }),
                  title: 'Overview',
                })
                .children(s.stage),
          h.span.class('sr-only').children(`, ${STAGE_LABEL[s.status]}`),
          Badge(h, s.preview ? 'Preview' : 'Production'),
        ),
        h.span.class('stage-head-host').children(
          destroyed
            ? h.span.class('t-secondary truncate').children(s.host)
            : h.a
                .class('link inline-flex min-w-0 items-center gap-1')
                .attrs({ href: s.url, target: '_blank', rel: 'noreferrer', 'data-plain': '' })
                .children(h.span.class('truncate').children(s.host), Icon(h, 'external', 's')),
          // Keyed: unkeyed, it would be patched from the loading header's host skeleton (the
          // last span in both) and slide across from where that sat.
          isProtected(g.summary.app, s.stage)
            ? h.span
                .key('protected')
                .class('inline-flex t-secondary')
                .attr('title', 'Protected')
                .children(Icon(h, 'lock-private', 's'), h.span.class('sr-only').children('Protected'))
            : null,
        ),
        h.span
          .class('stage-head-meta')
          .children(
            s.status === 'active' ? null : h.span.children(STAGE_LABEL[s.status]),
            s.compute === undefined || destroyed
              ? null
              : h.span.children(Term(h, { key: `compute:${s.stage}`, props: { term: s.compute } })),
            h.span.attr('title', fmtDateTime(s.updatedAt)).children(`updated ${relTime(s.updatedAt)}`),
          ),
        stageEntries.length === 0
          ? null
          : h.span.class('stage-head-menu').children(
              MenuButton(h, {
                key: `stage-menu:${s.stage}`,
                props: {
                  entries: stageEntries,
                  look: 'icon',
                  icon: 'ellipsis',
                  label: `Actions for ${s.stage}`,
                  align: 'end',
                  size: 's',
                  id: h.id('stage-menu', s.stage),
                },
                onEmit: {
                  Picked: ({ value }) => DeploymentsMessage.PickedStageAction({ stage: s.stage, value }),
                },
              }),
            ),
      ),
      typeof g.deployments === 'number'
        ? g.deployments === 0
          ? h.p.class('stage-empty').children(SkeletonText(h, `No deployments to ${s.stage} yet.`))
          : h.ul
              .class('deploy-list')
              .attr('aria-hidden', 'true')
              .children(Array.from({ length: g.deployments }, (_, i) => rowLoading(h, i)))
        : g.deployments.length === 0
          ? h.p
              .class('stage-empty')
              .children(g.filtering ? 'No deployment matches.' : `No deployments to ${s.stage} yet.`)
          : h.ul
              .class('deploy-list')
              .attrs({ 'aria-label': `Deployments to ${s.stage}`, 'data-dimmed': g.dimmed ? '' : undefined })
              .children(rowsOf(h, g, s, g.deployments)),
    );
};

/**
 * A stage's rows: every one, or, when it's busier than its places, its newest and "Show N more" in
 * the last place, as tall as the row it stands for. The open deployment is never among those hidden:
 * when it's older than the newest it pins below the button, in the last place, so the stage keeps
 * the height its loading drew (a link to an older deployment doesn't grow the list as it lands).
 * A pinned one stays there once it's closed, until the stage is shown in full.
 * Shown in full, the stage ends with "Show fewer" in that button's place (the same button, so focus
 * stays on it as the list folds back).
 */
const rowsOf = (
  h: Html.H<Msg>,
  g: Parameters<typeof stageGroup>[1],
  s: StageRecord,
  all: ReadonlyArray<DeploymentRecord>,
) => {
  const folded = g.capped && !g.expanded && all.length > SHOWN;
  const hidden = (id: string | null) => {
    const at = all.findIndex((d) => d.id === id);
    return folded && at >= SHOWN - 1 ? all[at] : undefined;
  };
  const pinned = hidden(g.open) ?? hidden(g.pinned);
  const cut = !folded ? all.length : pinned === undefined ? SHOWN - 1 : SHOWN - 2;
  const row = (d: DeploymentRecord) =>
    deploymentRow(h, g.app, g.here, d, d.id === s.currentDeployment, d.id === g.open, s);
  const first = all[cut];
  const fewer = first === undefined && g.capped && g.expanded && all.length > SHOWN;
  const more = (icon: 'angle-down' | 'angle-up', text: string, click: Msg) =>
    h.li
      .key('more')
      .class('deploy-more')
      .children(
        h.button
          .ref(MoreButton.at(s.stage))
          .attrs({ type: 'button' })
          .on('click', click)
          .children(Icon(h, icon, 's'), text, h.span.class('sr-only').children(` deployments to ${s.stage}`)),
      );
  return [
    ...all.slice(0, cut).map(row),
    first !== undefined
      ? more(
          'angle-down',
          `Show ${all.length - cut - (pinned === undefined ? 0 : 1)} more`,
          DeploymentsMessage.ClickedMore({ stage: s.stage, first: first.id }),
        )
      : fewer
        ? more('angle-up', 'Show fewer', DeploymentsMessage.ClickedFewer({ stage: s.stage }))
        : null,
    pinned === undefined ? null : row(pinned),
  ];
};

/** A click with no modifier: the others are the browser's (a new tab, a new window). */
const plainClick = ({ button, ctrl, meta, shift, alt }: Html.PointerPayload) =>
  button === 0 && !ctrl && !meta && !shift && !alt;

const deploymentRow = (
  h: Html.H<Msg>,
  app: AppName,
  here: Here,
  d: DeploymentRecord,
  isLive: boolean,
  isOpen: boolean,
  stage: StageRecord,
) => {
  const name = stageNameOf(d.stage);
  const took = tookOf(d);
  const entries: ReadonlyArray<MenuEntry> = [
    { value: 'inspect', label: 'Inspect deployment', icon: 'layers', href: deploymentHref(app, here, d.id) },
    {
      value: 'logs',
      label: 'View logs',
      icon: 'script',
      href: logsHref(app, { ...here, stage: name ?? here.stage }, { f: { revs: [d.id] } }),
    },
    ...(d.url === undefined || stage.status === 'destroyed'
      ? []
      : [{ value: 'visit', label: 'Visit', icon: 'external', href: d.url, external: true }]),
    ...(!isLive && d.status === 'succeeded' && stage.status !== 'destroyed'
      ? [{ value: 'rollback', label: 'Roll back to this', icon: 'undo', separated: true }]
      : []),
  ];
  const open = DeploymentsMessage.ClickedDeployment({ id: d.id });
  // A click anywhere on the row opens it beside the list; its id is the keyboard's way in. The id is
  // the deployment's page as a real link (`data-row-link`): a plain click or Space opens the
  // inspector, and a modified or middle click, on it or on the row (`ListRow` hands those over),
  // opens the page as any link would.
  return ListRow(h, { open, selected: isOpen })
    .key(d.id)
    .class('deploy-row')
    .children(
      h.div.class('deploy-row-state').children(DeploymentState(h, d, { buildTime: false })),
      h.div.class('deploy-row-id').children(
        h.a
          .ref(OpenLink.at(d.id))
          .class('deploy-row-open mono')
          .attrs({
            href: deploymentHref(app, here, d.id),
            'data-row-link': '',
            'aria-expanded': isOpen ? 'true' : 'false',
            'aria-label': `Open ${deploymentName(d)}`,
          })
          .on('click', (click) => (plainClick(click) ? open : undefined), { preventDefault: true })
          .on('keydown', ({ key, repeat }) => (key === ' ' && !repeat ? open : undefined), {
            preventDefault: true,
          })
          .children(deploymentName(d)),
        isLive ? Badge(h, 'Current') : null,
      ),
      h.div.class('deploy-row-what').children(
        h.span
          .class('deploy-row-message')
          .attr('title', d.message)
          .children(
            d.computeSwitchOf !== undefined && d.compute !== undefined
              ? `Switched to ${COMPUTE_LABEL[d.compute].toLowerCase()}`
              : (d.message?.split('\n')[0] ?? `Deployment to ${d.stage}`),
          ),
        h.span
          .class('t-small t-secondary truncate')
          .children(
            h.span.class('mono').children(d.commit?.slice(0, 7) ?? '—'),
            took === undefined ? (inProgress.has(d.status) ? ' · building' : '') : ` · ${took}`,
          ),
      ),
      h.div.class('deploy-row-ref').children(RefMark(h, d)),
      h.div
        .class('deploy-row-when')
        .children(
          h.span.attr('title', fmtDateTime(d.createdAt)).children(relTime(d.createdAt)),
          ActorMark(h, d.actor, d.id),
          h.span.class('sr-only').children(`by ${actorLabel(d.actor)}`),
        ),
      h.div.class('deploy-row-menu').children(
        RowControls(h, [
          MenuButton(h, {
            key: `menu:${d.id}`,
            props: {
              entries,
              look: 'icon',
              icon: 'ellipsis',
              label: `Actions for ${deploymentName(d)}`,
              align: 'end',
              size: 's',
              id: h.id('deploy-menu', d.id),
            },
            onEmit: { Picked: ({ value }) => DeploymentsMessage.PickedAction({ id: d.id, value }) },
          }),
        ]),
      ),
    );
};
