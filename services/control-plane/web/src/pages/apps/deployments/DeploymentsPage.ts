/**
 * An app's stages (prod and previews) and the deployments of the one in view,
 * newest first: state and build time, where it came from, who started it. A
 * row opens the deployment in the split panel; its menu inspects it, reads its
 * logs, visits it, or rolls the stage back to it. A preview can be destroyed.
 * The list follows a running deployment closely (`ListDeployments`).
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
  actorLabel,
  COMPUTE_LABEL,
  DeploymentSource,
  DeploymentState,
  deploymentName,
  STAGE_LABEL,
} from '../../../features/deployments/parts.ts';
import { RollbackDialog } from '../../../features/deployments/RollbackDialog.ts';
import { deploymentHref, type Here, hereOf, logsHref, pageHref, pageTitle, stageOf } from '../../../links.ts';
import { GetAppSummary } from '../../../queries/apps.ts';
import { ListDeployments } from '../../../queries/deployments.ts';
import { AppRoute } from '../../../routes.ts';
import { ConfirmDialog } from '../../../ui/Confirm.ts';
import { Icon } from '../../../ui/Icon.ts';
import { MenuButton, type MenuEntry } from '../../../ui/MenuButton.ts';
import { Page } from '../../../ui/Page.ts';
import { Badge, Button, EmptyState, Panel, PageHeader, Skeleton, StatusChip } from '../../../ui/parts.ts';
import { SplitPanel } from '../../../ui/SplitPanel.ts';

const DeploymentsRoute = AppRoute.subset(['Deployments']);
type DeploymentsRoute = typeof DeploymentsRoute.Type;

/** A record's stage as the API's name for it (always one: the API wrote it). */
const stageNameOf = (stage: string) => Option.getOrUndefined(Schema.decodeOption(StageName)(stage));

/** Prod first, then previews, newest first. */
const ordered = (stages: ReadonlyArray<StageRecord>) =>
  stages.toSorted(
    (a, b) =>
      Number(a.stage !== 'prod') - Number(b.stage !== 'prod') || b.createdAt.localeCompare(a.createdAt),
  );

const DeploymentsMessage = UiSchema.TaggedEnum({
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

export const DeploymentsPage = Html.component({
  name: 'DeploymentsPage',
  props: Schema.Struct({ route: DeploymentsRoute }),
  model: Schema.Struct({
    /** The deployment open in the split panel. */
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
    list: {
      query: ListDeployments,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
    },
  },
  restore: (model) => ({ ...model, rollback: null, destroy: null, destroyError: null }),
}).make({
  init: () => ({ open: null, rollback: null, destroy: null, destroyError: null }),
  subscriptions: ({ model }) =>
    model.open === null
      ? []
      : [HtmlSubscription.shortcuts([{ key: 'Escape', message: DeploymentsMessage.ClosedPanel() }])],
  update: ($, message) => {
    const app = $.props.route.params.app;
    switch (message._tag) {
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
    const stage = stageOf(route);
    const here = hereOf(route);
    const summary = AsyncResult.isSuccess(h.queries.summary) ? h.queries.summary.value : undefined;
    const live = summary?.stages.find((s) => s.stage === stage)?.currentDeployment;
    const list = h.queries.list;
    const deployments = AsyncResult.isSuccess(list) ? list.value : [];
    const open = model.open === null ? undefined : model.open;
    const asking = deployments.find((d) => d.id === model.rollback);
    const destroying = summary?.stages.find((s) => s.stage === model.destroy);
    return Page(h, {
      children: [
        PageHeader(h, {
          title: 'Deployments',
          description: 'Every stage of the app, and what was deployed to each.',
        }),
        summary === undefined
          ? Panel(h, { title: 'Stages', children: [Skeleton(h, 'h-16 w-full')] })
          : stagesPanel(h, app, here, stage, summary),
        Panel(h, {
          title: `Deployments to ${stage}`,
          description: 'Newest first',
          flush: true,
          dimmed: AsyncResult.isSuccess(list) && list.waiting,
          children: [
            AsyncResult.isInitial(list)
              ? h.div
                  .class('grid gap-3 p-5')
                  .attr('aria-busy', 'true')
                  .children(Array.from({ length: 5 }, (_, i) => Skeleton(h, 'h-10 w-full').key(String(i))))
              : !AsyncResult.isSuccess(list)
                ? h.p
                    .class('t-secondary p-5')
                    .attr('role', 'alert')
                    .children(
                      failureOf(list) === undefined
                        ? "The deployments couldn't be read."
                        : failureMessage(failureOf(list)!),
                    )
                : deployments.length === 0
                  ? EmptyState(h, {
                      icon: 'layers',
                      title: `No deployments to ${stage} yet`,
                      children: [
                        'Push to main, open a pull request, or run ',
                        h.code.class('mono').children('plat deploy'),
                        '.',
                      ],
                    })
                  : h.ul
                      .class('deploy-list')
                      .attr('aria-label', `Deployments to ${stage}`)
                      .children(
                        deployments.map((d) =>
                          deploymentRow(h, app, here, d, d.id === live, d.id === open, summary?.app.repo),
                        ),
                      ),
          ],
        }),
        asking === undefined
          ? null
          : RollbackDialog(h, {
              key: `rollback:${asking.id}`,
              props: { app, stage, deployment: asking, open: true },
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
        open === undefined
          ? undefined
          : [
              SplitPanel(h, {
                key: 'deployment',
                props: { title: `Deployment ${shortId(open)}`, label: 'Deployment' },
                onEmit: { RequestedClose: () => DeploymentsMessage.ClosedPanel() },
                slots: {
                  actions: h.a
                    .class('btn')
                    .attrs({ href: deploymentHref(app, here, open), 'data-size': 's' })
                    .children('Open page'),
                  body: DeploymentDetail(h, { key: open, props: { app, id: open, here } }),
                },
              }),
            ],
    });
  },
});

const stagesPanel = (h: Html.H<Msg>, app: AppName, here: Here, current: StageName, summary: AppSummary) =>
  Panel(h, {
    title: 'Stages',
    flush: true,
    children: [
      summary.stages.length === 0
        ? EmptyState(h, {
            title: 'No stages yet',
            children: [
              'Push to main, open a pull request, or run ',
              h.code.class('mono').children('plat deploy'),
              '.',
            ],
          })
        : h.ul
            .class('stage-list')
            .attr('aria-label', 'Stages')
            .children(
              ordered(summary.stages).map((s) => {
                const name = stageNameOf(s.stage);
                const selected = s.stage === current;
                return h.li
                  .key(s.stage)
                  .class('stage-row')
                  .attr('data-selected', selected ? '' : undefined)
                  .children(
                    h.a
                      .class('stage-row-name')
                      .attrs({
                        href: pageHref(app, 'Deployments', { ...here, stage: name ?? here.stage }),
                        'aria-current': selected ? 'true' : undefined,
                      })
                      .children(
                        h.span.class('mono truncate font-medium').children(s.stage),
                        Badge(h, s.preview ? 'Preview' : 'Production'),
                      ),
                    StatusChip(h, statusTone(s.status), STAGE_LABEL[s.status]),
                    h.span.class('flex min-w-0 items-center gap-1.5').children(
                      s.status === 'destroyed'
                        ? h.span.class('t-secondary truncate').children(s.host)
                        : h.a
                            .class('link inline-flex min-w-0 items-center gap-1')
                            .attrs({ href: s.url, target: '_blank', rel: 'noreferrer' })
                            .children(h.span.class('truncate').children(s.host), Icon(h, 'external', 's')),
                      isProtected(summary.app, s.stage)
                        ? h.span
                            .attr('title', 'Protected')
                            .children(
                              Icon(h, 'lock-private', 's'),
                              h.span.class('sr-only').children('Protected'),
                            )
                        : null,
                    ),
                    h.span
                      .class('t-secondary stage-row-wide truncate')
                      .children(s.compute === undefined ? '—' : COMPUTE_LABEL[s.compute]),
                    h.span
                      .class('t-secondary tabular text-right')
                      .attr('title', fmtDateTime(s.updatedAt))
                      .children(relTime(s.updatedAt)),
                    h.span.class('flex justify-end').children(
                      s.preview && s.status !== 'destroying' && s.status !== 'destroyed'
                        ? Button(h, { variant: 'danger', size: 's' })
                            .on('click', DeploymentsMessage.ClickedDestroy({ stage: s.stage }))
                            .children('Destroy')
                        : null,
                    ),
                  );
              }),
            ),
    ],
  });

const deploymentRow = (
  h: Html.H<Msg>,
  app: AppName,
  here: Here,
  d: DeploymentRecord,
  isLive: boolean,
  isOpen: boolean,
  repo: string | undefined,
) => {
  const stage = stageNameOf(d.stage);
  const entries: ReadonlyArray<MenuEntry> = [
    { value: 'inspect', label: 'Inspect deployment', icon: 'layers', href: deploymentHref(app, here, d.id) },
    {
      value: 'logs',
      label: 'View logs',
      icon: 'script',
      href: logsHref(app, { ...here, stage: stage ?? here.stage }, { f: { revs: [d.id] } }),
    },
    ...(d.url === undefined
      ? []
      : [{ value: 'visit', label: 'Visit', icon: 'external', href: d.url, external: true }]),
    ...(!isLive && d.status === 'succeeded'
      ? [{ value: 'rollback', label: 'Roll back to this', icon: 'undo', separated: true }]
      : []),
  ];
  return h.li
    .key(d.id)
    .class('deploy-row')
    .attr('data-selected', isOpen ? '' : undefined)
    .children(
      h.div.class('grid min-w-0 gap-0.5').children(
        h.button
          .class('deploy-row-open')
          .attrs({
            type: 'button',
            'aria-expanded': isOpen ? 'true' : 'false',
            'aria-label': `Open ${deploymentName(d)}`,
          })
          .on('click', DeploymentsMessage.ClickedDeployment({ id: d.id }))
          .children(
            h.span.class('mono truncate font-medium').children(deploymentName(d)),
            isLive ? Badge(h, 'Current', 'info') : null,
          ),
        h.span
          .class('t-small t-secondary truncate')
          .children(
            `${d.compute === undefined ? 'Deployment' : COMPUTE_LABEL[d.compute]}${d.computeSwitchOf ? ' · compute switch' : ''}`,
          ),
      ),
      h.div.class('deploy-row-state').children(DeploymentState(h, d)),
      h.div.class('deploy-row-source min-w-0').children(DeploymentSource(h, d, { repo })),
      h.div
        .class('deploy-row-when t-secondary whitespace-nowrap text-right')
        .children(
          h.span.attr('title', fmtDateTime(d.createdAt)).children(relTime(d.createdAt)),
          h.span.class('max-sm:hidden').children(` by ${actorLabel(d.actor)}`),
        ),
      h.div.class('deploy-row-menu flex justify-end').children(
        MenuButton(h, {
          key: `menu:${d.id}`,
          props: {
            entries,
            look: 'icon',
            icon: 'ellipsis',
            label: `Actions for ${deploymentName(d)}`,
            align: 'end',
          },
          onEmit: { Picked: ({ value }) => DeploymentsMessage.PickedAction({ id: d.id, value }) },
        }),
      ),
    );
};
