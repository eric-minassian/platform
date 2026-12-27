/**
 * Deployments in the state table: a summary item under the app's partition
 * (and its stage's index), and a partition of its own holding the manifest
 * and the event log's batches (records.ts).
 */
import { DeploymentEventEntry, type DeploymentStatus } from '@ericminassian/platform-core';
import {
  Clock,
  Context,
  DateTime,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Predicate,
  Random,
  Ref,
  Request,
  RequestResolver,
  Schema,
  Stream,
} from 'effect';
import type { Item } from '../aws/dynamodb.ts';
import {
  DEPLOYMENT_LOG_MAX,
  DEPLOYMENT_LOG_PREFIX,
  DEPLOYMENTS_LAYOUT,
  DeploymentItem,
  deploymentItems,
  deploymentKey,
  deploymentLogCountKey,
  deploymentLogKey,
  deploymentManifestItem,
  deploymentManifestKey,
  DeploymentSummary,
  type DeploymentWithManifest,
  layoutKey,
  stageDeploymentsKey,
} from '../records.ts';
import { type Patch, setExpression, StateTable } from './state.ts';

/**
 * A deployment a deploy job may still be writing: one runs at most 15
 * minutes, so a `queued` or `running` one older than this never finishes.
 */
const DEPLOYER_WRITES_FOR_MS = 60 * 60_000;
const inFlight = (item: Item, now: number): boolean => {
  if (item.status !== 'queued' && item.status !== 'running') return false;
  const at = item.startedAt ?? item.createdAt;
  const since = Predicate.isString(at) ? Date.parse(at) : Number.NaN;
  return !(since < now - DEPLOYER_WRITES_FOR_MS);
};

/** One `getWithManifest`, batched with the others made at the same time. */
class GetWithManifest extends Request.Class<
  { readonly app: string; readonly id: string },
  Option.Option<DeploymentWithManifest>
> {}

export class Deployments extends Context.Service<
  Deployments,
  {
    create(deployment: DeploymentItem): Effect.Effect<void>;
    /** A deployment with its manifest and event log (`plat deploy` follows the log here), read consistently. */
    get(id: string): Effect.Effect<Option.Option<DeploymentItem>>;
    /**
     * A deployment of a known app and its manifest, without the event log,
     * read consistently. Concurrent reads share one `BatchGetItem`.
     */
    getWithManifest(app: string, id: string): Effect.Effect<Option.Option<DeploymentWithManifest>>;
    /**
     * Newest first, without manifests or event logs; with `stage`, that stage's alone, and with
     * `before`, those older than the deployment with that id.
     */
    list(
      app: string,
      limit?: number,
      stage?: string,
      before?: string,
    ): Effect.Effect<ReadonlyArray<DeploymentSummary>>;
    /**
     * With `ifStatus`, applies only when the current status matches and
     * answers false otherwise, so the deploy job is idempotent under retries.
     */
    update(
      app: string,
      id: string,
      patch: Patch<DeploymentItem>,
      ifStatus?: DeploymentStatus,
    ): Effect.Effect<boolean>;
    /** Appends to the event log (an item of its own), which keeps its first 500 entries and drops the rest. */
    appendEvents(app: string, id: string, events: ReadonlyArray<DeploymentEventEntry>): Effect.Effect<void>;
    /**
     * Moves deployments recorded with their manifest and log on their own item
     * into today's layout (records.ts), and records `LAYOUT` once none is left.
     * Idempotent, and safe beside the deployer: one still in flight waits for a
     * later run. One read once done.
     */
    readonly migrate: Effect.Effect<{ readonly moved: number; readonly waiting: number }>;
  }
>()('@ericminassian/platform-control-plane/Deployments') {
  static readonly layer: Layer.Layer<Deployments, never, StateTable> = Layer.effect(
    Deployments,
    Effect.gen(function* () {
      const table = yield* StateTable;
      const decodeSummary = Schema.decodeUnknownEffect(DeploymentSummary);
      const decodeEvents = Schema.decodeUnknownEffect(Schema.Array(DeploymentEventEntry));
      const decodeManifestOf = Schema.decodeUnknownEffect(
        Schema.Struct({ manifest: DeploymentItem.fields.manifest }),
      );
      const collect = (stream: Stream.Stream<Item, unknown>, limit = Number.POSITIVE_INFINITY) =>
        Stream.runCollect(Number.isFinite(limit) ? Stream.take(stream, limit) : stream);

      /** Whether every deployment is in today's layout: read (a minute apart) until it is, then known. */
      let laidOut = false;
      const readLayout = yield* Effect.cachedWithTTL(
        Effect.map(table.get(layoutKey), (item) =>
          Option.exists(item, (i) => i.deployments === DEPLOYMENTS_LAYOUT),
        ).pipe(Effect.orDie),
        (exit) => (Exit.isSuccess(exit) && exit.value ? Duration.infinity : '1 minute'),
      );
      const layoutDone = Effect.suspend(() =>
        laidOut
          ? Effect.succeed(true)
          : Effect.tap(readLayout, (done) =>
              Effect.sync(() => {
                laidOut ||= done;
              }),
            ),
      );

      /**
       * Orders the log batches this process writes within a millisecond; the
       * random suffix keeps two processes apart.
       */
      const logSeq = yield* Ref.make(0);
      const nextLogSeq = Effect.gen(function* () {
        const n = yield* Ref.getAndUpdate(logSeq, (s) => s + 1);
        const suffix = yield* Random.nextIntBetween(0, 0x10000);
        return `${String(n % 1_000_000).padStart(6, '0')}${suffix.toString(16).padStart(4, '0')}`;
      });

      /**
       * A deployment from its own item (inline: an item from before the
       * manifest and log moved out) and the items in its own partition.
       */
      const assemble = Effect.fnUntraced(function* (
        own: Item,
        manifestItem: Option.Option<Item>,
        logItems: ReadonlyArray<Item> | undefined,
      ) {
        const summary = yield* decodeSummary(own);
        // An item from before keeps its manifest on itself until it moves.
        const { manifest } = yield* decodeManifestOf(Option.getOrElse(manifestItem, () => own));
        const withManifest: DeploymentWithManifest = { ...summary, ...(manifest ? { manifest } : {}) };
        if (!logItems) return { ...withManifest, events: [] };
        const inline = Array.isArray(own.events) ? yield* decodeEvents(own.events) : [];
        const batches = yield* Effect.forEach(logItems, (item) => decodeEvents(item.events));
        // Stable: batches are in the order they were written, entries in theirs.
        // Deployments from before kept up to the same many on their own item.
        const events = [...inline, ...batches.flat()]
          .toSorted((a, b) => a.ts - b.ts)
          .slice(0, DEPLOYMENT_LOG_MAX);
        return { ...withManifest, events };
      });

      const create = Effect.fn('Deployments.create')(function* (deployment: DeploymentItem) {
        yield* table.transactWrite(
          deploymentItems(deployment).map((Item) => ({
            Put: { Item, ConditionExpression: 'attribute_not_exists(pk)' },
          })),
        );
      }, Effect.orDie);

      /** The deployment's own item (pk, sk) by id, for one from before its app was on its manifest item. */
      const legacyKeyOf = Effect.fnUntraced(function* (id: string) {
        const [found] = yield* collect(
          table.query({
            IndexName: 'gsi1',
            KeyConditionExpression: 'gsi1pk = :p AND gsi1sk = :s',
            ExpressionAttributeValues: { ':p': `DEP#${id}`, ':s': 'DEP' },
          }),
          1,
        );
        return Option.map(Option.fromNullishOr(found), (f) => ({ pk: String(f.pk), sk: String(f.sk) }));
      });

      const get = Effect.fn('Deployments.get')(function* (id: string) {
        // Its manifest item names the app; the log batches sort after it in the same partition.
        const own = yield* collect(
          table.query({
            KeyConditionExpression: 'pk = :p',
            ExpressionAttributeValues: { ':p': deploymentManifestKey(id).pk },
            ConsistentRead: true,
          }),
        );
        const manifestItem = Option.fromNullishOr(own.find((i) => i.sk === 'MANIFEST'));
        const logs = own.filter((i) => String(i.sk).startsWith(DEPLOYMENT_LOG_PREFIX));
        const key = Option.isSome(manifestItem)
          ? Option.some(deploymentKey(String(manifestItem.value.app), id))
          : yield* legacyKeyOf(id);
        if (Option.isNone(key)) return Option.none();
        const item = yield* table.get(key.value, { consistent: true });
        if (Option.isNone(item)) return Option.none();
        const deployment: DeploymentItem = yield* assemble(item.value, manifestItem, logs);
        return Option.some(deployment);
      }, Effect.orDie);

      const keyString = (k: { readonly pk: string; readonly sk: string }) => `${k.pk}\u0000${k.sk}`;
      const resolver = RequestResolver.make<GetWithManifest>((entries) =>
        Effect.gen(function* () {
          const keys = new Map<string, { pk: string; sk: string }>();
          for (const { request } of entries) {
            for (const k of [deploymentKey(request.app, request.id), deploymentManifestKey(request.id)])
              keys.set(keyString(k), k);
          }
          const items = new Map(
            (yield* table.batchGet([...keys.values()], { consistent: true })).map((i) => [
              keyString({ pk: String(i.pk), sk: String(i.sk) }),
              i,
            ]),
          );
          for (const entry of entries) {
            const { app, id } = entry.request;
            const own = items.get(keyString(deploymentKey(app, id)));
            const manifest = Option.fromNullishOr(items.get(keyString(deploymentManifestKey(id))));
            const exit = own
              ? yield* Effect.exit(
                  assemble(own, manifest, undefined).pipe(
                    Effect.map(({ events: _events, ...rest }) => Option.some<DeploymentWithManifest>(rest)),
                    Effect.orDie,
                  ),
                )
              : Exit.succeed(Option.none<DeploymentWithManifest>());
            entry.completeUnsafe(exit);
          }
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              for (const entry of entries) entry.completeUnsafe(Exit.failCause(cause) as never);
            }),
          ),
        ),
      ).pipe(RequestResolver.withSpan('Deployments.getWithManifest.batch'));

      const getWithManifest = (app: string, id: string) =>
        Effect.request(new GetWithManifest({ app, id }), resolver).pipe(
          Effect.withSpan('Deployments.getWithManifest', { attributes: { app, id } }),
        );

      const list = Effect.fn('Deployments.list')(function* (
        app: string,
        limit: number = 50,
        stage?: string,
        before?: string,
      ) {
        const own = {
          // Every id sorts below `DEP$`.
          KeyConditionExpression: 'pk = :p AND sk BETWEEN :s AND :e',
          ExpressionAttributeValues: {
            ':p': `APP#${app}`,
            ':s': 'DEP#',
            ':e': `DEP${before ? `#${before}` : '$'}`,
          },
          ScanIndexForward: false,
        };
        // BETWEEN has no exclusive end: one more is read, and `before` itself left out.
        const wanted = before === undefined ? limit : limit + 1;
        const items =
          stage === undefined
            ? yield* collect(table.query({ ...own, Limit: wanted }), wanted)
            : (yield* layoutDone)
              ? yield* collect(
                  table.query({
                    IndexName: 'gsi1',
                    KeyConditionExpression: `gsi1pk = :p${before === undefined ? '' : ' AND gsi1sk <= :before'}`,
                    ExpressionAttributeValues: {
                      ':p': stageDeploymentsKey(app, stage),
                      ...(before === undefined ? {} : { ':before': before }),
                    },
                    ScanIndexForward: false,
                    Limit: wanted,
                  }),
                  wanted,
                )
              : // Items from before aren't in the stage's index yet.
                yield* collect(
                  table.query({
                    ...own,
                    FilterExpression: '#stage = :stage',
                    ExpressionAttributeNames: { '#stage': 'stage' },
                    ExpressionAttributeValues: { ...own.ExpressionAttributeValues, ':stage': stage },
                  }),
                  wanted,
                );
        const summaries = yield* Effect.forEach(items, (item) => decodeSummary(item));
        return summaries.filter((d) => d.id !== before).slice(0, limit);
      }, Effect.orDie);

      const update = Effect.fn('Deployments.update')(function* (
        app: string,
        id: string,
        patch: Patch<DeploymentItem>,
        ifStatus?: DeploymentStatus,
      ) {
        const { manifest, events, ...own } = patch;
        if (events !== undefined)
          return yield* Effect.die(new Error('a deployment’s events are appended, not patched'));
        const Key = deploymentKey(app, id);
        const { expr, names, values } = setExpression(own);
        const ConditionExpression = ifStatus ? '#status = :ifStatus' : 'attribute_exists(pk)';
        const statusNames = ifStatus ? { '#status': 'status' } : undefined;
        const statusValues = ifStatus ? { ':ifStatus': ifStatus } : undefined;
        const allNames = { ...names, ...statusNames };
        const allValues = { ...values, ...statusValues };
        const ownUpdate = {
          Key,
          UpdateExpression: expr,
          ConditionExpression,
          ...(Object.keys(allNames).length ? { ExpressionAttributeNames: allNames } : {}),
          ...(Object.keys(allValues).length ? { ExpressionAttributeValues: allValues } : {}),
        };
        if (!('manifest' in patch)) {
          return yield* table.update(ownUpdate).pipe(
            Effect.as(true),
            Effect.catchTag('ConditionFailed', () => Effect.succeed(false)),
          );
        }
        // The manifest is an item of its own: both change, or (the status moved on) neither.
        const ownWrite = expr
          ? { Update: ownUpdate }
          : {
              ConditionCheck: {
                Key,
                ConditionExpression,
                ...(statusNames ? { ExpressionAttributeNames: statusNames } : {}),
                ...(statusValues ? { ExpressionAttributeValues: statusValues } : {}),
              },
            };
        return yield* table
          .transactWrite([ownWrite, { Put: { Item: deploymentManifestItem(app, id, manifest) } }])
          .pipe(
            Effect.as(true),
            Effect.catchTag('TransactionCancelled', (e) =>
              e.byCondition() ? Effect.succeed(false) : Effect.die(e),
            ),
          );
      }, Effect.orDie);

      const appendEvents = Effect.fn('Deployments.appendEvents')(function* (
        _app: string,
        id: string,
        events: ReadonlyArray<DeploymentEventEntry>,
      ) {
        if (events.length === 0) return;
        // Counted first, and only while there's room: a full log takes no more writes.
        const counted = yield* table
          .update({
            Key: deploymentLogCountKey(id),
            UpdateExpression: 'ADD entries :n',
            ConditionExpression: 'attribute_not_exists(entries) OR entries < :max',
            ExpressionAttributeValues: { ':n': events.length, ':max': DEPLOYMENT_LOG_MAX },
            ReturnValues: 'UPDATED_NEW',
          })
          .pipe(
            Effect.map((res) => Option.some(Number(res.Attributes?.entries ?? events.length))),
            Effect.catchTag('ConditionFailed', () => Effect.succeedNone),
          );
        if (Option.isNone(counted)) return;
        const before = counted.value - events.length;
        const kept = events.slice(0, Math.max(0, DEPLOYMENT_LOG_MAX - before));
        const first = kept[0];
        if (!first) return;
        yield* table.put({
          Item: { ...deploymentLogKey(id, first.ts, yield* nextLogSeq), events: kept },
          ConditionExpression: 'attribute_not_exists(pk)',
        });
      }, Effect.orDie);

      /** One deployment from before into today's layout; false when it changed meanwhile (next run). */
      const migrateOne = Effect.fnUntraced(function* (item: Item) {
        const summary = yield* decodeSummary(item);
        const inline = Array.isArray(item.events) ? yield* decodeEvents(item.events) : [];
        const { manifest } = yield* decodeManifestOf(item);
        // A manifest the deployer wrote since (to its own item) is newer than this one.
        yield* table
          .put({
            Item: deploymentManifestItem(summary.app, summary.id, manifest),
            ConditionExpression: 'attribute_not_exists(pk)',
          })
          .pipe(Effect.catchTag('ConditionFailed', () => Effect.void));
        const first = inline[0];
        if (first) {
          yield* table.put({ Item: { ...deploymentLogKey(summary.id, first.ts, '0'), events: inline } });
        }
        // Only as read: an older control plane still running may have changed it.
        return yield* table
          .update({
            Key: deploymentKey(summary.app, summary.id),
            UpdateExpression: 'SET gsi1pk = :g, gsi1sk = :id REMOVE events, manifest',
            ConditionExpression: '#status = :status AND (attribute_not_exists(events) OR size(events) = :n)',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: {
              ':g': stageDeploymentsKey(summary.app, summary.stage),
              ':id': summary.id,
              ':status': summary.status,
              ':n': inline.length,
            },
          })
          .pipe(
            Effect.as(true),
            Effect.catchTag('ConditionFailed', () => Effect.succeed(false)),
          );
      });

      const migrate = Effect.gen(function* () {
        if (yield* layoutDone) return { moved: 0, waiting: 0 };
        const now = yield* Clock.currentTimeMillis;
        const outcomes = yield* table
          .scan({
            FilterExpression:
              'begins_with(sk, :dep) AND (attribute_exists(events) OR attribute_exists(manifest) OR gsi1sk = :legacy)',
            ExpressionAttributeValues: { ':dep': 'DEP#', ':legacy': 'DEP' },
          })
          .pipe(
            Stream.mapEffect((item) => (inFlight(item, now) ? Effect.succeed(false) : migrateOne(item))),
            Stream.runCollect,
          );
        const moved = outcomes.filter(Boolean).length;
        const waiting = outcomes.length - moved;
        if (waiting === 0) {
          const at = DateTime.formatIso(yield* DateTime.now);
          yield* table.put({ Item: { ...layoutKey, deployments: DEPLOYMENTS_LAYOUT, at } });
          laidOut = true;
        }
        return { moved, waiting };
      }).pipe(Effect.orDie, Effect.withSpan('Deployments.migrate'));

      return Deployments.of({ create, get, getWithManifest, list, update, appendEvents, migrate });
    }),
  );
}
