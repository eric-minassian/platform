/**
 * What starts a job and what it goes on to call, in one line: `POST /api/sources/:id/refresh → queue
 * refresh · reads sources · calls news.example.org (60 failed in 24h) · writes items, feeds`. The map draws
 * the same calls. They're the ones the app's SDK counted over the last day; the line breaks between
 * its parts, never inside one.
 */
import type { JobKind, Use, UsesResponse } from '@ericminassian/platform-core';
import type { AppName } from '@ericminassian/platform-core/platform-api';
import { AsyncResult } from 'effect/reactivity';
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { type ApiFailure, failureOf } from '#domain/errors';
import { fmtNum } from '#domain/format';
import { nodeWords } from '#domain/nodes';
import { scheduleWords } from '#domain/schedule';
import { type Here, mapHref, nodeHref } from '../../links.ts';
import { heldBoxes, heldRoom, HoldsBoxes, HoldsHeights } from '../../ui/held.ts';
import { QuietLink, Skeleton, SkeletonText } from '../../ui/parts.ts';

/** The most of one kind named before "and 3 more". */
const NAMED = 3;

/** The first of the line's places (`data-slot`), empty for a job nothing is known to start. */
const FROM = 0;

interface Step {
  readonly verb: string;
  readonly to: ReadonlyArray<string>;
  readonly errors: number;
}

const VERBS: ReadonlyArray<readonly [verb: string, is: (use: Use) => boolean]> = [
  ['reads', (use) => use.mode === 'read'],
  ['calls', (use) => use.mode === 'call'],
  ['writes', (use) => use.mode === 'write'],
  ['sends to', (use) => use.mode === 'send' && !/^(channel|event|email)/.test(use.to)],
  ['publishes', (use) => use.mode === 'send' && /^(channel|event)/.test(use.to)],
  ['sends', (use) => use.mode === 'send' && use.to.startsWith('email')],
];

/** What starts it, the busiest first, and what it calls, by what it does to them. */
export const stepsOf = (
  uses: ReadonlyArray<Use>,
  node: string,
): { readonly from: ReadonlyArray<string>; readonly steps: ReadonlyArray<Step> } => {
  const names = (some: ReadonlyArray<Use>, end: 'from' | 'to') => {
    const calls = new Map<string, number>();
    for (const use of some) calls.set(use[end], (calls.get(use[end]) ?? 0) + use.calls);
    return [...calls].toSorted((a, b) => b[1] - a[1]).map(([id]) => id);
  };
  const made = uses.filter((use) => use.from === node && use.to !== node);
  return {
    from: names(
      uses.filter((use) => use.to === node && use.from !== node),
      'from',
    ),
    steps: VERBS.flatMap(([verb, is]) => {
      const some = made.filter(is);
      return some.length === 0
        ? []
        : [{ verb, to: names(some, 'to'), errors: some.reduce((n, use) => n + use.errors, 0) }];
    }),
  };
};

export const JobPath = <M>(
  h: Html.H<M>,
  options: {
    readonly app: AppName;
    readonly here: Here;
    readonly kind: JobKind;
    readonly name: string;
    readonly schedule?: { readonly schedule: string; readonly timezone?: string | undefined } | undefined;
    /** Its schedule is still read. */
    readonly reading: boolean;
    readonly uses: AsyncResult.AsyncResult<UsesResponse, ApiFailure>;
  },
): View.Content<M> => {
  const { app, here, kind, name, schedule } = options;
  const node = `${kind}:${name}`;
  const uses = AsyncResult.isSuccess(options.uses) ? options.uses.value : undefined;
  const { from, steps } = stepsOf(uses?.uses ?? [], node);
  const named = (ids: ReadonlyArray<string>) => [
    ...ids.slice(0, NAMED).flatMap((id, i) => {
      const words = nodeWords(id);
      const href = nodeHref(app, here, id);
      const text = h.span.class(words.plain ? '' : 'mono').children(words.name);
      return [
        i === 0 ? null : ', ',
        href === undefined ? text.key(id) : h.a.key(id).attr('href', href).children(text),
      ];
    }),
    ids.length > NAMED ? ` and ${ids.length - NAMED} more` : null,
  ];
  const arrow = h.span.class('job-path-arrow').attr('aria-hidden', 'true').children('→');
  const held = `job-path:${app}/${here.stage ?? ''}/${node}`;
  const parts = `${held}:parts`;
  const line = h.div.class('job-path');
  const reading = options.reading || (uses === undefined && failureOf(options.uses) === undefined);
  return line
    .style(heldRoom(held, reading, `job-path:${kind}`))
    .onMount(HoldsHeights({ key: held, like: `job-path:${kind}`, reading }))
    .children(
      reading
        ? h.div
            .key('reading')
            .class('job-path-line dotted')
            .attr('aria-busy', 'true')
            // As its parts last stood, or about as long as a job's calls are: it wraps on a phone as they
            // will.
            .children(
              heldBoxes(parts)?.map(([width, height], i) =>
                width === 0
                  ? null
                  : h.span
                      .key(String(i))
                      .class('slot-held', i === FROM && 'job-path-from')
                      .attr('data-slot', String(i))
                      .style({ width: `${width}px`, height: `${height}px` })
                      .children(Skeleton(h, 'h-2.5 w-full')),
              ) ??
                [
                  'Every 5 minutes →',
                  `${kind} ${name}`,
                  'reads and writes 2 collections',
                  'calls 2 hosts',
                ].map((words, i) => h.span.key(String(i)).children(SkeletonText(h, words))),
            )
        : h.p
            .key('line')
            .class('job-path-line dotted')
            .onMount(HoldsBoxes({ key: parts }))
            .children(
              schedule !== undefined
                ? h.span
                    .key('from')
                    .class('job-path-from')
                    .attr('data-slot', String(FROM))
                    .children(scheduleWords(schedule.schedule, schedule.timezone), arrow)
                : from.length === 0
                  ? null
                  : h.span
                      .key('from')
                      .class('job-path-from')
                      .attr('data-slot', String(FROM))
                      .children(named(from), arrow),
              h.span
                .key('job')
                .attr('data-slot', String(FROM + 1))
                .children(`${kind === 'invoke' ? 'job' : kind} ${name}`),
              // What it calls couldn't be read: left out. The page's other reads say what failed.
              uses === undefined
                ? null
                : steps.length === 0
                  ? h.span
                      .key('none')
                      .attr('data-slot', String(FROM + 2))
                      .children(
                        uses.sdk.counts
                          ? 'no calls in the last 24 hours'
                          : `its calls are counted from version ${uses.sdk.min} of the SDK`,
                      )
                  : steps.map((step, i) =>
                      h.span
                        .key(step.verb)
                        .attr('data-slot', String(FROM + 2 + i))
                        .children(
                          `${step.verb} `,
                          named(step.to),
                          step.errors === 0
                            ? null
                            : h.span
                                .class('job-path-bad')
                                .children(` (${fmtNum(step.errors)} failed in 24h)`),
                        ),
                    ),
            ),
      QuietLink(h, mapHref(app, here, { item: node }), 'Map').attr('title', 'This job on the map'),
    );
};
