/**
 * What a stage sent over the last 30 days, newest first: to whom, about what, and how far each got.
 * The one open is beside the list: what became of it and when, what sent it, and its body where the
 * app keeps them (`EmailFrame`). The address keeps the open one and what narrows the list.
 */
import { EmailEventType, type SentEmail } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Option, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureOf } from '#domain/errors';
import { type ListMoment, listMomentFormat } from '#domain/format';
import { Here } from '../../links.ts';
import { GetEmailBody, ListMessages, ListSuppressed, messagesAsked } from '../../queries/email.ts';
import { stageMemory } from '../../queries/remembered.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { ClearFilters, FilterField, NoMatches } from '../../ui/Filters.ts';
import { Inspector } from '../../ui/Inspector.ts';
import { MenuButton } from '../../ui/MenuButton.ts';
import { Moment } from '../../ui/Moment.ts';
import { PageBody } from '../../ui/Page.ts';
import { EmptyState, Skeleton, SkeletonText, WithCode } from '../../ui/parts.ts';
import { Row } from '../../ui/rows.ts';
import { ShowMore } from '../../ui/ShowMore.ts';
import { StaleFlash } from '../logs/rows.ts';
import { MessageDetail } from './message.ts';
import { DELIVERY, stepsOf } from './words.ts';

/** How many messages each stage listed last. */
const rowsMemory = stageMemory('emails', Schema.Finite);
const RememberRows = Command.make(
  'RememberEmails',
  { args: { key: Schema.String, rows: Schema.Finite } },
  ({ key, rows }) => rowsMemory.write(key, rows),
);

const MessagesMessage = UiSchema.TaggedEnum({
  Opened: { item: Schema.String },
  Closed: {},
  TypedFilter: { q: Schema.String },
  PickedStatus: { value: Schema.String },
  Cleared: {},
  ClickedMore: {},
  Read: {},
});
type Msg = typeof MessagesMessage.Type;

export const MessagesEvents = UiSchema.TaggedEnum({
  /** A row opened (`item`), or the open one closed. */
  Opened: { item: Schema.NullOr(Schema.String) },
  Filtered: { q: Schema.String, status: Schema.NullOr(EmailEventType) },
});

const Props = Schema.Struct({
  app: AppName,
  stage: StageName,
  here: Here,
  /** Part of the recipient's address. */
  q: Schema.String,
  status: Schema.NullOr(EmailEventType),
  item: Schema.NullOr(Schema.String),
});
type Props = typeof Props.Type;

const argsOf = ({ app, stage, q, status }: Props) => ({
  app,
  stage,
  ...(q.trim() === '' ? {} : { to: q.trim() }),
  ...(status === null ? {} : { status }),
});

const itemsOf = (
  result: AsyncResult.AsyncResult<{ readonly items: ReadonlyArray<SentEmail> }, unknown>,
): ReadonlyArray<SentEmail> => Option.getOrUndefined(AsyncResult.value(result))?.items ?? [];

export const Messages = Html.component({
  name: 'EmailMessages',
  props: Props,
  model: Schema.Null,
  message: MessagesMessage,
  events: MessagesEvents,
  reads: { prefs: ConsoleKey },
  queries: {
    messages: {
      query: ListMessages,
      args: ({ props }) => argsOf(props),
      onChange: () => MessagesMessage.Read(),
    },
    // Whether the address of a message that went wrong can be mailed again.
    suppressed: { query: ListSuppressed, args: ({ props: { app, stage } }) => ({ app, stage }) },
    body: {
      query: GetEmailBody,
      args: ({ props: { app, stage, item }, queries }) => {
        const open = itemsOf(queries.messages).find((each) => each.id === item);
        return open?.body ? { app, stage, id: open.id } : undefined;
      },
      // One message's is never shown as another's, to whom it wasn't sent.
      dropPrevious: true,
      // Someone's mail: a page's history entry doesn't keep it.
      restore: false,
    },
  },
}).make({
  init: () => null,
  update: {
    Opened: ($, { item }) => $.emit(MessagesEvents.Opened({ item: item === $.props.item ? null : item })),
    Closed: ($) => $.emit(MessagesEvents.Opened({ item: null })),
    TypedFilter: ($, { q }) => $.emit(MessagesEvents.Filtered({ q, status: $.props.status })),
    PickedStatus: ($, { value }) =>
      $.emit(
        MessagesEvents.Filtered({
          q: $.props.q,
          status: Option.getOrNull(Schema.decodeUnknownOption(EmailEventType)(value)),
        }),
      ),
    Cleared: ($) => $.emit(MessagesEvents.Filtered({ q: '', status: null })),
    ClickedMore: ($) => $.loadMore('messages'),
    Read: ($) => {
      const { app, stage, q, status } = $.props;
      return !AsyncResult.isSuccess($.queries.messages) || q !== '' || status !== null
        ? $.model
        : $.run(
            RememberRows.make({ key: `${app}/${stage}`, rows: $.queries.messages.value.items.length }).pipe(
              Command.asNoop,
            ),
          );
    },
  },
  view: (h) => {
    const { app, stage, q, status, item } = h.props;
    const { utc } = h.reads.prefs;
    const result = h.queries.messages;
    const answer = Option.getOrUndefined(AsyncResult.value(result));
    const leaving = answer !== undefined && answer.pages[0]?.asked !== messagesAsked(argsOf(h.props));
    // None, held from the filters before, says nothing of these.
    const held = leaving && answer.items.length === 0 ? undefined : answer;
    const rows = held?.items ?? [];
    const filtered = q !== '' || status !== null;
    const open = rows.find((each) => each.id === item);
    return PageBody(h, {
      bleed: true,
      children: [
        h.div
          .key('tools')
          .class('mail-tools')
          .children(
            FilterField(h, {
              value: q,
              label: 'Filter messages',
              placeholder: 'Filter by recipient',
              onInput: (text) => MessagesMessage.TypedFilter({ q: text }),
            }),
            MenuButton(h, {
              key: 'status',
              props: {
                look: 'button',
                size: 's',
                label: 'Status',
                text: status === null ? 'All statuses' : DELIVERY[status].word,
                entries: [
                  { value: 'any', label: 'All statuses', selected: status === null },
                  ...EmailEventType.literals.map((each) => ({
                    value: each,
                    label: DELIVERY[each].word,
                    selected: each === status,
                  })),
                ],
              },
              onEmit: { Picked: ({ value }) => MessagesMessage.PickedStatus({ value }) },
            }),
            filtered && held?.items.length !== 0 ? ClearFilters(h, MessagesMessage.Cleared()) : null,
            h.span.class('mail-kept').children('Last 30 days'),
          ),
        held === undefined && AsyncResult.isFailure(result)
          ? h.div
              .key('failed')
              .class('mail-gutter')
              .children(
                ErrorState(h, {
                  key: 'failed',
                  props: {
                    title: 'Couldn’t load the messages',
                    failure: failureOf(result),
                    inline: true,
                    flush: true,
                  },
                }),
              )
          : held === undefined
            ? table(h, skeletons(h, rowsMemory.read(`${app}/${stage}`) ?? 12)).key('table')
            : rows.length === 0 && held.more._tag === 'End'
              ? h.div.key('none').children(
                  filtered
                    ? NoMatches(h, {
                        title: noneOf('No', q, status),
                        onClear: MessagesMessage.Cleared(),
                      })
                    : EmptyState(h, {
                        icon: 'mail',
                        title: 'No messages in the last 30 days',
                        children: WithCode(
                          h,
                          'Each one `Email.send` sends is listed here, with how far it got.',
                        ),
                      }),
                )
              : h.div
                  .key('table')
                  .class('mail-list')
                  .attr('data-waiting', leaving ? '' : undefined)
                  .children(
                    StaleFlash(h, result, { noun: 'messages', utc }),
                    // A filter that's rarely met: a page ends after so many messages, whether or not it found
                    // one.
                    rows.length === 0
                      ? NoMatches(h, {
                          title: noneOf('No recent', q, status),
                          onClear: MessagesMessage.Cleared(),
                        })
                      : table(
                          h,
                          rows.map((message) =>
                            h.lazy(messageRow, message, message.id === item, listMomentFormat(utc, 'minute')),
                          ),
                        ),
                    h.div.class('mail-more').children(
                      ShowMore(h, {
                        list: h.id('list'),
                        count: rows.length,
                        more: held.more,
                        noun: 'more messages',
                        text: rows.length === 0 ? 'Look further back' : 'Show 50 more',
                        onMore: MessagesMessage.ClickedMore(),
                      }),
                    ),
                  ),
      ],
      inspector:
        item === null
          ? undefined
          : Inspector(h, {
              key: 'message',
              props: {
                item,
                title: open?.subject || (open === undefined ? 'Message' : '(No subject)'),
                label: 'Message',
              },
              slots: {
                actions: null,
                body: h.div.class('mail-open').children(
                  open === undefined
                    ? unlisted(h, held !== undefined)
                    : MessageDetail(h, {
                        app,
                        here: h.props.here,
                        utc,
                        message: open,
                        listed:
                          AsyncResult.isSuccess(h.queries.suppressed) &&
                          h.queries.suppressed.value.items.some((each) => each.address === open.to),
                        body: h.queries.body,
                      }),
                ),
                foot: null,
              },
              onEmit: { RequestedClose: () => MessagesMessage.Closed() },
            }),
    });
  },
});

type H = Html.H<Msg>;

/** "No messages to “lee”". */
const noneOf = (no: 'No' | 'No recent', q: string, status: EmailEventType | null): string =>
  q.trim() === ''
    ? `${no} messages${status === null ? '' : ' with this status'}`
    : `${no} messages to “${q.trim()}”`;

const table = <C extends View.Children<Msg>>(h: H, rows: C) =>
  h.table
    .id(h.id('list'))
    .class('tbl mail-table')
    .attr('aria-label', 'Messages')
    .children(
      h.thead.children(
        h.tr.children(
          h.th.attr('scope', 'col').class('mail-c-to').children('To'),
          h.th.attr('scope', 'col').children('Subject'),
          h.th.attr('scope', 'col').class('mail-c-tag').children('Template'),
          h.th.attr('scope', 'col').class('mail-c-delivery').children('Delivery'),
          h.th.attrs({ scope: 'col', 'data-numeric': '' }).class('mail-c-sent').children('Sent'),
        ),
      ),
      h.tbody.children(rows),
    );

const messageRow = (h: H, message: SentEmail, selected: boolean, moment: (value: string) => ListMoment) =>
  Row(h, { open: MessagesMessage.Opened({ item: message.id }), selected, item: message.id })
    .key(message.id)
    .children(
      h.td.class('mail-c-to').attr('title', message.to).children(message.to),
      h.td
        .class('mail-c-subject')
        .attr('title', message.subject)
        .children(
          message.subject === '' ? h.span.class('t-secondary').children('(No subject)') : message.subject,
        ),
      h.td
        .class('mail-c-tag')
        .children(
          message.tag === undefined
            ? h.span.class('t-secondary').children('—')
            : h.span.class('mono').attr('title', message.tag).children(message.tag),
        ),
      h.td
        .class('mail-c-delivery')
        .children(h.span.class('mail-delivery').children(steps(h, message), DELIVERY[message.status].word)),
      h.td
        .attr('data-numeric', '')
        .class('mail-c-sent')
        .children(Moment(h, moment(message.ts), message.ts)),
    );

/** A dot for each step, joined as far as it got; the word beside them says it. */
const steps = (h: H, message: SentEmail) =>
  h.span
    .class('mail-steps')
    .attr('aria-hidden', 'true')
    .children(
      stepsOf(message).map(({ type, reached }) =>
        h.span
          .key(type)
          .attrs({ 'data-reached': reached ? '' : undefined, 'data-tone': DELIVERY[type].tone }),
      ),
    );

const skeletons = (h: H, rows: number) =>
  Array.from({ length: Math.min(Math.max(rows, 1), 50) }, (_, i) =>
    h.tr
      .key(`reading:${i}`)
      .attr('aria-busy', 'true')
      .children(
        h.td.class('mail-c-to').children(SkeletonText(h, ['ana@example.com', 'p.ito@example.org'][i % 2]!)),
        h.td.class('mail-c-subject').children(Skeleton(h, ['h-3 w-3/5', 'h-3 w-2/5', 'h-3 w-1/2'][i % 3]!)),
        h.td.class('mail-c-tag').children(SkeletonText(h, 'reply-received')),
        h.td.class('mail-c-delivery').children(SkeletonText(h, 'oo Delivered')),
        h.td.attr('data-numeric', '').class('mail-c-sent').children(SkeletonText(h, '07:00')),
      ),
  );

/** An address opened on a message the list doesn't have: further back, filtered out, or gone. */
const unlisted = (h: H, read: boolean) =>
  read
    ? h.p
        .key('unlisted')
        .class('t-secondary')
        .children(
          'It isn’t among the messages listed. Older ones are under “Show 50 more”, and none is kept past 30 days.',
        )
    : h.div
        .key('reading')
        .class('grid gap-3')
        .attr('aria-busy', 'true')
        .children(Skeleton(h, 'h-3 w-40'), Skeleton(h, 'h-20 w-full'), Skeleton(h, 'h-28 w-full'));
