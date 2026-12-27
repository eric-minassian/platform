/**
 * What was deployed, and when: the app's stages as lanes over the last days, then the chosen
 * stage's deployments, newest first, each with what it changed in the config and what going live
 * did to 5xx and p95. The stage is the address's, as everywhere. A search and an author narrow the
 * list; a row opens the deployment, and its menu rolls the stage back to it. A stage's own menu
 * visits it, reads its logs, or destroys it when it's a preview. The list follows a running
 * deployment closely (`ListDeployments`).
 */
import '../../../styles/deployments.css';
import type { AppRecord, DeploymentRecord, StageRecord } from '@ericminassian/platform-core';
import { type AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { absurd, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Head, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { isForward } from '#domain/deployments';
import { failureMessage, failureOf } from '#domain/errors';
import { agoFormat } from '#domain/format';
import { DeploymentCommandsLive, DestroyStage } from '../../../features/deployments/commands.ts';
import { DeploymentRow, rowMenuId } from '../../../features/deployments/DeploymentRow.ts';
import { NeverDeployed } from '../../../features/deployments/FirstDeploy.ts';
import { Lanes, LanesReading } from '../../../features/deployments/Lanes.ts';
import { actorShort, STAGE_LABEL, STATUS_LABEL, stagesInOrder } from '../../../features/deployments/parts.ts';
import { RollbackDialog } from '../../../features/deployments/RollbackDialog.ts';
import {
  compareHref,
  deploymentHref,
  type Here,
  hereOf,
  logsHref,
  pageTitle,
  settingsHref,
  stageOf,
  withStage,
} from '../../../links.ts';
import { Navigate } from '../../../navigate.ts';
import { GetAppSummary, ListApps } from '../../../queries/apps.ts';
import { ListDeployments } from '../../../queries/deployments.ts';
import { AppRoute } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { ErrorState } from '../../../ui/ErrorState.ts';
import { ClearFilters, FilterField, NoMatches, Segments } from '../../../ui/Filters.ts';
import {
  awaited,
  heldHeight,
  heldSections,
  HeldWidth,
  HoldsHeights,
  HoldsSections,
} from '../../../ui/held.ts';
import { HelpTip } from '../../../ui/HelpTip.ts';
import { Icon } from '../../../ui/Icon.ts';
import { IndexTools } from '../../../ui/IndexTable.ts';
import { MenuButton, type MenuEntry } from '../../../ui/MenuButton.ts';
import { Page } from '../../../ui/Page.ts';
import { Button, EmptyState, ExternalLink, Flash, Skeleton, Status } from '../../../ui/parts.ts';
import { ReviewDialog } from '../../../ui/Review.ts';

const DeploymentsRoute = AppRoute.subset(['Deployments']);

/** What the API lists at once: a stage with as many may have more. */
const LISTED = 50;
/** A stage's newest, before "Show N more". */
const SHOWN = 5;
/** More stages than this are picked from a menu, and drawn as lanes when asked for. */
const STAGES_SHOWN = 4;

const DeploymentsMessage = UiSchema.TaggedEnum({
  ChangedText: { text: Schema.String },
  PickedAuthor: { author: Schema.String },
  ClearedFilters: {},
  PickedStage: { stage: Schema.String },
  PickedStageAction: { value: Schema.String },
  ClickedAllLanes: {},
  OpenedDeployment: { id: Schema.String },
  /** "Show N more": the stage's deployments in full, focus on the first that was hidden. */
  ClickedMore: { stage: Schema.String, first: Schema.String },
  ClickedFewer: { stage: Schema.String },
  AskedRollback: { id: Schema.String },
  ClosedRollback: {},
  RetriedDestroy: { stage: StageName, host: Schema.String },
  ClickedConfirmDestroy: {},
  RequestedCloseDestroy: {},
  SucceededDestroy: { stage: Schema.String, gone: Schema.Boolean },
  FailedDestroy: { reason: Schema.String },
});
type Msg = typeof DeploymentsMessage.Type;

/** Whether a deployment is what the search names: its id, commit, branch, message, or how it stands. */
const found = (d: DeploymentRecord, needle: string) =>
  needle === '' ||
  [d.id, d.commit, d.ref, d.message, STATUS_LABEL[d.status]].some(
    (text) => text?.toLowerCase().includes(needle) === true,
  );

/** The menu a stage's destroy is asked from, which gets focus back. */
const STAGE_MENU = 'deployments-stage-menu';
const againId = (stage: string) => `deployments-destroy-again-${stage}`;

export const DeploymentsPage = Html.component({
  name: 'DeploymentsPage',
  props: Schema.Struct({ route: DeploymentsRoute }),
  model: Schema.Struct({
    /** The stages listed in full. */
    full: Schema.Array(Schema.String),
    allLanes: Schema.Boolean,
    /** The deployment opened last, marked in the list on the way back. */
    opened: Schema.NullOr(Schema.String),
    /** The first deployment "Show more" brought, which lands with the focus. */
    focused: Schema.NullOr(Schema.String),
    /** The questions asked, kept as they close so they fade out with the words they had. */
    rollback: Schema.NullOr(Schema.Struct({ id: Schema.String, open: Schema.Boolean })),
    destroy: Schema.NullOr(
      Schema.Struct({
        stage: StageName,
        host: Schema.String,
        open: Schema.Boolean,
        /** Asked from the notice that it failed, which gets focus back. */
        again: Schema.Boolean,
      }),
    ),
    destroyError: Schema.NullOr(Schema.String),
  }),
  message: DeploymentsMessage,
  reads: { prefs: { owner: ConsoleKey, optional: true } },
  queries: {
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
    // The apps list (the navigation's read) carries each app's stages: the page draws them from it
    // until its own summary answers.
    apps: { query: ListApps, args: () => ({}) },
    all: { query: ListDeployments, args: ({ props }) => ({ app: props.route.params.app }) },
    /** The stage's own, read only when the newest of every stage may leave some of them out. */
    own: {
      query: ListDeployments,
      args: ({ props, queries }) =>
        AsyncResult.isSuccess(queries.all) && queries.all.value.length >= LISTED
          ? { app: props.route.params.app, stage: stageOf(props.route) }
          : undefined,
    },
  },
  restore: (model) => ({ ...model, focused: null, rollback: null, destroy: null, destroyError: null }),
})
  .make({
    init: () => ({
      full: [],
      allLanes: false,
      opened: null,
      focused: null,
      rollback: null,
      destroy: null,
      destroyError: null,
    }),
    update: ($, message) => {
      const { route } = $.props;
      const app = route.params.app;
      const patch = (search: Partial<typeof DeploymentsRoute.Type.search>) =>
        $.run(
          Router.patchSearch(DeploymentsRoute, route, search, { history: 'replace' }).pipe(Command.asNoop),
        );
      switch (message._tag) {
        case 'ChangedText':
          return patch({ q: message.text === '' ? undefined : message.text });
        case 'PickedAuthor':
          return patch({ by: message.author === '' ? undefined : message.author });
        case 'ClearedFilters':
          return patch({ q: undefined, by: undefined });
        case 'PickedStage':
          return $.run(
            Navigate.make({ href: withStage(route, StageName.make(message.stage)) }).pipe(Command.asNoop),
          );
        case 'PickedStageAction': {
          // The other entries are links.
          const summary = $.queries.summary;
          const record = AsyncResult.isSuccess(summary)
            ? summary.value.stages.find((s) => s.stage === stageOf(route))
            : undefined;
          return message.value === 'destroy' && record !== undefined
            ? $.evolve({
                destroy: {
                  stage: StageName.make(record.stage),
                  host: record.host,
                  open: true,
                  again: false,
                },
                destroyError: null,
              })
            : $.model;
        }
        case 'RetriedDestroy':
          return $.evolve({
            destroy: { stage: message.stage, host: message.host, open: true, again: true },
            destroyError: null,
          });
        case 'ClickedAllLanes':
          return $.evolve({ allLanes: (all) => !all });
        case 'OpenedDeployment':
          return $.evolve({ opened: message.id });
        case 'ClickedMore':
          return $.evolve({ full: (full) => [...full, message.stage], focused: message.first });
        case 'ClickedFewer':
          return $.evolve({ full: (full) => full.filter((stage) => stage !== message.stage), focused: null });
        case 'AskedRollback':
          return $.evolve({ rollback: { id: message.id, open: true } });
        case 'ClosedRollback':
          return $.evolve({ rollback: (r) => (r === null ? null : { ...r, open: false }) });
        case 'RequestedCloseDestroy':
          return $.evolve({
            destroy: (d) => (d === null ? null : { ...d, open: false }),
            destroyError: null,
          });
        case 'ClickedConfirmDestroy': {
          const asked = $.model.destroy;
          if (asked === null || !asked.open) return $.model;
          const { stage } = asked;
          return $.evolve({ destroyError: null }).run(
            DestroyStage.make({ app, stage }).pipe(
              Command.match({
                onSuccess: (r) =>
                  DeploymentsMessage.SucceededDestroy({ stage, gone: r.status === 'destroyed' }),
                onFailure: (failure) => DeploymentsMessage.FailedDestroy({ reason: failureMessage(failure) }),
              }),
            ),
          );
        }
        case 'SucceededDestroy':
          return $.evolve({ destroy: (d) => (d === null ? null : { ...d, open: false }) }).send(
            ToastProvider,
            {
              _tag: 'RequestedAdd',
              toast: {
                id: `destroy:${app}:${message.stage}`,
                title: message.gone ? `${message.stage} was already gone` : `Destroying ${message.stage}`,
                type: 'success',
              },
            },
          );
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
      const { q = '', by } = route.search;
      const here = hereOf(route);
      const stage = stageOf(route);
      const summary = AsyncResult.isSuccess(h.queries.summary)
        ? h.queries.summary.value
        : AsyncResult.isSuccess(h.queries.apps)
          ? h.queries.apps.value.find((each) => each.app.name === app)
          : undefined;
      const stages = summary === undefined ? undefined : stagesInOrder(summary.stages);
      const all = AsyncResult.isSuccess(h.queries.all) ? h.queries.all.value : undefined;
      const partial = all !== undefined && all.length >= LISTED;
      const listed = partial ? h.queries.own : h.queries.all;
      // Which of them is live is the stage's to say: a row isn't drawn before it's known.
      const own =
        AsyncResult.isSuccess(listed) && !(summary === undefined && awaited(h.queries.summary))
          ? listed.value.filter((d) => d.stage === stage)
          : undefined;
      const failure = failureOf(listed) ?? failureOf(h.queries.all);
      const record = stages?.find((each) => each.stage === stage);
      const prod = stages?.find((each) => each.stage === 'prod');
      const asking = own?.find((d) => d.id === model.rollback?.id);
      const destroying = model.destroy;

      if (failure !== undefined && own === undefined)
        return Page(h, {
          title: 'Deployments',
          children: h.div
            .key('failed')
            .class('table-frame')
            .children(
              ErrorState(h, {
                key: 'failed',
                props: {
                  title: 'Couldn’t load the deployments',
                  inline: true,
                  waiting: listed.waiting,
                  failure,
                },
              }),
            ),
        });
      if (stages?.length === 0 && (all === undefined || all.length === 0))
        return Page(h, { title: 'Deployments', children: NeverDeployed(h) });

      const lanes = (stages ?? []).filter((each) => each.status !== 'destroyed');
      const drawn = model.allLanes
        ? lanes
        : lanes.filter((each, i) => i < STAGES_SHOWN || each.stage === stage);
      return Page(h, {
        title: 'Deployments',
        children: [
          summary === undefined || stages === undefined
            ? LanesReading(h, heldHeight(`lanes:${app}`))
            : h.div
                .key('lanes')
                .class('lanes-frame')
                .onMount(HoldsHeights({ key: `lanes:${app}` }))
                .children(
                  Lanes(h, {
                    app: summary.app,
                    stages: drawn,
                    stage,
                    deployments: all,
                    utc: h.reads.prefs?.utc === true,
                    now: Date.now(),
                    stageHref: (each) => withStage(route, StageName.make(each)),
                    deploymentHref: (d) =>
                      deploymentHref(app, { ...here, stage: StageName.make(d.stage) }, d.id),
                  }),
                  lanes.length > drawn.length || (model.allLanes && lanes.length > STAGES_SHOWN)
                    ? h.div.class('lanes-more').children(
                        Button(h, {
                          size: 's',
                          variant: 'link',
                          icon: model.allLanes ? 'chevron-up' : 'chevron-down',
                        })
                          .on('click', DeploymentsMessage.ClickedAllLanes())
                          .children(
                            model.allLanes
                              ? 'Show fewer stages'
                              : `Show ${lanes.length - drawn.length} more stages`,
                          ),
                      )
                    : null,
                ),
          ...lanes.map((each) => notDestroyed(h, app, here, each)),
          listTools(h, {
            app,
            ago: agoFormat(h.reads.prefs?.utc === true),
            here,
            stage,
            record,
            prod,
            stages,
            appRecord: summary?.app,
            counts: partial ? undefined : all,
            counting: awaited(h.queries.all) || (stages === undefined && failure === undefined),
            own,
            q,
            by,
          }),
          stageList(h, {
            app,
            here,
            stage,
            record,
            prod: prod?.currentDeployment,
            own,
            q: q.trim(),
            by,
            full: model.full.includes(stage),
            opened: model.opened,
            focused: model.focused,
            waiting: listed.waiting,
          }),
          asking === undefined
            ? null
            : RollbackDialog(h, {
                key: `rollback:${asking.id}`,
                props: {
                  app,
                  stage,
                  deployment: asking,
                  open: model.rollback?.open === true,
                  returnTo: rowMenuId(asking.id),
                },
                onEmit: { Closed: () => DeploymentsMessage.ClosedRollback() },
              }),
          destroying === null
            ? null
            : ReviewDialog(h, {
                key: `destroy:${destroying.stage}`,
                open: destroying.open,
                title: `Destroy ${destroying.stage}`,
                where: { app, stage: destroying.stage },
                target: ['preview'],
                description: `Removes the preview at ${destroying.host} and everything it created: its data, files and secrets. Its deployments stay listed.`,
                confirmLabel: `Destroy ${destroying.stage}`,
                danger: true,
                running: h.isRunning(DestroyStage),
                error: model.destroyError,
                returnTo: destroying.again ? againId(destroying.stage) : STAGE_MENU,
                onConfirm: DeploymentsMessage.ClickedConfirmDestroy(),
                onClose: DeploymentsMessage.RequestedCloseDestroy(),
              }),
        ],
      });
    },
  })
  .pipe(Component.provide(DeploymentCommandsLive));

/**
 * A destroy that failed: why, and the way to ask again. The stage may serve still, or in part. Prod's
 * is asked for by deleting the app, on Settings.
 */
const notDestroyed = (h: Html.H<Msg>, app: AppName, here: Here, record: StageRecord) =>
  record.destroyError === undefined || record.status !== 'failed'
    ? undefined
    : Flash(h, {
        tone: 'bad',
        title: `${record.stage} couldn’t be destroyed`,
        children: [record.destroyError],
        actions: [
          record.preview
            ? Button(h, { size: 's' })
                .id(againId(record.stage))
                .on(
                  'click',
                  DeploymentsMessage.RetriedDestroy({
                    stage: StageName.make(record.stage),
                    host: record.host,
                  }),
                )
                .children('Try again')
            : h.a
                .class('btn')
                .attrs({ href: settingsHref(app, here), 'data-size': 's' })
                .children('Settings'),
        ],
      }).key(`not-destroyed:${record.stage}`);

/** The bar over the list: which stage, what narrows it, and what can be done with the stage. */
const listTools = (
  h: Html.H<Msg>,
  options: {
    readonly app: AppName;
    readonly ago: (iso: string) => string;
    readonly here: Here;
    readonly stage: StageName;
    readonly record: StageRecord | undefined;
    readonly prod: StageRecord | undefined;
    readonly stages: ReadonlyArray<StageRecord> | undefined;
    readonly appRecord: AppRecord | undefined;
    /** Every deployment there is, to count by stage; undefined when some weren't listed. */
    readonly counts: ReadonlyArray<DeploymentRecord> | undefined;
    /** Whether the stages, or what's on each, are still read. */
    readonly counting: boolean;
    readonly own: ReadonlyArray<DeploymentRecord> | undefined;
    readonly q: string;
    readonly by: string | undefined;
  },
) => {
  const { app, ago, here, stage, record, prod, stages, counts, own, q, by } = options;
  const countOf = (each: string) => counts && String(counts.filter((d) => d.stage === each).length);
  const authors = [...new Set((own ?? []).map((d) => actorShort(d.actor)))];
  const destroyed = record?.status === 'destroyed';
  const pr = /^pr-(\d+)$/.exec(stage)?.[1];
  const entries: ReadonlyArray<MenuEntry> =
    record === undefined
      ? []
      : [
          ...(destroyed
            ? []
            : [{ value: 'visit', label: 'Visit', icon: 'arrow-up-right', href: record.url, external: true }]),
          { value: 'logs', label: 'Logs', icon: 'logs', href: logsHref(app, here) },
          ...(record.preview && !destroyed && record.status !== 'destroying'
            ? [{ value: 'destroy', label: `Destroy ${stage}…`, icon: 'trash', danger: true, separated: true }]
            : []),
        ];
  return h.div.class('dep-tools').children(
    IndexTools(h, {
      children: [
        stages !== undefined && stages.length <= 1
          ? null
          : HeldWidth(h, {
              key: `dep-stages:${app}`,
              reading: options.counting,
              children:
                stages === undefined
                  ? Skeleton(h, 'h-7 w-36')
                  : stages.length <= STAGES_SHOWN
                    ? Segments(h, {
                        label: 'Stage',
                        value: stage,
                        choices: stages.map((each) => ({
                          value: each.stage,
                          label: each.stage,
                          stage: true,
                          count: countOf(each.stage),
                        })),
                        onPick: (value) => DeploymentsMessage.PickedStage({ stage: value }),
                      })
                    : MenuButton(h, {
                        key: 'stage',
                        props: {
                          look: 'button',
                          size: 's',
                          stage: true,
                          text: stage,
                          label: `Stage: ${stage}`,
                          entries: stages.map((each, i) => ({
                            value: each.stage,
                            label: each.stage,
                            stage: true,
                            selected: each.stage === stage,
                            detail: countOf(each.stage),
                            ...(each.status === 'destroyed' && stages[i - 1]?.status !== 'destroyed'
                              ? { group: 'Destroyed' }
                              : {}),
                          })),
                        },
                        onEmit: { Picked: ({ value }) => DeploymentsMessage.PickedStage({ stage: value }) },
                      }),
            }),
        FilterField(h, {
          value: q,
          label: 'Filter deployments',
          placeholder: 'Filter by message, commit or branch',
          onInput: (text) => DeploymentsMessage.ChangedText({ text }),
        }),
        authors.length < 2 && by === undefined
          ? null
          : MenuButton(h, {
              key: 'author',
              props: {
                look: 'button',
                size: 's',
                icon: 'user',
                text: by ?? 'All authors',
                label: `Author: ${by ?? 'all'}`,
                entries: [
                  {
                    value: '',
                    label: 'All authors',
                    selected: by === undefined,
                    detail: own && String(own.length),
                  },
                  ...authors.map((author) => ({
                    value: author,
                    label: author,
                    selected: author === by,
                    detail: String((own ?? []).filter((d) => actorShort(d.actor) === author).length),
                  })),
                ],
              },
              onEmit: { Picked: ({ value }) => DeploymentsMessage.PickedAuthor({ author: value }) },
            }),
        (q !== '' || by !== undefined) && own?.some((d) => shows(d, q.trim(), by)) === true
          ? ClearFilters(h, DeploymentsMessage.ClearedFilters())
          : null,
      ],
      end: [
        record === undefined || (record.stage === 'prod' && record.status === 'active')
          ? null
          : h.span.class('dep-stage').children(
              // What became of its destroy is over the list, when it failed.
              record.status === 'active' || (record.status === 'failed' && record.destroyError !== undefined)
                ? null
                : Status(
                    h,
                    record.status === 'failed' ? 'bad' : destroyed ? 'muted' : 'info',
                    STAGE_LABEL[record.status],
                  ),
              pr === undefined || options.appRecord === undefined
                ? null
                : ExternalLink(h, `https://github.com/${options.appRecord.repo}/pull/${pr}`, `PR #${pr}`),
              destroyed
                ? h.span.children(ago(record.updatedAt))
                : h.span.class('max-md:hidden').children(`created ${ago(record.createdAt)}`),
            ),
        stage === 'prod' ||
        destroyed ||
        record?.currentDeployment === undefined ||
        prod?.currentDeployment === undefined
          ? null
          : h.a
              .class('btn')
              .attrs({
                'data-size': 's',
                href: compareHref(app, here, prod.currentDeployment, record.currentDeployment),
              })
              .children(Icon(h, 'git-compare'), 'Compare with prod'),
        entries.length === 0
          ? null
          : MenuButton(h, {
              key: 'stage-menu',
              props: {
                entries,
                look: 'icon',
                icon: 'ellipsis',
                label: `Actions for ${stage}`,
                align: 'end',
                size: 's',
                id: STAGE_MENU,
              },
              onEmit: { Picked: ({ value }) => DeploymentsMessage.PickedStageAction({ value }) },
            }),
      ],
    }),
  );
};

const shows = (d: DeploymentRecord, q: string, by: string | undefined) =>
  (by === undefined || actorShort(d.actor) === by) && found(d, q.toLowerCase());

/** The stage's deployments in one frame: its newest five, or what the filters leave. */
const stageList = (
  h: Html.H<Msg>,
  options: {
    readonly app: AppName;
    readonly here: Here;
    readonly stage: StageName;
    readonly record: StageRecord | undefined;
    readonly prod: string | undefined;
    readonly own: ReadonlyArray<DeploymentRecord> | undefined;
    readonly q: string;
    readonly by: string | undefined;
    readonly full: boolean;
    readonly opened: string | null;
    readonly focused: string | null;
    readonly waiting: boolean;
  },
) => {
  const { app, here, stage, record, own, q, by } = options;
  const held = `deployments:${app}/${stage}`;
  const filtered = q !== '' || by !== undefined;
  const matching = own?.filter((d) => shows(d, q, by));
  const rows = filtered || options.full ? matching : matching?.slice(0, SHOWN);
  const folds = !filtered && own !== undefined && own.length > SHOWN;
  const first = own?.[SHOWN];
  const live = own?.find((d) => d.id === record?.currentDeployment);
  if (matching !== undefined && matching.length === 0)
    return h.div
      .key('none')
      .class('panel')
      .children(
        filtered && own!.length > 0
          ? NoMatches(h, {
              title: `No deployments to ${stage}${by === undefined ? '' : ` by ${by}`}${q === '' ? '' : ` match “${q}”`}`,
              onClear: DeploymentsMessage.ClearedFilters(),
            })
          : EmptyState(h, { icon: 'cloud-upload', title: `No deployments to ${stage}` }),
      );
  return h.div
    .key(rows === undefined ? 'reading' : 'list')
    .class('dep-frame')
    .children(
      h.div.class('panel dep-list').children(
        h.div.class('dep-head').children(
          h.span.attr('aria-hidden', 'true').children('Status'),
          h.span.attr('aria-hidden', 'true').children('Deployment'),
          h.span.attr('aria-hidden', 'true').children('Config changes'),
          h.span.attrs({ 'aria-hidden': 'true', 'data-end': '' }).children('5xx'),
          h.span.attr('data-end', '').children(
            h.span.attr('aria-hidden', 'true').children('p95'),
            HelpTip(h, {
              key: 'impact-help',
              props: {
                label: 'About 5xx and p95',
                text: 'The hour after the deployment went live, and the change from the hour before.',
              },
            }),
          ),
        ),
        rows === undefined
          ? h.ul
              .key('reading')
              .class('dep-rows')
              .attr('aria-busy', 'true')
              .children(
                (heldSections(held)?.map(({ height }) => height) ?? [64, 64, 64, 64, 64]).map((height, i) =>
                  rowReading(h, i, height),
                ),
              )
          : h.ul
              .key('rows')
              .class('dep-rows')
              .attrs({
                'aria-label': `Deployments to ${stage}`,
                'data-dimmed': options.waiting ? '' : undefined,
              })
              .onMount(HoldsSections({ key: held }))
              .children(
                rows.map((d) =>
                  DeploymentRow(h, {
                    key: d.id,
                    props: {
                      app,
                      here,
                      held,
                      deployment: d,
                      ...(record?.currentDeployment === undefined ? {} : { live: record.currentDeployment }),
                      ...(options.prod === undefined ? {} : { prod: options.prod }),
                      ahead: isForward(d, live),
                      destroyed: record?.status === 'destroyed',
                      opened: options.opened === d.id,
                      focused: options.focused === d.id,
                    },
                    onEmit: {
                      Opened: ({ id }) => DeploymentsMessage.OpenedDeployment({ id }),
                      AskedRollback: ({ id }) => DeploymentsMessage.AskedRollback({ id }),
                    },
                  }),
                ),
              ),
        folds && first !== undefined
          ? h.div.class('dep-foot').children(
              Button(h, {
                size: 's',
                variant: 'link',
                icon: options.full ? 'chevron-up' : 'chevron-down',
              })
                .on(
                  'click',
                  options.full
                    ? DeploymentsMessage.ClickedFewer({ stage })
                    : DeploymentsMessage.ClickedMore({ stage, first: first.id }),
                )
                .children(
                  options.full ? 'Show fewer' : `Show ${own.length - SHOWN} more`,
                  h.span.class('sr-only').children(` deployments to ${stage}`),
                ),
            )
          : null,
      ),
      own === undefined || matching === undefined
        ? null
        : filtered
          ? h.p.class('dep-count').attr('aria-live', 'polite').children(`${matching.length} of ${own.length}`)
          : own.length >= LISTED && options.full
            ? h.p.class('dep-count').children(`The newest ${LISTED} are listed.`)
            : null,
    );
};

/** A row while its deployment is read, as tall as the one that lands in its place. */
const rowReading = (h: Html.H<Msg>, i: number, height: number) =>
  h.li
    .key(`reading:${i}`)
    .class('dep-row')
    .attr('aria-hidden', 'true')
    .style({ height: `${height}px` })
    .children(
      h.div.class('dep-state').children(Skeleton(h, 'h-2.5 w-12')),
      h.div
        .class('dep-main')
        .children(
          h.div.class('dep-line').children(Skeleton(h, i % 2 === 0 ? 'h-2.5 w-64' : 'h-2.5 w-52')),
          h.div.class('dep-facts').children(Skeleton(h, 'h-2 w-56')),
        ),
      h.div.class('dep-changed').children(Skeleton(h, 'h-2.5 w-24')),
      h.span.class('dep-figure').children(Skeleton(h, 'h-2.5 w-10')),
      h.span.class('dep-figure').children(Skeleton(h, 'h-2.5 w-10')),
    );
