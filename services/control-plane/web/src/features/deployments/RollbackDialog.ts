/**
 * "Roll back prod to 8c9jqmph": the question before pointing a stage back at an older deployment's build, or
 * forward again to one rolled back before, with what stops or starts being served by it (each deployment
 * between, and what they changed in the config), and the rollback once a person agrees. It stays open while
 * the rollback runs and if it fails; a success says so in a toast. The owner keeps whether it's open.
 */
import { DeploymentRecord, type ManifestChange, PROD_STAGE, wentLive } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { absurd, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { changeName } from '#domain/config-changes';
import { deploymentTitle, isForward, liveOf } from '#domain/deployments';
import { failureMessage } from '#domain/errors';
import { agoFormat, shortId } from '#domain/format';
import { GetAppSummary } from '../../queries/apps.ts';
import { ListDeployments } from '../../queries/deployments.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { Undo } from '../../shell/undo.ts';
import { WorkKey, WorkMessage } from '../../shell/WorkKey.ts';
import { Diff, type DiffLine } from '../../ui/Diff.ts';
import { ReviewDialog } from '../../ui/Review.ts';
import { RollbackStage } from './commands.ts';
import { deploymentName } from './parts.ts';

const RollbackMessage = UiSchema.TaggedEnum({
  ClickedConfirm: {},
  RequestedClose: {},
  SucceededRollback: {},
  FailedRollback: { reason: Schema.String },
});

export const RollbackEvents = UiSchema.TaggedEnum({ Closed: {} });

export const RollbackDialog = Html.component({
  name: 'RollbackDialog',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    deployment: DeploymentRecord,
    open: Schema.Boolean,
    /** The id of the menu trigger it was opened from, which gets focus back. */
    returnTo: Schema.optional(Schema.String),
  }),
  model: Schema.Struct({
    error: Schema.NullOr(Schema.String),
    /** What was live as it was agreed to: the question keeps its words as it fades, once that has changed. */
    replaces: Schema.NullOr(Schema.String),
  }),
  message: RollbackMessage,
  events: RollbackEvents,
  reads: { prefs: { owner: ConsoleKey, optional: true } },
  queries: {
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.app }) },
    deployments: {
      query: ListDeployments,
      args: ({ props }) => ({ app: props.app, stage: props.stage }),
    },
  },
  restore: () => ({ error: null, replaces: null }),
}).make({
  init: () => ({ error: null, replaces: null }),
  update: ($, message) => {
    const { app, stage, deployment } = $.props;
    switch (message._tag) {
      case 'ClickedConfirm': {
        const { summary, deployments } = $.queries;
        const live = AsyncResult.isSuccess(summary)
          ? liveOf(summary.value, AsyncResult.isSuccess(deployments) ? deployments.value : undefined, stage)
          : undefined;
        return $.evolve({ error: null, replaces: live?.id ?? null }).run(
          RollbackStage.make({ app, stage, deploymentId: deployment.id }).pipe(
            Command.match({
              onSuccess: () => RollbackMessage.SucceededRollback(),
              onFailure: (failure) => RollbackMessage.FailedRollback({ reason: failureMessage(failure) }),
            }),
          ),
        );
      }
      case 'SucceededRollback': {
        const closed = $.emit(RollbackEvents.Closed());
        const id = `rollback:${app}:${stage}`;
        const title = `${stage} now runs ${deploymentName(deployment)}`;
        const { replaces } = $.model;
        // What's reviewed isn't undone in one press: on prod the way back is asked about too.
        return stage === PROD_STAGE || replaces === null
          ? closed.send(ToastProvider, { _tag: 'RequestedAdd', toast: { id, title, type: 'success' } })
          : closed.send(
              WorkKey,
              WorkMessage.Offered({
                id,
                title,
                done: `${stage} runs ${shortId(replaces)} again`,
                undo: Undo.SwitchesStage({ app, stage, deployment: replaces }),
              }),
            );
      }
      case 'FailedRollback':
        return $.evolve({ error: message.reason, replaces: null });
      case 'RequestedClose':
        return $.evolve({ error: null }).emit(RollbackEvents.Closed());
      default:
        return absurd<never>(message);
    }
  },
  view: (h, model) => {
    const { app, stage, deployment: d } = h.props;
    const { summary, deployments } = h.queries;
    const listed = AsyncResult.isSuccess(deployments) ? deployments.value : undefined;
    const running = h.isRunning(RollbackStage);
    const live =
      (h.props.open && !running ? undefined : listed?.find((each) => each.id === model.replaces)) ??
      liveOf(AsyncResult.isSuccess(summary) ? summary.value : undefined, listed, stage);
    const back = !isForward(d, live);
    const roll = back ? 'Roll back' : 'Roll forward';
    const between =
      live === undefined || listed === undefined
        ? []
        : servedBetween(listed, back ? d : live, back ? live : d);
    const ago = agoFormat(h.reads.prefs?.utc === true);
    const row = (key: string, each: DeploymentRecord) =>
      h.div
        .key(key)
        .class('rollback-row')
        .children(
          h.span.class('t-secondary').children(key),
          h.span.class('mono').children(deploymentName(each)),
          h.span.class('truncate').attr('title', each.message).children(deploymentTitle(each)),
          h.span.class('rollback-when').children(ago(each.createdAt)),
        );
    return ReviewDialog(h, {
      key: 'rollback',
      open: h.props.open,
      title: back
        ? `Roll back ${stage} to ${deploymentName(d)}`
        : `Roll ${stage} forward to ${deploymentName(d)}`,
      where: { app, stage },
      target:
        live === undefined ? undefined : ['serving ', h.span.class('mono').children(deploymentName(live))],
      body: [
        h.div
          .class('rollback-rows')
          .children(live === undefined ? null : row('Current', live), row('After', d)),
        between.length === 0
          ? null
          : h.div
              .class('rollback-what')
              .children(
                h.div
                  .class('rollback-head')
                  .children(
                    h.b.children(back ? 'What reverts' : 'What comes back'),
                    h.span.children(between.length === 1 ? '1 deployment' : `${between.length} deployments`),
                  ),
                Diff(h, { lines: linesOf(between, back) }),
              ),
        h.p
          .class('rollback-note')
          .children(
            h.span.class('mono').children(deploymentName(d)),
            ` is already built, so traffic switches in seconds. Data, flags and secrets stay as they are; the next ${
              stage === 'prod' ? 'push to main' : 'push to its pull request'
            } deploys over it.`,
          ),
      ],
      confirmLabel: `${roll} to ${deploymentName(d)}`,
      running,
      error: model.error,
      returnTo: h.props.returnTo,
      onConfirm: RollbackMessage.ClickedConfirm(),
      onClose: RollbackMessage.RequestedClose(),
    });
  },
});

/** What the stage served after `older` and up to `newer`, the newest first. */
const servedBetween = (
  deployments: ReadonlyArray<DeploymentRecord>,
  older: DeploymentRecord,
  newer: DeploymentRecord,
) =>
  deployments
    .filter((d) => wentLive(d) && d.createdAt > older.createdAt && d.createdAt <= newer.createdAt)
    .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));

/** The most deployments named; more than these are counted. */
const NAMED = 8;

/** Each deployment by its commit and message, then each thing they changed in the config, once. */
const linesOf = (between: ReadonlyArray<DeploymentRecord>, back: boolean): ReadonlyArray<DiffLine> => {
  const kind = back ? ('removed' as const) : ('added' as const);
  // A thing changed twice reads as its first change does: added since, it goes.
  const first = new Map<string, ManifestChange>();
  for (const d of between) for (const change of d.changes ?? []) first.set(changeName(change), change);
  return [
    ...between.slice(0, NAMED).map((d) => ({
      kind,
      field: d.commit?.slice(0, 7) ?? deploymentName(d),
      value: deploymentTitle(d),
      prose: true,
    })),
    ...(between.length > NAMED
      ? [{ kind, field: '…', value: `and ${between.length - NAMED} more`, prose: true }]
      : []),
    ...[...first].map(([name, change]) => ({
      kind,
      field: 'config',
      value: `${(back ? BACK : AGAIN)[change.change]} ${name}`,
    })),
  ];
};

const BACK = { added: 'Removes', removed: 'Restores', changed: 'Reverts' } as const;
const AGAIN = { added: 'Adds', removed: 'Removes', changed: 'Changes' } as const;
