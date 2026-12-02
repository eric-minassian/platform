/** Whether the edge's per-client request floor is on: one item of the state table. */
import { Context, Effect, Layer, Option, Schema } from 'effect';
import { EdgeFloorItem, edgeFloorKey } from '../records.ts';
import { StateTable } from './state.ts';

export class EdgeFloorSwitch extends Context.Service<
  EdgeFloorSwitch,
  {
    /** None until the edge floor first turns on; read consistently (the reconcile decides from it). */
    readonly get: Effect.Effect<Option.Option<EdgeFloorItem>>;
    /**
     * Records the floor turning on or off. Applies only when `on` differs from
     * what's stored and answers whether it did, so when two runs turn it on at
     * once, the first one's `since` and `why` stay.
     */
    set(item: EdgeFloorItem): Effect.Effect<boolean>;
  }
>()('@ericminassian/platform-control-plane/EdgeFloorSwitch') {
  static readonly layer: Layer.Layer<EdgeFloorSwitch, never, StateTable> = Layer.effect(
    EdgeFloorSwitch,
    Effect.gen(function* () {
      const table = yield* StateTable;
      const decode = Schema.decodeUnknownEffect(EdgeFloorItem);

      const get = Effect.gen(function* () {
        const item = yield* table.get(edgeFloorKey, { consistent: true });
        return Option.isSome(item) ? Option.some(yield* decode(item.value)) : Option.none();
      }).pipe(Effect.orDie, Effect.withSpan('EdgeFloorSwitch.get'));

      const set = Effect.fn('EdgeFloorSwitch.set')(function* (item: EdgeFloorItem) {
        return yield* table
          .put({
            Item: { ...edgeFloorKey, ...item },
            ConditionExpression: 'attribute_not_exists(pk) OR #on <> :on',
            ExpressionAttributeNames: { '#on': 'on' },
            ExpressionAttributeValues: { ':on': item.on },
          })
          .pipe(
            Effect.as(true),
            Effect.catchTag('ConditionFailed', () => Effect.succeed(false)),
          );
      }, Effect.orDie);

      return EdgeFloorSwitch.of({ get, set });
    }),
  );
}
