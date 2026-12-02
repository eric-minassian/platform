/**
 * One log line in full, in the split panel under (or beside) the list: its
 * level, time and stream, the message, every structured field (each that can
 * be one adds a filter), its stack with the app's own frames first, the raw
 * event to copy, its trace, and the lines around it in its stream. The list
 * moves the open line with ↑ and ↓; the page closes it on Escape.
 */
import { LogFilters, type LogLine, StatusClass } from '@ericminassian/platform-core';
import { AppName, StageName, StageStream } from '@ericminassian/platform-core/platform-api';
import { absurd, Effect, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Mount, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { type ApiFailure, failureMessage, failureOf } from '#domain/errors';
import { timeFormat } from '#domain/time';
import { Here, traceHref } from '../../links.ts';
import { GetLogContext, KeyedLine } from '../../queries/logs.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { CopyText } from '../../ui/clipboard.ts';
import { Icon } from '../../ui/Icon.ts';
import { Button, IconButton, Kbd, Skeleton, StatusChip } from '../../ui/parts.ts';
import { SplitPanel } from '../../ui/SplitPanel.ts';
import { LEVEL_COLORS, LEVEL_TONE } from './levels.ts';
import { StackTrace } from './StackTrace.ts';

/** Fields shown elsewhere in the panel, or that every line has. */
const HIDDEN = new Set(['_p', 'ts', 'app', 'stage', 't', 'msg', 'message', 'stack', 'level']);

const isStatusClass = Schema.is(StatusClass);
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
            : { id: 'copied-line', title: "Couldn't copy to the clipboard", type: 'error' },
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
    const when = timeFormat(utc, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      fractionalSecondDigits: 3,
    });
    const level = line.level ?? 'info';
    const event = (line.event ?? {}) as Record<string, unknown>;
    const stack = typeof event['stack'] === 'string' ? event['stack'] : undefined;
    const at = Date.parse(line.ts);
    const showing = model.context === key;
    return SplitPanel(h, {
      key: 'line',
      props: { title: `${level} · ${when(line.ts)}${utc ? ' UTC' : ''}`, label: 'Log line' },
      onEmit: { RequestedClose: () => LogDetailMessage.RequestedClose() },
      slots: {
        actions: h.span
          .class('t-small t-secondary hidden items-center gap-1 wide:flex')
          .attr('aria-hidden', 'true')
          .children(Kbd(h, '↑'), Kbd(h, '↓'), 'move'),
        body: h.div
          .class('grid gap-5')
          .attr('aria-keyshortcuts', 'ArrowUp ArrowDown Escape')
          .children(
            h.div.class('grid gap-3').children(
              h.div.class('flex flex-wrap items-center gap-2').children(
                StatusChip(h, LEVEL_TONE[level] ?? 'muted', level),
                h.time
                  .class('mono t-small tabular')
                  .attr('datetime', line.ts)
                  .children(`${when(line.ts)}${utc ? ' UTC' : ''}`),
                h.span.class('mono t-small t-secondary').children(line.stream),
              ),
              h.p
                .class('log-detail-message')
                .style({ '--level': LEVEL_COLORS[level] ?? 'var(--text-2)' })
                .children(line.message),
              h.div.class('flex flex-wrap gap-2').children(
                isStageStream(line.stream)
                  ? Button(h, { size: 's', icon: 'list-view' })
                      .attr('aria-expanded', showing ? 'true' : 'false')
                      .on('click', LogDetailMessage.ClickedContext())
                      .children(showing ? 'Hide context' : 'Show context')
                  : null,
                line.trace === undefined
                  ? null
                  : h.a
                      .class('btn')
                      .attrs({ href: traceHref(app, here, line.trace, at), 'data-size': 's' })
                      .children(h.span.class('inline-flex').children(Icon(h, 'waterfall')), 'Open trace'),
              ),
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
                      h.dt.children(name),
                      h.dd.children(
                        name === 'trace' && typeof value === 'string'
                          ? h.a
                              .class('link')
                              .attr('href', traceHref(app, here, value, at))
                              .children(value)
                          : text,
                      ),
                      f === undefined
                        ? h.span
                        : IconButton(h, { icon: 'filter', label: `Filter by ${name} ${text}`, size: 's' })
                            .class('log-field-filter')
                            .attr('title', `Filter by this ${name}`)
                            .on('click', LogDetailMessage.ClickedFilter({ f })),
                    );
                }),
              ),
            ]),
            stack === undefined ? null : section(h, 'Stack', [StackTrace(h, stack)]),
            section(
              h,
              'Raw',
              [h.pre.class('code-block').children(JSON.stringify(line.event ?? line, null, 2))],
              [
                IconButton(h, { icon: 'copy', label: 'Copy the line as JSON', size: 's' }).on(
                  'click',
                  LogDetailMessage.ClickedCopy(),
                ),
              ],
            ),
          ),
      },
    });
  },
});

/** A titled part of the panel, with its actions at the right of the title. */
const section = <M, C extends View.Children<M>, A extends View.Children<M> = []>(
  h: Html.H<M>,
  title: string,
  body: C,
  actions?: A,
) =>
  h.section
    .class('detail-section')
    .children(
      h.header
        .class('flex h-7 items-center gap-2')
        .children(
          h.h3.class('t-heading-xs').children(title),
          actions === undefined ? null : h.div.class('ml-auto flex items-center').children(actions),
        ),
      h.div.children(body),
    );

/** The 40 lines either side of the open one in its stream, newest first as the list reads, the open one marked. */
const context = <M>(
  h: Html.H<M>,
  result: AsyncResult.AsyncResult<
    { readonly lines: ReadonlyArray<LogLine>; readonly anchor: number },
    ApiFailure
  >,
  when: (ts: string) => string,
) => {
  if (AsyncResult.isInitial(result)) {
    return h.div
      .class('grid gap-2')
      .attr('aria-busy', 'true')
      .children(Array.from({ length: 6 }, (_, i) => Skeleton(h, 'h-4 w-full').key(String(i))));
  }
  if (!AsyncResult.isSuccess(result)) {
    const failure = failureOf(result);
    return h.p
      .class('t-secondary')
      .attr('role', 'alert')
      .children(
        failure === undefined ? "The lines around this one couldn't be read." : failureMessage(failure),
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
