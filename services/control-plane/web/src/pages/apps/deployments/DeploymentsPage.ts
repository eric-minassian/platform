/**
 * An app's deployments by stage: prod first, then its previews, each stage
 * with its status, domain, compute and age over what was deployed to it,
 * newest first (state and id, message and commit, branch, when and by whom).
 * A search, a stage and a status narrow the list. A row opens the deployment
 * in the inspector; its menu inspects it, reads its logs, visits it, or rolls
 * the stage back to it. A preview can be destroyed. The list follows a
 * running deployment closely (`ListDeployments`).
 */
import type { AppSummary, DeploymentRecord, StageRecord } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { absurd, Option, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, UiSchema } from 'effect/ui';
import { Html, HtmlSubscription } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { failureMessage, failureOf } from '#domain/errors';
import { fmtDateTime, relTime, shortId } from '#domain/format';
import { isProtected, statusTone } from '#domain/status';
import { DestroyStage } from '../../../features/deployments/commands.ts';
import { DeploymentDetail } from '../../../features/deployments/DeploymentDetail.ts';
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
import { GetAppSummary } from '../../../queries/apps.ts';
import { ListDeployments } from '../../../queries/deployments.ts';
import { AppRoute } from '../../../routes.ts';
import { ConfirmDialog } from '../../../ui/Confirm.ts';
import { Icon } from '../../../ui/Icon.ts';
import { MenuButton, type MenuEntry } from '../../../ui/MenuButton.ts';
import { Page } from '../../../ui/Page.ts';
import { Badge, Button, EmptyState, PageHeader, Panel, Skeleton } from '../../../ui/parts.ts';
import { SplitPanel } from '../../../ui/SplitPanel.ts';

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

const DeploymentsMessage = UiSchema.TaggedEnum({
  EditedSearch: { value: Schema.String },
  PickedStage: { value: Schema.String },
  PickedStatus: { value: Schema.String },
  ClickedDeployment: { id: Schema.String },
  ClosedPanel: {},
  PickedAction: { id: Schema.String, value: Schema.String },
  ClosedRollback: {},
  ClickedDestroy: { stage: Schema.String },
  ClickedConfirmDestroy: {},
  RequestedCloseDestroy: {},
  SucceededDestroy: { stage: Schema.String, gone: Schema.Boolean },
  FailedDestroy: { reason: Schema.String },
});

type Msg = typeof DeploymentsMessage.Type;

/** The filters' value for "all of them": stage names and statuses are never empty. */
const ANY = '';

export const DeploymentsPage = Html.component({
  name: 'DeploymentsPage',
  props: Schema.Struct({ route: DeploymentsRoute }),
  model: Schema.Struct({
    search: Schema.String,
    /** The one stage listed, or every stage (`ANY`). */
    stage: Schema.String,
    status: Schema.String,
    /** The deployment open in the inspector. */
    open: Schema.NullOr(Schema.String),
    /** The deployment a rollback is being asked about. */
    rollback: Schema.NullOr(Schema.String),
    /** The preview a destroy is being asked about, and why the last try failed. */
    destroy: Schema.NullOr(Schema.String),
    destroyError: Schema.NullOr(Schema.String),
  }),
  message: DeploymentsMessage,
  queries: {
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
    list: { query: ListDeployments, args: ({ props }) => ({ app: props.route.params.app }) },
  },
  restore: (model) => ({ ...model, rollback: null, destroy: null, destroyError: null }),
}).make({
  init: () => ({
    search: '',
    stage: ANY,
    status: ANY,
    open: null,
    rollback: null,
    destroy: null,
    destroyError: null,
  }),
  subscriptions: ({ model }) =>
    model.open === null
      ? []
      : [HtmlSubscription.shortcuts([{ key: 'Escape', message: DeploymentsMessage.ClosedPanel() }])],
  update: ($, message) => {
    const app = $.props.route.params.app;
    switch (message._tag) {
      case 'EditedSearch':
        return $.evolve({ search: message.value });
      case 'PickedStage':
        return $.evolve({ stage: message.value });
      case 'PickedStatus':
        return $.evolve({ status: message.value });
      case 'ClickedDeployment':
        return $.evolve({ open: message.id });
      case 'ClosedPanel':
        return $.evolve({ open: null });
      case 'PickedAction':
        // The other entries are links.
        return message.value === 'rollback' ? $.evolve({ rollback: message.id }) : $.model;
      case 'ClosedRollback':
        return $.evolve({ rollback: null });
      case 'ClickedDestroy':
        return $.evolve({ destroy: message.stage, destroyError: null });
      case 'RequestedCloseDestroy':
        return $.evolve({ destroy: null, destroyError: null });
      case 'ClickedConfirmDestroy': {
        const stage = $.model.destroy === null ? undefined : stageNameOf($.model.destroy);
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
        return $.evolve({ destroy: null }).send(ToastProvider, {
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
    const summary = AsyncResult.isSuccess(h.queries.summary) ? h.queries.summary.value : undefined;
    const list = h.queries.list;
    const deployments = AsyncResult.isSuccess(list) ? list.value : [];
    const open = model.open === null ? undefined : deployments.find((d) => d.id === model.open);
    const asking = deployments.find((d) => d.id === model.rollback);
    const askingStage = asking === undefined ? undefined : stageNameOf(asking.stage);
    const destroying = summary?.stages.find((s) => s.stage === model.destroy);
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
    return Page(h, {
      children: [
        PageHeader(h, { title: 'Deployments' }),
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
          loading
            ? null
            : h.span
                .class('deploy-count')
                .attr('aria-live', 'polite')
                .children(matching.length === 1 ? '1 deployment' : `${matching.length} deployments`),
        ),
        loading
          ? groupsLoading(h)
          : !AsyncResult.isSuccess(list)
            ? Panel(h, {
                label: 'Deployments',
                children: [
                  h.p
                    .class('t-secondary')
                    .attr('role', 'alert')
                    .children(
                      failureOf(list) === undefined
                        ? "The deployments couldn't be read."
                        : failureMessage(failureOf(list)!),
                    ),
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
                        dimmed: list.waiting,
                        open: model.open,
                      }),
                    ),
                  ),
        asking === undefined || askingStage === undefined
          ? null
          : RollbackDialog(h, {
              key: `rollback:${asking.id}`,
              props: { app, stage: askingStage, deployment: asking, open: true },
              onEmit: { Closed: () => DeploymentsMessage.ClosedRollback() },
            }),
        destroying === undefined
          ? null
          : ConfirmDialog(h, {
              key: `destroy:${destroying.stage}`,
              open: true,
              title: `Destroy ${destroying.stage}?`,
              description: `Removes the preview at ${destroying.host} and everything it created: its data, files and secrets. Its deployments stay listed.`,
              confirmLabel: `Destroy ${destroying.stage}`,
              danger: true,
              running: h.isRunning(DestroyStage),
              error: model.destroyError,
              onConfirm: DeploymentsMessage.ClickedConfirmDestroy(),
              onClose: DeploymentsMessage.RequestedCloseDestroy(),
            }),
      ],
      split:
        model.open === null
          ? undefined
          : [
              SplitPanel(h, {
                key: 'deployment',
                props: { title: shortId(model.open), label: 'Deployment' },
                onEmit: { RequestedClose: () => DeploymentsMessage.ClosedPanel() },
                slots: {
                  actions: h.span.class('flex items-center gap-1').children(
                    open !== undefined &&
                      summary?.stages.find((s) => s.stage === open.stage)?.currentDeployment === open.id
                      ? Badge(h, 'Current', 'info')
                      : null,
                    h.a
                      .class('btn')
                      .attrs({
                        href: deploymentHref(app, here, model.open),
                        'data-variant': 'icon',
                        'aria-label': 'Open page',
                        title: 'Open page',
                      })
                      .children(Icon(h, 'expand')),
                  ),
                  body: DeploymentDetail(h, {
                    key: model.open,
                    props: { app, id: model.open, here, layout: 'panel' },
                  }),
                },
              }),
            ],
    });
  },
});

/** The stages' places while they load: prod's card with a few rows. */
const groupsLoading = (h: Html.H<Msg>) =>
  h.div
    .class('panel')
    .attr('aria-busy', 'true')
    .children(
      h.div.class('stage-head').children(Skeleton(h, 'h-4 w-48'), Skeleton(h, 'h-3.5 w-24')),
      h.div.children(
        ['a', 'b', 'c', 'd'].map((k) =>
          h.div
            .key(k)
            .class('deploy-row')
            .children(
              Skeleton(h, 'h-4 w-16'),
              Skeleton(h, 'h-4 w-20'),
              h.div
                .class('grid gap-1.5')
                .children(Skeleton(h, 'h-3.5 w-56 max-w-full'), Skeleton(h, 'h-3 w-24')),
              Skeleton(h, 'h-3.5 w-16 deploy-row-wide'),
              Skeleton(h, 'h-3.5 w-14'),
            ),
        ),
      ),
    );

/** A stage over its deployments: its status, name, domain, compute and age, and a destroy for a preview. */
const stageGroup = (
  h: Html.H<Msg>,
  g: {
    readonly app: AppName;
    readonly here: Here;
    readonly summary: AppSummary;
    readonly stage: StageRecord;
    readonly deployments: ReadonlyArray<DeploymentRecord>;
    readonly filtering: boolean;
    readonly dimmed: boolean;
    readonly open: string | null;
  },
) => {
  const s = g.stage;
  const name = stageNameOf(s.stage);
  const destroyed = s.status === 'destroyed';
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
          isProtected(g.summary.app, s.stage)
            ? h.span
                .class('inline-flex t-secondary')
                .attr('title', 'Protected')
                .children(Icon(h, 'lock-private', 's'), h.span.class('sr-only').children('Protected'))
            : null,
        ),
        h.span
          .class('stage-head-meta')
          .children(
            s.status === 'active' ? null : h.span.children(STAGE_LABEL[s.status]),
            s.compute === undefined || destroyed ? null : h.span.children(COMPUTE_LABEL[s.compute]),
            h.span.attr('title', fmtDateTime(s.updatedAt)).children(`updated ${relTime(s.updatedAt)}`),
          ),
        s.preview && s.status !== 'destroying' && !destroyed
          ? Button(h, { variant: 'danger', size: 's' })
              .on('click', DeploymentsMessage.ClickedDestroy({ stage: s.stage }))
              .children('Destroy')
          : null,
      ),
      g.deployments.length === 0
        ? h.p
            .class('stage-empty')
            .children(g.filtering ? 'No deployment matches.' : `No deployments to ${s.stage} yet.`)
        : h.ul
            .class('deploy-list')
            .attrs({ 'aria-label': `Deployments to ${s.stage}`, 'data-dimmed': g.dimmed ? '' : undefined })
            .children(
              g.deployments.map((d) =>
                deploymentRow(h, g.app, g.here, d, d.id === s.currentDeployment, d.id === g.open, s),
              ),
            ),
    );
};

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
  return h.li
    .key(d.id)
    .class('deploy-row')
    .attr('data-selected', isOpen ? '' : undefined)
    .children(
      h.div.class('deploy-row-state').children(DeploymentState(h, d, { buildTime: false })),
      h.div.class('deploy-row-id').children(
        h.button
          .class('deploy-row-open mono')
          .attrs({
            type: 'button',
            'aria-expanded': isOpen ? 'true' : 'false',
            'aria-label': `Open ${deploymentName(d)}`,
          })
          .on('click', DeploymentsMessage.ClickedDeployment({ id: d.id }))
          .children(deploymentName(d)),
        isLive ? Badge(h, 'Current', 'info') : null,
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
          ActorMark(h, d.actor),
          h.span.class('sr-only').children(`by ${actorLabel(d.actor)}`),
        ),
      h.div.class('deploy-row-menu').children(
        MenuButton(h, {
          key: `menu:${d.id}`,
          props: {
            entries,
            look: 'icon',
            icon: 'ellipsis',
            label: `Actions for ${deploymentName(d)}`,
            align: 'end',
            size: 's',
          },
          onEmit: { Picked: ({ value }) => DeploymentsMessage.PickedAction({ id: d.id, value }) },
        }),
      ),
    );
};
