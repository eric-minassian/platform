/**
 * Jobs that failed every attempt, from the stage's dead-letter queue: a table
 * of them, and one letter in the split panel with its error, attempts, who
 * gave up on it and its payload. Redrive runs a letter again from its first
 * attempt, on the function its handler runs in now; a message the platform
 * didn't write (`unknown`) can only be discarded. The page owns which letter
 * is open and runs the actions; these draw them.
 */
import type { DeadLetterItem, DeadLettersResponse } from '@ericminassian/platform-core';
import { AsyncResult } from 'effect/reactivity';
import type { Html } from 'effect/ui/html';
import { type ApiFailure, failureMessage, failureOf } from '#domain/errors';
import { fmtDateTime, fmtNum, relTime } from '#domain/format';
import { Button, CodeBlock, EmptyState, Flash, KeyValues, Panel, Skeleton } from '../../ui/parts.ts';
import { SplitPanel } from '../../ui/SplitPanel.ts';
import { JobName, KindBadge, prettyJson } from './parts.ts';

const SOURCE: Record<DeadLetterItem['source'], string> = {
  sdk: 'the SDK, after its last retry',
  lambda: 'Lambda, after its last retry',
  scheduler: 'EventBridge Scheduler',
  eventbridge: 'EventBridge',
  unknown: 'unknown',
};

/** What a letter is called in a control's name: its job, or "message" when the platform didn't write it. */
export const letterLabel = (l: DeadLetterItem) => (l.kind === 'unknown' ? 'message' : l.name);

/** What a press on a letter or the panel's actions asks the page for. */
export interface LetterActions<M> {
  readonly open: (id: string) => M;
  readonly redrive: (id: string) => M;
  readonly discard: (id: string) => M;
  readonly redriveAll: M;
  readonly discardAll: M;
  readonly close: M;
}

export const DeadLettersPanel = <M>(
  h: Html.H<M>,
  options: {
    readonly result: AsyncResult.AsyncResult<DeadLettersResponse, ApiFailure>;
    readonly open: string | null;
    readonly busy: boolean;
    readonly on: LetterActions<M>;
  },
) => {
  const { result, open, busy, on } = options;
  const data = AsyncResult.isSuccess(result) ? result.value : undefined;
  const total = data?.total ?? 0;
  return Panel(h, {
    title: 'Dead letters',
    description: total > 0 ? `${fmtNum(total)} in the stage's dead-letter queue` : undefined,
    flush: true,
    dimmed: AsyncResult.isSuccess(result) && result.waiting,
    actions:
      total > 0
        ? [
            // Icons alone on a phone, so the title keeps the room beside them.
            Button(h, { size: 's', icon: 'undo', disabled: busy })
              .key('redrive-all')
              .attr('aria-label', 'Redrive all')
              .on('click', on.redriveAll)
              .children(h.span.class('max-sm:hidden').children('Redrive all')),
            Button(h, { size: 's', icon: 'remove', disabled: busy })
              .key('discard-all')
              .attr('aria-label', 'Discard all')
              .on('click', on.discardAll)
              .children(h.span.class('max-sm:hidden').children('Discard all')),
          ]
        : [],
    children: [
      data === undefined
        ? AsyncResult.isFailure(result)
          ? h.p
              .class('t-secondary px-4 pb-4')
              .attr('role', 'alert')
              .children(
                failureOf(result) === undefined
                  ? "The dead letters couldn't be read."
                  : failureMessage(failureOf(result)!),
              )
          : h.div
              .class('grid gap-3 px-4 pb-4')
              .attr('aria-busy', 'true')
              .children(Skeleton(h, 'h-5 w-full').key('a'), Skeleton(h, 'h-5 w-3/4').key('b'))
        : data.items.length === 0
          ? EmptyState(h, {
              title: 'No dead letters',
              children: ['Every job that ran either succeeded or will retry.'],
            })
          : lettersTable(h, data.items, open, busy, on),
      data !== undefined && data.total > data.items.length
        ? h.footer
            .class('panel-footer t-small t-secondary')
            .children(`${fmtNum(data.items.length)} of about ${fmtNum(data.total)} shown.`)
        : null,
    ],
  });
};

/** A row opens its letter (with Enter or Space too); its buttons act on it instead. */
const lettersTable = <M>(
  h: Html.H<M>,
  items: ReadonlyArray<DeadLetterItem>,
  open: string | null,
  busy: boolean,
  on: LetterActions<M>,
) =>
  h.table
    .class('tbl')
    .attr('aria-label', 'Dead letters')
    .children(
      h.thead.children(
        h.tr.children(
          h.th.attr('scope', 'col').children('Job'),
          h.th.attr('scope', 'col').children('Error'),
          h.th.class('max-sm:hidden').attrs({ scope: 'col', 'data-numeric': '' }).children('Attempts'),
          h.th.attrs({ scope: 'col', 'data-numeric': '' }).children('Failed'),
          // On a phone a row opens the letter, whose panel has the same two actions.
          h.th
            .class('max-sm:hidden')
            .attr('scope', 'col')
            .children(h.span.class('sr-only').children('Actions')),
        ),
      ),
      h.tbody.children(
        items.map((l) => {
          const pick = on.open(l.id);
          const label = letterLabel(l);
          const cell = () => h.td.on('click', pick);
          return h.tr
            .key(l.id)
            .attrs({
              'data-clickable': '',
              tabindex: '0',
              'aria-label': `${l.kind === 'unknown' ? 'Unknown message' : l.name}: ${l.error.name}`,
              'aria-selected': l.id === open ? 'true' : 'false',
            })
            .on('keydown', ({ key }) => (key === 'Enter' || key === ' ' ? pick : undefined), {
              preventDefault: true,
            })
            .children(
              cell().children(JobName(h, l.kind, l.name)),
              // Takes the room the other columns leave, and truncates there rather than widening the table.
              cell()
                .class('w-full max-w-0')
                .children(
                  h.div
                    .class('truncate')
                    .attr('title', l.error.message)
                    .children(h.span.class('text-[var(--bad)]').children(l.error.name), ' ', l.error.message),
                  l.preview === ''
                    ? null
                    : h.div.class('mono t-small t-secondary truncate').children(l.preview),
                ),
              cell()
                .class('max-sm:hidden')
                .attr('data-numeric', '')
                .children(l.attempts === null ? '—' : String(l.attempts)),
              cell()
                .attrs({
                  'data-numeric': '',
                  title: l.failedAt === null ? undefined : fmtDateTime(l.failedAt),
                })
                .children(l.failedAt === null ? '—' : relTime(l.failedAt)),
              h.td
                .class('w-0 py-0 whitespace-nowrap text-right max-sm:hidden')
                .children(
                  h.div
                    .class('flex justify-end gap-1')
                    .children(
                      l.kind === 'unknown'
                        ? null
                        : Button(h, { size: 's', disabled: busy })
                            .attr('aria-label', `Redrive ${label}`)
                            .on('click', on.redrive(l.id))
                            .children('Redrive'),
                      Button(h, { size: 's', disabled: busy })
                        .attr('aria-label', `Discard ${label}`)
                        .on('click', on.discard(l.id))
                        .children('Discard'),
                    ),
                ),
            );
        }),
      ),
    );

/** One letter in the split panel: what failed, how often, who gave up, and what it carried. */
export const LetterPanel = <M>(h: Html.H<M>, letter: DeadLetterItem, busy: boolean, on: LetterActions<M>) =>
  SplitPanel(h, {
    key: 'letter',
    props: { title: letter.kind === 'unknown' ? 'Unknown message' : letter.name, label: 'Dead letter' },
    onEmit: { RequestedClose: () => on.close },
    slots: {
      actions: h.div.class('flex items-center gap-2').children(
        Button(h, { size: 's', disabled: busy })
          .attr('aria-label', `Discard this ${letterLabel(letter)}`)
          .on('click', on.discard(letter.id))
          .children('Discard'),
        letter.kind === 'unknown'
          ? null
          : Button(h, { size: 's', icon: 'undo', disabled: busy })
              .attr('aria-label', `Redrive this ${letterLabel(letter)}`)
              .on('click', on.redrive(letter.id))
              .children('Redrive'),
      ),
      body: h.div.class('grid max-w-3xl gap-5').children(
        h.p
          .class('t-secondary flex flex-wrap items-center gap-2')
          .children(
            KindBadge(h, letter.kind),
            letter.failedAt === null
              ? 'Failed at an unknown time'
              : `Failed ${relTime(letter.failedAt)}, ${fmtDateTime(letter.failedAt)}`,
          ),
        Flash(h, {
          tone: 'bad',
          title: letter.error.name,
          children: [h.span.class('whitespace-pre-wrap break-words').children(letter.error.message)],
        }),
        KeyValues(h, [
          [
            'Attempts',
            h.span.class('tabular').children(letter.attempts === null ? 'unknown' : String(letter.attempts)),
          ],
          ['Given up by', SOURCE[letter.source]],
          ['Message', h.span.class('mono break-all').children(letter.id)],
        ]),
        h.section
          .class('grid gap-2')
          .children(
            h.h3.class('t-heading-xs').children('Payload, cut to a few hundred characters'),
            CodeBlock(h, prettyJson(letter.preview) || '—'),
          ),
      ),
    },
  });
