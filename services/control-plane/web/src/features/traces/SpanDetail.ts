/**
 * One span of a trace, in the split panel under (or beside) the waterfall:
 * what it was and how it ended, when it started and how long it took, the
 * calls it made but didn't keep, a page view's facts in words (its page and
 * session, where it came from and on what), every other attribute it
 * carried, and the errors thrown in it with their stacks.
 */
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { countryFlag } from '#domain/analytics';
import { fmtMs, fmtNum } from '#domain/format';
import {
  layoutTrace,
  type SpanEventOf,
  type TraceLayout,
  type TraceLine,
  type TraceSpan,
} from '#domain/trace';
import { type Here, sessionHref } from '../../links.ts';
import { GetTrace } from '../../queries/traces.ts';
import { KeyValues, StatusChip } from '../../ui/parts.ts';
import { SplitPanel } from '../../ui/SplitPanel.ts';
import { valueLabel } from '../analytics/parts.ts';
import { stackFrames } from '../logs/StackTrace.ts';
import { spanColor, statusWord } from './Waterfall.ts';

/** Fields every event has, or that the span's facts already show. */
const SHOWN = new Set([
  '_p',
  'app',
  'stage',
  'trace',
  'span',
  'parent',
  't',
  'ts',
  'dur',
  'start',
  'rev',
  'stack',
]);
const SHOWN_BY_KIND: Record<SpanEventOf['t'], readonly string[]> = {
  req: ['method', 'route', 'status', 'calls', 'callMs'],
  job: ['kind', 'name', 'status', 'calls', 'callMs'],
  span: ['op', 'name', 'status'],
  // Its facts say these in words; the rest are the ingest's own bookkeeping.
  view: [
    'path',
    'route',
    'view',
    'sid',
    'n',
    'ref',
    'ch',
    'us',
    'um',
    'uc',
    'country',
    'dev',
    'br',
    'os',
    'sw',
    'user',
    'ttfb',
    'fcp',
    'vis',
    'entry',
    'nv',
    'nu',
    'sb',
    'unb',
  ],
};

const ROOT_KIND: Record<SpanEventOf['t'], string> = {
  req: 'Request',
  job: 'Job',
  span: 'Call',
  view: 'Page view',
};

/** A span's own attributes, as text, after what its facts show. */
export function attributesOf(s: TraceSpan): Array<readonly [string, string]> {
  const skip = new Set([...SHOWN, ...SHOWN_BY_KIND[s.event.t]]);
  return Object.entries(s.event)
    .filter(([k, v]) => !skip.has(k) && v !== undefined)
    .map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)] as const);
}

const SpanDetailMessage = UiSchema.TaggedEnum({ RequestedClose: {} });
export const SpanDetailEvents = UiSchema.TaggedEnum({ Closed: {} });

export const SpanDetail = Html.component({
  name: 'SpanDetail',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    trace: Schema.String,
    at: Schema.optional(Schema.Finite),
    /** The span shown: the trace's root when none is picked. */
    value: Schema.NullOr(Schema.String),
    /** The page's window, which links keep. */
    time: Schema.Struct({
      range: Schema.optional(Schema.String),
      from: Schema.optional(Schema.Finite),
      to: Schema.optional(Schema.Finite),
    }),
  }),
  model: Schema.Null,
  message: SpanDetailMessage,
  events: SpanDetailEvents,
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
}).make({
  init: () => null,
  update: ($) => $.emit(SpanDetailEvents.Closed()),
  view: (h) => {
    const result = h.queries.trace;
    const layout = AsyncResult.isSuccess(result) ? layoutTrace(result.value.events) : undefined;
    const span =
      layout === undefined
        ? undefined
        : ((h.props.value === null ? undefined : layout.byValue.get(h.props.value)) ?? layout.root);
    return SplitPanel(h, {
      key: 'span',
      props: {
        title: span === undefined ? 'Span' : `${span.op} ${span.name}`.trim(),
        label: 'Span',
      },
      onEmit: { RequestedClose: () => SpanDetailMessage.RequestedClose() },
      slots: {
        actions: null,
        body:
          layout === undefined || span === undefined
            ? h.div
            : body(h, h.props.app, { time: h.props.time, stage: h.props.stage }, layout, span),
      },
    });
  },
});

const body = <M>(h: Html.H<M>, app: AppName, here: Here, layout: TraceLayout, span: TraceSpan) => {
  const parent = span.event.parent === undefined ? undefined : layout.byValue.get(span.event.parent);
  const attributes = attributesOf(span);
  const own = layout.lines.filter((l) => l.span === span.value);
  const errors = own.filter((l) => l.event.t === 'err');
  const logs = own.length - errors.length;
  const total = Math.max(layout.total, 1);
  return h.div.class('detail').children(
    h.div
      .class('detail-meta')
      .children(
        StatusChip(h, span.failed ? 'bad' : 'ok', statusWord(span)),
        h.span
          .class('min-w-0 truncate')
          .children(span.depth === 0 ? ROOT_KIND[span.event.t] : `In ${parent?.label ?? 'its caller'}`),
      ),
    // Where the span sits in the trace, drawn as the waterfall draws it.
    h.div
      .class('span-timeline')
      .attr('aria-hidden', 'true')
      .children(
        h.div.class('span-timeline-track').children(
          h.span.class('span-timeline-bar').style({
            left: `${(span.start / total) * 100}%`,
            width: `${(span.duration / total) * 100}%`,
            background: spanColor(span),
          }),
        ),
        h.div.class('span-timeline-ends').children(h.span('0ms'), h.span(fmtMs(layout.total))),
      ),
    KeyValues(h, [
      ['Starts', h.span.class('tabular').children(`+${fmtMs(span.start)}`)],
      ['Duration', h.span.class('tabular').children(fmtMs(span.duration))],
      [
        'Not kept',
        span.unrecorded === undefined
          ? null
          : h.span
              .class('tabular')
              .children(
                `${fmtNum(span.unrecorded.calls)} ${span.unrecorded.calls === 1 ? 'call' : 'calls'}, ${fmtMs(span.unrecorded.ms)}`,
              ),
      ],
      [
        'Logs',
        logs > 0
          ? h.span.class('tabular').children(`${fmtNum(logs)} ${logs === 1 ? 'line' : 'lines'}`)
          : null,
      ],
      ...(span.event.t === 'view' ? viewFacts(h, app, here, span.event) : []),
      [
        'Span id',
        span.event.span === undefined ? null : h.span.class('mono t-small').children(span.event.span),
      ],
    ]).class('detail-facts'),
    attributes.length === 0
      ? null
      : h.section
          .class('detail-section')
          .children(
            h.h3.class('detail-title').children('Attributes'),
            h.dl
              .class('span-attrs')
              .children(
                attributes.map(([k, v]) =>
                  h.div.key(k).children(h.dt.attr('title', k).children(k), h.dd.children(v)),
                ),
              ),
          ),
    errors.map((line) => errorDetail(h, line)),
  );
};

/** A page view's facts in words: its page, session, where it came from and on what, and its paint times. */
const viewFacts = <M>(h: Html.H<M>, app: AppName, here: Here, e: Extract<SpanEventOf, { t: 'view' }>) => {
  const campaign = [e.us, e.um, e.uc].filter(Boolean).join(' / ');
  const device = [e.dev && valueLabel('device', e.dev), e.br, e.os].filter(Boolean).join(' · ');
  const paint = [
    e.ttfb !== undefined && `TTFB ${fmtMs(e.ttfb)}`,
    e.fcp !== undefined && `FCP ${fmtMs(e.fcp)}`,
  ].filter(Boolean);
  return [
    ['Page', h.span.class('mono t-small').children(e.path)],
    [
      'Session',
      e.sid
        ? h.span.children(
            h.a
              .class('link mono t-small')
              .attr('href', sessionHref(app, here, e.sid, e.ts))
              .children(e.sid),
            h.span
              .class('t-secondary')
              .children(` · ${e.n === 1 ? 'its first page' : `page ${fmtNum(e.n)}`}`),
          )
        : null,
    ],
    ['Came from', e.ref ? h.span.class('mono t-small').children(e.ref) : valueLabel('channel', e.ch)],
    ['Campaign', campaign || null],
    ['Where', e.country ? `${countryFlag(e.country)} ${valueLabel('country', e.country)}`.trim() : null],
    [
      'Device',
      device
        ? h.span.children(
            device,
            e.sw === undefined ? null : h.span.class('t-secondary').children(` · ${Math.round(e.sw)}px wide`),
          )
        : null,
    ],
    ['User', e.user ? h.span.class('mono t-small').children(e.user) : 'Anonymous'],
    ['First paint', paint.length > 0 ? h.span.class('tabular').children(paint.join(' · ')) : null],
  ] as const;
};

/** An error thrown in the span: its name and message, and the stack below its first line. */
const errorDetail = <M>(h: Html.H<M>, line: TraceLine) => {
  if (line.event.t !== 'err') return null;
  const e = line.event;
  return h.section
    .key(line.key)
    .class('detail-section')
    .children(
      h.h3
        .class('detail-title')
        .children('Error at ', h.span.class('tabular').children(`+${fmtMs(line.at)}`)),
      h.div.class('span-error').children(
        h.p
          .class('span-error-message')
          .children(h.span.class('font-semibold').children(e.name), `: ${e.message}`),
        e.stack === undefined
          ? null
          : h.pre.class('span-error-stack').children(
              stackFrames(e.stack)
                .slice(1)
                .map(({ key, frame, own }) =>
                  h.span
                    .key(key)
                    .attr('data-own', own ? '' : undefined)
                    .children(frame.trim()),
                ),
            ),
      ),
    );
};
