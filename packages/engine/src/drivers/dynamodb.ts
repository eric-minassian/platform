import {
  type AttributeDefinition,
  CreateTableCommand,
  DeleteTableCommand,
  DescribeContinuousBackupsCommand,
  DescribeTableCommand,
  DescribeTimeToLiveCommand,
  type GlobalSecondaryIndex,
  TagResourceCommand,
  UpdateContinuousBackupsCommand,
  UpdateTableCommand,
  UpdateTimeToLiveCommand,
} from '@aws-sdk/client-dynamodb';
import { Effect } from 'effect';
import { send } from '../aws.ts';
import { type AwsError, ignoreNotFound } from '../errors.ts';
import { backoff, tagList, waitFor } from '../util.ts';

export interface TableSpec {
  name: string;
  /** Partition/sort key attribute names (all strings). */
  pk: string;
  sk?: string;
  /** GSIs as `[indexName, pkAttr, skAttr?]` (string attributes, projection ALL). */
  gsis?: Array<[string, string, string?]>;
  ttlAttribute?: string;
  pointInTimeRecovery?: boolean;
  deletionProtection?: boolean;
  tags?: Record<string, string>;
}

export interface TableState {
  name: string;
  arn: string;
  created: boolean;
}

/** The per-stage table: `pk`/`sk`, three generic GSIs and TTL on `_ttl`. */
export function stageTableSpec(
  name: string,
  opts: { prod: boolean; tags: Record<string, string> },
): TableSpec {
  return {
    name,
    pk: 'pk',
    sk: 'sk',
    gsis: [
      ['gsi1', 'gsi1pk', 'gsi1sk'],
      ['gsi2', 'gsi2pk', 'gsi2sk'],
      ['gsi3', 'gsi3pk', 'gsi3sk'],
    ],
    ttlAttribute: '_ttl',
    pointInTimeRecovery: opts.prod,
    deletionProtection: opts.prod,
    tags: opts.tags,
  };
}

export const ensureTable = Effect.fn('ensureTable')(
  function* (spec: TableSpec) {
    const existing = yield* ignoreNotFound(
      send('dynamodb', new DescribeTableCommand({ TableName: spec.name })),
    );
    let created = false;
    let arn = existing?.Table?.TableArn;

    if (!existing?.Table) {
      const attrs = new Map<string, AttributeDefinition>();
      const addAttr = (n: string) => attrs.set(n, { AttributeName: n, AttributeType: 'S' });
      addAttr(spec.pk);
      if (spec.sk) addAttr(spec.sk);
      const gsis: GlobalSecondaryIndex[] = (spec.gsis ?? []).map(([IndexName, pk, sk]) => {
        addAttr(pk);
        if (sk) addAttr(sk);
        return {
          IndexName,
          KeySchema: [
            { AttributeName: pk, KeyType: 'HASH' },
            ...(sk ? [{ AttributeName: sk, KeyType: 'RANGE' as const }] : []),
          ],
          Projection: { ProjectionType: 'ALL' },
        };
      });
      const res = yield* send(
        'dynamodb',
        new CreateTableCommand({
          TableName: spec.name,
          BillingMode: 'PAY_PER_REQUEST',
          AttributeDefinitions: [...attrs.values()],
          KeySchema: [
            { AttributeName: spec.pk, KeyType: 'HASH' },
            ...(spec.sk ? [{ AttributeName: spec.sk, KeyType: 'RANGE' as const }] : []),
          ],
          GlobalSecondaryIndexes: gsis.length ? gsis : undefined,
          DeletionProtectionEnabled: spec.deletionProtection ?? false,
          Tags: spec.tags ? tagList(spec.tags) : undefined,
        }),
      );
      arn = res.TableDescription?.TableArn;
      created = true;
      yield* Effect.logInfo('created table');
    }

    yield* waitActive(spec.name);

    if (!created && existing?.Table) {
      // Add any missing GSIs (DynamoDB allows one index creation per UpdateTable call).
      const have = new Set((existing.Table.GlobalSecondaryIndexes ?? []).map((g) => g.IndexName));
      for (const [IndexName, pk, sk] of spec.gsis ?? []) {
        if (have.has(IndexName)) continue;
        yield* send(
          'dynamodb',
          new UpdateTableCommand({
            TableName: spec.name,
            AttributeDefinitions: [
              { AttributeName: pk, AttributeType: 'S' },
              ...(sk ? [{ AttributeName: sk, AttributeType: 'S' as const }] : []),
            ],
            GlobalSecondaryIndexUpdates: [
              {
                Create: {
                  IndexName,
                  KeySchema: [
                    { AttributeName: pk, KeyType: 'HASH' },
                    ...(sk ? [{ AttributeName: sk, KeyType: 'RANGE' as const }] : []),
                  ],
                  Projection: { ProjectionType: 'ALL' },
                },
              },
            ],
          }),
        );
        yield* Effect.logInfo(`adding index ${IndexName}`);
        yield* waitActive(spec.name);
      }
      if (
        spec.deletionProtection !== undefined &&
        existing.Table.DeletionProtectionEnabled !== spec.deletionProtection
      ) {
        yield* send(
          'dynamodb',
          new UpdateTableCommand({
            TableName: spec.name,
            DeletionProtectionEnabled: spec.deletionProtection,
          }),
        );
        yield* waitActive(spec.name);
      }
      if (spec.tags && arn)
        yield* send('dynamodb', new TagResourceCommand({ ResourceArn: arn, Tags: tagList(spec.tags) }));
    }

    if (spec.ttlAttribute) {
      const ttl = yield* send('dynamodb', new DescribeTimeToLiveCommand({ TableName: spec.name }));
      const status = ttl.TimeToLiveDescription?.TimeToLiveStatus;
      if (status !== 'ENABLED' && status !== 'ENABLING') {
        yield* send(
          'dynamodb',
          new UpdateTimeToLiveCommand({
            TableName: spec.name,
            TimeToLiveSpecification: { Enabled: true, AttributeName: spec.ttlAttribute },
          }),
        );
      }
    }

    if (spec.pointInTimeRecovery !== undefined) {
      const backups = yield* send('dynamodb', new DescribeContinuousBackupsCommand({ TableName: spec.name }));
      const enabled =
        backups.ContinuousBackupsDescription?.PointInTimeRecoveryDescription?.PointInTimeRecoveryStatus ===
        'ENABLED';
      if (enabled !== spec.pointInTimeRecovery) {
        yield* send(
          'dynamodb',
          new UpdateContinuousBackupsCommand({
            TableName: spec.name,
            PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: spec.pointInTimeRecovery },
          }),
        ).pipe(Effect.retry(BACKUPS_SETTLING));
      }
    }

    if (!arn) {
      const d = yield* send('dynamodb', new DescribeTableCommand({ TableName: spec.name }));
      arn = d.Table!.TableArn!;
    }
    return { name: spec.name, arn, created } satisfies TableState;
  },
  (effect, spec) => Effect.annotateLogs(effect, { resource: `table ${spec.name}` }),
);

/**
 * Changing point-in-time recovery on a table created moments ago: DynamoDB
 * turns on the table's backups itself once it's ACTIVE, and until they're on
 * refuses the change ("Backups are being enabled for the table"), which
 * failed orbit's first prod deploy. Retried for up to ~2 minutes.
 */
export const BACKUPS_SETTLING = {
  while: (e: AwsError) => e.code === 'ContinuousBackupsUnavailableException',
  schedule: backoff({ attempts: 30, delay: '1 second', maxDelay: '5 seconds' }),
};

const waitActive = (name: string) =>
  waitFor(
    `table ${name} ACTIVE`,
    Effect.map(
      send('dynamodb', new DescribeTableCommand({ TableName: name })),
      ({ Table: t }) =>
        t?.TableStatus === 'ACTIVE' &&
        (t.GlobalSecondaryIndexes ?? []).every((g) => g.IndexStatus === 'ACTIVE'),
    ),
  );

export const describeTable = Effect.fn('describeTable')(function* (name: string) {
  return (yield* ignoreNotFound(send('dynamodb', new DescribeTableCommand({ TableName: name }))))?.Table;
});

export const deleteTable = Effect.fn('deleteTable')(
  function* (name: string) {
    const t = yield* describeTable(name);
    if (!t) return false;
    if (t.DeletionProtectionEnabled) {
      yield* send('dynamodb', new UpdateTableCommand({ TableName: name, DeletionProtectionEnabled: false }));
      yield* waitActive(name);
    }
    yield* ignoreNotFound(send('dynamodb', new DeleteTableCommand({ TableName: name })));
    yield* waitFor(
      `table ${name} deleted`,
      Effect.map(describeTable(name), (table) => !table),
      {
        timeout: '2 minutes',
      },
    );
    yield* Effect.logInfo('deleted table');
    return true;
  },
  (effect, name) => Effect.annotateLogs(effect, { resource: `table ${name}` }),
);
