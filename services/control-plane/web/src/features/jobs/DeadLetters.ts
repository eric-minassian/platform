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
import { Html } from 'effect/ui/html';
import { type ApiFailure, failureOf } from '#domain/errors';
import { fmtDateTime, fmtNum, relTime } from '#domain/format';
import { ErrorState } from '../../ui/ErrorState.ts';
import {
  Button,
  CodeBlock,
  EmptyLoading,
  EmptyState,
  Flash,
  Ghost,
  HeldRoom,
  KeyValues,
  Panel,
  Skeleton,
} from '../../ui/parts.ts';
import { Row, RowControls } from '../../ui/rows.ts';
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

/**
 * Where focus goes once letters are acted on and leave the queue, taking the control pressed with
 * them: the row of the letter beside the one that went (`LetterRow`), else the panel itself.
 */
export const LetterRow = Html.ref('DeadLetter', 'tr');
export const LettersPanel = Html.ref('DeadLetters', 'section');

/** Where a letter's Discard was pressed: its row, or its split panel. */
export type DiscardFrom = 'row' | 'panel';

/**
 * The ids of what a confirmation gives focus back to (`ConfirmDialog`'s `returnTo`): the control
 * that asked it, or, once the letters went with that control, the row beside them or the panel.
 */
export const letterIds = {
  row: <M>(h: Html.H<M>, id: string) => h.id('dead-letter', id),
  panel: <M>(h: Html.H<M>) => h.id('dead-letters'),
  discard: <M>(h: Html.H<M>, from: DiscardFrom, id: string) => h.id(`dead-letter-${from}-discard`, id),
  all: <M>(h: Html.H<M>, which: 'redrive' | 'discard') => h.id(`dead-letters-${which}-all`),
};

/** The letter whose row takes focus when `id`'s goes: the next one, else the one before. */
export const besideLetter = (items: ReadonlyArray<DeadLetterItem>, id: string): string | null => {
  const at = items.findIndex((l) => l.id === id);
  return at === -1 ? null : (items[at + 1]?.id ?? items[at - 1]?.id ?? null);
};

/** What a press on a letter or the panel's actions asks the page for. */
export interface LetterActions<M> {
  readonly open: (id: string) => M;
  readonly redrive: (id: string) => M;
  readonly discard: (id: string, from: DiscardFrom) => M;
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
    /** The rows it listed last time, held while it's read (none: its empty state's room). */
    readonly rows: number;
  },
) => {
  const { result, open, busy, on, rows } = options;
  const data = AsyncResult.isSuccess(result) ? result.value : undefined;
  const total = data?.total ?? 0;
  // Letters there last time are likely there still: their actions' room is held, unseen (on a
  // phone they wrap under the title). Both keep their words there too: an icon alone wouldn't tell
  // the one that discards every letter from the one that runs them again.
  const held = data === undefined && rows > 0 && !AsyncResult.isFailure(result);
  return Panel(h, {
    title: 'Dead letters',
    description:
      data === undefined
        ? held
          ? null
          : // A failed read keeps the line the count would take, blank, so the card keeps its height.
            AsyncResult.isFailure(result) && rows > 0
            ? '\u200b'
            : undefined
        : total > 0
          ? `${fmtNum(total)} in the stage's dead-letter queue`
          : undefined,
    flush: true,
    dimmed: AsyncResult.isSuccess(result) && result.waiting,
    actions: held
      ? [
          Ghost(h, 'rounded-(--radius-control)', [
            Button(h, { size: 's', icon: 'undo' }).children('Redrive all'),
          ]).key('redrive-all'),
          Ghost(h, 'rounded-(--radius-control)', [
            Button(h, { size: 's', icon: 'remove' }).children('Discard all'),
          ]).key('discard-all'),
        ]
      : total > 0
        ? [
            Button(h, { size: 's', icon: 'undo', disabled: busy })
              .key('redrive-all')
              .id(letterIds.all(h, 'redrive'))
              .on('click', on.redriveAll)
              .children('Redrive all'),
            Button(h, { size: 's', icon: 'remove', disabled: busy })
              .key('discard-all')
              .id(letterIds.all(h, 'discard'))
              .on('click', on.discardAll)
              .children('Discard all'),
          ]
        : [],
    children: [
      data === undefined
        ? AsyncResult.isFailure(result)
          ? // In the room the letters took while they were read.
            HeldRoom(
              h,
              [lettersLoading(h, rows)],
              [
                ErrorState(h, {
                  key: 'error:result',
                  props: {
                    title: "Couldn't load the dead letters",
                    inline: true,
                    ...(failureOf(result) === undefined ? {} : { failure: failureOf(result)! }),
                  },
                }),
              ],
            )
          : lettersLoading(h, rows)
        : data.items.length === 0
          ? EmptyState(h, {
              icon: 'checklist',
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
  })
    .ref(LettersPanel)
    .id(letterIds.panel(h))
    .class('dead-letters')
    .attrs({ tabindex: '-1', 'aria-label': 'Dead letters' });
};

/** The letters while they're read: as many rows as last time (none: its empty state's room). */
const lettersLoading = <M>(h: Html.H<M>, rows: number) =>
  rows === 0
    ? EmptyLoading(h, { body: true })
    : lettersHead(h).children(
        h.tbody.children(
          Array.from({ length: rows }, (_, i) =>
            h.tr
              .key(String(i))
              .attr('aria-busy', 'true')
              .children(
                h.td.children(h.div.class('flex h-5 items-center').children(Skeleton(h, 'h-3.5 w-28'))),
                // The error's line and the payload's under it.
                h.td
                  .class('w-full max-w-0')
                  .children(
                    h.div
                      .class('flex h-[18px] items-center')
                      .children(Skeleton(h, ['h-3 w-3/5', 'h-3 w-1/2', 'h-3 w-2/3'][i % 3]!)),
                    h.div.class('flex h-4 items-center').children(Skeleton(h, 'h-2.5 w-2/5')),
                  ),
                h.td.class('max-sm:hidden').children(Skeleton(h, 'ml-auto h-3 w-4')),
                h.td.children(Skeleton(h, 'ml-auto h-3 w-12')),
                h.td.class('w-0 max-sm:hidden').children(Skeleton(h, 'ml-auto h-3 w-28')),
              ),
          ),
        ),
      );

/** The letters' table and its head: what's listed under it goes in its body. */
const lettersHead = <M>(h: Html.H<M>) =>
  h.table
    .class('tbl')
    .attr('aria-label', 'Dead letters')
    .children(
      h.thead.children(
        h.tr.children(
          // At least the room these columns' cells take, so they sit where they will while it's read.
          h.th.class('min-w-36 sm:min-w-44').attr('scope', 'col').children('Job'),
          h.th.attr('scope', 'col').children('Error'),
          h.th
            .class('min-w-20 max-sm:hidden')
            .attrs({ scope: 'col', 'data-numeric': '' })
            .children('Attempts'),
          h.th.class('min-w-20').attrs({ scope: 'col', 'data-numeric': '' }).children('Failed'),
          // On a phone a row opens the letter, whose panel has the same two actions.
          h.th
            .class('min-w-40 max-sm:hidden')
            .attr('scope', 'col')
            .children(h.span.class('sr-only').children('Actions')),
        ),
      ),
    );

/** A row opens its letter (with Enter or Space too); its buttons act on it instead. */
const lettersTable = <M>(
  h: Html.H<M>,
  items: ReadonlyArray<DeadLetterItem>,
  open: string | null,
  busy: boolean,
  on: LetterActions<M>,
) =>
  lettersHead(h).children(
    h.tbody.children(
      items.map((l) => {
        const label = letterLabel(l);
        return Row(h, {
          open: on.open(l.id),
          selected: l.id === open,
          label: `${l.kind === 'unknown' ? 'Unknown message' : l.name}: ${l.error.name}`,
        })
          .key(l.id)
          .ref(LetterRow.at(l.id))
          .id(letterIds.row(h, l.id))
          .children(
            h.td.children(JobName(h, l.kind, l.name)),
            // Takes the room the other columns leave, and truncates there rather than widening the table.
            h.td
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
            h.td
              .class('max-sm:hidden')
              .attr('data-numeric', '')
              .children(l.attempts === null ? '—' : String(l.attempts)),
            h.td
              .attrs({
                'data-numeric': '',
                title: l.failedAt === null ? undefined : fmtDateTime(l.failedAt),
              })
              .children(l.failedAt === null ? '—' : relTime(l.failedAt)),
            h.td.class('w-0 py-0 whitespace-nowrap text-right max-sm:hidden').children(
              h.div.class('flex justify-end gap-1').children(
                RowControls(h, [
                  l.kind === 'unknown'
                    ? null
                    : Button(h, { size: 's', disabled: busy })
                        .attr('aria-label', `Redrive ${label}`)
                        .on('click', on.redrive(l.id))
                        .children('Redrive'),
                  Button(h, { size: 's', disabled: busy })
                    .id(letterIds.discard(h, 'row', l.id))
                    .attr('aria-label', `Discard ${label}`)
                    .on('click', on.discard(l.id, 'row'))
                    .children('Discard'),
                ]),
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
          .id(letterIds.discard(h, 'panel', letter.id))
          .attr('aria-label', `Discard this ${letterLabel(letter)}`)
          .on('click', on.discard(letter.id, 'panel'))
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
