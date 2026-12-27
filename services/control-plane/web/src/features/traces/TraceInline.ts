/**
 * A request, run or page view opened in place, under its row in Logs: its trace's id, deployment and
 * moment, the ways on from it (its route alone, its job, the visit it was part of, the issue it's an
 * occurrence of), and everything it did (`SpanTree`).
 */
import '../logs/rows.css';
import { SLOW_TRACE_MS, TRACE_SAMPLE_RATE, TraceSummary } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureOf } from '#domain/errors';
import { fmtMs, momentFormat, plural, shortId, shortTraceId } from '#domain/format';
import { sourceOfKind } from '#domain/logs';
import { layoutTrace, type TraceLayout } from '#domain/trace';
import { deploymentHref, Here, traceHref } from '../../links.ts';
import { GetTrace } from '../../queries/trace.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { Icon, type IconName } from '../../ui/Icon.ts';
import { Button } from '../../ui/parts.ts';
import { guessSpans } from './remembered.ts';
import { SpanTree, SpanTreeSkeleton } from './SpanTree.ts';
import { waysOf } from './ways.ts';

const TraceInlineMessage = UiSchema.TaggedEnum({
  ToggledSpan: { value: Schema.String },
  ClickedRoute: {},
});

export const TraceInlineEvents = UiSchema.TaggedEnum({
  /** Narrow the list to the row's route. */
  Filtered: { route: Schema.String },
});

export const TraceInline = Html.component({
  name: 'TraceInline',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    here: Here,
    row: TraceSummary,
    /** The list is this row's route alone already. */
    narrowed: Schema.Boolean,
  }),
  model: Schema.Struct({
    /** The span whose attributes are shown. */
    open: Schema.NullOr(Schema.String),
  }),
  message: TraceInlineMessage,
  events: TraceInlineEvents,
  reads: { prefs: ConsoleKey },
  queries: {
    trace: {
      query: GetTrace,
      args: ({ props }) => ({
        app: props.app,
        stage: props.stage,
        trace: props.row.trace,
        at: Date.parse(props.row.ts),
      }),
    },
  },
}).make({
  init: () => ({ open: null }),
  update: {
    ToggledSpan: ($, { value }) => $.evolve({ open: (open) => (open === value ? null : value) }),
    ClickedRoute: ($) => $.emit(TraceInlineEvents.Filtered({ route: $.props.row.name })),
  },
  view: (h, model) => {
    const { app, stage, here, row, narrowed } = h.props;
    const result = h.queries.trace;
    const layout =
      AsyncResult.isSuccess(result) && result.value.events.length > 0
        ? layoutTrace(result.value.events)
        : undefined;
    const kept = row.kind === 'view' || row.recorded;
    const href = traceHref(app, here, row.trace, Date.parse(row.ts), kept, row.kind);
    const way = (to: string, icon: IconName, label: string) =>
      h.a
        .key(label)
        .class('btn')
        .attrs({ href: to, 'data-size': 'xs', 'data-variant': 'link' })
        .children(h.span.class('inline-flex').children(Icon(h, icon, 's')), label);
    const space = row.name.indexOf(' ');
    return h.div.class('logs-open').children(
      h.div.class('logs-open-head').children(
        h.p.class('logs-open-meta').children(
          h.span.children(
            'trace ',
            h.a.class('link mono').attrs({ href, title: row.trace }).children(shortTraceId(row.trace)),
          ),
          row.rev === undefined
            ? null
            : h.a
                .class('link mono')
                .attrs({ href: deploymentHref(app, here, row.rev), 'data-plain': '' })
                .children(shortId(row.rev)),
          h.span.children(sourceOfKind(row.kind)),
          h.span
            .class('tabular')
            .children(momentFormat(h.reads.prefs.utc, 'ms')(row.ts), h.reads.prefs.utc ? ' UTC' : ''),
        ),
        h.div.class('logs-open-ways').children(
          row.kind === 'req' && !narrowed
            ? Button(h, { size: 'xs', variant: 'link', icon: 'list-filter' })
                .on('click', TraceInlineMessage.ClickedRoute())
                .children('Only this route')
            : null,
          waysOf(app, here, {
            job:
              row.kind !== 'job'
                ? undefined
                : {
                    kind: row.name.slice(0, space),
                    name: row.name.slice(space + 1),
                    dead: row.next === 'dead',
                  },
            layout,
          }).map((w) => way(w.href, w.icon, w.label)),
          way(href, 'chart-gantt', 'Open the trace'),
        ),
      ),
      AsyncResult.isInitial(result)
        ? SpanTreeSkeleton(h, kept ? guessSpans(app, stage, row.name) + 1 : 2)
        : AsyncResult.isSuccess(result)
          ? layout === undefined
            ? h.p.class('logs-open-note').children('None of its lines are in the logs any more.')
            : [
                SpanTree(h, {
                  layout,
                  open: model.open,
                  onToggle: (value) => TraceInlineMessage.ToggledSpan({ value }),
                  href,
                }),
                spansNote(h, layout),
              ]
          : ErrorState(h, {
              key: 'error',
              props: {
                title: 'Couldn’t load the trace',
                inline: true,
                ...(failureOf(result) === undefined ? {} : { failure: failureOf(result)! }),
              },
            }),
    );
  },
});

/** Under a tree of one bar: that what it called wasn't kept, and which traces keep theirs. */
export const spansNote = <M>(h: Html.H<M>, layout: TraceLayout): View.Content<M> | null => {
  const calls = layout.root?.unrecorded;
  if (calls === undefined || [...layout.byValue.values()].some((s) => s.event.t === 'span')) return null;
  return h.p
    .class('logs-open-note')
    .children(
      `It made ${plural(calls.calls, 'call')} (${fmtMs(calls.ms)}) whose spans weren’t kept. Spans are kept for failures, for anything taking ${SLOW_TRACE_MS / 1000}s or longer, and for 1 in ${Math.round(1 / TRACE_SAMPLE_RATE)} of the rest.`,
    );
};
