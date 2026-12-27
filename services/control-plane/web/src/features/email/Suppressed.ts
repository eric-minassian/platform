/**
 * The addresses SES no longer sends to from a stage: put there by a hard bounce or a complaint, or
 * by hand here. What each was put there for is read from the mail that bounced or was complained
 * about, while that's kept. Taking one off and adding one are reviewed: the first lets mail out to
 * someone who may not want it, the second stops it.
 */
import { isEmailAddress, type SentEmail, SuppressedAddress } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Option, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, UiSchema, type View } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { failureMessage, failureOf } from '#domain/errors';
import { fmtNum, listMomentFormat, relTime } from '#domain/format';
import { emailHref, Here } from '../../links.ts';
import { ListMessages, ListSuppressed, Suppress, Unsuppress } from '../../queries/email.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { Diff } from '../../ui/Diff.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { Segments } from '../../ui/Filters.ts';
import { awaited, HeldColumns, heldRows, HoldsHeights } from '../../ui/held.ts';
import { HelpTip } from '../../ui/HelpTip.ts';
import { Moment } from '../../ui/Moment.ts';
import { PageBody } from '../../ui/Page.ts';
import { Button, EmptyLoading, EmptyState, SkeletonText, Status } from '../../ui/parts.ts';
import { ReviewDialog } from '../../ui/Review.ts';
import { ShowMore } from '../../ui/ShowMore.ts';
import { reasonOf } from './words.ts';

type Reason = SuppressedAddress['reason'];
const Reason = SuppressedAddress.fields.reason;

const REASONS: Readonly<Record<Reason, { readonly word: string; readonly tone: 'warn' | 'bad' }>> = {
  bounce: { word: 'Bounce', tone: 'warn' },
  complaint: { word: 'Complaint', tone: 'bad' },
};

const SuppressedMessage = UiSchema.TaggedEnum({
  /** `after`: the address listed after it (else before it), which focus goes on to once it's removed. */
  ClickedRemove: { row: SuppressedAddress, after: Schema.NullOr(Schema.String) },
  ConfirmedRemove: {},
  ClosedRemove: {},
  Removed: { address: Schema.String },
  FailedRemove: { address: Schema.String, reason: Schema.String },
  ClickedAdd: {},
  TypedAddress: { text: Schema.String },
  PickedReason: { reason: Reason },
  ConfirmedAdd: {},
  ClosedAdd: {},
  Added: { address: Schema.String },
  FailedAdd: { reason: Schema.String },
  ClickedMore: {},
});
type Msg = typeof SuppressedMessage.Type;

const CLOSED = {
  removing: null,
  removeOpen: false,
  after: null,
  adding: false,
  address: '',
  reason: 'bounce' as Reason,
  error: null,
};

/** What focus goes on to once an address is removed: the next one's Remove, or the list's own part. */
const RemoveButton = Html.ref('SuppressedRemove', 'button');
const ListPart = Html.ref('SuppressedList', 'div');

export const Suppressed = Html.component({
  name: 'EmailSuppressed',
  props: Schema.Struct({ app: AppName, stage: StageName, here: Here }),
  model: Schema.Struct({
    /** The address the review asks about, kept while it closes. */
    removing: Schema.NullOr(SuppressedAddress),
    removeOpen: Schema.Boolean,
    after: Schema.NullOr(Schema.String),
    adding: Schema.Boolean,
    address: Schema.String,
    reason: Reason,
    error: Schema.NullOr(Schema.String),
  }),
  message: SuppressedMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    suppressed: {
      query: ListSuppressed,
      args: ({ props: { app, stage } }) => ({ app, stage }),
    },
    bounced: {
      query: ListMessages,
      args: ({ props: { app, stage } }) => ({ app, stage, status: 'bounced' as const }),
    },
    complained: {
      query: ListMessages,
      args: ({ props: { app, stage } }) => ({ app, stage, status: 'complained' as const }),
    },
  },
  restore: () => CLOSED,
}).make({
  init: () => CLOSED,
  update: {
    ClickedRemove: ($, { row, after }) => $.evolve({ removing: row, removeOpen: true, after }),
    ClosedRemove: ($) => $.evolve({ removeOpen: false }),
    ConfirmedRemove: ($) => {
      const { removing, removeOpen, after } = $.model;
      if (removing === null || !removeOpen) return $.model;
      const { app, stage } = $.props;
      const { address } = removing;
      // The dialog closes and the row goes at once (`Unsuppress`'s optimistic patch); a failure puts
      // the row back and says why. The Remove pressed goes with its row, so focus moves on.
      return $.evolve({ removeOpen: false })
        .run(
          Unsuppress.make({ app, stage, address }).pipe(
            Command.match({
              onSuccess: () => SuppressedMessage.Removed({ address }),
              onFailure: (failure) =>
                SuppressedMessage.FailedRemove({ address, reason: failureMessage(failure) }),
            }),
          ),
        )
        .run(
          HtmlCommand.Focus.make({ ref: after === null ? ListPart : RemoveButton.at(after) }).pipe(
            Command.asNoop,
          ),
        );
    },
    Removed: ($, { address }) =>
      $.send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: { id: `suppressed:${address}`, title: `Removed ${address}`, type: 'success' },
      }),
    FailedRemove: ($, { address, reason }) =>
      $.send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: {
          id: `suppressed:${address}`,
          title: `Couldn’t remove ${address}`,
          description: reason,
          type: 'error',
        },
      }),
    ClickedAdd: ($) => $.evolve({ adding: true, address: '', reason: 'bounce', error: null }),
    TypedAddress: ($, { text }) => $.evolve({ address: text, error: null }),
    PickedReason: ($, { reason }) => $.evolve({ reason }),
    ClosedAdd: ($) => $.evolve({ adding: false }),
    ConfirmedAdd: ($) => {
      const { app, stage } = $.props;
      const address = $.model.address.trim();
      return !isEmailAddress(address)
        ? $.model
        : $.evolve({ error: null }).run(
            Suppress.make({ app, stage, address, reason: $.model.reason }).pipe(
              Command.match({
                onSuccess: () => SuppressedMessage.Added({ address }),
                onFailure: (failure) => SuppressedMessage.FailedAdd({ reason: failureMessage(failure) }),
              }),
            ),
          );
    },
    Added: ($, { address }) =>
      $.evolve({ adding: false }).send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: { id: `suppressed:${address}`, title: `Added ${address}`, type: 'success' },
      }),
    FailedAdd: ($, { reason }) => $.evolve({ error: reason }),
    ClickedMore: ($) => $.loadMore('suppressed'),
  },
  view: (h, model) => {
    const { app, stage, here } = h.props;
    const result = h.queries.suppressed;
    const held = Option.getOrUndefined(AsyncResult.value(result));
    const rows = held?.items ?? [];
    const mail = [h.queries.bounced, h.queries.complained].flatMap(
      (read) => Option.getOrUndefined(AsyncResult.value(read))?.items ?? [],
    );
    const moment = listMomentFormat(h.reads.prefs.utc, 'minute');
    const room = `suppressed:${app}/${stage}`;
    // What a bounce or a complaint said comes with the mail it was about.
    const reading = held === undefined || awaited(h.queries.bounced, h.queries.complained);
    const address = model.address.trim();
    const listed = rows.some((each) => each.address === address);
    const { removing } = model;
    return PageBody(h, {
      children: [
        h.div
          .key('list')
          .ref(ListPart)
          .class('mail-suppressed')
          .attrs({ tabindex: '-1', role: 'region', 'aria-label': 'Suppressed addresses' })
          .children(
            h.div.class('mail-head').children(
              h.span
                .class('mail-head-count')
                .children(
                  held === undefined
                    ? AsyncResult.isFailure(result)
                      ? 'Suppressed addresses'
                      : SkeletonText(h, '2 suppressed addresses')
                    : `${fmtNum(rows.length)}${held.more._tag === 'End' ? '' : '+'} suppressed ${rows.length === 1 ? 'address' : 'addresses'}`,
                ),
              HelpTip(h, {
                key: 'help',
                props: {
                  label: 'About suppressed addresses',
                  text: 'Addresses that bounced hard or marked mail as spam. The app can’t mail them until they’re removed. Remove a complaint only if the person asked to hear from you again.',
                },
              }),
              h.span
                .class('ml-auto')
                .children(
                  Button(h, { size: 's', icon: 'plus' })
                    .id(h.id('add'))
                    .on('click', SuppressedMessage.ClickedAdd())
                    .children('Add address'),
                ),
            ),
            h.div.class('table-frame').children(
              held === undefined && AsyncResult.isFailure(result)
                ? ErrorState(h, {
                    key: 'failed',
                    props: {
                      title: 'Couldn’t load the suppressed addresses',
                      failure: failureOf(result),
                      inline: true,
                    },
                  })
                : held === undefined
                  ? heldRows(room, 3).length === 0
                    ? EmptyLoading(h)
                    : table(h, room, true, skeletons(h, room)).key('table')
                  : rows.length === 0
                    ? EmptyState(h, { icon: 'ban', title: 'No suppressed addresses' })
                        .key('none')
                        .onMount(HoldsHeights({ key: room, parts: 'tr' }))
                    : table(
                        h,
                        room,
                        reading,
                        rows.map((row, at) => {
                          const detail = detailOf(row, mail);
                          return h.tr.key(row.address).children(
                            h.td.class('mail-c-address').children(
                              h.a
                                .attrs({
                                  href: emailHref(app, here, { q: row.address }),
                                  title: `${row.address}: what it was sent`,
                                })
                                .children(row.address),
                            ),
                            h.td.children(Status(h, REASONS[row.reason].tone, REASONS[row.reason].word)),
                            h.td.class('mail-c-detail').children(detail ?? '—'),
                            h.td.class('mail-c-added').children(Moment(h, moment(row.since), row.since)),
                            h.td.class('mail-c-act').children(
                              Button(h, { size: 'xs', icon: 'x' })
                                .ref(RemoveButton.at(row.address))
                                .attr('aria-label', `Remove ${row.address}`)
                                .on(
                                  'click',
                                  SuppressedMessage.ClickedRemove({
                                    row,
                                    after: (rows[at + 1] ?? rows[at - 1])?.address ?? null,
                                  }),
                                )
                                .children(h.span.class('mail-act-word').children('Remove')),
                            ),
                          );
                        }),
                      ).key('table'),
            ),
            held === undefined
              ? null
              : ShowMore(h, {
                  list: h.id('list'),
                  count: rows.length,
                  more: held.more,
                  noun: 'more addresses',
                  onMore: SuppressedMessage.ClickedMore(),
                }),
          ),
        ReviewDialog(h, {
          key: 'add',
          open: model.adding,
          title: 'Add an address to the suppression list',
          where: { app, stage },
          target: ['email'],
          description: `Nothing ${stage} sends reaches it until it’s removed.`,
          body: (first) => [
            h.div
              .key('address')
              .class('field')
              .children(
                h.label.class('field-label').attr('for', h.id('address')).children('Address'),
                first(
                  h.input.id(h.id('address')).class('ctl').attrs({
                    type: 'email',
                    autocomplete: 'off',
                    spellcheck: 'false',
                    placeholder: 'name@example.com',
                  }),
                )
                  .value(model.address)
                  .on('input', ({ value }) => SuppressedMessage.TypedAddress({ text: value }))
                  .on('keydown', ({ key, repeat }) =>
                    key === 'Enter' && !repeat && isEmailAddress(address) && !listed
                      ? SuppressedMessage.ConfirmedAdd()
                      : undefined,
                  ),
                listed ? h.p.class('field-hint').children('It’s on the list already.') : null,
              ),
            h.div
              .key('reason')
              .class('field')
              .children(
                h.span.class('field-label').children('Listed as'),
                Segments(h, {
                  label: 'Listed as',
                  value: model.reason,
                  choices: Reason.literals.map((value) => ({ value, label: REASONS[value].word })),
                  onPick: (reason) => SuppressedMessage.PickedReason({ reason }),
                }),
              ),
          ],
          confirmLabel: 'Add address',
          notReady: listed
            ? 'It’s on the list already'
            : isEmailAddress(address)
              ? undefined
              : 'Type an email address',
          running: h.isRunning(Suppress),
          error: model.error,
          returnTo: h.id('add'),
          onConfirm: SuppressedMessage.ConfirmedAdd(),
          onClose: SuppressedMessage.ClosedAdd(),
        }),
        removing === null
          ? null
          : ReviewDialog(h, {
              key: `remove:${removing.address}`,
              open: model.removeOpen,
              title: `Remove a ${removing.reason} from the suppression list`,
              where: { app, stage },
              target: ['email'],
              body: [
                Diff(h, {
                  head: 'Suppression list',
                  icon: 'ban',
                  end: '1 address',
                  lines: [{ kind: 'removed', field: removing.reason, value: removing.address, prose: true }],
                }).key('diff'),
                h.p
                  .key('note')
                  .class('mail-note')
                  .children(
                    removing.reason === 'complaint'
                      ? `${removing.address} marked mail from this app as spam ${relTime(removing.since)}. Mailing them again without their consent hurts the domain’s reputation with every receiver.`
                      : `${removing.address} can be mailed again from ${stage}. If it bounces again, it goes back on the list.`,
                  ),
              ],
              confirmLabel: 'Remove from the list',
              running: false,
              onConfirm: SuppressedMessage.ConfirmedRemove(),
              onClose: SuppressedMessage.ClosedRemove(),
            }),
      ],
    });
  },
});

/** What put it on the list, from the last of its mail that ended that way. */
const detailOf = (row: SuppressedAddress, mail: ReadonlyArray<SentEmail>): string | undefined => {
  const last = mail.find(
    (each) => each.to === row.address && each.status === (row.reason === 'bounce' ? 'bounced' : 'complained'),
  );
  return last === undefined
    ? undefined
    : row.reason === 'complaint'
      ? `Marked “${last.subject}” as spam`
      : reasonOf(last);
};

type H = Html.H<Msg>;

const table = <C extends View.Children<Msg>>(h: H, held: string, reading: boolean, rows: C) =>
  h.table
    .id(h.id('list'))
    .class('tbl mail-addresses')
    .attr('aria-label', 'Suppressed addresses')
    .children(
      HeldColumns(h, { key: held, reading }),
      h.thead.children(
        h.tr.children(
          h.th.attr('scope', 'col').class('mail-c-address').children('Address'),
          h.th.attr('scope', 'col').children('Reason'),
          h.th.attr('scope', 'col').class('mail-c-detail').children('Detail'),
          h.th.attr('scope', 'col').class('mail-c-added').children('Added'),
          h.th.attr('scope', 'col').class('mail-c-act').children(h.span.class('sr-only').children('Remove')),
        ),
      ),
      h.tbody.children(rows),
    );

const skeletons = (h: H, held: string) =>
  heldRows(held, 3).map((room, i) =>
    h.tr
      .key(`reading:${i}`)
      .style(room)
      .attr('aria-busy', 'true')
      .children(
        h.td
          .class('mail-c-address')
          .children(SkeletonText(h, ['ana@example.com', 'name@mailer.example.net'][i % 2]!)),
        h.td.children(SkeletonText(h, 'o Complaint')),
        h.td.class('mail-c-detail').children(SkeletonText(h, '550 5.1.1 The account does not exist')),
        h.td.class('mail-c-added').children(SkeletonText(h, 'Dec 21, 08:59')),
        h.td.class('mail-c-act'),
      ),
  );
