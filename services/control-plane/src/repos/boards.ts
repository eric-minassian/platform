/** Each app's metrics board as someone saved it: one item, replaced whole. */
import { Context, Effect, Layer, Option, Schema } from 'effect';
import { BoardItem, boardKey } from '../records.ts';
import { StateTable } from './state.ts';

export class Boards extends Context.Service<
  Boards,
  {
    /** None while nobody has saved one. */
    get(app: string): Effect.Effect<Option.Option<BoardItem>>;
    /**
     * Writes the board if it is still as read: `base` is the `updatedAt` read, or undefined when
     * none was saved. False when someone saved it meanwhile.
     */
    put(app: string, board: BoardItem, base: string | undefined): Effect.Effect<boolean>;
    remove(app: string): Effect.Effect<void>;
  }
>()('@ericminassian/platform-control-plane/Boards') {
  static readonly layer: Layer.Layer<Boards, never, StateTable> = Layer.effect(
    Boards,
    Effect.gen(function* () {
      const table = yield* StateTable;
      const decode = Schema.decodeUnknownEffect(BoardItem);

      const get = Effect.fn('Boards.get')(function* (app: string) {
        const item = yield* table.get(boardKey(app), { consistent: true });
        return Option.isSome(item) ? Option.some(yield* decode(item.value)) : Option.none();
      }, Effect.orDie);

      const put = Effect.fn('Boards.put')(function* (
        app: string,
        board: BoardItem,
        base: string | undefined,
      ) {
        return yield* table
          .put({
            Item: { ...boardKey(app), ...board },
            ...(base === undefined
              ? { ConditionExpression: 'attribute_not_exists(pk)' }
              : {
                  ConditionExpression: 'updatedAt = :base',
                  ExpressionAttributeValues: { ':base': base },
                }),
          })
          .pipe(
            Effect.as(true),
            Effect.catchTag('ConditionFailed', () => Effect.succeed(false)),
          );
      }, Effect.orDie);

      const remove = Effect.fn('Boards.remove')(function* (app: string) {
        yield* table.delete({ Key: boardKey(app) });
      }, Effect.orDie);

      return Boards.of({ get, put, remove });
    }),
  );
}
