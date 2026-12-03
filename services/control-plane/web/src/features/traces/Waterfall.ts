/**
 * A trace's spans as a waterfall: each call nested under its caller, its bar
 * on one time axis from the trace's start, errors marked where they happened.
 * It's a tree grid on the kit `VirtualList`, so a trace of thousands of spans
 * scrolls smoothly: ↑ and ↓ move the selected span, → opens a span or goes to
 * its first call, ← closes it or goes to its caller, Home and End go to the
 * ends. The page owns which span is selected (its detail is in the split
 * panel); this owns which are open.
 */
import { SLOW_TRACE_MS, TRACE_SAMPLE_RATE, type TelemetryEvent } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { VirtualList, type VirtualListScrollTo } from 'effect/ui/kit';
import { fmtMs, fmtNum } from '#domain/format';
import { layoutTrace, type TraceLayout, type TraceSpan } from '#domain/trace';
import { linearAxis, tickLabel } from '../../charts/axis.ts';
import { GetTrace } from '../../queries/traces.ts';
import { Icon } from '../../ui/Icon.ts';
import { IconButton, Panel } from '../../ui/parts.ts';

/** A row's height. */
export const SPAN_ROW = 32;

/** What each family of calls draws in, so a trace reads by what it waited on. */
const SPAN_COLORS: Readonly<Record<string, string>> = {
  db: 'var(--chart-4)',
  fetch: 'var(--chart-3)',
  storage: 'var(--chart-5)',
  queue: 'var(--chart-6)',
  email: 'var(--chart-2)',
  realtime: 'var(--chart-8)',
};

const ROOT_FAMILY: Readonly<Record<string, string>> = { req: 'request', job: 'job', view: 'page view' };
/** The legend's order after the trace's own kind (which leads): the families, then the rest. */
const FAMILY_ORDER = [...Object.keys(SPAN_COLORS), 'other', 'failed'];

/** What a span's colour stands for: its root's kind, or the family of its call (`db.query` is `db`). */
export function spanFamily(s: Pick<TraceSpan, 'op' | 'failed' | 'event'>): string {
  if (s.failed) return 'failed';
  if (s.event.t !== 'span') return ROOT_FAMILY[s.event.t] ?? s.event.t;
  const family = s.op.split('.')[0] ?? '';
  return family in SPAN_COLORS ? family : 'other';
}

/**
 * A span's bar colour: the request, job or page view in the first chart colour, its calls by
 * family, anything else slate, and a failure red.
 */
export function spanColor(s: Pick<TraceSpan, 'op' | 'failed' | 'event'>): string {
  if (s.failed) return 'var(--bad-mark)';
  if (s.event.t !== 'span') return 'var(--chart-1)';
  return SPAN_COLORS[s.op.split('.')[0] ?? ''] ?? 'var(--chart-slate)';
}

/** How a span's status reads: a request's code, else OK or Failed. */
export const statusWord = (s: TraceSpan): string =>
  s.event.t === 'req' ? s.status : s.failed ? 'Failed' : 'OK';

/** The spans drawn, depth first, leaving out the calls of a closed span. */
export function visibleSpans(spans: ReadonlyArray<TraceSpan>, collapsed: ReadonlySet<string>): TraceSpan[] {
  const out: TraceSpan[] = [];
  const walk = (list: ReadonlyArray<TraceSpan>) => {
    for (const s of list) {
      out.push(s);
      if (s.children !== undefined && !collapsed.has(s.value)) walk(s.children);
    }
  };
  walk(spans);
  return out;
}

/** The spans that have calls under them, which open and close. */
const branchesOf = (layout: TraceLayout): string[] =>
  [...layout.byValue.values()].filter((s) => s.children !== undefined).map((s) => s.value);

const tickMs = tickLabel(fmtMs);

const layoutOf = (
  result: AsyncResult.AsyncResult<{ readonly events: ReadonlyArray<TelemetryEvent> }, unknown>,
) => (AsyncResult.isSuccess(result) ? layoutTrace(result.value.events) : undefined);

/** The closed spans with `value` opened, or closed. */
const toggled = (collapsed: ReadonlyArray<string>, value: string): ReadonlyArray<string> =>
  collapsed.includes(value) ? collapsed.filter((v) => v !== value) : [...collapsed, value];

/** What a key does on the tree: select another span, or open or close the selected one. */
export type KeyMove =
  | { readonly _tag: 'Select'; readonly value: string }
  | { readonly _tag: 'Toggle'; readonly value: string };

/**
 * A key on the tree, from the selected span (the root when none is): ↑ ↓ Home End move, → opens a
 * closed span or goes to its first call, ← closes an open one or goes to its caller, Enter and
 * Space select it. Undefined when the key does nothing there.
 */
export function keyMove(
  layout: TraceLayout,
  collapsed: ReadonlyArray<string>,
  selected: string | null,
  key: string,
): KeyMove | undefined {
  const closed = new Set(collapsed);
  const rows = visibleSpans(layout.spans, closed);
  const current = selected ?? layout.root?.value ?? null;
  const at = current === null ? -1 : rows.findIndex((s) => s.value === current);
  const span = rows[at];
  const select = (s: TraceSpan | undefined): KeyMove | undefined =>
    s === undefined || s.value === current ? undefined : { _tag: 'Select', value: s.value };
  if (key === 'ArrowDown') return select(rows[Math.min(at + 1, rows.length - 1)]);
  if (key === 'ArrowUp') return select(rows[Math.max(at - 1, 0)]);
  if (key === 'Home') return select(rows[0]);
  if (key === 'End') return select(rows.at(-1));
  if (span === undefined) return undefined;
  if (key === 'Enter' || key === ' ') return { _tag: 'Select', value: span.value };
  if (key === 'ArrowRight') {
    if (span.children === undefined) return undefined;
    return closed.has(span.value) ? { _tag: 'Toggle', value: span.value } : select(span.children[0]);
  }
  if (key === 'ArrowLeft') {
    if (span.children !== undefined && !closed.has(span.value)) return { _tag: 'Toggle', value: span.value };
    const parent = span.event.parent === undefined ? undefined : layout.byValue.get(span.event.parent);
    return select(parent);
  }
  return undefined;
}

const WaterfallMessage = UiSchema.TaggedEnum({
  ClickedSpan: { value: Schema.String },
  ClickedToggle: { value: Schema.String },
  ClickedExpandAll: {},
  ClickedCollapseAll: {},
  PressedKey: { key: Schema.String },
});

export const WaterfallEvents = UiSchema.TaggedEnum({ Selected: { value: Schema.String } });

export const Waterfall = Html.component({
  name: 'Waterfall',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    trace: Schema.String,
    at: Schema.optional(Schema.Finite),
    /** The selected span (the trace's root when none is). */
    selected: Schema.NullOr(Schema.String),
  }),
  model: Schema.Struct({
    /** Spans whose calls are hidden: traces are short enough to open whole. */
    collapsed: Schema.Array(Schema.String),
    scrollTo: Schema.NullOr(Schema.Any as Schema.Codec<VirtualListScrollTo, VirtualListScrollTo>),
    seq: Schema.Finite,
  }),
  message: WaterfallMessage,
  events: WaterfallEvents,
  queries: {
    trace: {
      query: GetTrace,
      args: ({ props }) => ({
        app: props.app,
        stage: props.stage,
        trace: props.trace,
        ...(props.at === undefined ? {} : { at: props.at }),
      }),
    },
  },
  restore: (model) => ({ ...model, scrollTo: null }),
}).make({
  init: () => ({ collapsed: [], scrollTo: null, seq: 0 }),
  update: {
    ClickedSpan: ($, { value }) => $.emit(WaterfallEvents.Selected({ value })),
    ClickedToggle: ($, { value }) => $.evolve({ collapsed: (list) => toggled(list, value) }),
    ClickedExpandAll: ($) => $.evolve({ collapsed: [] }),
    ClickedCollapseAll: ($) => {
      const layout = layoutOf($.queries.trace);
      return layout === undefined ? $.model : $.evolve({ collapsed: branchesOf(layout) });
    },
    PressedKey: ($, { key }) => {
      const layout = layoutOf($.queries.trace);
      const move =
        layout === undefined ? undefined : keyMove(layout, $.model.collapsed, $.props.selected, key);
      if (move === undefined) return $.model;
      if (move._tag === 'Toggle') return $.evolve({ collapsed: (list) => toggled(list, move.value) });
      return $.evolve({
        scrollTo: { target: { _tag: 'Key', key: move.value }, align: 'nearest', id: $.model.seq + 1 },
        seq: (n) => n + 1,
      }).emit(WaterfallEvents.Selected({ value: move.value }));
    },
  },
  view: (h, model) => {
    const result = h.queries.trace;
    if (!AsyncResult.isSuccess(result)) return h.div;
    const layout = layoutTrace(result.value.events);
    const collapsed = new Set(model.collapsed);
    const rows = visibleSpans(layout.spans, collapsed);
    const selected = h.props.selected ?? layout.root?.value ?? null;
    // Round ticks over the whole trace: the axis runs on to the first one at or past its end.
    const axis = linearAxis(layout.total, { intervals: 4 });
    const span = axis.domain[1] - axis.domain[0] || 1;
    const pct = (ms: number) => `${((ms - axis.domain[0]) / span) * 100}%`;
    const errors = layout.lines.filter((l) => l.event.t === 'err');
    const marks = errors.map((e) =>
      h.span
        .key(e.key)
        .class('wf-mark')
        .attr('title', e.text)
        .style({ left: pct(e.at) }),
    );
    const branches = branchesOf(layout);
    const spanCount = layout.byValue.size;
    const kept = [...layout.byValue.values()].some((s) => s.event.t === 'span');
    const unrecorded = layout.root?.unrecorded;
    // A page view and the requests its page made are always written; the note is about a call's own spans.
    const view = layout.root?.event.t === 'view';
    const rowId = (value: string) => h.id('span', value);
    const intervals = Math.max(1, axis.ticks.length - 1);
    // What the bars' colours stand for: the trace's own kind first, its calls' families, then failures.
    const families = new Map<string, string>();
    for (const s of layout.byValue.values()) {
      const family = spanFamily(s);
      if (!families.has(family)) families.set(family, spanColor(s));
    }
    const legendOrder = (family: string) => {
      const i = FAMILY_ORDER.indexOf(family);
      return i < 0 ? -1 : i;
    };
    const ordered = [...families].toSorted(([a], [b]) => legendOrder(a) - legendOrder(b));
    const legend =
      families.size < 2
        ? null
        : h.ul
            .class('legend wf-legend max-md:hidden')
            .attr('aria-label', 'Span colours')
            .children(
              ordered.map(([family, color]) =>
                h.li
                  .key(family)
                  .class('legend-item')
                  .children(h.span.class('legend-swatch').style({ background: color }), family),
              ),
            );
    return Panel(h, {
      title: 'Spans',
      description: `${fmtNum(spanCount)} ${spanCount === 1 ? 'span' : 'spans'} over ${fmtMs(layout.total)}`,
      flush: true,
      actions:
        branches.length === 0
          ? legend === null
            ? undefined
            : [legend]
          : [
              legend,
              IconButton(h, { icon: 'treeview-expand', label: 'Expand all spans', size: 's' }).on(
                'click',
                WaterfallMessage.ClickedExpandAll(),
              ),
              IconButton(h, { icon: 'treeview-collapse', label: 'Collapse all spans', size: 's' }).on(
                'click',
                WaterfallMessage.ClickedCollapseAll(),
              ),
            ],
      children: [
        h.div.class('wf-scroll').children(
          h.div
            .class('wf')
            .style({ '--wf-intervals': String(intervals) })
            .children(
              h.div
                .class('wf-head')
                .attr('aria-hidden', 'true')
                .children(
                  h.span('Span'),
                  h.span.class('text-right').children('Duration'),
                  h.span.class('wf-axis').children(
                    axis.ticks.map((t, i) =>
                      h.span
                        .key(String(t))
                        .class('wf-tick')
                        .attr(
                          'data-edge',
                          i === 0 ? 'start' : i === axis.ticks.length - 1 ? 'end' : undefined,
                        )
                        .style({ left: pct(t) })
                        .children(tickMs(t)),
                    ),
                  ),
                ),
              VirtualList(h, {
                props: {
                  itemSize: SPAN_ROW,
                  measure: false,
                  keys: rows.map((s) => s.value),
                  overscan: 12,
                  initialCount: 30,
                  ...(model.scrollTo === null ? {} : { scrollTo: model.scrollTo }),
                },
                onEmit: { Scrolled: () => undefined },
                view: (list) =>
                  list
                    .table(
                      list.viewport(
                        h.div.class('wf-viewport').attrs({
                          role: 'treegrid',
                          'aria-label': 'Spans of this trace',
                          'aria-activedescendant': selected === null ? undefined : rowId(selected),
                          'aria-keyshortcuts': 'ArrowUp ArrowDown ArrowLeft ArrowRight Home End',
                        }),
                      ),
                    )
                    // Focusable whether or not it overflows: the keys move the selection.
                    .attr('tabindex', '0')
                    .on(
                      'keydown',
                      ({ key }) =>
                        key === 'ArrowDown' ||
                        key === 'ArrowUp' ||
                        key === 'ArrowLeft' ||
                        key === 'ArrowRight' ||
                        key === 'Home' ||
                        key === 'End' ||
                        key === 'Enter' ||
                        key === ' '
                          ? WaterfallMessage.PressedKey({ key })
                          : undefined,
                      { preventDefault: true },
                    )
                    .children(
                      list.list(h.div.class('wf-rows').attr('role', 'presentation')).children(
                        list.items.map((index) => {
                          const s = rows[index]!;
                          const open = s.children !== undefined && !collapsed.has(s.value);
                          const pick = WaterfallMessage.ClickedSpan({ value: s.value });
                          return list
                            .item({ element: h.div.key(s.value), index })
                            .id(rowId(s.value))
                            .class('wf-row')
                            .attrs({
                              role: 'row',
                              'aria-level': String(s.depth + 1),
                              'aria-expanded': s.children === undefined ? undefined : open ? 'true' : 'false',
                              'aria-selected': s.value === selected ? 'true' : 'false',
                              'aria-label': `${s.label}, ${statusWord(s)}, starts at +${fmtMs(s.start)}, takes ${fmtMs(s.duration)}`,
                              'data-failed': s.failed ? '' : undefined,
                            })
                            .children(
                              h.span
                                .class('wf-name')
                                .attr('role', 'rowheader')
                                .style({ paddingLeft: `${s.depth}rem` })
                                .children(
                                  s.children === undefined
                                    ? h.span.class('wf-toggle').attr('aria-hidden', 'true')
                                    : h.span
                                        .class('wf-toggle')
                                        .attrs({ 'aria-hidden': 'true', 'data-open': open ? '' : undefined })
                                        .on('click', WaterfallMessage.ClickedToggle({ value: s.value }))
                                        .children(Icon(h, 'angle-right', 's')),
                                  h.span
                                    .class('wf-label')
                                    .on('click', pick)
                                    .children(
                                      h.span.class('wf-op').children(s.op),
                                      h.span.class('truncate').children(s.name),
                                    ),
                                ),
                              h.span
                                .class('wf-dur tabular')
                                .attr('role', 'gridcell')
                                .on('click', pick)
                                .children(fmtMs(s.duration)),
                              h.span
                                .class('wf-track')
                                .attr('role', 'gridcell')
                                .on('click', pick)
                                .children(
                                  h.span.class('wf-bar').style({
                                    left: pct(s.start),
                                    width: `max(2px, ${(s.duration / span) * 100}%)`,
                                    background: spanColor(s),
                                  }),
                                  marks,
                                ),
                            );
                        }),
                      ),
                    ),
              }),
            ),
        ),
        !kept && !view
          ? h.div
              .class('panel-footer t-small t-secondary')
              .children(
                `This trace’s spans were not kept${
                  unrecorded === undefined
                    ? ''
                    : ` (${fmtNum(unrecorded.calls)} ${unrecorded.calls === 1 ? 'call' : 'calls'}, ${fmtMs(unrecorded.ms)})`
                }. Spans are kept for failures, for requests and jobs taking ${SLOW_TRACE_MS / 1000}s or longer, and for 1 in ${Math.round(1 / TRACE_SAMPLE_RATE)} traces.`,
              )
          : null,
      ],
    });
  },
});
