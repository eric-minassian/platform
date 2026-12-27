/**
 * What a change does, as the lines it takes away and the lines it adds: in a
 * review before it's made, and in Activity after. `head` says what changes;
 * `note` a condition it's made under ("Only if it hasn't changed since").
 *
 *   Diff(h, {
 *     head: 'search-layout', end: 'prod',
 *     lines: [
 *       { kind: 'removed', field: 'rollout', value: '10%' },
 *       { kind: 'added', field: 'rollout', value: '50%' },
 *     ],
 *   })
 */
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { Icon, type IconName } from './Icon.ts';

export interface DiffLine {
  readonly kind: 'added' | 'removed' | 'same';
  readonly field: string;
  readonly value: string;
  /** The value is words people wrote, not an identifier or data. */
  readonly prose?: boolean | undefined;
  /** What to look at in it, though it can be made: `Not in Item`. */
  readonly mark?: string | undefined;
}

const SIGN = { added: '+', removed: '−', same: '' } as const;
const SAID = { added: 'Added: ', removed: 'Removed: ', same: '' } as const;

export const Diff = <M>(
  h: Html.H<M>,
  options: {
    readonly head?: string | undefined;
    /** The head is words people wrote (an alert rule's name), not an identifier. */
    readonly prose?: boolean | undefined;
    readonly icon?: IconName | undefined;
    readonly end?: View.Input<M> | undefined;
    readonly note?: View.Input<M> | undefined;
    /** Under the lines: what has to hold for it to be made ("Only if status is still …"). */
    readonly foot?: View.Input<M> | undefined;
    readonly lines: ReadonlyArray<DiffLine>;
  },
) =>
  h.div.class('diff').children(
    options.head === undefined
      ? null
      : h.div
          .class('diff-head')
          .children(
            options.icon === undefined ? null : Icon(h, options.icon, 's'),
            h.span.class('diff-name', !options.prose && 'mono').children(options.head),
            options.end === undefined ? null : h.span.class('diff-end').children(options.end),
          ),
    options.note === undefined ? null : h.div.class('diff-note').children(options.note),
    h.div.class('diff-lines').children(
      options.lines.map((line, i) =>
        h.div
          .key(String(i))
          .class('diff-line')
          .attr('data-kind', line.kind)
          .children(
            h.span
              .class('diff-sign')
              .children(
                h.span.attr('aria-hidden', 'true').children(SIGN[line.kind]),
                h.span.class('sr-only').children(SAID[line.kind]),
              ),
            h.span
              .class('diff-field')
              .children(
                line.field,
                line.mark === undefined ? null : h.span.class('schema-mark').children(line.mark),
              ),
            h.span
              .class('diff-value')
              .attr('data-prose', line.prose ? '' : undefined)
              .children(line.value),
          ),
      ),
    ),
    options.foot === undefined ? null : h.div.class('diff-foot').children(options.foot),
  );
