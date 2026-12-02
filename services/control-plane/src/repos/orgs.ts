/** Orgs in the state table: who works on which apps, changed only at the version read. */
import { Context, Effect, Layer, Option, Schema, Stream } from 'effect';
import type { Item } from '../aws/dynamodb.ts';
import { OrgItem, orgItem, orgKey } from '../records.ts';
import { AlreadyExists, type Patch, setExpression, StateTable } from './state.ts';

/** What an org's own writes change: never its apps, which move with them. */
export type OrgPatch = Patch<Pick<OrgItem, 'description' | 'github' | 'members'>>;

export class Orgs extends Context.Service<
  Orgs,
  {
    /** With `consistent`, a strongly consistent read (before a change made from it). */
    get(name: string, consistent?: boolean): Effect.Effect<Option.Option<OrgItem>>;
    readonly list: Effect.Effect<ReadonlyArray<OrgItem>>;
    create(org: OrgItem): Effect.Effect<void, AlreadyExists>;
    /**
     * Changes an org if it's still at `ifVersion`, moving its version; none
     * when it changed meanwhile or is gone (read it again and decide again).
     */
    update(name: string, ifVersion: number, patch: OrgPatch): Effect.Effect<Option.Option<OrgItem>>;
    /** Deletes an org still at `ifVersion` with no apps; false when it changed, has apps or is gone. */
    delete(name: string, ifVersion: number): Effect.Effect<boolean>;
  }
>()('@ericminassian/platform-control-plane/Orgs') {
  static readonly layer: Layer.Layer<Orgs, never, StateTable> = Layer.effect(
    Orgs,
    Effect.gen(function* () {
      const table = yield* StateTable;
      const decodeItem = Schema.decodeUnknownEffect(OrgItem);
      // The item holds its apps as a string set, which the document client reads as a `Set`.
      const decode = (item: Item) =>
        decodeItem({
          ...item,
          apps: item.apps instanceof Set ? Array.from(item.apps, String).toSorted() : [],
        });

      const get = Effect.fn('Orgs.get')(function* (name: string, consistent?: boolean) {
        const item = yield* table.get(orgKey(name), { consistent: consistent ?? false });
        return Option.isSome(item) ? Option.some(yield* decode(item.value)) : Option.none();
      }, Effect.orDie);

      const list = table
        .query({
          IndexName: 'gsi1',
          KeyConditionExpression: 'gsi1pk = :p',
          ExpressionAttributeValues: { ':p': 'ORGS' },
        })
        .pipe(Stream.mapEffect(decode), Stream.runCollect, Effect.orDie, Effect.withSpan('Orgs.list'));

      const create = Effect.fn('Orgs.create')(function* (org: OrgItem) {
        yield* table.put({ Item: orgItem(org), ConditionExpression: 'attribute_not_exists(pk)' }).pipe(
          Effect.catchTags({
            ConditionFailed: () => Effect.fail(new AlreadyExists()),
            AwsError: Effect.die,
          }),
        );
      });

      const update = Effect.fn('Orgs.update')(function* (name: string, ifVersion: number, patch: OrgPatch) {
        const { expr, names, values } = setExpression({ ...patch, version: ifVersion + 1 });
        const updated = yield* table
          .update({
            Key: orgKey(name),
            UpdateExpression: expr,
            ConditionExpression: '#version = :version',
            ExpressionAttributeNames: { ...names, '#version': 'version' },
            ExpressionAttributeValues: { ...values, ':version': ifVersion },
            ReturnValues: 'ALL_NEW',
          })
          .pipe(
            Effect.map((res) => Option.fromNullishOr(res.Attributes)),
            Effect.catchTag('ConditionFailed', () => Effect.succeedNone),
          );
        return Option.isSome(updated) ? Option.some(yield* decode(updated.value)) : Option.none<OrgItem>();
      }, Effect.orDie);

      const del = Effect.fn('Orgs.delete')(function* (name: string, ifVersion: number) {
        return yield* table
          .delete({
            Key: orgKey(name),
            // An app added to it meanwhile adds to `apps`, which then exists.
            ConditionExpression: '#version = :version AND attribute_not_exists(apps)',
            ExpressionAttributeNames: { '#version': 'version' },
            ExpressionAttributeValues: { ':version': ifVersion },
          })
          .pipe(
            Effect.as(true),
            Effect.catchTag('ConditionFailed', () => Effect.succeed(false)),
          );
      }, Effect.orDie);

      return Orgs.of({ get, list, create, update, delete: del });
    }),
  );
}
