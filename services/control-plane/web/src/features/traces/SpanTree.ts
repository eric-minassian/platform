/**
 * A trace as Logs shows it under the row that started it: its spans on one time axis, each with
 * what it logged under it, in the order things happened. The bars are neutral, as every volume is; a
 * span that failed ends in red, and the error it logged is under it. A span opens to its attributes.
 *
 * A trace of hundreds of spans is the Trace page's to show: this draws the first `ROWS` and links there.
 */
import '../logs/rows.css';
import type { Html } from 'effect/ui/html';
import { fmtMs, fmtNum } from '#domain/format';
import type { TraceLayout, TraceLine, TraceSpan } from '#domain/trace';
import { Icon } from '../../ui/Icon.ts';
import { QuietLink, Skeleton } from '../../ui/parts.ts';
import { Term } from '../../ui/Term.ts';
import { LEVEL_TONE } from '../logs/levels.ts';
import { stackFrames } from '../logs/StackTrace.ts';
import { Ruler, traceAxis } from './ruler.ts';
import { attributesOf } from './SpanDetail.ts';
import { extraFields, spanIcon, statusWord } from './spans.ts';

/** The most spans and lines drawn in place. */
const ROWS = 120;

export type TreeItem =
  | { readonly _tag: 'Span'; readonly span: TraceSpan }
  | { readonly _tag: 'Line'; readonly line: TraceLine; readonly depth: number };

/** The trace's spans and lines depth first: what a span logged and called, in the order it did. */
export const treeItems = (layout: TraceLayout): ReadonlyArray<TreeItem> => {
  const lines = new Map<string | undefined, TraceLine[]>();
  for (const line of layout.lines) {
    const owner = line.span !== undefined && layout.byValue.has(line.span) ? line.span : undefined;
    lines.set(owner, [...(lines.get(owner) ?? []), line]);
  }
  const items: TreeItem[] = [];
  const walk = (span: TraceSpan) => {
    items.push({ _tag: 'Span', span });
    const inside = [
      ...(lines.get(span.value) ?? []).map((line) => ({ at: line.at, line, child: undefined })),
      ...(span.children ?? []).map((child) => ({ at: child.start, line: undefined, child })),
    ].toSorted((a, b) => a.at - b.at);
    for (const { line, child } of inside) {
      if (child !== undefined) walk(child);
      else if (line !== undefined) items.push({ _tag: 'Line', line, depth: span.depth });
    }
  };
  for (const span of layout.spans) walk(span);
  for (const line of lines.get(undefined) ?? []) items.push({ _tag: 'Line', line, depth: 0 });
  return items;
};

const head = <M>(h: Html.H<M>, axis?: ReturnType<typeof traceAxis>) =>
  h.div
    .class('tree-axis')
    .children(h.span.children(Term(h, { key: 'spans', props: { term: 'spans' } })), Ruler(h, axis), h.span);

export const SpanTree = <M>(
  h: Html.H<M>,
  options: {
    readonly layout: TraceLayout;
    /** The span whose attributes are shown. */
    readonly open: string | null;
    readonly onToggle: (value: string) => M;
    /** The trace's own page, for what's past `ROWS`. */
    readonly href: string;
  },
) => {
  const { layout, open } = options;
  const items = treeItems(layout);
  const axis = traceAxis(layout.total);
  const pct = (ms: number) => `${(ms / axis.end) * 100}%`;
  return h.div
    .class('tree')
    .attrs({ role: 'group', 'aria-label': 'Spans' })
    .style({ '--trace-step': String(axis.step / axis.end) })
    .children(
      head(h, axis),
      items.slice(0, ROWS).map((item) => {
        if (item._tag === 'Line') return treeLine(h, item.line, item.depth);
        const s = item.span;
        const expanded = open === s.value;
        return h.div
          .key(`span:${s.value}`)
          .class('contents')
          .children(
            h.button
              .class('tree-span')
              .attrs({
                type: 'button',
                'aria-expanded': expanded ? 'true' : 'false',
                'aria-label': `${s.label}, ${statusWord(s)}, starts at +${fmtMs(s.start)}, takes ${fmtMs(s.duration)}`,
                'data-failed': s.failed ? '' : undefined,
                'data-root': s.event.t === 'span' ? undefined : '',
              })
              .style({ '--depth': String(s.depth) })
              .on('click', options.onToggle(s.value))
              .children(
                h.span
                  .class('tree-name')
                  .children(
                    Icon(h, spanIcon(s), 's'),
                    h.span.class('truncate').attr('title', s.label).children(s.label),
                  ),
                h.span
                  .class('tree-track trace-grid')
                  .children(h.span.class('tree-bar').style({ left: pct(s.start), width: pct(s.duration) })),
                h.span.class('tree-dur').children(fmtMs(s.duration)),
              ),
            expanded ? attributes(h, s) : null,
          );
      }),
      items.length <= ROWS
        ? null
        : h.div
            .class('tree-rest')
            .children(QuietLink(h, options.href, `All ${fmtNum(items.length)} spans and lines`)),
    );
};

const treeLine = <M>(h: Html.H<M>, line: TraceLine, depth: number) => {
  const fields = extraFields(line.event);
  const stack = line.event.t === 'err' ? line.event.stack : undefined;
  const frames =
    stack === undefined
      ? []
      : stackFrames(stack)
          .slice(1)
          .filter(({ own }) => own)
          .slice(0, 3);
  return h.div
    .key(`line:${line.key}`)
    .class('tree-line')
    .attr('data-tone', LEVEL_TONE[line.level])
    .style({ '--depth': String(depth) })
    .children(
      h.span.class('tree-line-at').children(`+${fmtMs(line.at)}`),
      h.span.class('tree-line-level').children(line.level),
      h.span.class('tree-line-text').children(
        line.text,
        fields === undefined ? null : h.span.class('t-secondary').children(` ${fields}`),
        frames.map(({ key, frame }) => h.span.key(key).class('tree-line-frame').children(frame.trim())),
      ),
    );
};

const attributes = <M>(h: Html.H<M>, s: TraceSpan) =>
  h.dl
    .class('tree-attrs')
    .style({ '--depth': String(s.depth) })
    .children(
      [['starts', `+${fmtMs(s.start)}`] as const, ['status', statusWord(s)] as const, ...attributesOf(s)].map(
        ([key, value]) => h.div.key(key).children(h.dt.children(key), h.dd.children(value)),
      ),
    );

/** The tree's own geometry while its trace is read: as many spans as it has, where that's known. */
export const SpanTreeSkeleton = <M>(h: Html.H<M>, rows: number) =>
  h.div
    .class('tree')
    .attrs({ 'aria-busy': 'true', 'aria-label': 'Loading the trace', role: 'group' })
    .children(
      head(h),
      Array.from({ length: Math.min(rows, 12) }, (_, i) =>
        h.div
          .key(String(i))
          .class('tree-span')
          .style({ '--depth': i === 0 ? '0' : '1' })
          .children(
            h.span.class('tree-name').children(Skeleton(h, `h-3 ${['w-40', 'w-24', 'w-32', 'w-28'][i % 4]}`)),
            h.span.class('tree-track').children(
              Skeleton(h, 'tree-bar').style({
                left: i === 0 ? '0%' : `${(i * 17) % 60}%`,
                width: i === 0 ? '100%' : '24%',
              }),
            ),
            h.span.class('tree-dur').children(Skeleton(h, 'ml-auto h-3 w-9')),
          ),
      ),
    );
