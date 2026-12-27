/**
 * Deleting an app: its review. It counts what each stage holds and says what of it goes, since a
 * preview's data goes with it while prod's is kept. Agreeing is one request: the platform destroys
 * the stages on its own time and removes the app after the last, whether or not anyone is watching.
 *
 * On the app's Settings, and on Apps for the card whose menu asked.
 */
import {
  type AppSummary,
  type DataCollections,
  type DeploymentRecord,
  PROD_STAGE,
  type SecretsResponse,
  type StageRecord,
  type StorageUsageResponse,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { hostsOf, prodHostOf, stagesUp } from '#domain/deployments';
import { failureMessage } from '#domain/errors';
import { counted, fmtBytes, fmtCount, relTime, shortId } from '#domain/format';
import { GetAppSummary } from '../../queries/apps.ts';
import { GetStorageUsage, ListCollections } from '../../queries/data.ts';
import { ListDeployments } from '../../queries/deployments.ts';
import { ListSecrets } from '../../queries/secrets.ts';
import { RemoveApp } from '../../queries/settings.ts';
import { UnreadCell } from '../../ui/ErrorState.ts';
import { Skeleton, StageName as StageText } from '../../ui/parts.ts';
import { ReviewDialog } from '../../ui/Review.ts';
import { PROTECT_CHOICES } from './protection.ts';

/** "prod", "prod and pr-41", "prod, pr-41 and pr-42". */
export const listed = (names: ReadonlyArray<string>): string =>
  names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)!}`;

const DeleteAppMessage = UiSchema.TaggedEnum({
  EditedTyped: { value: Schema.String },
  Confirmed: {},
  Closed: {},
  /** The app is gone, or its stages are being destroyed first. */
  Agreed: { status: Schema.Literals(['deleting', 'deleted']) },
  Failed: { reason: Schema.String },
});

export const DeleteAppEvents = UiSchema.TaggedEnum({
  Closed: {},
  /** The app is gone. */
  Deleted: { app: AppName },
});

const toast = (app: string, title: string, description?: string) => ({
  _tag: 'RequestedAdd' as const,
  toast: {
    id: `delete:${app}`,
    title,
    type: 'success' as const,
    ...(description === undefined ? {} : { description }),
  },
});

export const DeleteApp = Html.component({
  name: 'DeleteApp',
  props: Schema.Struct({
    app: AppName,
    open: Schema.Boolean,
    /** The id of the menu that asked, which gets focus back. */
    returnTo: Schema.optional(Schema.String),
  }),
  model: Schema.Struct({
    typed: Schema.String,
    error: Schema.NullOr(Schema.String),
  }),
  message: DeleteAppMessage,
  events: DeleteAppEvents,
  queries: {
    summary: {
      query: GetAppSummary,
      args: ({ props }) => (props.open ? { app: props.app } : undefined),
    },
    deployments: {
      query: ListDeployments,
      args: ({ props }) => (props.open ? { app: props.app } : undefined),
    },
    data: {
      queryMany: ListCollections,
      args: ({ props, queries }) => stagesWith(props, queries.summary, 'db'),
    },
    files: {
      queryMany: GetStorageUsage,
      args: ({ props, queries }) => stagesWith(props, queries.summary, 'storage'),
    },
    secrets: {
      queryMany: ListSecrets,
      args: ({ props, queries }) => stagesWith(props, queries.summary),
    },
  },
  restore: false,
}).make({
  init: () => ({ typed: '', error: null }),
  update: {
    // A refusal was for the name as it was: editing it clears the refusal.
    EditedTyped: ($, { value }) => $.evolve({ typed: value, error: null }),
    Closed: ($) => $.evolve({ typed: '', error: null }).emit(DeleteAppEvents.Closed()),
    Confirmed: ($) => {
      const { app } = $.props;
      if ($.model.typed.trim() !== app || !AsyncResult.isSuccess($.queries.summary)) return $.model;
      return $.evolve({ error: null }).run(
        RemoveApp.make({ app, withStages: stagesUp($.queries.summary.value).length > 0 }).pipe(
          Command.match({
            onSuccess: (status) => DeleteAppMessage.Agreed({ status }),
            onFailure: (failure) => DeleteAppMessage.Failed({ reason: failureMessage(failure) }),
          }),
        ),
      );
    },
    Agreed: ($, { status }) => {
      const { app } = $.props;
      const closed = $.evolve({ typed: '' });
      return status === 'deleted'
        ? closed.send(ToastProvider, toast(app, `Deleted ${app}`)).emit(DeleteAppEvents.Deleted({ app }))
        : closed
            .send(
              ToastProvider,
              toast(
                app,
                `Deleting ${app}`,
                'Its stages are being destroyed first, which takes a minute or two.',
              ),
            )
            .emit(DeleteAppEvents.Closed());
    },
    Failed: ($, { reason }) => $.evolve({ error: reason }),
  },
  view: (h, model) => {
    const { app, open, returnTo } = h.props;
    const summary = AsyncResult.isSuccess(h.queries.summary) ? h.queries.summary.value : undefined;
    const stages = stagesUp(summary);
    const hosts = stages.map((stage) => hostsOf(summary, stage)[0]!);
    const deployments = AsyncResult.isSuccess(h.queries.deployments)
      ? h.queries.deployments.value
      : AsyncResult.isFailure(h.queries.deployments)
        ? null
        : undefined;
    return ReviewDialog(h, {
      key: 'delete',
      open,
      title: `Delete ${app}`,
      where:
        stages.length === 0
          ? { app, undeployed: true }
          : { app, prod: `${listed(hosts)} ${hosts.length === 1 ? 'stops' : 'stop'} answering` },
      target:
        summary === undefined
          ? undefined
          : [stages.length === 0 ? `in ${summary.app.org}` : listed(stages.map((s) => s.stage))],
      body: [
        ...(summary !== undefined && stages.length === 0
          ? [undeployed(h, summary)]
          : stages.map((stage) =>
              stageBlock(h, stage, hostsOf(summary, stage)[0]!, {
                data: found(h.queries.data, stage.stage),
                files: found(h.queries.files, stage.stage),
                secrets: found(h.queries.secrets, stage.stage),
                deployments: deployments?.filter((each) => each.stage === stage.stage) ?? deployments,
              }),
            )),
        h.p.class('set-note').children(afterwards(summary, stages)),
      ],
      confirmLabel: `Delete ${app}`,
      danger: true,
      typed: { name: app, value: model.typed, onInput: (value) => DeleteAppMessage.EditedTyped({ value }) },
      notReady: summary === undefined ? 'The app is still being read' : undefined,
      running: h.isRunning(RemoveApp),
      error: model.error,
      returnTo,
      onConfirm: DeleteAppMessage.Confirmed(),
      onClose: DeleteAppMessage.Closed(),
    });
  },
});

type H = Html.H<typeof DeleteAppMessage.Type>;

/** A read's answer: undefined while it's out, null when it failed. */
type ReadOf<A> = A | null | undefined;

/** The stages whose parts are worth counting: the live ones that declare the part. */
const stagesWith = (
  props: { readonly app: AppName; readonly open: boolean },
  summary: AsyncResult.AsyncResult<AppSummary, unknown>,
  part?: 'db' | 'storage',
) =>
  props.open && AsyncResult.isSuccess(summary)
    ? stagesUp(summary.value)
        .filter(
          ({ stage }) => part === undefined || (summary.value.features?.[stage]?.includes(part) ?? true),
        )
        .map(({ stage }) => ({ app: props.app, stage: StageName.make(stage) }))
    : [];

/** A stage's answer among a `queryMany`'s; undefined stands for "not declared", apart from "still out". */
const found = <A>(
  all: ReadonlyArray<{
    readonly args: { readonly stage: string };
    readonly result: AsyncResult.AsyncResult<A, unknown>;
  }>,
  stage: string,
): { readonly read: ReadOf<A> } | undefined => {
  const at = all.find(({ args }) => args.stage === stage);
  if (at === undefined) return undefined;
  const { result } = at;
  return {
    read: AsyncResult.isSuccess(result) ? result.value : AsyncResult.isFailure(result) ? null : undefined,
  };
};

type Words = View.Input<typeof DeleteAppMessage.Type>;

/** Each of a stage's collections or stores, and how much is in it: `items 12,480 · sources 34`. */
const holdings = (h: H, held: ReadonlyArray<readonly [name: string, count: number]> | undefined) =>
  held === undefined || held.length === 0
    ? undefined
    : held.map(([name, count], i) =>
        h.span
          .key(name)
          .children(i === 0 ? '' : ' · ', h.span.class('mono').children(name), ` ${fmtCount(count)}`),
      );

const fact = (h: H, label: string, value: Words, sub?: Words) =>
  h.div
    .key(label)
    .children(
      h.dt(label),
      h.dd.children(
        value === undefined
          ? Skeleton(h, 'my-[3px] h-3 w-36')
          : value === null
            ? UnreadCell(h, `Couldn’t count its ${label.toLowerCase()}`)
            : value,
        sub === undefined ? null : h.div.class('set-sub').children(sub),
      ),
    );

/** What a stage holds, and so what goes or stays with it. */
const stageBlock = (
  h: H,
  stage: StageRecord,
  host: string,
  reads: {
    readonly data: { readonly read: ReadOf<DataCollections> } | undefined;
    readonly files: { readonly read: ReadOf<StorageUsageResponse> } | undefined;
    readonly secrets: { readonly read: ReadOf<SecretsResponse> } | undefined;
    readonly deployments: ReadOf<ReadonlyArray<DeploymentRecord>>;
  },
) => {
  const { data, files, secrets, deployments } = reads;
  const collections = data?.read?.collections;
  const stores = files?.read?.stores;
  const own = secrets?.read?.secrets.filter((secret) => secret.scope === 'stage').length;
  const sum = <A>(list: ReadonlyArray<A>, of: (item: A) => number) =>
    list.reduce((total, item) => total + of(item), 0);
  return h.div
    .key(stage.stage)
    .class('diff')
    .children(
      h.div
        .class('diff-head')
        .children(
          StageText(h, stage.stage),
          h.span.class('diff-end min-w-0 shrink truncate').attr('title', host).children(host),
        ),
      h.dl.class('set-facts').children(
        data === undefined
          ? null
          : fact(
              h,
              'Database',
              collections === undefined
                ? data.read === null
                  ? null
                  : undefined
                : `${counted(
                    sum(collections, (c) => c.size?.documents ?? c.sampled),
                    'document',
                  )} · ${fmtBytes(sum(collections, (c) => c.size?.bytes ?? 0))}`,
              holdings(
                h,
                collections?.map((c) => [c.name, c.size?.documents ?? c.sampled]),
              ),
            ),
        files === undefined
          ? null
          : fact(
              h,
              'Storage',
              stores === undefined
                ? files.read === null
                  ? null
                  : undefined
                : `${counted(
                    sum(stores, (s) => s.total.files),
                    'file',
                  )} · ${fmtBytes(sum(stores, (s) => s.total.bytes))}`,
              holdings(
                h,
                stores?.map((s) => [s.store, s.total.files]),
              ),
            ),
        fact(
          h,
          'Deployments',
          deployments === undefined || deployments === null
            ? deployments
            : stage.currentDeployment === undefined
              ? fmtCount(deployments.length)
              : [
                  `${fmtCount(deployments.length)}, live `,
                  h.span.class('mono').children(shortId(stage.currentDeployment)),
                ],
        ),
        secrets === undefined
          ? null
          : fact(
              h,
              'Secrets',
              own === undefined
                ? secrets.read === null
                  ? null
                  : undefined
                : own === 0
                  ? 'None of its own'
                  : counted(own, 'value'),
            ),
        fact(
          h,
          stage.stage === PROD_STAGE ? 'Kept' : 'Deleted',
          stage.stage === PROD_STAGE
            ? 'Its documents, files, secret values and flag rules'
            : 'Everything above, with its flag rules, logs and traces',
        ),
      ),
    );
};

/** An app with nothing deployed: a name, a policy and nothing that runs. */
const undeployed = (h: H, summary: AppSummary) => {
  const { app } = summary;
  const access = app.access;
  const let_ = (access?.members.length ?? 0) + (access?.emails.length ?? 0);
  const mode = PROTECT_CHOICES.find((choice) => choice.value === (access?.protect ?? 'none'))!.label;
  return h.div
    .key('undeployed')
    .class('diff')
    .children(
      h.div
        .class('diff-head')
        .children(
          h.span.class('font-medium').children(app.name),
          h.span.class('diff-end').children(`created ${relTime(app.createdAt)}`),
        ),
      h.dl
        .class('set-facts')
        .children(
          fact(
            h,
            'Stages',
            summary.lastDeployment === undefined ? 'None: it has never deployed' : 'None left',
          ),
          prodHostOf(summary) === undefined
            ? null
            : fact(h, 'Hostname', `${prodHostOf(summary)!}, free to use again`),
          fact(h, 'Access', `${mode}, ${let_ === 0 ? 'nobody else let in' : `${let_} let in`}`),
        ),
    );
};

const afterwards = (summary: AppSummary | undefined, stages: ReadonlyArray<StageRecord>): string => {
  const undone = 'There is no undo; the repository on GitHub is left as it is.';
  if (summary === undefined || stages.length === 0) return undone;
  return stages.some((stage) => stage.stage === PROD_STAGE)
    ? `${undone} What prod keeps stays in the platform’s account, for an app deployed as ${summary.app.name} again.`
    : undone;
};
