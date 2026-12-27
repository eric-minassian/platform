/** Stages in the state table, under their app's partition and the `STAGES` index. */
import type { RouteRecord } from '@ericminassian/platform-core';
import { Context, DateTime, Effect, Layer, Option, Schema, Stream } from 'effect';
import { StageItem, stageItem, stageKey } from '../records.ts';
import { type Patch, setExpression, StateTable } from './state.ts';

export class Stages extends Context.Service<
  Stages,
  {
    get(app: string, stage: string, consistent?: boolean): Effect.Effect<Option.Option<StageItem>>;
    list(app: string, consistent?: boolean): Effect.Effect<ReadonlyArray<StageItem>>;
    readonly listAll: Effect.Effect<ReadonlyArray<StageItem>>;
    put(stage: StageItem): Effect.Effect<void>;
    /** Also sets `updatedAt`. */
    update(app: string, stage: string, patch: Patch<StageItem>): Effect.Effect<StageItem>;
    /**
     * Marks an active stage's route as pending a write of `token`'s (as a
     * deploy marks it with its id), only while no other write is: answers the
     * stage as it now is, or none when a deploy or rollback has it.
     */
    claimRoute(app: string, stage: string, token: string): Effect.Effect<Option.Option<StageItem>>;
    /**
     * Ends `token`'s claim: records `route` (when the write happened) and
     * clears the mark. False when a deploy took the stage over meanwhile, whose
     * own record then stands.
     */
    releaseRoute(app: string, stage: string, token: string, route?: RouteRecord): Effect.Effect<boolean>;
  }
>()('@ericminassian/platform-control-plane/Stages') {
  static readonly layer: Layer.Layer<Stages, never, StateTable> = Layer.effect(
    Stages,
    Effect.gen(function* () {
      const table = yield* StateTable;
      const decode = Schema.decodeUnknownEffect(StageItem);
      const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

      const get = Effect.fn('Stages.get')(function* (app: string, stage: string, consistent?: boolean) {
        const item = yield* table.get(stageKey(app, stage), { consistent: consistent ?? false });
        return Option.isSome(item) ? Option.some(yield* decode(item.value)) : Option.none();
      }, Effect.orDie);

      const list = Effect.fn('Stages.list')(function* (app: string, consistent?: boolean) {
        return yield* table
          .query({
            ...(consistent ? { ConsistentRead: true } : {}),
            KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
            ExpressionAttributeValues: { ':p': `APP#${app}`, ':s': 'STAGE#' },
          })
          .pipe(
            Stream.mapEffect((item) => decode(item)),
            Stream.runCollect,
          );
      }, Effect.orDie);

      const listAll = table
        .query({
          IndexName: 'gsi1',
          KeyConditionExpression: 'gsi1pk = :p',
          ExpressionAttributeValues: { ':p': 'STAGES' },
        })
        .pipe(
          Stream.mapEffect((item) => decode(item)),
          Stream.runCollect,
          Effect.orDie,
          Effect.withSpan('Stages.listAll'),
        );

      const put = Effect.fn('Stages.put')(function* (stage: StageItem) {
        yield* table.put({ Item: stageItem(stage) });
      }, Effect.orDie);

      const update = Effect.fn('Stages.update')(function* (
        app: string,
        stage: string,
        patch: Patch<StageItem>,
      ) {
        const { expr, names, values } = setExpression({ ...patch, updatedAt: yield* nowIso });
        const res = yield* table.update({
          Key: stageKey(app, stage),
          UpdateExpression: expr,
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
          ReturnValues: 'ALL_NEW',
        });
        return yield* decode(res.Attributes);
      }, Effect.orDie);

      const claimRoute = Effect.fn('Stages.claimRoute')(function* (
        app: string,
        stage: string,
        token: string,
      ) {
        const claimed = yield* table
          .update({
            Key: stageKey(app, stage),
            UpdateExpression: 'SET routePending = :token',
            ConditionExpression: 'attribute_not_exists(routePending) AND #status = :active',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: { ':token': token, ':active': 'active' },
            ReturnValues: 'ALL_NEW',
          })
          .pipe(
            Effect.map((r) => Option.fromNullishOr(r.Attributes)),
            Effect.catchTag('ConditionFailed', () => Effect.succeedNone),
          );
        return Option.isSome(claimed) ? Option.some(yield* decode(claimed.value)) : Option.none<StageItem>();
      }, Effect.orDie);

      const releaseRoute = Effect.fn('Stages.releaseRoute')(function* (
        app: string,
        stage: string,
        token: string,
        route?: RouteRecord,
      ) {
        return yield* table
          .update({
            Key: stageKey(app, stage),
            UpdateExpression: route
              ? 'SET #route = :route, updatedAt = :at REMOVE routePending'
              : 'SET updatedAt = :at REMOVE routePending',
            ConditionExpression: 'routePending = :token',
            ...(route ? { ExpressionAttributeNames: { '#route': 'route' } } : {}),
            ExpressionAttributeValues: {
              ':token': token,
              ':at': yield* nowIso,
              ...(route ? { ':route': route } : {}),
            },
          })
          .pipe(
            Effect.as(true),
            Effect.catchTag('ConditionFailed', () => Effect.succeed(false)),
          );
      }, Effect.orDie);

      return Stages.of({ get, list, listAll, put, update, claimRoute, releaseRoute });
    }),
  );
}
