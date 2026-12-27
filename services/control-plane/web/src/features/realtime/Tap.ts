/**
 * What's published on a channel while it's listened to, newest last, as a terminal reads. Nothing is
 * stored: it starts empty, and Pause only holds what's drawn still, counting what arrives behind it.
 *
 * A subscription to a pattern (`notes/*`) hears every channel it covers and isn't told which one a
 * message came on, so one channel of it is listened to by naming it in the bar.
 */
import { channelMatches, isChannel } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { absurd, Effect, Option, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Component, Mount, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureOf } from '#domain/errors';
import { fmtBytes, fmtNum, fmtSpan } from '#domain/format';
import { timeFormat } from '#domain/time';
import { type Feed, FEED_KEEPS, Gap, Heard, TailChannel } from '../../queries/realtime.ts';
import { stageMemory } from '../../queries/remembered.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { Segments } from '../../ui/Filters.ts';
import { HelpTip } from '../../ui/HelpTip.ts';
import { Icon } from '../../ui/Icon.ts';
import { MenuButton } from '../../ui/MenuButton.ts';
import { Button, EmptyState, Status } from '../../ui/parts.ts';
import { Row } from '../../ui/rows.ts';

/** The most kinds of event that fit the bar as segments. */
const SEGMENTS = 4;
/** The newest messages, which light up as they arrive. */
const FRESH = 2;
/** The segment for every kind: no event is called this. */
const ALL = '';

export const TapEvents = UiSchema.TaggedEnum({
  Opened: { message: Heard },
  /** Another channel to listen to. */
  Picked: { channel: Schema.String },
});

const TapMessage = UiSchema.TaggedEnum({
  ToggledPause: {},
  PickedType: { type: Schema.String },
  ClickedMessage: { message: Heard },
  TypedChannel: { text: Schema.String },
  SubmittedChannel: {},
  LeftChannel: {},
});
type Msg = typeof TapMessage.Type;

/** What was heard when it was paused. */
const Held = Schema.Struct({
  messages: Schema.Array(Heard),
  gaps: Schema.Array(Gap),
  received: Schema.Finite,
});

const Props = Schema.Struct({
  app: AppName,
  stage: StageName,
  channel: Schema.String,
  /** The pattern of the live config that covers it, once that's read. */
  declared: Schema.NullOr(Schema.String),
  /** The kinds of event its schema declares; none while that's read. */
  types: Schema.optional(Schema.Array(Schema.String)),
  /** The key of the message open beside it. */
  open: Schema.NullOr(Schema.String),
});

/** The kinds a channel's schema declared last, so the bar has them, and its height, before that's read. */
const declaredTypes = stageMemory('channel-types', Schema.Array(Schema.String));
const RemembersTypes = Mount.make(
  'RemembersTypes',
  { args: { key: Schema.String, types: Schema.optional(Schema.Array(Schema.String)) } },
  (_bar: Element, _, changes) =>
    changes.pipe(
      Stream.changesWith((a, b) => a.key === b.key && a.types?.join() === b.types?.join()),
      Stream.runForEach(({ key, types }) =>
        types === undefined ? Effect.void : declaredTypes.write(key, types),
      ),
      Effect.as(Component.noop),
    ),
);

/** The part of a channel that's typed: what's after the pattern's prefix. */
const restOf = (pattern: string, channel: string) =>
  channel === pattern ? '' : channel.slice(pattern.length - 1);

/**
 * The channel typed after a pattern's prefix: the pattern itself when nothing is, undefined when it can't be
 * one.
 */
export const channelTyped = (pattern: string, text: string): string | undefined => {
  const rest = text.trim();
  if (rest === '' || rest === '*') return pattern;
  const channel = `${pattern.slice(0, -1)}${rest}`;
  return isChannel(channel) && channelMatches(pattern, channel) ? channel : undefined;
};

/** The kinds of event to pick from: those declared, then any others heard, in the order they came. */
export const typesOf = (
  declared: ReadonlyArray<string>,
  messages: ReadonlyArray<Heard>,
): ReadonlyArray<string> => [
  ...new Set([...declared, ...messages.flatMap((each) => (each.type === undefined ? [] : [each.type]))]),
];

export const Tap = Html.component({
  name: 'Tap',
  props: Props,
  model: Schema.Struct({
    paused: Schema.NullOr(Held),
    type: Schema.NullOr(Schema.String),
    /** What's typed for a channel of the pattern; null until it's typed in. */
    typed: Schema.NullOr(Schema.String),
  }),
  message: TapMessage,
  events: TapEvents,
  reads: { prefs: ConsoleKey },
  queries: {
    feed: {
      query: TailChannel,
      args: ({ props: { app, stage, channel } }) => ({ app, stage, channel }),
    },
  },
  // A feed held still belongs to the visit that held it: nothing of it is kept.
  restore: false,
}).make({
  init: () => ({ paused: null, type: null, typed: null }),
  update: {
    ToggledPause: ($) => {
      if ($.model.paused !== null) return $.evolve({ paused: null });
      const feed = Option.getOrUndefined(AsyncResult.value($.queries.feed));
      return feed === undefined
        ? $.model
        : $.evolve({ paused: { messages: feed.messages, gaps: feed.gaps, received: feed.received } });
    },
    PickedType: ($, { type }) => $.evolve({ type: type === ALL ? null : type }),
    ClickedMessage: ($, { message }) => $.emit(TapEvents.Opened({ message })),
    TypedChannel: ($, { text }) => $.evolve({ typed: text }),
    // Only Enter listens to another: left without it, the field says what's listened to again.
    LeftChannel: ($) => $.evolve({ typed: null }),
    SubmittedChannel: ($) => {
      const { declared, channel } = $.props;
      if (declared === null || $.model.typed === null) return $.model;
      const next = channelTyped(declared, $.model.typed);
      return next === undefined || next === channel ? $.model : $.emit(TapEvents.Picked({ channel: next }));
    },
  },
  view: (h, model) => {
    const { channel, declared, open } = h.props;
    const { utc } = h.reads.prefs;
    const result = h.queries.feed;
    const feed = Option.getOrUndefined(AsyncResult.value(result));
    const failure = failureOf(result);
    const { paused } = model;
    const { messages, gaps } = paused ?? feed ?? { messages: [], gaps: [] };
    const place = `${h.props.app}/${h.props.stage}/${channel}`;
    const types = typesOf(h.props.types ?? declaredTypes.read(place) ?? [], feed?.messages ?? []);
    const shown = model.type === null ? messages : messages.filter((each) => each.type === model.type);
    const time = clockOf(utc);
    return h.section
      .class('rt-tap')
      .attr('aria-label', 'Live messages')
      .children(
        h.div
          .class('rt-bar')
          .onMount(
            RemembersTypes({ key: place, ...(h.props.types === undefined ? {} : { types: h.props.types }) }),
          )
          .children(
            standing(h, feed, failure !== undefined, paused !== null),
            declared !== null && declared.endsWith('/*')
              ? narrow(h, declared, channel, model.typed)
              : h.span.class('mono rt-id truncate').attr('title', channel).children(channel),
            types.length < 2
              ? null
              : types.length <= SEGMENTS
                ? Segments(h, {
                    label: 'Type of message',
                    value: model.type ?? ALL,
                    choices: [
                      { value: ALL, label: 'All' },
                      ...types.map((type) => ({ value: type, label: type })),
                    ],
                    onPick: (type) => TapMessage.PickedType({ type }),
                  }).key('types')
                : h.div
                    .key('types')
                    .class('rt-types')
                    .children(
                      MenuButton(h, {
                        key: 'menu',
                        props: {
                          look: 'button',
                          size: 's',
                          label: 'Type of message',
                          text: model.type ?? 'All types',
                          entries: [
                            { value: ALL, label: 'All types', selected: model.type === null },
                            ...types.map((type) => ({
                              value: type,
                              label: type,
                              selected: type === model.type,
                            })),
                          ],
                        },
                        onEmit: { Picked: ({ value }) => TapMessage.PickedType({ type: value }) },
                      }),
                    ),
            Button(h, {
              size: 's',
              icon: paused === null ? 'pause' : 'play',
              disabled: feed === undefined && paused === null,
            })
              .key('pause')
              .class('rt-pause')
              .on('click', TapMessage.ToggledPause())
              .children(paused === null ? 'Pause' : 'Resume'),
          ),
        h.div
          .key('log')
          .class('rt-log')
          .children(
            shown.length > 0
              ? log(h, shown, model.type === null ? gaps : [], {
                  time,
                  open,
                  newest: paused === null ? feed?.received : undefined,
                })
              : failure !== undefined && feed === undefined
                ? h.div
                    .key('failed')
                    .class('rt-none')
                    .children(
                      ErrorState(h, {
                        key: 'tap-failed',
                        props: { title: 'Couldn’t listen to the channel', inline: true, failure },
                      }),
                    )
                : h.div
                    .key('none')
                    .class('rt-none')
                    .children(
                      model.type === null
                        ? EmptyState(h, {
                            icon: 'radio-tower',
                            title: 'No messages yet',
                            children: ['They appear here as they’re published.'],
                          })
                        : EmptyState(h, {
                            icon: 'radio-tower',
                            title: `No ${model.type} messages yet`,
                            children: ['They appear here as they’re published.'],
                            action: [
                              Button(h, { size: 's' })
                                .on('click', TapMessage.PickedType({ type: ALL }))
                                .children('Show all types'),
                            ],
                          }),
                    ),
          ),
        h.div.class('rt-foot').children(
          h.span
            .class('truncate tabular')
            .attr('title', feed?.problem)
            .children(footOf(feed, failure !== undefined, paused?.received)),
          h.span.class('rt-unstored').children(
            'Not stored',
            HelpTip(h, {
              key: 'stored',
              props: {
                label: 'About what’s listened to',
                text: `It listens as a subscriber does, from when this page opened, and keeps the last ${FEED_KEEPS} messages while it’s open.`,
              },
            }),
          ),
        ),
      );
  },
});

type H = Html.H<Msg>;

const clockOf = (utc: boolean) =>
  timeFormat(utc, { hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3 });

/** Whether it's listening, first in the bar. */
const standing = (h: H, feed: Feed | undefined, failed: boolean, paused: boolean) => {
  if (failed) return Status(h, 'bad', 'Not listening');
  if (paused) return Status(h, 'muted', 'Paused');
  const state = feed?.state;
  switch (state) {
    case 'live':
      return Status(h, 'ok', 'Live', { live: true });
    case 'retrying':
      return Status(h, 'warn', 'Reconnecting');
    case 'resting':
      return Status(h, 'muted', 'Not listening');
    case 'connecting':
    case undefined:
      return Status(h, 'pending', 'Connecting');
    default:
      return absurd<never>(state);
  }
};

/** What's under the messages: how many came, or why none do. */
export const footOf = (feed: Feed | undefined, failed: boolean, pausedAt: number | undefined): string => {
  const received = feed?.received ?? 0;
  if (pausedAt !== undefined) return `Paused · ${fmtNum(received - pausedAt)} new`;
  if (failed) return 'Not listening';
  const state = feed?.state;
  switch (state) {
    case 'retrying':
      return `${feed?.problem?.replace(/\.$/, '') ?? 'The connection was lost'}. Trying again.`;
    case 'resting':
      return 'Stopped while nobody was here';
    case 'live':
      return received === 0 ? 'Streaming' : `${fmtNum(received)} since you opened this`;
    case 'connecting':
    case undefined:
      return 'Connecting';
    default:
      return absurd<never>(state);
  }
};

/** The channel, where a pattern covers it: its prefix, and a field for the rest. Empty is all of them. */
const narrow = (h: H, pattern: string, channel: string, typed: string | null) => {
  const prefix = pattern.slice(0, -1);
  const text = typed ?? restOf(pattern, channel);
  const wrong = channelTyped(pattern, text) === undefined;
  return h.form
    .key('narrow')
    .class('rt-narrow')
    .on('submit', TapMessage.SubmittedChannel(), { preventDefault: true })
    .children(
      h.span.class('mono').attr('aria-hidden', 'true').children(prefix),
      h.input
        .class('mono')
        .attrs({
          type: 'text',
          value: text,
          placeholder: '*',
          autocomplete: 'off',
          autocapitalize: 'none',
          spellcheck: 'false',
          'aria-label': `One channel under ${prefix}`,
          'aria-invalid': wrong ? 'true' : undefined,
          title: wrong
            ? 'Letters a-z, digits and hyphens, with / between its parts'
            : 'Name one channel and press Enter to listen to it alone',
        })
        .on('input', ({ value }) => TapMessage.TypedChannel({ text: value }))
        .on('blur', TapMessage.LeftChannel()),
      Icon(h, 'pencil'),
    );
};

/** The messages, oldest first. What scrolls draws them from its end, so it stays at the newest. */
const log = (
  h: H,
  messages: ReadonlyArray<Heard>,
  gaps: ReadonlyArray<Gap>,
  options: {
    readonly time: (ts: string) => string;
    readonly open: string | null;
    readonly newest: number | undefined;
  },
) =>
  h.table
    .key('messages')
    .class('tbl rt-table')
    .attr('aria-label', 'Messages')
    .children(
      h.thead.children(
        h.tr.children(
          h.th.attr('scope', 'col').class('rt-c-time').children('Time'),
          h.th.attr('scope', 'col').class('rt-c-from').children('From'),
          h.th.attr('scope', 'col').class('rt-c-type').children('Type'),
          h.th.attr('scope', 'col').children('Payload'),
          h.th.attrs({ scope: 'col', 'data-numeric': '' }).class('rt-c-size').children('Size'),
        ),
      ),
      h.tbody.children(
        messages.flatMap((message) => {
          const n = Number(message.key);
          return [
            ...gaps.filter((gap) => gap.before === n).map((gap) => gapRow(h, gap, options.time)),
            Row(h, {
              open: TapMessage.ClickedMessage({ message }),
              selected: message.key === options.open,
              item: message.key,
            })
              .key(message.key)
              .attr(
                'data-fresh',
                options.newest !== undefined && n >= options.newest - FRESH ? '' : undefined,
              )
              .children(
                h.td.class('rt-c-time').children(options.time(message.ts)),
                h.td
                  .class('rt-c-from')
                  .attr('title', message.from)
                  .children(message.from ?? '—'),
                h.td
                  .class('rt-c-type')
                  .attr('title', message.type)
                  .children(message.type ?? '—'),
                h.td.class('rt-c-payload').children(message.line),
                h.td.attr('data-numeric', '').class('rt-c-size').children(fmtBytes(message.bytes)),
              ),
          ];
        }),
      ),
    );

const gapRow = (h: H, gap: Gap, time: (ts: string) => string) =>
  h.tr
    .key(`gap:${gap.before}`)
    .class('rt-gap')
    .children(
      h.td
        .attrs({
          colspan: '5',
          title: `From ${time(new Date(gap.from).toISOString())} to ${time(new Date(gap.to).toISOString())}`,
        })
        .children(`Not listening for ${fmtSpan(gap.to - gap.from)}`),
    );
