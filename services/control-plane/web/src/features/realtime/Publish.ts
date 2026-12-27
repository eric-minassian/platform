/**
 * Publishing one message to a channel by hand, to see an app's pages take it: its payload in a form
 * drawn from the schema the channel declares, and the review it passes on every stage, since
 * everyone subscribed hears it.
 */
import { channelMatches, isChannel, REALTIME_MAX_EVENT_BYTES } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { Command, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { failureMessage } from '#domain/errors';
import { fmtBytes, fmtNum } from '#domain/format';
import { PublishEvent } from '../../queries/realtime.ts';
import { Diff } from '../../ui/Diff.ts';
import { heldRoom, HoldsHeights } from '../../ui/held.ts';
import { Button, Skeleton } from '../../ui/parts.ts';
import { ReviewDialog } from '../../ui/Review.ts';
import { WhyOff } from '../../ui/WhyOff.ts';
import { payloadLines } from '../form/lines.ts';
import {
  blankPayload,
  payloadAfter,
  PayloadEditor,
  PayloadMessage,
  PayloadState,
  payloadState,
  readPayload,
  schemaName,
  unnamedMark,
} from '../form/payload.ts';

const PublishMessage = UiSchema.TaggedEnum({
  ChangedPayload: { message: PayloadMessage },
  TypedChannel: { text: Schema.String },
  ClickedPublish: {},
  Closed: {},
  Confirmed: {},
  Published: { channel: Schema.String },
  Failed: { reason: Schema.String },
});

const Props = Schema.Struct({
  app: AppName,
  stage: StageName,
  /** The channel the page is about, or the pattern. */
  channel: Schema.String,
  /** The pattern of the live config that covers it. */
  declared: Schema.String,
  /** The JSON Schema of its events, where the config declares one. */
  schema: Schema.optional(Schema.Unknown),
  /** Its schema is still being read. */
  reading: Schema.Boolean,
});
type Props = typeof Props.Type;

/** Where it's published: a pattern's page names one channel under it. */
const targetOf = ({ channel }: Props, typed: string): string =>
  channel.endsWith('/*') ? `${channel.slice(0, -1)}${typed.trim()}` : channel;

/** Why a message can't go to a channel, or undefined when it can. */
export const channelRefused = (declared: string, channel: string): string | undefined =>
  channel.endsWith('/')
    ? `Name the channel under ${channel}`
    : isChannel(channel) && channelMatches(declared, channel)
      ? undefined
      : 'A channel is letters a-z, digits and hyphens, with / between its parts';

export const PublishTest = Html.component({
  name: 'PublishTest',
  props: Props,
  model: Schema.Struct({
    /** The payload once it's touched; until then it's the plainest the schema takes. */
    payload: Schema.NullOr(PayloadState),
    typed: Schema.String,
    review: Schema.NullOr(
      Schema.Struct({ open: Schema.Boolean, channel: Schema.String, event: Schema.Unknown }),
    ),
    error: Schema.NullOr(Schema.String),
  }),
  message: PublishMessage,
  // What was being written goes with the page.
  restore: false,
}).make({
  init: () => ({ payload: null, typed: '', review: null, error: null }),
  update: {
    ChangedPayload: ($, { message }) =>
      $.evolve({
        payload: payloadAfter($.model.payload ?? startOf($.props), message),
      }),
    TypedChannel: ($, { text }) => $.evolve({ typed: text }),
    ClickedPublish: ($) => {
      const { props, model } = $;
      const read = readPayload(model.payload ?? startOf(props), props.schema, REALTIME_MAX_EVENT_BYTES);
      const channel = targetOf(props, model.typed);
      if (read.refused !== undefined || channelRefused(props.declared, channel) !== undefined) return model;
      return $.evolve({ error: null, review: { open: true, channel, event: read.value } });
    },
    Closed: ($) =>
      $.model.review === null ? $.model : $.evolve({ review: { ...$.model.review, open: false } }),
    Confirmed: ($) => {
      const { review } = $.model;
      if (review === null || !review.open) return $.model;
      const { app, stage } = $.props;
      const { channel, event } = review;
      return $.evolve({ error: null }).run(
        PublishEvent.make({ app, stage, channel, event }).pipe(
          Command.match({
            onSuccess: () => PublishMessage.Published({ channel }),
            onFailure: (failure) => PublishMessage.Failed({ reason: failureMessage(failure) }),
          }),
        ),
      );
    },
    // What was written stays: the next test is often the same but for a field.
    Published: ($, { channel }) =>
      $.evolve({
        review: $.model.review === null ? null : { ...$.model.review, open: false },
      }).send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: { id: 'realtime-published', title: `Published to ${channel}`, type: 'success' },
      }),
    Failed: ($, { reason }) => $.evolve({ error: reason }),
  },
  view: (h, model) => {
    const { app, stage, channel, declared, schema, reading } = h.props;
    const state = model.payload ?? startOf(h.props);
    const read = readPayload(state, schema, REALTIME_MAX_EVENT_BYTES);
    const target = targetOf(h.props, model.typed);
    const pattern = channel.endsWith('/*');
    const refused = channelRefused(declared, target);
    const off = refused ?? read.refused;
    const { review } = model;
    const held = `publish:${app}/${stage}/${channel}`;
    return h.section
      .class('rt-section')
      .attr('aria-label', 'Publish a test message')
      .style(heldRoom(held, reading, 'publish'))
      .onMount(HoldsHeights({ key: held, like: 'publish', reading }))
      .children(
        reading
          ? [
              h.div
                .key('title')
                .class('payload-head')
                .children(h.h3.class('t-heading-xs').children('Publish a test message')),
              Skeleton(h, 'h-40 w-full').key('reading'),
            ]
          : [
              h.div
                .key('payload')
                .class('min-w-0')
                .children(
                  PayloadEditor(h, {
                    title: 'Publish a test message',
                    state,
                    read,
                    schema,
                    untouched: model.payload === null,
                    on: (message) => PublishMessage.ChangedPayload({ message }),
                  }),
                ),
              pattern
                ? h.label
                    .key('channel')
                    .class('field')
                    .children(
                      h.span.class('field-label').children('Channel'),
                      h.span.class('rt-to').children(
                        h.span.class('mono').children(channel.slice(0, -1)),
                        h.input
                          .class('mono')
                          .attrs({
                            type: 'text',
                            value: model.typed,
                            autocomplete: 'off',
                            autocapitalize: 'none',
                            spellcheck: 'false',
                            'aria-invalid': model.typed !== '' && refused !== undefined ? 'true' : undefined,
                            'aria-describedby':
                              model.typed !== '' && refused !== undefined ? h.id('refused') : undefined,
                          })
                          .on('input', ({ value }) => PublishMessage.TypedChannel({ text: value })),
                      ),
                      model.typed !== '' && refused !== undefined
                        ? h.span.class('field-error').id(h.id('refused')).children(refused)
                        : null,
                    )
                : null,
            ],
        // What's under the form waits for it: nothing says how tall the form will be.
        reading
          ? null
          : h.div
              .key('foot')
              .class('rt-publish')
              .children(
                h.span.class('t-secondary').children('Everyone subscribed gets it'),
                off === undefined
                  ? Button(h, { size: 's', icon: 'send' })
                      .key('publish')
                      .id(h.id('publish'))
                      .on('click', PublishMessage.ClickedPublish())
                      .children('Publish')
                  : WhyOff(h, { key: 'off', props: { label: 'Publish', why: off, icon: 'send' } }),
              ),
        review === null
          ? null
          : ReviewDialog(h, {
              key: 'publish',
              open: review.open,
              title: `Publish to ${review.channel}`,
              where: { app, stage },
              body: [reviewed(h, review.channel, review.event, schema).key('payload'), note(h)],
              confirmLabel: 'Publish message',
              running: h.isRunning(PublishEvent),
              error: model.error,
              returnTo: h.id('publish'),
              onConfirm: PublishMessage.Confirmed(),
              onClose: PublishMessage.Closed(),
            }),
      );
  },
});

type H = Html.H<typeof PublishMessage.Type>;

const startOf = ({ schema }: Props): PayloadState => payloadState(blankPayload(schema), schema);

const reviewed = (h: H, channel: string, event: unknown, schema: unknown) => {
  const name = schemaName(schema);
  const { lines, more } = payloadLines(event, undefined, unnamedMark(event, schema));
  const bytes = new TextEncoder().encode(JSON.stringify(event) ?? '').length;
  return Diff(h, {
    head: channel,
    end: `${fmtBytes(bytes)}${name === undefined ? '' : ` · matches ${name}`}`,
    lines,
    foot: more === 0 ? undefined : `${fmtNum(more)} more fields`,
  });
};

const note = (h: H) =>
  h.p
    .key('note')
    .class('rt-note')
    .children('Everyone subscribed gets it now, as if the app had published it. It can’t be taken back.');
