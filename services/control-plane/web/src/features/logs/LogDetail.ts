/**
 * One log line in full, in the inspector beside the list: its
 * level, time and stream, the message, every structured field (each that can
 * be one adds a filter), its stack with the app's own frames first, the raw
 * event to copy, its trace, and the lines around it in its stream. The list
 * moves the open line with ↑ and ↓; the page closes it on Escape.
 */
import '../traces/spans.css';
import { LogFilters, type LogLine } from '@ericminassian/platform-core';
import { AppName, StageName, StageStream } from '@ericminassian/platform-core/platform-api';
import { absurd, Effect, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Mount, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { type ApiFailure, failureOf } from '#domain/errors';
import { momentFormat } from '#domain/format';
import { isStatusClass, sourceOfStream } from '#domain/logs';
import { spansKept } from '#domain/trace';
import { Here, traceHref } from '../../links.ts';
import { GetLogContext, KeyedLine } from '../../queries/logs.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { CopyText } from '../../ui/clipboard.ts';
import { Json } from '../../ui/Code.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { Icon } from '../../ui/Icon.ts';
import { Inspector } from '../../ui/Inspector.ts';
import { Badge, Button, HeldRoom, IconButton, Kbd, Skeleton } from '../../ui/parts.ts';
import { LEVEL_TONE } from './levels.ts';
import { requestHref, wholeOf } from './LogList.ts';
import { StackTrace } from './StackTrace.ts';

/** Fields shown elsewhere in the panel, or that every line has. */
const HIDDEN = new Set(['_p', 'ts', 'app', 'stage', 't', 'msg', 'message', 'stack', 'level']);

/** Lines of a stage's own streams have context (a line's stream is any string on the wire). */
const isStageStream = Schema.is(StageStream);

/** What filter a field adds, when it can be one. */
export function filterFor(key: string, value: unknown, line: LogLine): LogFilters | undefined {
  if (key === 'route' && typeof value === 'string') return { routes: [value] };
  if (key === 'rev' && typeof value === 'string') return { revs: [value] };
  if (key === 'trace' && typeof value === 'string') return { trace: value };
  if (key === 'status' && typeof value === 'number') {
    const status = `${String(value)[0]}xx`;
    return isStatusClass(status) ? { status: [status] } : undefined;
  }
  if (key === 'stream') return { streams: [line.stream] };
  return undefined;
}

/** The line's fields as the panel lists them: its stream, its event's own fields, and its trace. */
export function fieldsOf(line: LogLine): ReadonlyArray<readonly [string, unknown]> {
  const event = (line.event ?? {}) as Record<string, unknown>;
  return [
    ['stream', line.stream],
    ...Object.entries(event).filter(([k]) => !HIDDEN.has(k)),
    ...(line.trace !== undefined && !('trace' in event) ? [['trace', line.trace] as const] : []),
  ];
}

/** Puts the context's anchor line in the middle of its scroller, once drawn. */
const CenterAnchor = Mount.make('CenterAnchor', { args: {} }, (scroller: HTMLElement) =>
  Effect.gen(function* () {
    const anchor = scroller.querySelector<HTMLElement>('[data-anchor]');
    if (anchor !== null)
      scroller.scrollTop = anchor.offsetTop - (scroller.clientHeight - anchor.offsetHeight) / 2;
    return yield* Effect.never;
  }),
);

const LogDetailMessage = UiSchema.TaggedEnum({
  ClickedContext: {},
  ClickedFilter: { f: LogFilters },
  ClickedCopy: {},
  CompletedCopy: { ok: Schema.Boolean },
  RequestedClose: {},
});

export const LogDetailEvents = UiSchema.TaggedEnum({
  /** Narrow the list to lines that share a field's value. */
  Filtered: { f: LogFilters },
  Closed: {},
});

export const LogDetail = Html.component({
  name: 'LogDetail',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    line: KeyedLine,
    /** What links keep: the window and the stage. */
    here: Here,
  }),
  model: Schema.Struct({
    /** The line whose context is shown: another line hides it again. */
    context: Schema.NullOr(Schema.String),
  }),
  message: LogDetailMessage,
  events: LogDetailEvents,
  reads: { prefs: ConsoleKey },
  queries: {
    context: {
      query: GetLogContext,
      args: ({ props, model }) =>
        model.context === props.line.key && isStageStream(props.line.line.stream)
          ? {
              app: props.app,
              stage: props.stage,
              stream: props.line.line.stream,
              ts: Date.parse(props.line.line.ts),
            }
          : undefined,
    },
  },
}).make({
  init: () => ({ context: null }),
  update: ($, message) => {
    switch (message._tag) {
      case 'ClickedContext':
        return $.evolve({ context: $.model.context === $.props.line.key ? null : $.props.line.key });
      case 'ClickedFilter':
        return $.emit(LogDetailEvents.Filtered({ f: message.f }));
      case 'ClickedCopy':
        return $.run(
          CopyText.make({ text: JSON.stringify($.props.line.line.event ?? $.props.line.line, null, 2) }).pipe(
            Command.map((ok) => LogDetailMessage.CompletedCopy({ ok })),
          ),
        );
      case 'CompletedCopy':
        return $.send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: message.ok
            ? { id: 'copied-line', title: 'Copied the line as JSON', type: 'success' }
            : { id: 'copied-line', title: 'Couldn’t copy to the clipboard', type: 'error' },
        });
      case 'RequestedClose':
        return $.emit(LogDetailEvents.Closed());
      default:
        return absurd<never>(message);
    }
  },
  view: (h, model) => {
    const { app, here } = h.props;
    const { key, line } = h.props.line;
    const utc = h.reads.prefs.utc;
    const when = momentFormat(utc, 'ms');
    const level = line.level ?? 'info';
    const event = (line.event ?? {}) as Record<string, unknown>;
    const stack = typeof event['stack'] === 'string' ? event['stack'] : undefined;
    const at = Date.parse(line.ts);
    // Whether its trace kept its spans, where the line can tell, so the trace opens in its shape.
    const kept = spansKept(line.event);
    const showing = model.context === key;
    const request = requestHref(app, here, line);
    return Inspector(h, {
      key: 'line',
      props: {
        item: key,
        still: true,
        title: `${when(line.ts)}${utc ? ' UTC' : ''}`,
        mono: true,
        label: 'Log line',
      },
      onEmit: { RequestedClose: () => LogDetailMessage.RequestedClose() },
      slots: {
        foot: null,
        actions: h.span
          .class('log-detail-keys')
          .attr('aria-hidden', 'true')
          .children(Kbd(h, '↑'), Kbd(h, '↓')),
        body: h.div
          .class('detail')
          .attr('aria-keyshortcuts', 'ArrowUp ArrowDown Escape')
          .children(
            h.div
              .class('detail-meta')
              .children(
                Badge(h, level, LEVEL_TONE[level]),
                h.span.children(sourceOfStream(line.stream)),
                h.time.class('sr-only').attr('datetime', line.ts).children(when(line.ts)),
              ),
            h.p.class('detail-message').attr('data-tone', LEVEL_TONE[level]).children(line.message),
            h.div.class('detail-actions').children(
              request === undefined
                ? null
                : h.a
                    .class('btn')
                    .attrs({ href: request, 'data-size': 's' })
                    .children(
                      h.span.class('inline-flex').children(Icon(h, 'corner-down-right')),
                      `Open its ${wholeOf(line)}`,
                    ),
              isStageStream(line.stream)
                ? Button(h, { size: 's', icon: 'list' })
                    .attr('aria-expanded', showing ? 'true' : 'false')
                    .on('click', LogDetailMessage.ClickedContext())
                    .children(showing ? 'Hide context' : 'Show context')
                : null,
              line.trace === undefined
                ? null
                : h.a
                    .class('btn')
                    .attrs({ href: traceHref(app, here, line.trace, at, kept), 'data-size': 's' })
                    .children(h.span.class('inline-flex').children(Icon(h, 'chart-gantt')), 'Open trace'),
              Button(h, { size: 's', icon: 'copy' })
                .attr('aria-label', 'Copy the line as JSON')
                .on('click', LogDetailMessage.ClickedCopy())
                .children('Copy JSON'),
            ),
            showing ? context(h, h.queries.context, when) : null,
            section(h, 'Fields', [
              h.dl.class('log-fields').children(
                fieldsOf(line).map(([name, value]) => {
                  const f = filterFor(name, value, line);
                  const text = typeof value === 'string' ? value : JSON.stringify(value);
                  return h.div
                    .key(name)
                    .class('log-field')
                    .children(
                      h.dt.attr('title', name).children(name),
                      h.dd.children(
                        name === 'trace' && typeof value === 'string'
                          ? h.a
                              .class('link')
                              .attr('href', traceHref(app, here, value, at, kept))
                              .children(value)
                          : text,
                      ),
                      f === undefined
                        ? h.span
                        : IconButton(h, {
                            icon: 'list-filter',
                            label: `Filter by ${name} ${text}`,
                            size: 's',
                          })
                            .class('log-field-filter')
                            .attr('title', `Filter by this ${name}`)
                            .on('click', LogDetailMessage.ClickedFilter({ f })),
                    );
                }),
              ),
            ]),
            stack === undefined ? null : section(h, 'Stack', [StackTrace(h, stack)]),
            section(h, 'Raw', [Json(h, line.event ?? line).class('log-raw')]),
          ),
      },
    });
  },
});

/** A titled part of the panel. */
const section = <M, C extends View.Children<M>>(h: Html.H<M>, title: string, body: C) =>
  h.section
    .class('detail-section')
    .children(h.h3.class('detail-title').children(title), h.div.children(body));

/** The 40 lines either side of the open one in its stream, newest first as the list reads, the open one marked. */
const context = <M>(
  h: Html.H<M>,
  result: AsyncResult.AsyncResult<
    { readonly lines: ReadonlyArray<LogLine>; readonly anchor: number },
    ApiFailure
  >,
  when: (ts: string) => string,
) => {
  const loading = () =>
    h.div
      .class('log-context')
      .attr('aria-busy', 'true')
      .children(
        Array.from({ length: 7 }, (_, i) =>
          h.div
            .key(String(i))
            .class('log-context-line')
            .children(
              Skeleton(h, 'my-1 h-3'),
              Skeleton(h, 'my-1 h-3').style({ width: `${[70, 45, 60, 85, 50, 65, 40][i]}%` }),
            ),
        ),
      );
  if (AsyncResult.isInitial(result)) return loading();
  if (!AsyncResult.isSuccess(result)) {
    const failure = failureOf(result);
    // In the room the lines took while they were read.
    return HeldRoom(
      h,
      [loading()],
      [
        ErrorState(h, {
          key: 'around-error',
          props: {
            title: 'Couldn’t load the lines around it',
            inline: true,
            ...(failure === undefined ? {} : { failure }),
          },
        }),
      ],
    );
  }
  const { lines, anchor } = result.value;
  const newestFirst = lines.toReversed();
  const anchorAt = lines.length - 1 - anchor;
  return h.section
    .class('grid gap-2')
    .attr('aria-label', 'Lines around this one')
    .children(
      h.p.class('t-small t-secondary').children(`${lines.length} lines of this stream around this one`),
      h.ol
        .class('log-context')
        .onMount(CenterAnchor({}))
        .children(
          newestFirst.map((l, i) =>
            h.li
              .key(`${l.ts}|${l.message}|${i}`)
              .class('log-context-line')
              .attrs({
                'data-anchor': i === anchorAt ? '' : undefined,
                'aria-current': i === anchorAt ? 'true' : undefined,
                'data-level': l.level ?? 'info',
              })
              .children(
                h.span.class('log-time').children(when(l.ts)),
                h.span.class('log-message').children(l.message),
              ),
          ),
        ),
    );
};
