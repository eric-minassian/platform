/**
 * Requests, jobs and page views that started traces: their durations over
 * time and a list, filtered by kind, route, job, outcome, duration, and
 * whether their spans were kept. Failed and slow ones always keep them, so a
 * slow outlier opens into a full waterfall. The filters live in the URL (`f`).
 */
import { SLOW_TRACE_MS, TRACE_SAMPLE_RATE, TraceFilters } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { zoomTo } from '#domain/time';
import { Durations } from '../../../features/traces/Durations.ts';
import { TraceFilterBar } from '../../../features/traces/TraceFilterBar.ts';
import { TraceTable } from '../../../features/traces/TraceTable.ts';
import { pageTitle, stageOf, timeOf } from '../../../links.ts';
import { GetAppSummary } from '../../../queries/apps.ts';
import { GetDeployment } from '../../../queries/deployments.ts';
import { hasTraceFilters } from '../../../queries/traces.ts';
import { windowArgs } from '../../../queries/window.ts';
import { AppRoute, TraceKind } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { Page } from '../../../ui/Page.ts';
import { PageHeader } from '../../../ui/parts.ts';

const TracesRoute = AppRoute.subset(['Traces']);
type TracesRoute = typeof TracesRoute.Type;

const TracesMessage = UiSchema.TaggedEnum({
  ChangedFilters: { f: TraceFilters },
  OpenedTrace: {
    trace: Schema.String,
    at: Schema.Finite,
    kept: Schema.Boolean,
    kind: Schema.optional(TraceKind),
  },
  ZoomedChart: { from: Schema.Finite, to: Schema.Finite },
});

export const TracesPage = Html.component({
  name: 'TracesPage',
  props: Schema.Struct({ route: TracesRoute }),
  model: Schema.Null,
  message: TracesMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
    live: {
      query: GetDeployment,
      args: ({ props, queries }) => {
        if (!AsyncResult.isSuccess(queries.summary)) return undefined;
        const stage = stageOf(props.route);
        const id = queries.summary.value.stages.find((s) => s.stage === stage)?.currentDeployment;
        return id === undefined ? undefined : { id };
      },
    },
  },
}).make({
  init: () => null,
  update: {
    ChangedFilters: ($, { f }) =>
      $.run(
        Router.patchSearch(
          TracesRoute,
          $.props.route,
          { f: hasTraceFilters(f) ? f : undefined },
          { history: 'push' },
        ).pipe(Command.asNoop),
      ),
    ZoomedChart: ($, { from, to }) =>
      $.run(
        Router.patchSearch(TracesRoute, $.props.route, zoomTo(from, to), { history: 'push' }).pipe(
          Command.asNoop,
        ),
      ),
    OpenedTrace: ($, { trace, at, kept, kind }) => {
      // The trace's moment narrows the read of its events to the half hour around it.
      const { params, search } = $.props.route;
      return $.run(
        Router.push(
          AppRoute,
          AppRoute.Trace({
            params: { app: params.app, trace },
            // What the list knew of it, as its link says, so its page opens in its shape.
            search: {
              stage: search.stage,
              range: search.range,
              from: search.from,
              to: search.to,
              at,
              kept,
              kind,
            },
          }),
        ).pipe(Command.asNoop),
      );
    },
  },
  head: ({ props }) => [Head.title(pageTitle('Traces', props.route))],
  view: (h) => {
    const { route } = h.props;
    const app = route.params.app;
    const stage = stageOf(route);
    const time = timeOf(route);
    const f = route.search.f ?? {};
    const live = AsyncResult.isSuccess(h.queries.live) ? h.queries.live.value : undefined;
    return Page(h, {
      children: [
        PageHeader(h, {
          title: 'Traces',
          description: `Spans are kept for failed requests and jobs, for those taking ${SLOW_TRACE_MS / 1000}s or longer, and for 1 in ${Math.round(1 / TRACE_SAMPLE_RATE)} traces.`,
        }),
        TraceFilterBar(h, {
          key: 'filters',
          props: {
            app,
            stage,
            window: windowArgs(time, h.reads.prefs.refreshMs),
            f,
            views: live === undefined ? null : live.manifest?.analytics !== undefined,
          },
          onEmit: { Changed: ({ f: next }) => TracesMessage.ChangedFilters({ f: next }) },
        }),
        Durations(h, {
          key: 'durations',
          props: { app, stage, time, f },
          onEmit: {
            Opened: (opened) => TracesMessage.OpenedTrace(opened),
            Zoomed: ({ from, to }) => TracesMessage.ZoomedChart({ from, to }),
          },
        }),
        TraceTable(h, {
          key: 'list',
          props: { app, stage, time, f },
          onEmit: { Opened: (opened) => TracesMessage.OpenedTrace(opened) },
        }),
      ],
    });
  },
});
