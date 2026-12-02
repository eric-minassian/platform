/** A stage's feature flag rules and experiments, under its app's partition. */
import { Context, Effect, Layer, Option, Schema, Stream } from 'effect';
import {
  ExperimentItem,
  experimentItem,
  experimentKey,
  experimentPrefix,
  FlagItem,
  flagItem,
  flagKey,
  flagPrefix,
} from '../records.ts';
import { StateTable } from './state.ts';

export class StageFlags extends Context.Service<
  StageFlags,
  {
    /** A stage's flag rules, read consistently: the stage's flags document is built from them. */
    list(app: string, stage: string): Effect.Effect<ReadonlyArray<FlagItem>>;
    get(app: string, stage: string, name: string): Effect.Effect<Option.Option<FlagItem>>;
    /**
     * Writes a flag's rules if they are still as read: `ifUpdatedAt` is the
     * `updatedAt` read, or undefined for a flag that had none. Answers false
     * when someone changed them meanwhile.
     */
    put(flag: FlagItem, ifUpdatedAt: string | undefined): Effect.Effect<boolean>;
    delete(app: string, stage: string, name: string): Effect.Effect<void>;
    /** A stage's experiments, newest first. */
    listExperiments(app: string, stage: string): Effect.Effect<ReadonlyArray<ExperimentItem>>;
    getExperiment(app: string, stage: string, id: string): Effect.Effect<Option.Option<ExperimentItem>>;
    putExperiment(experiment: ExperimentItem): Effect.Effect<void>;
    deleteExperiment(app: string, stage: string, id: string): Effect.Effect<void>;
  }
>()('@ericminassian/platform-control-plane/StageFlags') {
  static readonly layer: Layer.Layer<StageFlags, never, StateTable> = Layer.effect(
    StageFlags,
    Effect.gen(function* () {
      const table = yield* StateTable;
      const decodeFlag = Schema.decodeUnknownEffect(FlagItem);
      const decodeExperiment = Schema.decodeUnknownEffect(ExperimentItem);

      const list = Effect.fn('StageFlags.list')(function* (app: string, stage: string) {
        return yield* table
          .query({
            KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
            ExpressionAttributeValues: { ':p': `APP#${app}`, ':s': flagPrefix(stage) },
            ConsistentRead: true,
          })
          .pipe(
            Stream.mapEffect((item) => decodeFlag(item)),
            Stream.runCollect,
          );
      }, Effect.orDie);

      const get = Effect.fn('StageFlags.get')(function* (app: string, stage: string, name: string) {
        const item = yield* table.get(flagKey(app, stage, name), { consistent: true });
        return Option.isSome(item) ? Option.some(yield* decodeFlag(item.value)) : Option.none();
      }, Effect.orDie);

      const put = Effect.fn('StageFlags.put')(function* (flag: FlagItem, ifUpdatedAt: string | undefined) {
        return yield* table
          .put({
            Item: flagItem(flag),
            ...(ifUpdatedAt === undefined
              ? { ConditionExpression: 'attribute_not_exists(pk)' }
              : {
                  ConditionExpression: '#u = :u',
                  ExpressionAttributeNames: { '#u': 'updatedAt' },
                  ExpressionAttributeValues: { ':u': ifUpdatedAt },
                }),
          })
          .pipe(
            Effect.as(true),
            Effect.catchTag('ConditionFailed', () => Effect.succeed(false)),
          );
      }, Effect.orDie);

      const del = Effect.fn('StageFlags.delete')(function* (app: string, stage: string, name: string) {
        yield* table.delete({ Key: flagKey(app, stage, name) });
      }, Effect.orDie);

      const listExperiments = Effect.fn('StageFlags.listExperiments')(function* (app: string, stage: string) {
        return yield* table
          .query({
            KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
            ExpressionAttributeValues: { ':p': `APP#${app}`, ':s': experimentPrefix(stage) },
            // Ids are time-sortable.
            ScanIndexForward: false,
          })
          .pipe(
            Stream.mapEffect((item) => decodeExperiment(item)),
            Stream.runCollect,
          );
      }, Effect.orDie);

      const getExperiment = Effect.fn('StageFlags.getExperiment')(function* (
        app: string,
        stage: string,
        id: string,
      ) {
        const item = yield* table.get(experimentKey(app, stage, id), { consistent: true });
        return Option.isSome(item) ? Option.some(yield* decodeExperiment(item.value)) : Option.none();
      }, Effect.orDie);

      const putExperiment = Effect.fn('StageFlags.putExperiment')(function* (experiment: ExperimentItem) {
        yield* table.put({ Item: experimentItem(experiment) });
      }, Effect.orDie);

      const deleteExperiment = Effect.fn('StageFlags.deleteExperiment')(function* (
        app: string,
        stage: string,
        id: string,
      ) {
        yield* table.delete({ Key: experimentKey(app, stage, id) });
      }, Effect.orDie);

      return StageFlags.of({
        list,
        get,
        put,
        delete: del,
        listExperiments,
        getExperiment,
        putExperiment,
        deleteExperiment,
      });
    }),
  );
}
