/** Issues someone muted, under their app's partition of the state table. */
import type { IssueMute } from '@ericminassian/platform-core';
import { Clock, Context, Effect, Layer, Option, Schema, Stream } from 'effect';
import { MuteItem, muteKey, mutePrefix } from '../records.ts';
import { StateTable } from './state.ts';

/** Whether a mute still holds at `now` (epoch ms): one without an end holds until it's lifted. */
export const muteHolds = (mute: Pick<IssueMute, 'until'>, now: number): boolean =>
  mute.until === undefined || Date.parse(mute.until) > now;

export class Mutes extends Context.Service<
  Mutes,
  {
    /** The mutes that hold now, on every stage or on `stage`. */
    list(app: string, stage?: string): Effect.Effect<ReadonlyArray<MuteItem>>;
    /** An issue's mute, while it holds. */
    get(app: string, stage: string, issue: string): Effect.Effect<Option.Option<IssueMute>>;
    put(mute: MuteItem): Effect.Effect<void>;
    /** Lifting a mute that isn't there succeeds. */
    remove(app: string, stage: string, issue: string): Effect.Effect<void>;
    /** Lifts every mute of an app that is being removed, or of a stage that is. */
    removeAll(app: string, stage?: string): Effect.Effect<void>;
  }
>()('@ericminassian/platform-control-plane/Mutes') {
  static readonly layer: Layer.Layer<Mutes, never, StateTable> = Layer.effect(
    Mutes,
    Effect.gen(function* () {
      const table = yield* StateTable;
      const decode = Schema.decodeUnknownEffect(MuteItem);

      const stored = (app: string, stage?: string) =>
        table
          .query({
            KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
            ExpressionAttributeValues: { ':p': `APP#${app}`, ':s': mutePrefix(stage) },
          })
          .pipe(
            Stream.mapEffect((item) => decode(item)),
            Stream.runCollect,
          );

      const list = Effect.fn('Mutes.list')(function* (app: string, stage?: string) {
        const now = yield* Clock.currentTimeMillis;
        return (yield* stored(app, stage)).filter((m) => muteHolds(m, now));
      }, Effect.orDie);

      const get = Effect.fn('Mutes.get')(function* (app: string, stage: string, issue: string) {
        const item = yield* table.get(muteKey(app, stage, issue));
        if (Option.isNone(item)) return Option.none<IssueMute>();
        const { by, at, until } = yield* decode(item.value);
        const mute: IssueMute = { by, at, ...(until === undefined ? {} : { until }) };
        return muteHolds(mute, yield* Clock.currentTimeMillis) ? Option.some(mute) : Option.none();
      }, Effect.orDie);

      const put = Effect.fn('Mutes.put')(function* (mute: MuteItem) {
        yield* table.put({ Item: { ...muteKey(mute.app, mute.stage, mute.issue), ...mute } });
      }, Effect.orDie);

      const remove = Effect.fn('Mutes.remove')(function* (app: string, stage: string, issue: string) {
        yield* table.delete({ Key: muteKey(app, stage, issue) });
      }, Effect.orDie);

      const removeAll = Effect.fn('Mutes.removeAll')(function* (app: string, stage?: string) {
        yield* Effect.forEach(yield* stored(app, stage), (m) => remove(app, m.stage, m.issue), {
          concurrency: 8,
          discard: true,
        });
      }, Effect.orDie);

      return Mutes.of({ list, get, put, remove, removeAll });
    }),
  );
}
