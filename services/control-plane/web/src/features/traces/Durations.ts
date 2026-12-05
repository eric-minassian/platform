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
import { failureOf } from '#domain/errors';
import { fmtNum } from '#domain/format';
import { markersOf } from '#domain/markers';
import type { TimeSearch } from '#domain/time';
import { drawnWindow } from '#domain/view';
import { ChartEmpty, ChartFailed } from '../../charts/Legend.ts';
import { Scatter } from '../../charts/Scatter.ts';
import { ListDeployments } from '../../queries/deployments.ts';
import { ListTraces } from '../../queries/traces.ts';
import { type WindowArgs, windowArgs } from '../../queries/window.ts';
import { TraceKind } from '../../routes.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { Panel, SkeletonText } from '../../ui/parts.ts';
import { listArgs } from './TraceTable.ts';

const TimeSearchSchema = Schema.Struct({
  range: Schema.optional(Schema.String),
  from: Schema.optional(Schema.Finite),
  to: Schema.optional(Schema.Finite),
});

const HEIGHT = 200;

/** The page's time search a read's window came from. */
const timeOfWindow = (w: WindowArgs): TimeSearch =>
  w.from !== undefined && w.to !== undefined
    ? { from: Number(w.from), to: Number(w.to) }
    : { range: w.range };

const DurationsMessage = UiSchema.TaggedEnum({
  PickedPoint: { trace: Schema.String, at: Schema.Finite },
  ZoomedChart: { from: Schema.Finite, to: Schema.Finite },
});

export const DurationsEvents = UiSchema.TaggedEnum({
  /** A trace picked: its spans were kept (every dot's were), and what started it, for its page's shape. */
  Opened: { trace: Schema.String, at: Schema.Finite, kept: Schema.Boolean, kind: Schema.optional(TraceKind) },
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
    list: { query: ListTraces, args: listArgs },
  },
}).make({
  init: () => null,
  update: {
    PickedPoint: ($, { trace, at }) => {
      const read = AsyncResult.isSuccess($.queries.traces) ? $.queries.traces.value.value.traces : [];
      const kind = read.find((t) => t.trace === trace)?.kind;
      return $.emit(
        DurationsEvents.Opened({ trace, at, kept: true, ...(kind === undefined ? {} : { kind }) }),
      );
    },
    ZoomedChart: ($, { from, to }) => $.emit(DurationsEvents.Zoomed({ from, to })),
  },
  view: (h) => {
    const result = h.queries.traces;
    const read = AsyncResult.isSuccess(result) ? result.value : undefined;
    const stale = AsyncResult.isSuccess(result) && result.waiting;
    const traces = read?.value.traces ?? [];
    const failed = traces.filter((t) => t.failed).length;
    // Points are plotted against the window they were read for, dimmed, while a newer one loads: on
    // the new window's axis they'd crowd into the part the two share.
    const drawn = read === undefined ? h.props.time : timeOfWindow(read.window);
    const window = drawnWindow(drawn, read?.at ?? 0);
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
      // From the first paint, its counts shimmering until they're read: on a phone the legend takes
      // a line of its own under the title, which arriving with the points would push the list down.
      // A failed read keeps its line, empty.
      actions: [
        h.ul
          .class('legend')
          .attrs({ 'aria-label': 'Legend', 'aria-hidden': failure !== undefined ? 'true' : undefined })
          .style({ visibility: failure !== undefined ? 'hidden' : undefined })
          .children(
            h.li
              .class('legend-item')
              .children(
                h.span
                  .class('legend-swatch')
                  .attr('data-mark', 'dot')
                  .style({ background: 'var(--chart-1)' }),
                read === undefined
                  ? h.span
                      .class('tabular')
                      .children(
                        SkeletonText(h, `000 ${h.props.f.kind === 'view' ? 'page views' : 'succeeded'}`),
                      )
                  : h.span
                      .class('tabular')
                      .children(
                        `${fmtNum(traces.length - failed)}${read.value.truncated ? '+' : ''} ${h.props.f.kind === 'view' ? 'page views' : 'succeeded'}`,
                      ),
              ),
            h.li
              .class('legend-item')
              .children(
                h.span.class('legend-swatch').attr('data-mark', 'dot').style({ background: 'var(--s5xx)' }),
                read === undefined
                  ? h.span.class('tabular').children(SkeletonText(h, '00 failed'))
                  : h.span.class('tabular').children(`${fmtNum(failed)} failed`),
              ),
          ),
      ],
      children: [
        failure !== undefined
          ? // The list under it is read from the same place: when it failed too (or hasn't answered),
            // it says so, once, and the chart keeps its frame, quiet.
            AsyncResult.isSuccess(h.queries.list)
            ? ChartFailed(h, { height: HEIGHT, title: "Couldn't load the durations", failure })
            : ChartEmpty(h, { height: HEIGHT, message: null })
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
                moving: drawn.to === undefined,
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
