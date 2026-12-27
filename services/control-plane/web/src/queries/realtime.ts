/**
 * A stage's realtime channels: who may subscribe, which it declares and their counts; what's
 * published on one while a page listens; and publishing to one by hand.
 */
import { type RealtimeMessage, RealtimeStatsResponse } from '@ericminassian/platform-core';
import type { RealtimeTailEvent } from '@ericminassian/platform-core/platform-api';
import { absurd, Clock, Effect, Layer, Schema, Stream } from 'effect';
import { Command, Query } from 'effect/ui';
import { besideNamed, senderOf, typeOfEvent } from '#domain/channels';
import { ApiFailure, toApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { ActivityTag, apiWindow, ConsoleTag, followLive, stageArgs, WindowArgs } from './window.ts';

export class GetRealtime extends Query.Service<GetRealtime>()('console/realtime/GetRealtime', {
  args: { ...stageArgs, window: WindowArgs },
  success: RealtimeStatsResponse,
  error: ApiFailure,
  staleTime: '30 seconds',
  refetchInterval: followLive,
  tags: [ConsoleTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, window }) =>
          call(api.observe.realtime({ params: { app }, query: { stage, ...apiWindow(window) } })),
    ),
  );
}

/** Publishes one event on a channel, to every browser subscribed to it. */
export class PublishEvent extends Command.Service<PublishEvent>()('console/realtime/PublishEvent', {
  args: { ...stageArgs, channel: Schema.String, event: Schema.Unknown },
  success: Schema.Void,
  error: ApiFailure,
  invalidates: () => [ActivityTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, channel, event }) =>
          Effect.asVoid(
            call(
              api.manage.publishRealtime({ params: { app }, query: { stage }, payload: { channel, event } }),
            ),
          ),
    ),
  );
}

/** The most messages a feed keeps; older ones drop off the end. */
export const FEED_KEEPS = 300;
/** The most of a message's JSON kept: 300 of the largest would be 70 MB. */
const TEXT_KEPT = 32_000;
/** The most of it in its row: a line shows far less, and the browser would lay out all of it. */
const LINE_KEPT = 400;

/** An event heard on a channel, as the feed draws it. */
export const Heard = Schema.Struct({
  key: Schema.String,
  ts: Schema.String,
  /** What the app calls this kind of event: its `type`, `_tag`, `kind` or `event`. */
  type: Schema.optional(Schema.String),
  /** Who the event says it's from: its `user`, `from`, `by` or `author`. */
  from: Schema.optional(Schema.String),
  /** The start of what its type and sender don't say, as JSON: its row has those in columns of their own. */
  line: Schema.String,
  /** Its JSON, or the start of it when `cut`. */
  text: Schema.String,
  cut: Schema.Boolean,
  bytes: Schema.Finite,
});
export type Heard = typeof Heard.Type;

export const heardOf = (message: RealtimeMessage, n: number): Heard => {
  const text = JSON.stringify(message.event) ?? '';
  const type = typeOfEvent(message.event);
  const from = senderOf(message.event);
  return {
    key: String(n),
    ts: message.ts,
    ...(type === undefined ? {} : { type }),
    ...(from === undefined ? {} : { from }),
    line: (JSON.stringify(besideNamed(message.event)) ?? '').slice(0, LINE_KEPT),
    text: text.slice(0, TEXT_KEPT),
    cut: text.length > TEXT_KEPT,
    bytes: message.bytes,
  };
};

/** A while the feed didn't listen, with messages on either side: what was published then isn't in it. */
export const Gap = Schema.Struct({
  /** The first message after it, by how many were received before. */
  before: Schema.Finite,
  from: Schema.Finite,
  to: Schema.Finite,
});
export type Gap = typeof Gap.Type;

export const Feed = Schema.Struct({
  /** Oldest first, as they're read. */
  messages: Schema.Array(Heard),
  gaps: Schema.Array(Gap),
  /** Heard since `since`, kept or not. */
  received: Schema.Finite,
  since: Schema.Finite,
  /** `retrying`: it lost the server, and tries again on its own; `resting`: nobody is looking. */
  state: Schema.Literals(['connecting', 'live', 'retrying', 'resting']),
  /** What went wrong last, while it's retrying. */
  problem: Schema.optional(Schema.String),
  /** When the last connection ended, until the next is made. */
  ended: Schema.optional(Schema.Finite),
});
export type Feed = typeof Feed.Type;

export type Happened =
  | { readonly _tag: 'Heard'; readonly at: number; readonly event: typeof RealtimeTailEvent.Type }
  /** The connection ended as they all do. */
  | { readonly _tag: 'Ended'; readonly at: number }
  /** It waits for someone to look before it connects again. */
  | { readonly _tag: 'Rested' }
  | { readonly _tag: 'Lost'; readonly at: number; readonly problem: string | undefined };

/** A gap shorter than this is one connection following another. */
const GAP_MS = 5_000;

/** The feed after something happened to its connection (pure). */
export const feedAfter = (feed: Feed, happened: Happened): Feed => {
  const { problem, ended, ...rest } = feed;
  const quiet = ended === undefined ? {} : { ended };
  switch (happened._tag) {
    case 'Heard': {
      const { event } = happened;
      if (event.event === 'error') return { ...rest, ...quiet, state: 'retrying', problem: event.data };
      const gap =
        ended !== undefined && happened.at - ended >= GAP_MS && feed.received > 0
          ? [{ before: feed.received, from: ended, to: happened.at }]
          : [];
      const live: Feed = {
        ...rest,
        state: 'live',
        gaps: [...feed.gaps.filter((each) => each.before > feed.received - FEED_KEEPS), ...gap],
      };
      return event.event === 'listening'
        ? live
        : {
            ...live,
            messages: [...feed.messages.slice(-(FEED_KEEPS - 1)), heardOf(event.data, feed.received)],
            received: feed.received + 1,
          };
    }
    case 'Ended':
      return { ...rest, ended: ended ?? happened.at };
    case 'Rested':
      return { ...rest, ...quiet, state: 'resting' };
    case 'Lost': {
      // A server that says what's wrong before it hangs up has said more than the hanging up does.
      const why = happened.problem ?? problem;
      return {
        ...rest,
        state: 'retrying',
        ended: ended ?? happened.at,
        ...(why === undefined ? {} : { problem: why }),
      };
    }
    default:
      return absurd<never>(happened);
  }
};

/** A connection that lasted this long ended as they all do: the server closes each after two minutes. */
const LASTED_MS = 10_000;
const RETRY_AFTER = '3 seconds';

/** What trying again can't mend: the channel isn't there, or isn't this member's to hear. */
const isFinal = (failure: ApiFailure) =>
  failure.kind === 'not_found' || failure.kind === 'refused' || failure.kind === 'unauthenticated';

/** Waits for someone to look, saying so: each connection keeps a server up while it's open. */
const untilSeen = (visibility: Query.Signal): Stream.Stream<Happened> =>
  Stream.suspend(() =>
    visibility.get()
      ? Stream.empty
      : Stream.concat(
          Stream.succeed<Happened>({ _tag: 'Rested' }),
          Stream.fromEffectDrain(
            Effect.callback<void>((resume) => {
              const stop = visibility.subscribe((seen) => {
                if (seen) resume(Effect.void);
              });
              return Effect.sync(stop);
            }),
          ),
        ),
  );

/**
 * What's published on a channel (or every channel of a declared `prefix/*`) from now on, over
 * server-sent events. Nothing is stored: a feed starts empty and has what came while it listened.
 *
 * The server ends a connection after two minutes at most, so this makes another the moment it does,
 * and waits a little before the next when one ended early or couldn't be made. In a tab nobody looks
 * at it lets the last one end and waits to be seen; what it missed meanwhile is a gap.
 */
export class TailChannel extends Query.StreamService<TailChannel>()('console/realtime/TailChannel', {
  args: { ...stageArgs, channel: Schema.String },
  success: Feed,
  error: ApiFailure,
  idleTimeToLive: '10 seconds',
  tags: [ConsoleTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { api } = yield* ConsoleClient;
      const visibility = yield* Query.Visibility;
      return ({ app, stage, channel }) => {
        const connect = Stream.unwrap(
          api.observe.realtimeTail({ params: { app }, query: { stage, channel } }),
        ).pipe(
          Stream.mapEffect((event) =>
            Effect.map(Clock.currentTimeMillis, (at): Happened => ({ _tag: 'Heard', at, event })),
          ),
          Stream.mapError(toApiFailure),
        );
        const connection = Stream.unwrap(
          Effect.map(Clock.currentTimeMillis, (began) => {
            /** Connects again: at once after one that lasted, else once it has said so and waited. */
            const ended = (problem: string | undefined) =>
              Stream.unwrap(
                Effect.map(Clock.currentTimeMillis, (at) =>
                  at - began >= LASTED_MS
                    ? Stream.succeed<Happened>({ _tag: 'Ended', at })
                    : Stream.concat(
                        Stream.succeed<Happened>({ _tag: 'Lost', at, problem }),
                        Stream.fromEffectDrain(Effect.sleep(RETRY_AFTER)),
                      ),
                ),
              );
            return connect.pipe(
              Stream.concat(Stream.suspend(() => ended(undefined))),
              Stream.catch((failure) => (isFinal(failure) ? Stream.fail(failure) : ended(undefined))),
            );
          }),
        );
        return Stream.unwrap(
          Effect.map(Clock.currentTimeMillis, (since) => {
            const none: Feed = { messages: [], gaps: [], received: 0, since, state: 'connecting' };
            return Stream.forever(Stream.concat(untilSeen(visibility), connection)).pipe(
              Stream.scan(() => none, feedAfter),
            );
          }),
        );
      };
    }),
  );
}

export const RealtimeLive = Layer.mergeAll(GetRealtime.layer, PublishEvent.layer, TailChannel.layer);
