/**
 * Traces with spans over the window, by duration: one dot each, failed ones
 * red. The newest few hundred would cover only minutes, so it reads the kept
 * ones (failed, slow, sampled) across the whole window. Picking a dot opens
 * its trace; a drag zooms the page's window.
 */
import { TraceFilters } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureMessage, failureOf } from '#domain/errors';
import { fmtNum } from '#domain/format';
import { markersOf } from '#domain/markers';
import { drawnWindow } from '#domain/view';
import { Scatter } from '../../charts/Scatter.ts';
import { ListDeployments } from '../../queries/deployments.ts';
import { ListTraces } from '../../queries/traces.ts';
import { windowArgs } from '../../queries/window.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { Panel } from '../../ui/parts.ts';

const TimeSearchSchema = Schema.Struct({
  range: Schema.optional(Schema.String),
  from: Schema.optional(Schema.Finite),
  to: Schema.optional(Schema.Finite),
});

const HEIGHT = 200;

const DurationsMessage = UiSchema.TaggedEnum({
  PickedPoint: { trace: Schema.String, at: Schema.Finite },
  ZoomedChart: { from: Schema.Finite, to: Schema.Finite },
});

export const DurationsEvents = UiSchema.TaggedEnum({
  Opened: { trace: Schema.String, at: Schema.Finite },
  Zoomed: { from: Schema.Finite, to: Schema.Finite },
});

export const Durations = Html.component({
  name: 'TraceDurations',
  props: Schema.Struct({ app: AppName, stage: StageName, time: TimeSearchSchema, f: TraceFilters }),
  model: Schema.Null,
  message: DurationsMessage,
  events: DurationsEvents,
  reads: { prefs: ConsoleKey },
  queries: {
    traces: {
      query: ListTraces,
      args: ({ props, reads }) => ({
        app: props.app,
        stage: props.stage,
        window: windowArgs(props.time, reads.prefs.refreshMs),
        f: { ...props.f, recorded: true },
        limit: 1000,
      }),
    },
    deployments: { query: ListDeployments, args: ({ props }) => ({ app: props.app, stage: props.stage }) },
  },
}).make({
  init: () => null,
  update: {
    PickedPoint: ($, { trace, at }) => $.emit(DurationsEvents.Opened({ trace, at })),
    ZoomedChart: ($, { from, to }) => $.emit(DurationsEvents.Zoomed({ from, to })),
  },
  view: (h) => {
    const result = h.queries.traces;
    const read = AsyncResult.isSuccess(result) ? result.value : undefined;
    const stale = AsyncResult.isSuccess(result) && result.waiting;
    const traces = read?.value.traces ?? [];
    const failed = traces.filter((t) => t.failed).length;
    // Points are plotted against the window they were read for, even while a newer one loads.
    const window = drawnWindow(h.props.time, read?.at ?? 0);
    const markers = AsyncResult.isSuccess(h.queries.deployments)
      ? markersOf(h.queries.deployments.value)
      : [];
    const failure = read === undefined ? failureOf(result) : undefined;
    return Panel(h, {
      title: 'Duration',
      description:
        h.props.f.kind === 'view'
          ? 'Page views by time to first paint: pick one to open it, drag to zoom'
          : 'Traces with spans, failed, slow and sampled: pick one to open it, drag to zoom',
      dimmed: stale,
      actions:
        read === undefined
          ? undefined
          : [
              h.ul
                .class('legend')
                .attr('aria-label', 'Legend')
                .children(
                  h.li
                    .class('legend-item')
                    .children(
                      h.span
                        .class('legend-swatch')
                        .attr('data-mark', 'dot')
                        .style({ background: 'var(--chart-1)' }),
                      h.span
                        .class('tabular')
                        .children(
                          `${fmtNum(traces.length - failed)}${read.value.truncated ? '+' : ''} ${h.props.f.kind === 'view' ? 'page views' : 'succeeded'}`,
                        ),
                    ),
                  h.li
                    .class('legend-item')
                    .children(
                      h.span
                        .class('legend-swatch')
                        .attr('data-mark', 'dot')
                        .style({ background: 'var(--s5xx)' }),
                      h.span.class('tabular').children(`${fmtNum(failed)} failed`),
                    ),
                ),
            ],
      children: [
        failure !== undefined
          ? h.div
              .class('chart-empty')
              .attr('role', 'alert')
              .style({ height: `${HEIGHT}px` })
              .children(failureMessage(failure))
          : Scatter(
              h,
              {
                points: traces.map((t) => ({
                  id: t.trace,
                  at: Date.parse(t.ts),
                  ms: t.dur,
                  failed: t.failed,
                  label: t.name,
                })),
                from: window.from,
                to: window.to,
                height: HEIGHT,
                ariaLabel: 'Trace durations over time',
                utc: h.reads.prefs.utc,
                markers,
              },
              {
                loading: read === undefined,
                empty: 'No traces with spans in this range',
                onPick: (trace, at) => DurationsMessage.PickedPoint({ trace, at }),
                onZoom: (from, to) => DurationsMessage.ZoomedChart({ from, to }),
              },
            ),
      ],
    });
  },
});
