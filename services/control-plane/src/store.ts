/**
 * Control plane state in the `platform` table (single-table design). The item
 * layout lives in records.ts, which the foundation also uses. Items are
 * decoded with their schemas, so a malformed item is a defect, not a value.
 */
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  type QueryCommandInput,
  ScanCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { DeploymentEventEntry, type DeploymentStatus, type RouteRecord } from '@ericminassian/platform-core';
import { Clock, Context, DateTime, Duration, Effect, Exit, Layer, Option, Predicate, Schema } from 'effect';
import { Aws, AwsError, tryAws } from './aws.ts';
import { Settings } from './config.ts';
import {
  AppItem,
  appItem,
  appKey,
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
  EdgeFloorItem,
  edgeFloorKey,
  ExperimentItem,
  experimentItem,
  experimentKey,
  experimentPrefix,
  FlagItem,
  flagItem,
  flagKey,
  flagPrefix,
  layoutKey,
  OrgItem,
  orgItem,
  orgKey,
  StageItem,
  stageDeploymentsKey,
  stageItem,
  stageKey,
} from './records.ts';

export {
  AppItem,
  DeploymentItem,
  DeploymentSummary,
  type DeploymentWithManifest,
  EdgeFloorItem,
  ExperimentItem,
  FlagItem,
  OrgItem,
  StageItem,
} from './records.ts';

/** `createApp` or `createOrg` found one with that name. */
export class AlreadyExists extends Schema.TaggedError<AlreadyExists, { readonly brand: unique symbol }>()(
  'AlreadyExists',
  {},
) {}

/** `createApp` found no org of the name it was given (deleted since it was read). */
export class OrgGone extends Schema.TaggedError<OrgGone, { readonly brand: unique symbol }>()(
  'OrgGone',
  {},
) {}

/** What an org's own writes change: never its apps, which move with them. */
export type OrgPatch = Patch<Pick<OrgItem, 'description' | 'github' | 'members'>>;

/** Fields to change; an `undefined` value removes the attribute. */
export type Patch<T> = { readonly [K in keyof T]?: T[K] | undefined };

/**
 * A deployment a deploy job may still be writing: one runs at most 15
 * minutes, so a `queued` or `running` one older than this never finishes.
 */
const DEPLOYER_WRITES_FOR_MS = 60 * 60_000;
const inFlight = (item: Record<string, unknown>, now: number): boolean => {
  if (item.status !== 'queued' && item.status !== 'running') return false;
  const at = item.startedAt ?? item.createdAt;
  const since = Predicate.isString(at) ? Date.parse(at) : Number.NaN;
  return !(since < now - DEPLOYER_WRITES_FOR_MS);
};

/** Orders the log batches one process writes within a millisecond; the suffix keeps two processes apart. */
let logSeq = 0;
const nextLogSeq = () =>
  `${String(logSeq++ % 1_000_000).padStart(6, '0')}${Math.floor(Math.random() * 0x10000)
    .toString(16)
    .padStart(4, '0')}`;

export class Store extends Context.Service<
  Store,
  {
    getApp(name: string): Effect.Effect<Option.Option<AppItem>>;
    readonly listApps: Effect.Effect<ReadonlyArray<AppItem>>;
    /** Registers the app and adds it to its org's apps, together. */
    createApp(app: AppItem): Effect.Effect<void, AlreadyExists | OrgGone>;
    /** Its org changes only by `moveApp`. */
    updateApp(name: string, patch: Patch<Omit<AppItem, 'name' | 'org'>>): Effect.Effect<AppItem>;
    /**
     * Moves an app from one org to another, with both orgs' apps. Answers
     * false, changing nothing, when it's no longer in `from` or `to` is gone.
     */
    moveApp(name: string, from: string, to: string): Effect.Effect<boolean>;
    /** Removes the app and takes it out of its org's apps. */
    deleteApp(app: Pick<AppItem, 'name' | 'org'>): Effect.Effect<void>;

    /** With `consistent`, a strongly consistent read (before a change made from it). */
    getOrg(name: string, consistent?: boolean): Effect.Effect<Option.Option<OrgItem>>;
    readonly listOrgs: Effect.Effect<ReadonlyArray<OrgItem>>;
    createOrg(org: OrgItem): Effect.Effect<void, AlreadyExists>;
    /**
     * Changes an org if it's still at `ifVersion`, moving its version; none
     * when it changed meanwhile or is gone (read it again and decide again).
     */
    updateOrg(name: string, ifVersion: number, patch: OrgPatch): Effect.Effect<Option.Option<OrgItem>>;
    /** Deletes an org still at `ifVersion` with no apps; false when it changed, has apps or is gone. */
    deleteOrg(name: string, ifVersion: number): Effect.Effect<boolean>;

    getStage(app: string, stage: string): Effect.Effect<Option.Option<StageItem>>;
    listStages(app: string): Effect.Effect<ReadonlyArray<StageItem>>;
    readonly listAllStages: Effect.Effect<ReadonlyArray<StageItem>>;
    putStage(stage: StageItem): Effect.Effect<void>;
    /** Also sets `updatedAt`. */
    updateStage(app: string, stage: string, patch: Patch<StageItem>): Effect.Effect<StageItem>;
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

    createDeployment(deployment: DeploymentItem): Effect.Effect<void>;
    /** A deployment with its manifest and event log (`plat deploy` follows the log here), read consistently. */
    getDeployment(id: string): Effect.Effect<Option.Option<DeploymentItem>>;
    /** A deployment of a known app and its manifest, without the event log: one round of reads. */
    getAppDeployment(app: string, id: string): Effect.Effect<Option.Option<DeploymentWithManifest>>;
    /** Newest first, without manifests or event logs; with `stage`, that stage's alone. */
    listDeployments(
      app: string,
      limit?: number,
      stage?: string,
    ): Effect.Effect<ReadonlyArray<DeploymentSummary>>;
    /**
     * With `ifStatus`, applies only when the current status matches and
     * answers false otherwise, so the deploy job is idempotent under retries.
     */
    updateDeployment(
      app: string,
      id: string,
      patch: Patch<DeploymentItem>,
      ifStatus?: DeploymentStatus,
    ): Effect.Effect<boolean>;
    /** Appends to the event log (an item of its own), which keeps its first 500 entries and drops the rest. */
    appendDeploymentEvents(
      app: string,
      id: string,
      events: ReadonlyArray<DeploymentEventEntry>,
    ): Effect.Effect<void>;

    /** None until the edge floor first turns on. */
    /**
     * Moves deployments recorded with their manifest and log on their own item
     * into today's layout (records.ts), and records `LAYOUT` once none is left.
     * Idempotent, and safe beside the deployer: one still in flight waits for a
     * later run. One read once done.
     */
    readonly migrateDeployments: Effect.Effect<{ readonly moved: number; readonly waiting: number }>;

    readonly getEdgeFloor: Effect.Effect<Option.Option<EdgeFloorItem>>;
    /**
     * Records the floor turning on or off. Applies only when `on` differs from
     * what's stored and answers whether it did, so when two runs turn it on at
     * once, the first one's `since` and `why` stay.
     */
    setEdgeFloor(item: EdgeFloorItem): Effect.Effect<boolean>;

    /** A stage's flag rules, read consistently: the stage's flags document is built from them. */
    listFlags(app: string, stage: string): Effect.Effect<ReadonlyArray<FlagItem>>;
    getFlag(app: string, stage: string, name: string): Effect.Effect<Option.Option<FlagItem>>;
    /**
     * Writes a flag's rules if they are still as read: `ifUpdatedAt` is the
     * `updatedAt` read, or undefined for a flag that had none. Answers false
     * when someone changed them meanwhile.
     */
    putFlag(flag: FlagItem, ifUpdatedAt: string | undefined): Effect.Effect<boolean>;
    deleteFlag(app: string, stage: string, name: string): Effect.Effect<void>;
    /** A stage's experiments, newest first. */
    listExperiments(app: string, stage: string): Effect.Effect<ReadonlyArray<ExperimentItem>>;
    getExperiment(app: string, stage: string, id: string): Effect.Effect<Option.Option<ExperimentItem>>;
    putExperiment(experiment: ExperimentItem): Effect.Effect<void>;
    deleteExperiment(app: string, stage: string, id: string): Effect.Effect<void>;
  }
>()('@ericminassian/platform-control-plane/Store') {
  static readonly layer: Layer.Layer<Store, never, Aws | Settings> = Layer.effect(
    Store,
    Effect.gen(function* () {
      const aws = yield* Aws;
      const settings = yield* Settings;
      const table = Effect.map(settings.runtime, (r) => r.stateTable);

      const decodeApp = Schema.decodeUnknownEffect(AppItem);
      const decodeOrgItem = Schema.decodeUnknownEffect(OrgItem);
      // The item holds its apps as a string set, which the document client reads as a `Set`.
      const decodeOrg = (item: Record<string, unknown>) =>
        decodeOrgItem({
          ...item,
          apps: item.apps instanceof Set ? Array.from(item.apps, String).toSorted() : [],
        });
      const decodeStage = Schema.decodeUnknownEffect(StageItem);
      const decodeEdgeFloor = Schema.decodeUnknownEffect(EdgeFloorItem);
      const decodeFlag = Schema.decodeUnknownEffect(FlagItem);
      const decodeExperiment = Schema.decodeUnknownEffect(ExperimentItem);

      const queryAll = Effect.fnUntraced(function* (
        input: Omit<QueryCommandInput, 'TableName' | 'ExclusiveStartKey'>,
        limit: number = Number.POSITIVE_INFINITY,
      ) {
        const TableName = yield* table;
        const items: Array<Record<string, unknown>> = [];
        let ExclusiveStartKey: Record<string, unknown> | undefined;
        do {
          const res = yield* tryAws(() =>
            aws.ddb().send(new QueryCommand({ ...input, TableName, ExclusiveStartKey })),
          );
          items.push(...(res.Items ?? []));
          ExclusiveStartKey = res.LastEvaluatedKey;
        } while (ExclusiveStartKey && items.length < limit);
        return items.slice(0, limit);
      });

      const getItem = Effect.fnUntraced(function* (Key: Record<string, string>, ConsistentRead?: boolean) {
        const TableName = yield* table;
        const res = yield* tryAws(() =>
          aws.ddb().send(new GetCommand({ TableName, Key, ...(ConsistentRead ? { ConsistentRead } : {}) })),
        );
        return Option.fromNullishOr(res.Item);
      });

      const getApp = Effect.fn('Store.getApp')(function* (name: string) {
        const item = yield* getItem(appKey(name));
        return Option.isSome(item) ? Option.some(yield* decodeApp(item.value)) : Option.none();
      }, Effect.orDie);

      const listApps = queryAll({
        IndexName: 'gsi1',
        KeyConditionExpression: 'gsi1pk = :p',
        ExpressionAttributeValues: { ':p': 'APPS' },
      }).pipe(
        Effect.flatMap((items) => Effect.forEach(items, (item) => decodeApp(item))),
        Effect.orDie,
        Effect.withSpan('Store.listApps'),
      );

      /**
       * Adds `app` to (or with `DELETE`, takes it out of) an org's apps. The org must exist: an
       * update would otherwise make an item of its key alone.
       */
      const orgApps = (TableName: string, org: string, op: 'ADD' | 'DELETE', app: string) => ({
        Update: {
          TableName,
          Key: orgKey(org),
          UpdateExpression: `${op} apps :app`,
          ConditionExpression: 'attribute_exists(pk)',
          ExpressionAttributeValues: { ':app': new Set([app]) },
        },
      });

      const createApp = Effect.fn('Store.createApp')(function* (app: AppItem) {
        const TableName = yield* table;
        yield* tryAws(() =>
          aws.ddb().send(
            new TransactWriteCommand({
              TransactItems: [
                { Put: { TableName, Item: appItem(app), ConditionExpression: 'attribute_not_exists(pk)' } },
                orgApps(TableName, app.org, 'ADD', app.name),
              ],
            }),
          ),
        ).pipe(
          Effect.catchIf(
            (e) => e.code === 'TransactionCanceledException' && cancelledByCondition(e.cause),
            (e): Effect.Effect<never, AlreadyExists | OrgGone> =>
              Effect.fail(cancelledByCondition(e.cause, 0) ? new AlreadyExists() : new OrgGone()),
          ),
          Effect.catchTag('AwsError', Effect.die),
        );
      });

      const moveApp = Effect.fn('Store.moveApp')(function* (name: string, from: string, to: string) {
        const TableName = yield* table;
        return yield* tryAws(() =>
          aws.ddb().send(
            new TransactWriteCommand({
              TransactItems: [
                {
                  Update: {
                    TableName,
                    Key: appKey(name),
                    UpdateExpression: 'SET org = :to',
                    ConditionExpression: 'org = :from',
                    ExpressionAttributeValues: { ':from': from, ':to': to },
                  },
                },
                orgApps(TableName, from, 'DELETE', name),
                orgApps(TableName, to, 'ADD', name),
              ],
            }),
          ),
        ).pipe(
          Effect.as(true),
          Effect.catchIf(
            (e) => e.code === 'TransactionCanceledException' && cancelledByCondition(e.cause),
            () => Effect.succeed(false),
          ),
        );
      }, Effect.orDie);

      const updateApp = Effect.fn('Store.updateApp')(function* (
        name: string,
        patch: Patch<Omit<AppItem, 'name' | 'org'>>,
      ) {
        const TableName = yield* table;
        const { expr, names, values } = setExpression(patch);
        const res = yield* tryAws(() =>
          aws.ddb().send(
            new UpdateCommand({
              TableName,
              Key: appKey(name),
              UpdateExpression: expr,
              ExpressionAttributeNames: names,
              ...(Object.keys(values).length ? { ExpressionAttributeValues: values } : {}),
              ConditionExpression: 'attribute_exists(pk)',
              ReturnValues: 'ALL_NEW',
            }),
          ),
        );
        return yield* decodeApp(res.Attributes);
      }, Effect.orDie);

      const deleteApp = Effect.fn('Store.deleteApp')(function* (app: Pick<AppItem, 'name' | 'org'>) {
        const TableName = yield* table;
        yield* tryAws(() =>
          aws.ddb().send(
            new TransactWriteCommand({
              TransactItems: [
                { Delete: { TableName, Key: appKey(app.name) } },
                orgApps(TableName, app.org, 'DELETE', app.name),
              ],
            }),
          ),
        ).pipe(
          // Its org is gone (nothing deletes an org with apps, so only by hand): the app alone.
          Effect.catchIf(
            (e) => e.code === 'TransactionCanceledException' && cancelledByCondition(e.cause, 1),
            () => tryAws(() => aws.ddb().send(new DeleteCommand({ TableName, Key: appKey(app.name) }))),
          ),
        );
      }, Effect.orDie);

      const getOrg = Effect.fn('Store.getOrg')(function* (name: string, consistent?: boolean) {
        const item = yield* getItem(orgKey(name), consistent);
        return Option.isSome(item) ? Option.some(yield* decodeOrg(item.value)) : Option.none();
      }, Effect.orDie);

      const listOrgs = queryAll({
        IndexName: 'gsi1',
        KeyConditionExpression: 'gsi1pk = :p',
        ExpressionAttributeValues: { ':p': 'ORGS' },
      }).pipe(
        Effect.flatMap((items) => Effect.forEach(items, decodeOrg)),
        Effect.orDie,
        Effect.withSpan('Store.listOrgs'),
      );

      const createOrg = Effect.fn('Store.createOrg')(function* (org: OrgItem) {
        const TableName = yield* table;
        yield* tryAws(() =>
          aws.ddb().send(
            new PutCommand({
              TableName,
              Item: orgItem(org),
              ConditionExpression: 'attribute_not_exists(pk)',
            }),
          ),
        ).pipe(
          Effect.catchIf(AwsError.is('ConditionalCheckFailedException'), () => new AlreadyExists()),
          Effect.catchTag('AwsError', Effect.die),
        );
      });

      const updateOrg = Effect.fn('Store.updateOrg')(function* (
        name: string,
        ifVersion: number,
        patch: OrgPatch,
      ) {
        const TableName = yield* table;
        const { expr, names, values } = setExpression({ ...patch, version: ifVersion + 1 });
        const updated = yield* tryAws(() =>
          aws.ddb().send(
            new UpdateCommand({
              TableName,
              Key: orgKey(name),
              UpdateExpression: expr,
              ConditionExpression: '#version = :version',
              ExpressionAttributeNames: { ...names, '#version': 'version' },
              ExpressionAttributeValues: { ...values, ':version': ifVersion },
              ReturnValues: 'ALL_NEW',
            }),
          ),
        ).pipe(
          Effect.map((res) => res.Attributes),
          Effect.catchIf(AwsError.is('ConditionalCheckFailedException'), () => Effect.succeed(undefined)),
        );
        return updated ? Option.some(yield* decodeOrg(updated)) : Option.none<OrgItem>();
      }, Effect.orDie);

      const deleteOrg = Effect.fn('Store.deleteOrg')(function* (name: string, ifVersion: number) {
        const TableName = yield* table;
        return yield* tryAws(() =>
          aws.ddb().send(
            new DeleteCommand({
              TableName,
              Key: orgKey(name),
              // An app added to it meanwhile adds to `apps`, which then exists.
              ConditionExpression: '#version = :version AND attribute_not_exists(apps)',
              ExpressionAttributeNames: { '#version': 'version' },
              ExpressionAttributeValues: { ':version': ifVersion },
            }),
          ),
        ).pipe(
          Effect.as(true),
          Effect.catchIf(AwsError.is('ConditionalCheckFailedException'), () => Effect.succeed(false)),
        );
      }, Effect.orDie);

      const getStage = Effect.fn('Store.getStage')(function* (app: string, stage: string) {
        const item = yield* getItem(stageKey(app, stage));
        return Option.isSome(item) ? Option.some(yield* decodeStage(item.value)) : Option.none();
      }, Effect.orDie);

      const listStages = Effect.fn('Store.listStages')(function* (app: string) {
        const items = yield* queryAll({
          KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
          ExpressionAttributeValues: { ':p': `APP#${app}`, ':s': 'STAGE#' },
        });
        return yield* Effect.forEach(items, (item) => decodeStage(item));
      }, Effect.orDie);

      const listAllStages = queryAll({
        IndexName: 'gsi1',
        KeyConditionExpression: 'gsi1pk = :p',
        ExpressionAttributeValues: { ':p': 'STAGES' },
      }).pipe(
        Effect.flatMap((items) => Effect.forEach(items, (item) => decodeStage(item))),
        Effect.orDie,
        Effect.withSpan('Store.listAllStages'),
      );

      const putStage = Effect.fn('Store.putStage')(function* (stage: StageItem) {
        const TableName = yield* table;
        yield* tryAws(() => aws.ddb().send(new PutCommand({ TableName, Item: stageItem(stage) })));
      }, Effect.orDie);

      const updateStage = Effect.fn('Store.updateStage')(function* (
        app: string,
        stage: string,
        patch: Patch<StageItem>,
      ) {
        const TableName = yield* table;
        const updatedAt = DateTime.formatIso(yield* DateTime.now);
        const { expr, names, values } = setExpression({ ...patch, updatedAt });
        const res = yield* tryAws(() =>
          aws.ddb().send(
            new UpdateCommand({
              TableName,
              Key: stageKey(app, stage),
              UpdateExpression: expr,
              ExpressionAttributeNames: names,
              ExpressionAttributeValues: values,
              ReturnValues: 'ALL_NEW',
            }),
          ),
        );
        return yield* decodeStage(res.Attributes);
      }, Effect.orDie);

      const claimRoute = Effect.fn('Store.claimRoute')(function* (app: string, stage: string, token: string) {
        const TableName = yield* table;
        const claimed = yield* tryAws(() =>
          aws.ddb().send(
            new UpdateCommand({
              TableName,
              Key: stageKey(app, stage),
              UpdateExpression: 'SET routePending = :token',
              ConditionExpression: 'attribute_not_exists(routePending) AND #status = :active',
              ExpressionAttributeNames: { '#status': 'status' },
              ExpressionAttributeValues: { ':token': token, ':active': 'active' },
              ReturnValues: 'ALL_NEW',
            }),
          ),
        ).pipe(
          Effect.map((r) => r.Attributes),
          Effect.catchIf(AwsError.is('ConditionalCheckFailedException'), () => Effect.succeed(undefined)),
        );
        return claimed ? Option.some(yield* decodeStage(claimed)) : Option.none<StageItem>();
      }, Effect.orDie);

      const releaseRoute = Effect.fn('Store.releaseRoute')(function* (
        app: string,
        stage: string,
        token: string,
        route?: RouteRecord,
      ) {
        const TableName = yield* table;
        const updatedAt = DateTime.formatIso(yield* DateTime.now);
        return yield* tryAws(() =>
          aws.ddb().send(
            new UpdateCommand({
              TableName,
              Key: stageKey(app, stage),
              UpdateExpression: route
                ? 'SET #route = :route, updatedAt = :at REMOVE routePending'
                : 'SET updatedAt = :at REMOVE routePending',
              ConditionExpression: 'routePending = :token',
              ...(route ? { ExpressionAttributeNames: { '#route': 'route' } } : {}),
              ExpressionAttributeValues: {
                ':token': token,
                ':at': updatedAt,
                ...(route ? { ':route': route } : {}),
              },
            }),
          ),
        ).pipe(
          Effect.as(true),
          Effect.catchIf(AwsError.is('ConditionalCheckFailedException'), () => Effect.succeed(false)),
        );
      }, Effect.orDie);

      const decodeSummary = Schema.decodeUnknownEffect(DeploymentSummary);
      const decodeEvents = Schema.decodeUnknownEffect(Schema.Array(DeploymentEventEntry));
      const decodeManifestOf = Schema.decodeUnknownEffect(
        Schema.Struct({ manifest: DeploymentItem.fields.manifest }),
      );

      /** Whether every deployment is in today's layout: read (a minute apart) until it is, then known. */
      let laidOut = false;
      const readLayout = yield* Effect.cachedWithTTL(
        Effect.map(getItem(layoutKey), (item) =>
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
       * A deployment from its own item (inline: an item from before the
       * manifest and log moved out) and the items in its own partition.
       */
      const assemble = Effect.fnUntraced(function* (
        own: Record<string, unknown>,
        manifestItem: Option.Option<Record<string, unknown>>,
        logItems: ReadonlyArray<Record<string, unknown>> | undefined,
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

      const createDeployment = Effect.fn('Store.createDeployment')(function* (deployment: DeploymentItem) {
        const TableName = yield* table;
        yield* tryAws(() =>
          aws.ddb().send(
            new TransactWriteCommand({
              TransactItems: deploymentItems(deployment).map((Item) => ({
                Put: { TableName, Item, ConditionExpression: 'attribute_not_exists(pk)' },
              })),
            }),
          ),
        );
      }, Effect.orDie);

      /** The deployment's own item (pk, sk) by id, for one from before its app was on its manifest item. */
      const legacyKeyOf = Effect.fnUntraced(function* (id: string) {
        const [found] = yield* queryAll(
          {
            IndexName: 'gsi1',
            KeyConditionExpression: 'gsi1pk = :p AND gsi1sk = :s',
            ExpressionAttributeValues: { ':p': `DEP#${id}`, ':s': 'DEP' },
          },
          1,
        );
        return Option.map(Option.fromNullishOr(found), (f) => ({ pk: String(f.pk), sk: String(f.sk) }));
      });

      const getDeployment = Effect.fn('Store.getDeployment')(function* (id: string) {
        // Its manifest item names the app; the log batches sort after it in the same partition.
        const own = yield* queryAll({
          KeyConditionExpression: 'pk = :p',
          ExpressionAttributeValues: { ':p': deploymentManifestKey(id).pk },
          ConsistentRead: true,
        });
        const manifestItem = Option.fromNullishOr(own.find((i) => i.sk === 'MANIFEST'));
        const logs = own.filter((i) => String(i.sk).startsWith(DEPLOYMENT_LOG_PREFIX));
        const key = Option.isSome(manifestItem)
          ? Option.some(deploymentKey(String(manifestItem.value.app), id))
          : yield* legacyKeyOf(id);
        if (Option.isNone(key)) return Option.none();
        const item = yield* getItem(key.value, true);
        if (Option.isNone(item)) return Option.none();
        const deployment: DeploymentItem = yield* assemble(item.value, manifestItem, logs);
        return Option.some(deployment);
      }, Effect.orDie);

      const getAppDeployment = Effect.fn('Store.getAppDeployment')(function* (app: string, id: string) {
        const [item, manifestItem] = yield* Effect.all(
          [getItem(deploymentKey(app, id), true), getItem(deploymentManifestKey(id), true)],
          { concurrency: 'unbounded' },
        );
        if (Option.isNone(item)) return Option.none();
        const deployment: DeploymentWithManifest = yield* assemble(item.value, manifestItem, undefined).pipe(
          Effect.map(({ events: _events, ...rest }) => rest),
        );
        return Option.some(deployment);
      }, Effect.orDie);

      const listDeployments = Effect.fn('Store.listDeployments')(function* (
        app: string,
        limit: number = 50,
        stage?: string,
      ) {
        const items =
          stage === undefined
            ? yield* queryAll(
                {
                  KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
                  ExpressionAttributeValues: { ':p': `APP#${app}`, ':s': 'DEP#' },
                  ScanIndexForward: false,
                  Limit: limit,
                },
                limit,
              )
            : (yield* layoutDone)
              ? yield* queryAll(
                  {
                    IndexName: 'gsi1',
                    KeyConditionExpression: 'gsi1pk = :p',
                    ExpressionAttributeValues: { ':p': stageDeploymentsKey(app, stage) },
                    ScanIndexForward: false,
                    Limit: limit,
                  },
                  limit,
                )
              : // Items from before aren't in the stage's index yet.
                yield* queryAll(
                  {
                    KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
                    FilterExpression: '#stage = :stage',
                    ExpressionAttributeNames: { '#stage': 'stage' },
                    ExpressionAttributeValues: { ':p': `APP#${app}`, ':s': 'DEP#', ':stage': stage },
                    ScanIndexForward: false,
                  },
                  limit,
                );
        return yield* Effect.forEach(items, (item) => decodeSummary(item));
      }, Effect.orDie);

      const updateDeployment = Effect.fn('Store.updateDeployment')(function* (
        app: string,
        id: string,
        patch: Patch<DeploymentItem>,
        ifStatus?: DeploymentStatus,
      ) {
        const TableName = yield* table;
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
          TableName,
          Key,
          UpdateExpression: expr,
          ConditionExpression,
          ...(Object.keys(allNames).length ? { ExpressionAttributeNames: allNames } : {}),
          ...(Object.keys(allValues).length ? { ExpressionAttributeValues: allValues } : {}),
        };
        if (!('manifest' in patch)) {
          return yield* tryAws(() => aws.ddb().send(new UpdateCommand(ownUpdate))).pipe(
            Effect.as(true),
            Effect.catchIf(AwsError.is('ConditionalCheckFailedException'), () => Effect.succeed(false)),
          );
        }
        // The manifest is an item of its own: both change, or (the status moved on) neither.
        const ownWrite = expr
          ? { Update: ownUpdate }
          : {
              ConditionCheck: {
                TableName,
                Key,
                ConditionExpression,
                ...(statusNames ? { ExpressionAttributeNames: statusNames } : {}),
                ...(statusValues ? { ExpressionAttributeValues: statusValues } : {}),
              },
            };
        return yield* tryAws(() =>
          aws.ddb().send(
            new TransactWriteCommand({
              TransactItems: [
                ownWrite,
                { Put: { TableName, Item: deploymentManifestItem(app, id, manifest) } },
              ],
            }),
          ),
        ).pipe(
          Effect.as(true),
          Effect.catchIf(
            (e) => e.code === 'TransactionCanceledException' && cancelledByCondition(e.cause),
            () => Effect.succeed(false),
          ),
        );
      }, Effect.orDie);

      const appendDeploymentEvents = Effect.fn('Store.appendDeploymentEvents')(function* (
        _app: string,
        id: string,
        events: ReadonlyArray<DeploymentEventEntry>,
      ) {
        if (events.length === 0) return;
        const TableName = yield* table;
        // Counted first, and only while there's room: a full log takes no more writes.
        const counted = yield* tryAws(() =>
          aws.ddb().send(
            new UpdateCommand({
              TableName,
              Key: deploymentLogCountKey(id),
              UpdateExpression: 'ADD entries :n',
              ConditionExpression: 'attribute_not_exists(entries) OR entries < :max',
              ExpressionAttributeValues: { ':n': events.length, ':max': DEPLOYMENT_LOG_MAX },
              ReturnValues: 'UPDATED_NEW',
            }),
          ),
        ).pipe(
          Effect.map((res) => Option.some(Number(res.Attributes?.entries ?? events.length))),
          Effect.catchIf(AwsError.is('ConditionalCheckFailedException'), () => Effect.succeedNone),
        );
        if (Option.isNone(counted)) return;
        const before = counted.value - events.length;
        const kept = events.slice(0, Math.max(0, DEPLOYMENT_LOG_MAX - before));
        const first = kept[0];
        if (!first) return;
        yield* tryAws(() =>
          aws.ddb().send(
            new PutCommand({
              TableName,
              Item: { ...deploymentLogKey(id, first.ts, nextLogSeq()), events: kept },
              ConditionExpression: 'attribute_not_exists(pk)',
            }),
          ),
        );
      }, Effect.orDie);

      /** One deployment from before into today's layout; false when it changed meanwhile (next run). */
      const migrateDeployment = Effect.fnUntraced(function* (item: Record<string, unknown>) {
        const TableName = yield* table;
        const summary = yield* decodeSummary(item);
        const inline = Array.isArray(item.events) ? yield* decodeEvents(item.events) : [];
        const { manifest } = yield* decodeManifestOf(item);
        // A manifest the deployer wrote since (to its own item) is newer than this one.
        yield* tryAws(() =>
          aws.ddb().send(
            new PutCommand({
              TableName,
              Item: deploymentManifestItem(summary.app, summary.id, manifest),
              ConditionExpression: 'attribute_not_exists(pk)',
            }),
          ),
        ).pipe(Effect.catchIf(AwsError.is('ConditionalCheckFailedException'), () => Effect.void));
        const first = inline[0];
        if (first) {
          yield* tryAws(() =>
            aws.ddb().send(
              new PutCommand({
                TableName,
                Item: { ...deploymentLogKey(summary.id, first.ts, '0'), events: inline },
              }),
            ),
          );
        }
        // Only as read: an older control plane still running may have changed it.
        return yield* tryAws(() =>
          aws.ddb().send(
            new UpdateCommand({
              TableName,
              Key: deploymentKey(summary.app, summary.id),
              UpdateExpression: 'SET gsi1pk = :g, gsi1sk = :id REMOVE events, manifest',
              ConditionExpression:
                '#status = :status AND (attribute_not_exists(events) OR size(events) = :n)',
              ExpressionAttributeNames: { '#status': 'status' },
              ExpressionAttributeValues: {
                ':g': stageDeploymentsKey(summary.app, summary.stage),
                ':id': summary.id,
                ':status': summary.status,
                ':n': inline.length,
              },
            }),
          ),
        ).pipe(
          Effect.as(true),
          Effect.catchIf(AwsError.is('ConditionalCheckFailedException'), () => Effect.succeed(false)),
        );
      });

      const migrateDeployments = Effect.gen(function* () {
        if (yield* layoutDone) return { moved: 0, waiting: 0 };
        const TableName = yield* table;
        const now = yield* Clock.currentTimeMillis;
        let moved = 0;
        let waiting = 0;
        let ExclusiveStartKey: Record<string, unknown> | undefined;
        do {
          const res = yield* tryAws(() =>
            aws.ddb().send(
              new ScanCommand({
                TableName,
                FilterExpression:
                  'begins_with(sk, :dep) AND (attribute_exists(events) OR attribute_exists(manifest) OR gsi1sk = :legacy)',
                ExpressionAttributeValues: { ':dep': 'DEP#', ':legacy': 'DEP' },
                ExclusiveStartKey,
              }),
            ),
          );
          for (const item of res.Items ?? []) {
            if (inFlight(item, now)) {
              waiting++;
              continue;
            }
            if (yield* migrateDeployment(item)) moved++;
            else waiting++;
          }
          ExclusiveStartKey = res.LastEvaluatedKey;
        } while (ExclusiveStartKey);
        if (waiting === 0) {
          const at = DateTime.formatIso(yield* DateTime.now);
          yield* tryAws(() =>
            aws
              .ddb()
              .send(
                new PutCommand({ TableName, Item: { ...layoutKey, deployments: DEPLOYMENTS_LAYOUT, at } }),
              ),
          );
          laidOut = true;
        }
        return { moved, waiting };
      }).pipe(Effect.orDie, Effect.withSpan('Store.migrateDeployments'));

      const getEdgeFloor = Effect.gen(function* () {
        // Consistent: the reconcile reads it to decide what to change.
        const item = yield* getItem(edgeFloorKey, true);
        return Option.isSome(item) ? Option.some(yield* decodeEdgeFloor(item.value)) : Option.none();
      }).pipe(Effect.orDie, Effect.withSpan('Store.getEdgeFloor'));

      const setEdgeFloor = Effect.fn('Store.setEdgeFloor')(function* (item: EdgeFloorItem) {
        const TableName = yield* table;
        return yield* tryAws(() =>
          aws.ddb().send(
            new PutCommand({
              TableName,
              Item: { ...edgeFloorKey, ...item },
              ConditionExpression: 'attribute_not_exists(pk) OR #on <> :on',
              ExpressionAttributeNames: { '#on': 'on' },
              ExpressionAttributeValues: { ':on': item.on },
            }),
          ),
        ).pipe(
          Effect.as(true),
          Effect.catchIf(AwsError.is('ConditionalCheckFailedException'), () => Effect.succeed(false)),
        );
      }, Effect.orDie);

      const listFlags = Effect.fn('Store.listFlags')(function* (app: string, stage: string) {
        const items = yield* queryAll({
          KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
          ExpressionAttributeValues: { ':p': `APP#${app}`, ':s': flagPrefix(stage) },
          ConsistentRead: true,
        });
        return yield* Effect.forEach(items, (item) => decodeFlag(item));
      }, Effect.orDie);

      const getFlag = Effect.fn('Store.getFlag')(function* (app: string, stage: string, name: string) {
        const item = yield* getItem(flagKey(app, stage, name), true);
        return Option.isSome(item) ? Option.some(yield* decodeFlag(item.value)) : Option.none();
      }, Effect.orDie);

      const putFlag = Effect.fn('Store.putFlag')(function* (flag: FlagItem, ifUpdatedAt: string | undefined) {
        const TableName = yield* table;
        return yield* tryAws(() =>
          aws.ddb().send(
            new PutCommand({
              TableName,
              Item: flagItem(flag),
              ...(ifUpdatedAt === undefined
                ? { ConditionExpression: 'attribute_not_exists(pk)' }
                : {
                    ConditionExpression: '#u = :u',
                    ExpressionAttributeNames: { '#u': 'updatedAt' },
                    ExpressionAttributeValues: { ':u': ifUpdatedAt },
                  }),
            }),
          ),
        ).pipe(
          Effect.as(true),
          Effect.catchIf(AwsError.is('ConditionalCheckFailedException'), () => Effect.succeed(false)),
        );
      }, Effect.orDie);

      const deleteFlag = Effect.fn('Store.deleteFlag')(function* (app: string, stage: string, name: string) {
        const TableName = yield* table;
        yield* tryAws(() => aws.ddb().send(new DeleteCommand({ TableName, Key: flagKey(app, stage, name) })));
      }, Effect.orDie);

      const listExperiments = Effect.fn('Store.listExperiments')(function* (app: string, stage: string) {
        const items = yield* queryAll({
          KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
          ExpressionAttributeValues: { ':p': `APP#${app}`, ':s': experimentPrefix(stage) },
          // Ids are time-sortable.
          ScanIndexForward: false,
        });
        return yield* Effect.forEach(items, (item) => decodeExperiment(item));
      }, Effect.orDie);

      const getExperiment = Effect.fn('Store.getExperiment')(function* (
        app: string,
        stage: string,
        id: string,
      ) {
        const item = yield* getItem(experimentKey(app, stage, id), true);
        return Option.isSome(item) ? Option.some(yield* decodeExperiment(item.value)) : Option.none();
      }, Effect.orDie);

      const putExperiment = Effect.fn('Store.putExperiment')(function* (experiment: ExperimentItem) {
        const TableName = yield* table;
        yield* tryAws(() => aws.ddb().send(new PutCommand({ TableName, Item: experimentItem(experiment) })));
      }, Effect.orDie);

      const deleteExperiment = Effect.fn('Store.deleteExperiment')(function* (
        app: string,
        stage: string,
        id: string,
      ) {
        const TableName = yield* table;
        yield* tryAws(() =>
          aws.ddb().send(new DeleteCommand({ TableName, Key: experimentKey(app, stage, id) })),
        );
      }, Effect.orDie);

      return Store.of({
        getApp,
        listApps,
        createApp,
        updateApp,
        moveApp,
        deleteApp,
        getOrg,
        listOrgs,
        createOrg,
        updateOrg,
        deleteOrg,
        getStage,
        listStages,
        listAllStages,
        putStage,
        updateStage,
        claimRoute,
        releaseRoute,
        createDeployment,
        getDeployment,
        getAppDeployment,
        listDeployments,
        updateDeployment,
        appendDeploymentEvents,
        migrateDeployments,
        getEdgeFloor,
        setEdgeFloor,
        listFlags,
        getFlag,
        putFlag,
        deleteFlag,
        listExperiments,
        getExperiment,
        putExperiment,
        deleteExperiment,
      });
    }),
  );
}

/** Whether a transaction was cancelled because one of its conditions (or the one at `index`) failed. */
function cancelledByCondition(cause: unknown, index?: number): boolean {
  const reasons = Predicate.hasProperty(cause, 'CancellationReasons') ? cause.CancellationReasons : undefined;
  if (!Array.isArray(reasons)) return false;
  const failed = (r: unknown) => Predicate.hasProperty(r, 'Code') && r.Code === 'ConditionalCheckFailed';
  return index === undefined ? reasons.some(failed) : failed(reasons[index]);
}

/** Builds `SET #k0 = :v0, ... REMOVE #k1` for a partial update. */
export function setExpression(patch: Readonly<Record<string, unknown>>) {
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = {};
  const sets: string[] = [];
  const removes: string[] = [];
  Object.entries(patch).forEach(([k, v], i) => {
    names[`#k${i}`] = k;
    if (v === undefined) removes.push(`#k${i}`);
    else {
      values[`:v${i}`] = v;
      sets.push(`#k${i} = :v${i}`);
    }
  });
  const expr = [
    sets.length ? `SET ${sets.join(', ')}` : '',
    removes.length ? `REMOVE ${removes.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join(' ');
  return { expr, names, values };
}
