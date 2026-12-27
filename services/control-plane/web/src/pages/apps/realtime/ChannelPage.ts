/**
 * One realtime channel, or a declared pattern (`board/*`): what's published on it from now on, and
 * beside that how much was over the range and by what, a message to publish by hand, and the code
 * that subscribes. A message opens in the inspector, over the rest of that column.
 */
import '../../../styles/realtime.css';
import { declaredChannel } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Head, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { eventTypes } from '#domain/channels';
import { liveOn } from '#domain/deployments';
import { fmtBytes, momentFormat } from '#domain/format';
import { channelCovers } from '#domain/nodes';
import { rangeNote } from '#domain/time';
import { drawnWindow, widened } from '#domain/view';
import { schemaName } from '../../../features/form/payload.ts';
import { PayloadCode } from '../../../features/form/PayloadCode.ts';
import { PublishTest } from '../../../features/realtime/Publish.ts';
import { Published, Subscribe } from '../../../features/realtime/rail.ts';
import { Tap } from '../../../features/realtime/Tap.ts';
import { hereOf, pageHref, pageTitle, stageOf, timeOf } from '../../../links.ts';
import { GetAppSummary } from '../../../queries/apps.ts';
import { GetDeployment } from '../../../queries/deployments.ts';
import { GetRealtime, Heard, RealtimeLive } from '../../../queries/realtime.ts';
import { GetUses, UsesLive } from '../../../queries/uses.ts';
import { windowArgs } from '../../../queries/window.ts';
import { AppRoute } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { CopyButton } from '../../../ui/CopyButton.ts';
import { awaited } from '../../../ui/held.ts';
import { Inspector } from '../../../ui/Inspector.ts';
import { missing, NotFound } from '../../../ui/NotFound.ts';
import { Page } from '../../../ui/Page.ts';
import { KeyValues } from '../../../ui/parts.ts';

const ChannelRoute = AppRoute.subset(['Channel']);

const ChannelMessage = UiSchema.TaggedEnum({
  Opened: { message: Heard },
  Closed: {},
  PickedChannel: { channel: Schema.String },
});

export const ChannelPage = Html.component({
  name: 'ChannelPage',
  props: Schema.Struct({ route: ChannelRoute }),
  model: Schema.Struct({
    /** The message open, kept here: the feed drops it once 300 more have come. */
    open: Schema.NullOr(Heard),
  }),
  message: ChannelMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    realtime: {
      query: GetRealtime,
      args: ({ props, reads }) => ({
        app: props.route.params.app,
        stage: stageOf(props.route),
        window: windowArgs(timeOf(props.route), reads.prefs.refreshMs),
      }),
    },
    uses: {
      query: GetUses,
      args: ({ props, reads }) => ({
        app: props.route.params.app,
        stage: stageOf(props.route),
        window: windowArgs(timeOf(props.route), reads.prefs.refreshMs),
      }),
    },
    // The live deployment's manifest has the schemas of its channels.
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
    live: {
      query: GetDeployment,
      args: ({ props, queries }) => liveOn(queries.summary, stageOf(props.route)),
    },
  },
  restore: false,
})
  .make({
    init: () => ({ open: null }),
    update: {
      Opened: ($, { message }) => $.evolve({ open: message }),
      Closed: ($) => $.evolve({ open: null }),
      PickedChannel: ($, { channel }) => {
        const { params, search } = $.props.route;
        return $.evolve({ open: null }).run(
          Router.push(AppRoute, AppRoute.Channel({ params: { app: params.app, channel }, search })).pipe(
            Command.asNoop,
          ),
        );
      },
    },
    head: ({ props }) => [Head.title(pageTitle(props.route.params.channel, props.route))],
    view: (h, { open }) => {
      const { route } = h.props;
      const { app, channel } = route.params;
      const stage = stageOf(route);
      const here = hereOf(route);
      const time = timeOf(route);
      const now = Date.now();
      const { realtime, uses, summary, live } = h.queries;
      const read = AsyncResult.isSuccess(realtime) ? realtime.value : undefined;
      const declared = read?.channels.find((pattern) => channelCovers(pattern, channel));
      if (read !== undefined && declared === undefined)
        return Page(h, {
          children: NotFound(h, {
            title: missing(h, 'channel', channel, `on ${stage}`),
            body: 'The live deployment declares no channel that covers it.',
            action: { href: pageHref(app, 'Realtime', here), label: 'All channels' },
          }),
        });
      const manifest = AsyncResult.isSuccess(live) ? live.value.manifest : undefined;
      const schemas = manifest?.schemas?.channels;
      const schema = schemas?.[declared ?? declaredChannel(Object.keys(schemas), channel) ?? channel];
      const reading = awaited(summary, live);
      return Page(h, {
        title: channel,
        fill: true,
        bleed: true,
        children: h.div
          .class('rt')
          .attr('data-open', open === null ? undefined : '')
          .children(
            Tap(h, {
              key: `tap:${channel}`,
              props: {
                app,
                stage,
                channel,
                declared: declared ?? null,
                ...(reading ? {} : { types: eventTypes(schema) }),
                open: open?.key ?? null,
              },
              onEmit: {
                Opened: ({ message }) => ChannelMessage.Opened({ message }),
                Picked: (event) => ChannelMessage.PickedChannel({ channel: event.channel }),
              },
            }),
            h.div.class('rt-rail').children(
              Published(h, {
                app,
                here,
                channel,
                under: declared === channel ? undefined : declared,
                uses,
                range: rangeNote(widened(drawnWindow(time, now), now) ?? time, h.reads.prefs.utc),
                utc: h.reads.prefs.utc,
              }),
              PublishTest(h, {
                key: `publish:${channel}`,
                props: {
                  app,
                  stage,
                  channel,
                  declared: declared ?? channel,
                  ...(schema === undefined ? {} : { schema }),
                  reading,
                },
              }),
              // Its code names the schema, and the form above has its height by then.
              reading
                ? null
                : Subscribe(h, {
                    channel,
                    schema: schemaName(schema),
                    who: read === undefined && AsyncResult.isFailure(realtime) ? null : read?.subscribe,
                  }),
            ),
          ),
        inspector:
          open === null
            ? undefined
            : Inspector(h, {
                key: 'message',
                props: { item: open.key, title: open.type ?? 'Message', label: 'Message' },
                slots: { actions: null, body: messageBody(h, open, h.reads.prefs.utc), foot: null },
                onEmit: { RequestedClose: () => ChannelMessage.Closed() },
              }),
      });
    },
  })
  .pipe(Component.provide([RealtimeLive, UsesLive]));

/** A message as it was heard. The channel isn't among its facts: a pattern's subscription isn't told it. */
const messageBody = <M>(h: Html.H<M>, message: Heard, utc: boolean) =>
  h.div.class('rt-message').children(
    KeyValues(h, [
      ['Heard', momentFormat(utc)(message.ts)],
      ['From', message.from],
      ['Size', fmtBytes(message.bytes)],
    ]),
    h.section
      .class('rt-section')
      .attr('aria-label', 'Payload')
      .children(
        h.div.class('rt-title').children(
          h.h3.class('insp-heading').children('Payload'),
          message.cut
            ? null
            : CopyButton(h, {
                key: 'copy',
                props: { text: message.text, what: 'the payload', size: 'xs', quiet: true },
              }),
        ),
        PayloadCode(h, {
          payload: message.text,
          cut: message.cut,
          whyCut: 'Only its start is kept',
        }),
      ),
  );
