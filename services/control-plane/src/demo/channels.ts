/**
 * The demo's realtime channels: people moving around notes for as long as someone listens, and
 * whatever is published from the console, heard by everyone listening then.
 */
import { channelMatches, type RealtimeMessage } from '@ericminassian/platform-core';
import { Effect, Layer, PubSub, Stream } from 'effect';
import { AppChannels, heard, type Told } from '../channels.ts';
import { noise } from './data.ts';

const MIN = 60_000;
const PEOPLE = ['jo-marsh', 'sam-ferris', 'rin-okada'];

/** What notes' browsers publish at `at`: mostly cursors, now and then an edit or someone arriving. */
function noteEvent(at: number): unknown {
  // `noise` hashes minutes; each event has its own.
  const pick = (salt: number) => noise(Math.floor(at / 100) * MIN, salt);
  const user = PEOPLE[Math.floor(pick(901) * PEOPLE.length)]!;
  const kind = pick(902);
  if (kind < 0.72)
    return {
      type: 'cursor',
      user,
      x: Math.round(pick(903) * 1_180),
      y: Math.round(pick(904) * 760),
    };
  if (kind < 0.92)
    return {
      type: 'edit',
      user,
      rev: 1_400 + Math.floor((at / 1_000) % 600),
      chars: 1 + Math.floor(pick(905) * 24),
    };
  return { type: 'presence', user, status: pick(906) < 0.6 ? 'here' : 'away' };
}

interface Published {
  readonly to: string;
  readonly channel: string;
  readonly event: string;
}

export const DemoChannels: Layer.Layer<AppChannels> = Layer.effect(
  AppChannels,
  Effect.gen(function* () {
    const published = yield* PubSub.sliding<Published>(256);
    return AppChannels.of({
      publish: (app, stage, channel, event) =>
        Effect.asVoid(PubSub.publish(published, { to: `${app}/${stage}`, channel, event })),
      listen: (app, stage, channel) => {
        const moving = channel.startsWith('notes/')
          ? Stream.tick('650 millis').pipe(
              Stream.map(() => Date.now()),
              Stream.filter((at) => noise(Math.floor(at / 650) * MIN, 907) < 0.8),
              Stream.map((at): RealtimeMessage => heard(JSON.stringify(noteEvent(at)), channel, at)),
            )
          : Stream.empty;
        const sent = Stream.fromPubSub(published).pipe(
          Stream.filter((p) => p.to === `${app}/${stage}` && channelMatches(channel, p.channel)),
          Stream.map((p) => heard(p.event, channel, Date.now())),
        );
        return Stream.concat(Stream.succeed<Told>('listening'), Stream.merge(moving, sent));
      },
    });
  }),
);
