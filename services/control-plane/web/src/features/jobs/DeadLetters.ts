/**
 * Messages that failed every attempt, from the stage's dead-letter queue: those of one job as its
 * page's tab, or, on the list of jobs, those the platform didn't write (`unknown`), which no job
 * answers for. One opens beside the list. Redrive runs letters again from their first attempt, on
 * the function their handler runs in now; a message without a job can only be discarded.
 *
 * Both act on the ones ticked, else on the one open, else on all of them, and are reviewed: a run can't
 * be taken back, and a discarded message is gone. The queue is read whole, so nothing here is by the page.
 */
import type { DeadLetterItem, DeadLettersResponse } from '@ericminassian/platform-core';
import { PROD_STAGE } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, UiSchema } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { type ApiFailure, failureMessage, failureOf } from '#domain/errors';
import { agoFormat, fmtNum, momentFormat, plural, relTime } from '#domain/format';
import { activityHref, Here, jobHref } from '../../links.ts';
import { ListActivity } from '../../queries/changes.ts';
import { Discard, ListDeadLetters, Redrive } from '../../queries/jobs.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { Diff } from '../../ui/Diff.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { heldRows, HoldsHeights } from '../../ui/held.ts';
import { Inspector } from '../../ui/Inspector.ts';
import { PageBody } from '../../ui/Page.ts';
import { Button, EmptyState, QuietLink, Section, Skeleton, SkeletonText } from '../../ui/parts.ts';
import { ReviewDialog } from '../../ui/Review.ts';
import { Row, RowControls } from '../../ui/rows.ts';
import { ActivityRow } from '../activity/ActivityLine.ts';
import { payloadLines } from '../form/lines.ts';
import { LetterDetails } from './Letter.ts';
import { payloadGist } from './run.ts';

/** The messages no job of the platform's sent. */
export const UNKNOWN = 'unknown';

/** `queue:refresh`, or `unknown` for the messages the platform didn't write. */
const jobOf = (letter: DeadLetterItem): string =>
  letter.kind === 'unknown' ? UNKNOWN : `${letter.kind}:${letter.name}`;

/** A job's letters among the stage's. */
export const lettersOf = (
  letters: AsyncResult.AsyncResult<DeadLettersResponse, ApiFailure>,
  job: string,
): ReadonlyArray<DeadLetterItem> =>
  AsyncResult.isSuccess(letters) ? letters.value.items.filter((letter) => jobOf(letter) === job) : [];

/** The letter whose row takes focus once these go: the next one that stays, else the one before. */
export const besideLetters = (
  items: ReadonlyArray<DeadLetterItem>,
  ids: ReadonlyArray<string>,
): string | null => {
  const last = items.findLastIndex((letter) => ids.includes(letter.id));
  const stays = (letter: DeadLetterItem) => !ids.includes(letter.id);
  return (items.slice(last + 1).find(stays) ?? items.slice(0, Math.max(0, last)).findLast(stays))?.id ?? null;
};

const LetterRow = Html.ref('DeadLetter', 'tr');
const LettersPart = Html.ref('DeadLetters', 'section');

const Which = Schema.Literals(['redrive', 'discard']);

/** What the review asks, as it was when it opened: it reads the same while the letters go. */
const Asking = Schema.Struct({
  which: Which,
  ids: Schema.Array(Schema.String),
  /** The one letter's payload and error; none for several. */
  one: Schema.NullOr(
    Schema.Struct({ id: Schema.String, preview: Schema.String, error: Schema.String, failed: Schema.String }),
  ),
  beside: Schema.NullOr(Schema.String),
});
type Asking = typeof Asking.Type;

const Model = Schema.Struct({
  checked: Schema.Array(Schema.String),
  /** The letter open, where the page's address doesn't keep it. */
  open: Schema.NullOr(Schema.String),
  asking: Schema.NullOr(Asking),
  askOpen: Schema.Boolean,
  sent: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  typed: Schema.String,
});

const LettersMessage = UiSchema.TaggedEnum({
  ReadLetters: {},
  OpenedLetter: { id: Schema.String },
  ClosedLetter: {},
  Ticked: { id: Schema.String },
  TickedAll: {},
  ClickedAct: { which: Which },
  ClosedReview: {},
  TypedName: { value: Schema.String },
  Confirmed: {},
  Acted: { which: Which, count: Schema.Finite, ids: Schema.Array(Schema.String) },
  Failed: { reason: Schema.String },
});
type Msg = typeof LettersMessage.Type;
type H = Html.H<Msg>;

export const LettersEvents = UiSchema.TaggedEnum({ Opened: { item: Schema.NullOr(Schema.String) } });

const Props = Schema.Struct({
  app: AppName,
  stage: StageName,
  here: Here,
  /** `queue:refresh`, or `unknown`. */
  job: Schema.String,
  /** What it's called, and what it's typed as to discard its letters on production. */
  name: Schema.String,
  /** The attempts its config gives it. */
  attempts: Schema.optional(Schema.Finite),
  /** The letter open, where the page's address keeps it. */
  item: Schema.optional(Schema.NullOr(Schema.String)),
});
type Props = typeof Props.Type;

const keyOf = ({ app, stage, job }: Props) => `${app}/${stage}/${job}`;
const openOf = (props: Props, model: typeof Model.Type) =>
  props.item === undefined ? model.open : props.item;

/**
 * What Redrive and Discard act on: the ones ticked, else the one open, else all of them. The review says how
 * many.
 */
const actedOn = (
  items: ReadonlyArray<DeadLetterItem>,
  checked: ReadonlyArray<string>,
  open: string | null,
): ReadonlyArray<DeadLetterItem> => {
  const picked = checked.length > 0 ? checked : open === null ? [] : [open];
  const found = items.filter((letter) => picked.includes(letter.id));
  return found.length > 0 ? found : items;
};

export const DeadLetters = Html.component({
  name: 'DeadLetters',
  props: Props,
  model: Model,
  message: LettersMessage,
  events: LettersEvents,
  // What the list of jobs draws over the messages without one.
  slots: ['before'],
  reads: { prefs: ConsoleKey },
  queries: {
    letters: {
      query: ListDeadLetters,
      args: ({ props }) => ({ app: props.app, stage: props.stage }),
      onChange: () => LettersMessage.ReadLetters(),
    },
  },
  restore: (model) => ({
    ...model,
    checked: [],
    asking: null,
    askOpen: false,
    sent: false,
    error: null,
    typed: '',
  }),
}).make({
  init: () => ({
    checked: [],
    open: null,
    asking: null,
    askOpen: false,
    sent: false,
    error: null,
    typed: '',
  }),
  update: {
    ReadLetters: ($) => {
      if (!AsyncResult.isSuccess($.queries.letters)) return $.model;
      const ids = new Set(lettersOf($.queries.letters, $.props.job).map((letter) => letter.id));
      return $.evolve({ checked: (checked) => checked.filter((id) => ids.has(id)) });
    },
    OpenedLetter: ($, { id }) => {
      const item = openOf($.props, $.model) === id ? null : id;
      return $.evolve({ open: item }).emit(LettersEvents.Opened({ item }));
    },
    ClosedLetter: ($) => $.evolve({ open: null }).emit(LettersEvents.Opened({ item: null })),
    Ticked: ($, { id }) =>
      $.evolve({
        checked: (checked) =>
          checked.includes(id) ? checked.filter((each) => each !== id) : [...checked, id],
      }),
    TickedAll: ($) => {
      const ids = lettersOf($.queries.letters, $.props.job).map((letter) => letter.id);
      return $.evolve({ checked: (checked) => (checked.length === ids.length ? [] : ids) });
    },
    ClickedAct: ($, { which }) => {
      const items = lettersOf($.queries.letters, $.props.job);
      const letters = actedOn(items, $.model.checked, openOf($.props, $.model));
      const [first] = letters;
      if (first === undefined) return $.model;
      const ids = letters.map((letter) => letter.id);
      return $.evolve({
        asking: {
          which,
          ids,
          one:
            letters.length > 1
              ? null
              : {
                  id: first.id,
                  preview: first.preview,
                  error: `${first.error.name}: ${first.error.message}`,
                  failed: [
                    first.attempts === null ? 'failed' : `failed ${first.attempts} of ${first.attempts}`,
                    ...(first.failedAt === null ? [] : [relTime(first.failedAt)]),
                  ].join(' · '),
                },
          beside: besideLetters(items, ids),
        },
        askOpen: true,
        sent: false,
        error: null,
        typed: '',
      });
    },
    ClosedReview: ($) => $.evolve({ askOpen: false }),
    TypedName: ($, { value }) => $.evolve({ typed: value }),
    Confirmed: ($) => {
      const { asking, askOpen } = $.model;
      if (asking === null || !askOpen) return $.model;
      const { app, stage } = $.props;
      // Each is named: without ids the API takes every job's.
      const { which, ids } = asking;
      const outcome = Command.match({
        onSuccess: ({ count }: { readonly count: number }) => LettersMessage.Acted({ which, count, ids }),
        onFailure: (failure: ApiFailure) => LettersMessage.Failed({ reason: failureMessage(failure) }),
      });
      return $.evolve({ error: null, sent: true }).run(
        which === 'redrive'
          ? Redrive.make({ app, stage, ids }).pipe(outcome)
          : Discard.make({ app, stage, ids }).pipe(outcome),
      );
    },
    Acted: ($, { which, count, ids }) => {
      const { name, job } = $.props;
      const letters = plural(count, job === UNKNOWN ? 'message' : 'dead letter');
      const beside = $.model.asking?.beside ?? null;
      const open = openOf($.props, $.model);
      const gone = open !== null && ids.includes(open);
      const next = $.evolve({ askOpen: false, checked: [], ...(gone ? { open: null } : {}) })
        .send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: {
            id: `letters:${which}:${ids[0] ?? ''}`,
            title: which === 'redrive' ? `Moved ${letters} back to ${name}` : `Discarded ${letters}`,
            type: 'success',
          },
        })
        // What was pressed can go with the letters, and focus with it: it moves on to the letter
        // beside them, or to the part itself once there are none.
        .run(
          HtmlCommand.Focus.make({ ref: beside === null ? LettersPart : LetterRow.at(beside) }).pipe(
            Command.asNoop,
          ),
        );
      return gone ? next.emit(LettersEvents.Opened({ item: null })) : next;
    },
    Failed: ($, { reason }) => $.evolve({ error: reason, sent: false }),
  },
  view: (h, model) => {
    const { app, stage, here, job, name, attempts } = h.props;
    const { utc } = h.reads.prefs;
    const result = h.queries.letters;
    const items = lettersOf(result, job);
    const loose = job === UNKNOWN;
    const openId = openOf(h.props, model);
    const open = openId === null ? undefined : items.find((letter) => letter.id === openId);
    const busy = h.isRunning(Redrive) || h.isRunning(Discard);
    const read = AsyncResult.isSuccess(result);
    const failure = failureOf(result);
    const kept = `letters:${keyOf(h.props)}`;
    const act = (which: 'redrive' | 'discard') => {
      const label = which === 'redrive' ? 'Redrive' : 'Discard';
      const icon = which === 'redrive' ? 'rotate-ccw' : 'trash';
      return Button(h, {
        size: 's',
        icon,
        disabled: busy || !read,
        ...(which === 'discard' ? { variant: 'danger' } : {}),
      })
        .key(which)
        .id(h.id('letters-act', which))
        .on('click', LettersMessage.ClickedAct({ which }))
        .children(label);
    };
    const actions = loose ? [act('discard')] : [act('redrive'), act('discard')];
    const count = model.checked.length;
    const list = read
      ? table(h, items, { open: open?.id, checked: model.checked, attempts, utc })
      : loading(h, heldRows(kept, 1));
    const failed =
      failure === undefined || read
        ? null
        : ErrorState(h, {
            key: 'failed',
            props: { title: 'Couldn’t load the dead letters', failure, inline: true, flush: true },
          });
    const body = loose
      ? // Messages nobody expects are drawn only once there are some.
        items.length === 0
        ? null
        : Section(h, {
            title: 'Messages without a job',
            count: items.length,
            note: 'in the dead-letter queue, written by something other than the platform',
            end: actions,
            children: [h.div.class('table-frame').children(list)],
          })
            .key('letters')
            .ref(LettersPart)
            .id(h.id('letters'))
            .attr('tabindex', '-1')
      : h.section
          .key('letters')
          .ref(LettersPart)
          .id(h.id('letters'))
          .class('job-letters')
          .attrs({ tabindex: '-1', 'aria-label': 'Dead letters' })
          .children(
            failed !== null
              ? h.div.key('failed').class('job-gutter job-tools').children(failed)
              : read && items.length === 0
                ? EmptyState(h, {
                    icon: 'inbox',
                    title: 'No dead letters',
                    children: [
                      attempts === undefined
                        ? 'A message that fails every attempt is kept here for 14 days.'
                        : `A message that fails ${attempts === 1 ? 'its one attempt' : `all ${attempts} attempts`} is kept here for 14 days.`,
                    ],
                    action: [
                      h.a
                        .class('btn')
                        .attrs({
                          href: jobHref(app, here, kindOf(job), name),
                          'data-size': 's',
                        })
                        .children('View runs'),
                    ],
                  }).key('none')
                : [
                    h.div
                      .key('tools')
                      .class('job-tools')
                      .children(
                        !read
                          ? h.span.class('t-small').children(SkeletonText(h, '1 message · kept 14 days'))
                          : h.span
                              .class('t-small t-secondary')
                              .attr('role', 'status')
                              .children(
                                count > 0
                                  ? `${fmtNum(count)} selected`
                                  : `${plural(items.length, 'message')} · kept 14 days`,
                              ),
                        h.span.class('job-tools-end').children(actions),
                      ),
                    h.div
                      .key('list')
                      .class('job-letters-list')
                      .onMount(HoldsHeights({ key: kept, parts: 'tbody > tr', reading: !read }))
                      .children(list),
                  ],
            Earlier(h, { key: 'earlier', props: { app, stage, here, name } }),
          );
    return PageBody(h, {
      bleed: !loose,
      children: [h.slots.before, body, review(h, model, busy)],
      inspector: open === undefined ? undefined : letterPanel(h, open),
    });
  },
});

const kindOf = (job: string) => job.slice(0, job.indexOf(':')) as 'queue' | 'event' | 'cron' | 'invoke';

const head = (h: H, all: 'none' | 'some' | 'all' | undefined) =>
  h.thead.children(
    h.tr.children(
      h.th
        .class('job-c-tick')
        .attr('scope', 'col')
        .children(
          all === undefined
            ? // The box's place, so the words after it don't move over for it.
              h.span
                .class('inline-block size-3.5 align-middle')
                .children(h.span.class('sr-only').children('Select'))
            : h.input
                .class('check')
                .attrs({ type: 'checkbox', 'aria-label': 'Select all', title: 'Select all' })
                .prop('indeterminate', all === 'some')
                .checked(all === 'all')
                .on('change', LettersMessage.TickedAll()),
        ),
      h.th.class('job-c-message').attr('scope', 'col').children('Message'),
      h.th.class('job-c-error').attr('scope', 'col').children('Error'),
      h.th.class('job-c-attempt').attrs({ scope: 'col', 'data-numeric': '' }).children('Attempts'),
      h.th.class('job-c-when').attrs({ scope: 'col', 'data-numeric': '' }).children('Failed'),
    ),
  );

const table = (
  h: H,
  items: ReadonlyArray<DeadLetterItem>,
  o: {
    readonly open: string | undefined;
    readonly checked: ReadonlyArray<string>;
    readonly attempts: number | undefined;
    readonly utc: boolean;
  },
) => {
  const when = momentFormat(o.utc, 'second');
  const ago = agoFormat(o.utc);
  return h.table
    .key('letters')
    .class('tbl job-dead')
    .attr('aria-label', 'Dead letters')
    .children(
      head(h, o.checked.length === 0 ? 'none' : o.checked.length === items.length ? 'all' : 'some'),
      h.tbody.children(
        items.map((letter) => {
          const gist = payloadGist(letter.preview) ?? letter.id;
          const error = [h.b.children(letter.error.name), ' ', letter.error.message];
          return Row(h, {
            open: LettersMessage.OpenedLetter({ id: letter.id }),
            selected: letter.id === o.open,
            item: letter.id,
          })
            .key(letter.id)
            .ref(LetterRow.at(letter.id))
            .id(h.id('letter', letter.id))
            .children(
              h.td.class('job-c-tick').children(
                RowControls(h, [
                  h.input
                    .class('check')
                    .attrs({ type: 'checkbox', 'aria-label': `Select ${gist}` })
                    .checked(o.checked.includes(letter.id))
                    .on('change', LettersMessage.Ticked({ id: letter.id })),
                ]),
              ),
              h.td.class('job-c-message').children(
                h.span.class('mono').attr('title', letter.id).children(gist),
                // Where the column is too narrow for both, the error goes under what failed.
                h.span.class('job-dead-error').children(error),
              ),
              h.td
                .class('job-c-error')
                .children(h.span.class('job-outcome').attr('title', letter.error.message).children(error)),
              h.td
                .class('job-c-attempt')
                .attr('data-numeric', '')
                .children(
                  letter.attempts === null
                    ? '—'
                    : `${letter.attempts} of ${Math.max(letter.attempts, o.attempts ?? 0)}`,
                ),
              h.td
                .class('job-c-when')
                .attr('data-numeric', '')
                .children(
                  letter.failedAt === null
                    ? '—'
                    : h.time
                        .attrs({ datetime: letter.failedAt, title: when(letter.failedAt) })
                        .children(ago(letter.failedAt)),
                ),
            );
        }),
      ),
    );
};

const loading = (h: H, rows: ReturnType<typeof heldRows>) =>
  h.table
    .key('reading')
    .class('tbl job-dead')
    .attrs({ 'aria-label': 'Dead letters', 'aria-busy': 'true' })
    .children(
      head(h, undefined),
      h.tbody.children(
        (rows.length === 0 ? [{}] : rows).map((room, i) =>
          h.tr
            .key(String(i))
            .style(room)
            .children(
              h.td.class('job-c-tick'),
              h.td.class('job-c-message').children(SkeletonText(h, 'src_19 · scheduled')),
              h.td.class('job-c-error').children(Skeleton(h, 'h-3 w-3/5')),
              h.td.class('job-c-attempt').attr('data-numeric', '').children(SkeletonText(h, '2 of 2')),
              h.td.class('job-c-when').attr('data-numeric', '').children(SkeletonText(h, '15h ago')),
            ),
        ),
      ),
    );

/** One letter beside the list. */
const letterPanel = (h: Html.H<Msg> & { readonly props: Props }, letter: DeadLetterItem) => {
  const { app, stage, here, attempts } = h.props;
  return Inspector(h, {
    key: 'letter',
    props: { item: letter.id, title: 'Dead letter', label: 'Dead letter' },
    onEmit: { RequestedClose: () => LettersMessage.ClosedLetter() },
    slots: {
      actions: null,
      // On a phone the sheet covers the list's own buttons.
      foot: h.div.class('job-letter-acts').children(
        Button(h, { size: 's', icon: 'trash', variant: 'danger' })
          .on('click', LettersMessage.ClickedAct({ which: 'discard' }))
          .children('Discard'),
        letter.kind === 'unknown'
          ? null
          : Button(h, { size: 's', icon: 'rotate-ccw' })
              .on('click', LettersMessage.ClickedAct({ which: 'redrive' }))
              .children('Redrive'),
      ),
      body: LetterDetails(h, {
        key: 'details',
        props: { app, stage, here, letter, ...(attempts === undefined ? {} : { attempts }) },
      }),
    },
  });
};

const review = (h: Html.H<Msg> & { readonly props: Props }, model: typeof Model.Type, busy: boolean) => {
  const { asking } = model;
  if (asking === null) return null;
  const { app, stage, name, job, attempts } = h.props;
  const { which, ids, one, beside } = asking;
  const loose = job === UNKNOWN;
  const letters = plural(ids.length, loose ? 'message' : 'dead letter');
  const redrive = which === 'redrive';
  const it = ids.length === 1;
  const payload = one === null ? undefined : parsed(one.preview);
  const tries =
    attempts === undefined
      ? 'from their first attempt'
      : `with ${attempts} new ${attempts === 1 ? 'attempt' : 'attempts'}`;
  return ReviewDialog(h, {
    key: `ask:${which}`,
    open: model.askOpen,
    title: `${redrive ? 'Redrive' : 'Discard'} ${letters}`,
    where: { app, stage },
    target: loose ? undefined : [h.span.children(`${kindOf(job)} `), h.span.class('mono').children(name)],
    body: [
      one === null
        ? null
        : Diff(h, {
            head: one.id.length > 24 ? `${one.id.slice(0, 24)}…` : one.id,
            end: one.failed,
            lines: payloadLines(payload ?? one.preview, { value: payload ?? one.preview }).lines.map(
              (line) => ({
                ...line,
                kind: redrive ? ('same' as const) : ('removed' as const),
              }),
            ),
            foot: one.error,
          }).key('payload'),
      h.p
        .key('after')
        .class('job-note')
        .children(
          redrive
            ? `${it ? 'The message leaves dead letters and goes' : 'The messages leave dead letters and go'} back on ${name} ${it ? tries.replace('their', 'its') : tries}, on the function live now. Once a worker picks ${it ? 'it' : 'them'} up, ${it ? 'it' : 'they'} can’t be taken back.`
            : `${it ? 'The message is' : 'The messages are'} deleted and won’t run again.`,
        ),
    ],
    confirmLabel: `${redrive ? 'Redrive' : 'Discard'} ${letters}`,
    danger: !redrive,
    // Deleted on production, they're gone for good: that takes the name.
    typed:
      redrive || stage !== PROD_STAGE
        ? undefined
        : {
            name: loose ? app : name,
            value: model.typed,
            onInput: (value) => LettersMessage.TypedName({ value }),
          },
    running: busy,
    error: model.error,
    returnTo: !model.sent
      ? h.id('letters-act', which)
      : beside === null
        ? h.id('letters')
        : h.id('letter', beside),
    onConfirm: LettersMessage.Confirmed(),
    onClose: LettersMessage.ClosedReview(),
  });
};

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** How many of the redrives and discards before are listed: Activity has the rest. */
const EARLIER = 5;

const Earlier = Html.component({
  name: 'EarlierLetters',
  props: Schema.Struct({ app: AppName, stage: StageName, here: Here, name: Schema.String }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { prefs: ConsoleKey },
  queries: {
    activity: {
      query: ListActivity,
      args: ({ props }) => ({
        app: props.app,
        stage: props.stage,
        group: 'jobs' as const,
        target: props.name,
      }),
    },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { app, here, name } = h.props;
    const result = h.queries.activity;
    // It's beside the point where it can't be read: Activity says so itself.
    const events = AsyncResult.isSuccess(result)
      ? result.value.items
          .filter((e) => e.kind === 'dead.redrive' || e.kind === 'dead.discard')
          .slice(0, EARLIER)
      : [];
    if (events.length === 0) return h.div.class('hidden');
    const when = momentFormat(h.reads.prefs.utc, 'minute');
    const ago = agoFormat(h.reads.prefs.utc);
    return h.div.class('job-earlier').children(
      Section(h, {
        title: `Earlier on ${name}`,
        heading: ['Earlier on ', h.span.class('mono').children(name)],
        end: [QuietLink(h, activityHref(app, here, { q: name }), 'Activity')],
        children: [
          h.ul
            .class('activity')
            .attr('aria-label', 'Earlier redrives and discards')
            .children(
              events.map((event) =>
                ActivityRow(h, event, {
                  href: activityHref(app, here, { q: name, item: event.id }),
                  ago,
                  when,
                }),
              ),
            ),
        ],
      }),
    );
  },
});
