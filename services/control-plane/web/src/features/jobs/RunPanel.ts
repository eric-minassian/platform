/**
 * Beside a job's runs: one of them, with what it was given, what it ended with and everything it did,
 * or a message being written (`item` is `new`). Both end in the same place: a payload to edit and
 * send, a run's own to start from. Sending is always reviewed, against what the run was given.
 */
import { type TraceResponse, TraceSummary } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { type ApiFailure, failureMessage, failureOf } from '#domain/errors';
import { counted, fmtMs, momentFormat, relTime, shortId, shortTraceId } from '#domain/format';
import { layoutTrace } from '#domain/trace';
import { deploymentHref, Here, traceHref } from '../../links.ts';
import { SendJob } from '../../queries/jobs.ts';
import { GetTrace } from '../../queries/trace.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { Inspector } from '../../ui/Inspector.ts';
import { Button, KeyValues, QuietLink, Skeleton, Status } from '../../ui/parts.ts';
import { WhyOff } from '../../ui/WhyOff.ts';
import {
  blankPayload,
  payloadAfter,
  PayloadEditor,
  PayloadMessage,
  PayloadState,
  payloadState,
  readPayload,
  schemaName,
} from '../form/payload.ts';
import { PayloadCode } from '../form/PayloadCode.ts';
import { runStatus } from '../logs/rows.ts';
import { SpanTree, SpanTreeSkeleton } from '../traces/SpanTree.ts';
import { spansNote } from '../traces/TraceInline.ts';
import { attemptOf, errorParts, payloadGist, type Run, runIn, runOf } from './run.ts';
import { afterSending, JobTarget, SendReview, SendsOn, sendWords, whyUnsendable } from './send.ts';

/** `item` for a message being written. */
export const NEW_RUN = 'new';

/** A run started here that isn't in the runs read yet: what it was given, as JSON. */
export const StartedRun = Schema.Struct({
  trace: Schema.String,
  payload: Schema.String,
  at: Schema.Finite,
});
export type StartedRun = typeof StartedRun.Type;

const RunPanelMessage = UiSchema.TaggedEnum({
  Closed: {},
  ToggledSpan: { value: Schema.String },
  ChangedPayload: { message: PayloadMessage },
  ClickedReview: {},
  ClosedReview: {},
  ConfirmedSend: {},
  SentJob: { trace: Schema.String, payload: Schema.String },
  FailedSend: { reason: Schema.String },
});
type Msg = typeof RunPanelMessage.Type;
type H = Html.H<Msg>;

export const RunPanelEvents = UiSchema.TaggedEnum({
  Closed: {},
  Started: { run: StartedRun },
});

/** What the review asks, as it was when it opened: it reads the same while it closes. */
const Review = Schema.Struct({
  open: Schema.Boolean,
  payload: Schema.Unknown,
  from: Schema.NullOr(Schema.Struct({ id: Schema.String, trace: Schema.String, value: Schema.Unknown })),
});

const Model = Schema.Struct({
  /** What's written, for the run or message it's written on: another one starts from its own. */
  edit: Schema.NullOr(Schema.Struct({ item: Schema.String, state: PayloadState })),
  review: Schema.NullOr(Review),
  error: Schema.NullOr(Schema.String),
  /** The span whose attributes are shown. */
  span: Schema.NullOr(Schema.String),
});

const Props = Schema.Struct({
  app: AppName,
  stage: StageName,
  here: Here,
  job: JobTarget,
  /** The live config is still being read: whether there's a schema isn't known. */
  reading: Schema.Boolean,
  /** The run open, by its row's id or its trace's, or `NEW_RUN`. */
  item: Schema.String,
  /** Its row, where the list has it. */
  row: Schema.optional(TraceSummary),
  /** It was started here and isn't in the runs yet. */
  started: Schema.optional(StartedRun),
});
type Props = typeof Props.Type;

/** What the run was given, where its line has all of it. */
type Given =
  | { readonly _tag: 'Whole'; readonly value: unknown }
  | { readonly _tag: 'Cut'; readonly text: string }
  | { readonly _tag: 'None' };

const givenOf = (run: Run | undefined): Given => {
  const { payload, payloadCut } = run?.event ?? {};
  if (payload === undefined) return { _tag: 'None' };
  if (payloadCut) return { _tag: 'Cut', text: payload };
  try {
    return { _tag: 'Whole', value: JSON.parse(payload) };
  } catch {
    return { _tag: 'Cut', text: payload };
  }
};

type Trace = AsyncResult.AsyncResult<TraceResponse, ApiFailure>;

const runFrom = (props: Props, trace: Trace): Run | undefined =>
  AsyncResult.isSuccess(trace)
    ? runIn(
        trace.value.events,
        props.job,
        props.row === undefined ? runOf(props.item).at : Date.parse(props.row.ts),
      )
    : undefined;

/**
 * The payload as it stands: what's typed, or what it starts from; undefined where there's nothing to send.
 */
const payloadOf = (props: Props, model: typeof Model.Type, trace: Trace): PayloadState | undefined => {
  if (model.edit?.item === props.item) return model.edit.state;
  const { schema } = props.job;
  if (props.item === NEW_RUN) return payloadState(blankPayload(schema), schema);
  const given = givenOf(runFrom(props, trace));
  return given._tag === 'Whole' ? payloadState(given.value, schema) : undefined;
};

export const RunPanel = Html.component({
  name: 'RunPanel',
  props: Props,
  model: Model,
  message: RunPanelMessage,
  events: RunPanelEvents,
  reads: { prefs: ConsoleKey },
  queries: {
    trace: {
      query: GetTrace,
      args: ({ props }) => {
        if (props.item === NEW_RUN || props.started !== undefined) return undefined;
        const { trace, at } = runOf(props.item);
        const moment = props.row === undefined ? at : Date.parse(props.row.ts);
        return { app: props.app, stage: props.stage, trace, ...(moment === undefined ? {} : { at: moment }) };
      },
      dropPrevious: true,
    },
  },
  // What was being written goes with the page: a message nobody sent isn't one to find later.
  restore: false,
}).make({
  init: () => ({ edit: null, review: null, error: null, span: null }),
  update: {
    Closed: ($) => $.emit(RunPanelEvents.Closed()),
    ToggledSpan: ($, { value }) => $.evolve({ span: (open) => (open === value ? null : value) }),
    ChangedPayload: ($, { message }) => {
      const state = payloadOf($.props, $.model, $.queries.trace);
      return state === undefined
        ? $.model
        : $.evolve({ edit: { item: $.props.item, state: payloadAfter(state, message) } });
    },
    ClickedReview: ($) => {
      const { item, job } = $.props;
      const state = payloadOf($.props, $.model, $.queries.trace);
      if (state === undefined) return $.model;
      const read = readPayload(state, job.schema);
      if (read.refused !== undefined) return $.model;
      const given = item === NEW_RUN ? undefined : givenOf(runFrom($.props, $.queries.trace));
      const { trace } = runOf(item);
      return $.evolve({
        error: null,
        review: {
          open: true,
          payload: read.value,
          from: given?._tag === 'Whole' ? { id: shortTraceId(trace), trace, value: given.value } : null,
        },
      });
    },
    ClosedReview: ($) =>
      $.model.review === null ? $.model : $.evolve({ review: { ...$.model.review, open: false } }),
    ConfirmedSend: ($) => {
      const { review } = $.model;
      if (review === null || !review.open) return $.model;
      const { app, stage, job } = $.props;
      const payload = JSON.stringify(review.payload);
      return $.evolve({ error: null }).run(
        SendJob.make({
          app,
          stage,
          kind: job.kind,
          name: job.name,
          payload: review.payload,
          ...(review.from === null ? {} : { rerunOf: review.from.trace }),
        }).pipe(
          Command.match({
            onSuccess: ({ trace }) => RunPanelMessage.SentJob({ trace, payload }),
            onFailure: (failure) => RunPanelMessage.FailedSend({ reason: failureMessage(failure) }),
          }),
        ),
      );
    },
    SentJob: ($, { trace, payload }) => {
      const { job } = $.props;
      const again = $.model.review?.from != null;
      const title = again
        ? `${job.kind === 'invoke' ? 'Called' : 'Queued'} ${job.name} again`
        : sendWords(job.kind).sent(job.name);
      return $.evolve({
        edit: null,
        review: $.model.review === null ? null : { ...$.model.review, open: false },
      })
        .send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: { id: `sent:${trace}`, title, type: 'success' },
        })
        .emit(RunPanelEvents.Started({ run: { trace, payload, at: Date.now() } }));
    },
    FailedSend: ($, { reason }) => $.evolve({ error: reason }),
  },
  view: (h, model) => {
    const { app, stage, job, item, reading } = h.props;
    const writing = item === NEW_RUN;
    const words = sendWords(job.kind);
    const state = payloadOf(h.props, model, h.queries.trace);
    const read = state === undefined ? undefined : readPayload(state, job.schema);
    const off = whyUnsendable(app, stage, job) ?? (reading ? 'Reading what it takes…' : read?.refused);
    const label = writing ? 'Review' : 'Run again';
    const icon = writing ? words.icon : 'play';
    const editor =
      state === undefined || read === undefined
        ? undefined
        : reading
          ? Skeleton(h, 'h-28 w-full').key('reading')
          : PayloadEditor(h, {
              title: 'Payload',
              help: writing ? writeHelp(job) : PAYLOAD_HELP,
              state,
              read,
              schema: job.schema,
              untouched: writing && model.edit?.item !== item,
              on: (message) => RunPanelMessage.ChangedPayload({ message }),
            });
    return h.div.class('contents').children(
      Inspector(h, {
        key: 'run',
        props: {
          item,
          title: writing ? words.heading(job.name) : 'Run',
          label: writing ? words.heading(job.name) : 'Run',
        },
        onEmit: { RequestedClose: () => RunPanelMessage.Closed() },
        slots: {
          actions: null,
          body: writing ? h.div.class('job-write').children(editor) : runBody(h, model, editor),
          foot:
            job.kind === 'cron' || state === undefined
              ? null
              : [
                  SendsOn(h, job, stage),
                  off === undefined
                    ? Button(h, { size: 's', variant: 'primary', icon })
                        .key('review')
                        .id(h.id('review'))
                        .on('click', RunPanelMessage.ClickedReview())
                        .children(label)
                    : WhyOff(h, {
                        key: 'off',
                        props: { label, why: off, icon, variant: 'primary' },
                      }),
                ],
        },
      }),
      model.review === null
        ? null
        : SendReview(h, {
            key: 'send',
            open: model.review.open,
            where: { app, stage },
            job,
            schemaName: schemaName(job.schema),
            payload: model.review.payload,
            from: model.review.from ?? undefined,
            running: h.isRunning(SendJob),
            error: model.error,
            returnTo: h.id('review'),
            onConfirm: RunPanelMessage.ConfirmedSend(),
            onClose: RunPanelMessage.ClosedReview(),
          }),
    );
  },
});

/** A section of the inspector, under a hairline of its own. */
const part = <C extends View.Children<Msg>, E extends View.Children<Msg> = never>(
  h: H,
  title: string,
  options: { readonly note?: string | undefined; readonly end?: E; readonly children: C },
) =>
  h.section
    .class('insp-section')
    .children(
      h.div
        .class('job-part-head')
        .children(
          h.h3.children(title),
          options.note === undefined ? null : h.span.class('t-secondary').children(options.note),
          options.end === undefined ? null : h.span.class('ml-auto').children(options.end),
        ),
      options.children,
    );

const PAYLOAD_HELP =
  'Edit it to run again with different input. It goes through like any other, and the review shows what changed.';

const writeHelp = (job: JobTarget): string => {
  const name = schemaName(job.schema);
  const checked =
    job.schema === undefined ? '' : `Checked against ${name ?? 'its schema'} before it’s sent. `;
  return `${checked}${afterSending(job)}`;
};

const runBody = (
  h: Html.H<Msg> & {
    readonly props: Props;
    readonly queries: { readonly trace: Trace };
    readonly reads: { readonly prefs: { readonly utc: boolean } };
  },
  model: typeof Model.Type,
  editor: View.Content<Msg> | undefined,
) => {
  const { app, here, job, item, row, started } = h.props;
  const { trace } = runOf(item);
  const head = (gist: string | undefined, facts: ReadonlyArray<View.Input<Msg>>) =>
    h.div.class('job-run-head').children(
      h.p.class('job-run-title').children(
        gist === undefined ? null : h.span.class('job-run-gist').children(gist),
        h.a
          .class('job-run-id')
          .attrs({ href: traceHref(app, here, trace, runOf(item).at, true, 'job'), title: trace })
          .children(shortTraceId(trace)),
      ),
      h.div
        .class('item-facts')
        .children(facts.filter((f) => f !== null).map((f, i) => h.span.key(String(i)).children(f))),
    );
  if (started !== undefined)
    return h.div
      .key('started')
      .class('job-run')
      .children(
        head(payloadGist(started.payload), [
          Status(h, 'pending', 'Queued'),
          'waiting for a worker',
          relTime(new Date(started.at).toISOString()),
        ]),
        part(h, 'Payload', {
          children: [PayloadCode(h, { payload: started.payload })],
        }),
      );
  const result = h.queries.trace;
  const failure = failureOf(result);
  const run = runFrom(h.props, result);
  const event = run?.event;
  const summary =
    row ??
    (event === undefined
      ? undefined
      : {
          ts: new Date(event.ts - event.dur).toISOString(),
          failed: event.status === 'error',
          dur: event.dur,
          rev: event.rev,
          recorded: false,
          ...(event.attempt === undefined ? {} : { attempt: event.attempt }),
          ...(event.next === undefined ? {} : { next: event.next }),
          ...(event.said === undefined ? {} : { said: event.said }),
          ...(event.payload === undefined ? {} : { payload: event.payload }),
        });
  if (summary === undefined)
    return failure !== undefined
      ? ErrorState(h, { key: 'failed', props: { title: 'Couldn’t load the run', failure, inline: true } })
      : AsyncResult.isSuccess(result)
        ? h.p.key('gone').class('t-secondary').children('None of its lines are in the logs any more.')
        : h.div
            .key('reading')
            .class('job-run')
            .attr('aria-hidden', 'true')
            .children(
              h.div.class('job-run-head').children(Skeleton(h, 'h-4 w-48'), Skeleton(h, 'h-3 w-64')),
              Skeleton(h, 'h-16 w-full'),
              Skeleton(h, 'h-40 w-full'),
            );
  const when = momentFormat(h.reads.prefs.utc, 'second');
  const status = runStatus(summary.failed, summary.next);
  const layout = run === undefined ? undefined : layoutTrace(run.events);
  const spans = layout?.byValue.size ?? 0;
  const at = Date.parse(summary.ts);
  const { said } = summary;
  const error = summary.failed && said !== undefined ? errorParts(said) : undefined;
  const kept = summary.recorded || spans > 1;
  const given = givenOf(run);
  return h.div
    .key(item)
    .class('job-run')
    .children(
      head(payloadGist(summary.payload), [
        Status(h, status.tone, status.word),
        job.kind === 'invoke' ? null : `attempt ${attemptOf(summary, job.attempts)}`,
        fmtMs(summary.dur),
        h.time.attrs({ datetime: summary.ts, title: when(summary.ts) }).children(relTime(summary.ts)),
      ]),
      error === undefined
        ? null
        : h.div
            .class('job-error')
            .children(
              h.b.children(error.name === undefined ? error.message : `${error.name}: ${error.message}`),
            ),
      summary.failed || said === undefined
        ? null
        : h.p.class('job-said').children(h.span.class('sr-only').children('It said: '), said),
      KeyValues(h, [
        ['Started', `${when(summary.ts)}${h.reads.prefs.utc ? ' UTC' : ''}`],
        [
          'Deployment',
          summary.rev === undefined
            ? null
            : h.a
                .class('link mono')
                .attrs({ href: deploymentHref(app, here, summary.rev), 'data-plain': '' })
                .children(shortId(summary.rev)),
        ],
      ]),
      part(h, 'Trace', {
        note: spans === 0 ? undefined : counted(spans, 'span'),
        end: [QuietLink(h, traceHref(app, here, trace, at, kept, 'job'), 'Open trace').key('open')],
        children: [
          layout !== undefined
            ? h.div
                .key('tree')
                .class('job-tree')
                .children(
                  SpanTree(h, {
                    layout,
                    open: model.span,
                    onToggle: (value) => RunPanelMessage.ToggledSpan({ value }),
                    href: traceHref(app, here, trace, at, kept, 'job'),
                  }),
                  spansNote(h, layout),
                )
            : failure !== undefined
              ? ErrorState(h, {
                  key: 'failed',
                  props: { title: 'Couldn’t load the trace', failure, inline: true },
                })
              : AsyncResult.isSuccess(result)
                ? h.p.key('gone').class('t-secondary').children('None of its lines are in the logs any more.')
                : h.div
                    .key('reading')
                    .class('job-tree')
                    .children(SpanTreeSkeleton(h, kept ? 4 : 1)),
        ],
      }),
      job.kind === 'cron'
        ? null
        : editor !== undefined
          ? h.section.key('payload').class('insp-section job-editor').children(editor)
          : AsyncResult.isInitial(result)
            ? part(h, 'Payload', { children: [Skeleton(h, 'h-24 w-full')] }).key('payload')
            : run === undefined
              ? null
              : part(h, 'Payload', {
                  children: [
                    given._tag === 'Cut'
                      ? h.div
                          .key('cut')
                          .children(
                            PayloadCode(h, { payload: given.text, cut: true }),
                            h.p
                              .class('job-note mt-2')
                              .children('Without the rest of it, it can’t be run again from here.'),
                          )
                      : h.p
                          .key('none')
                          .class('job-note')
                          .children(
                            job.logged
                              ? 'Its line doesn’t say what it was given.'
                              : [
                                  'Its config keeps payloads out of the logs (',
                                  h.code.class('mono').children('logPayload: false'),
                                  ').',
                                ],
                          ),
                  ],
                }).key('payload'),
    );
};
