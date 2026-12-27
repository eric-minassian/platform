/** Apps in the state table: one item each, and its name in its org's `apps` set. */
import { Context, Effect, Layer, Option, Schema, Stream } from 'effect';
import type { TransactItem } from '../aws/dynamodb.ts';
import { AppItem, appItem, appKey, orgKey } from '../records.ts';
import { AlreadyExists, OrgGone, type Patch, setExpression, StateTable } from './state.ts';

export class Apps extends Context.Service<
  Apps,
  {
    get(name: string, consistent?: boolean): Effect.Effect<Option.Option<AppItem>>;
    readonly list: Effect.Effect<ReadonlyArray<AppItem>>;
    /** Registers the app and adds it to its org's apps, together. */
    create(app: AppItem): Effect.Effect<void, AlreadyExists | OrgGone>;
    /** Its org changes only by `move`. */
    update(name: string, patch: Patch<Omit<AppItem, 'name' | 'org'>>): Effect.Effect<AppItem>;
    /**
     * Moves an app from one org to another, with both orgs' apps. Answers
     * false, changing nothing, when it's no longer in `from` or `to` is gone.
     */
    move(name: string, from: string, to: string): Effect.Effect<boolean>;
    /**
     * Removes the app and takes it out of its org's apps. One registered under its name since is
     * another, and stays.
     */
    delete(app: Pick<AppItem, 'name' | 'org' | 'createdAt'>): Effect.Effect<void>;
  }
>()('@ericminassian/platform-control-plane/Apps') {
  static readonly layer: Layer.Layer<Apps, never, StateTable> = Layer.effect(
    Apps,
    Effect.gen(function* () {
      const table = yield* StateTable;
      const decode = Schema.decodeUnknownEffect(AppItem);

      /**
       * Adds `app` to (or with `DELETE`, takes it out of) an org's apps. The org must exist: an
       * update would otherwise make an item of its key alone.
       */
      const orgApps = (org: string, op: 'ADD' | 'DELETE', app: string): TransactItem => ({
        Update: {
          Key: orgKey(org),
          UpdateExpression: `${op} apps :app`,
          ConditionExpression: 'attribute_exists(pk)',
          ExpressionAttributeValues: { ':app': new Set([app]) },
        },
      });

      const get = Effect.fn('Apps.get')(function* (name: string, consistent?: boolean) {
        const item = yield* table.get(appKey(name), { consistent: consistent ?? false });
        return Option.isSome(item) ? Option.some(yield* decode(item.value)) : Option.none();
      }, Effect.orDie);

      const list = table
        .query({
          IndexName: 'gsi1',
          KeyConditionExpression: 'gsi1pk = :p',
          ExpressionAttributeValues: { ':p': 'APPS' },
        })
        .pipe(
          Stream.mapEffect((item) => decode(item)),
          Stream.runCollect,
          Effect.orDie,
          Effect.withSpan('Apps.list'),
        );

      const create = Effect.fn('Apps.create')(function* (app: AppItem) {
        yield* table
          .transactWrite([
            { Put: { Item: appItem(app), ConditionExpression: 'attribute_not_exists(pk)' } },
            orgApps(app.org, 'ADD', app.name),
          ])
          .pipe(
            Effect.catchTags({
              TransactionCancelled: (e): Effect.Effect<never, AlreadyExists | OrgGone> =>
                e.byCondition(0)
                  ? Effect.fail(new AlreadyExists())
                  : e.byCondition(1)
                    ? Effect.fail(new OrgGone())
                    : Effect.die(e),
              AwsError: Effect.die,
            }),
          );
      });

      const move = Effect.fn('Apps.move')(function* (name: string, from: string, to: string) {
        return yield* table
          .transactWrite([
            {
              Update: {
                Key: appKey(name),
                UpdateExpression: 'SET org = :to',
                ConditionExpression: 'org = :from',
                ExpressionAttributeValues: { ':from': from, ':to': to },
              },
            },
            orgApps(from, 'DELETE', name),
            orgApps(to, 'ADD', name),
          ])
          .pipe(
            Effect.as(true),
            Effect.catchTag('TransactionCancelled', (e) =>
              e.byCondition() ? Effect.succeed(false) : Effect.die(e),
            ),
          );
      }, Effect.orDie);

      const update = Effect.fn('Apps.update')(function* (
        name: string,
        patch: Patch<Omit<AppItem, 'name' | 'org'>>,
      ) {
        const { expr, names, values } = setExpression(patch);
        const res = yield* table.update({
          Key: appKey(name),
          UpdateExpression: expr,
          ExpressionAttributeNames: names,
          ...(Object.keys(values).length ? { ExpressionAttributeValues: values } : {}),
          ConditionExpression: 'attribute_exists(pk)',
          ReturnValues: 'ALL_NEW',
        });
        return yield* decode(res.Attributes);
      }, Effect.orDie);

      const del = Effect.fn('Apps.delete')(function* (app: Pick<AppItem, 'name' | 'org' | 'createdAt'>) {
        const item = {
          Key: appKey(app.name),
          ConditionExpression: 'createdAt = :created',
          ExpressionAttributeValues: { ':created': app.createdAt },
        };
        yield* table.transactWrite([{ Delete: item }, orgApps(app.org, 'DELETE', app.name)]).pipe(
          Effect.catchTag('TransactionCancelled', (e) =>
            e.byCondition(0)
              ? Effect.void
              : // Its org is gone (nothing deletes an org with apps, so only by hand): the app alone.
                e.byCondition(1)
                ? Effect.catchTag(table.delete(item), 'ConditionFailed', () => Effect.void)
                : Effect.die(e),
          ),
        );
      }, Effect.orDie);

      return Apps.of({ get, list, create, update, move, delete: del });
    }),
  );
}
