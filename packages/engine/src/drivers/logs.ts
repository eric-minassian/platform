import {
  CreateLogGroupCommand,
  DeleteLogGroupCommand,
  DescribeAccountPoliciesCommand,
  DescribeLogGroupsCommand,
  DescribeSubscriptionFiltersCommand,
  PutAccountPolicyCommand,
  PutRetentionPolicyCommand,
  PutSubscriptionFilterCommand,
} from '@aws-sdk/client-cloudwatch-logs';
import { Effect, Schema } from 'effect';
import { Aws, send } from '../aws.ts';
import { ignoreNotFound } from '../errors.ts';

/** Retention values CloudWatch Logs accepts. */
const RETENTION_DAYS = [
  1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, 3653,
];

export function snapRetention(days: number): number {
  return RETENTION_DAYS.find((d) => d >= days) ?? 3653;
}

export const ensureLogGroup = Effect.fn('ensureLogGroup')(
  function* (spec: { name: string; retentionDays: number; tags?: Record<string, string> }) {
    yield* send('logs', new CreateLogGroupCommand({ logGroupName: spec.name, tags: spec.tags })).pipe(
      Effect.andThen(Effect.logInfo('created log group')),
      Effect.catchReason('AwsError', 'AlreadyExists', () => Effect.void),
    );
    yield* send(
      'logs',
      new PutRetentionPolicyCommand({
        logGroupName: spec.name,
        retentionInDays: snapRetention(spec.retentionDays),
      }),
    );
    const aws = yield* Aws;
    const acct = yield* aws.accountId;
    return `arn:aws:logs:${aws.region}:${acct}:log-group:${spec.name}`;
  },
  (effect, spec) => Effect.annotateLogs(effect, { resource: `log-group ${spec.name}` }),
);

export const deleteLogGroup = Effect.fn('deleteLogGroup')(function* (name: string) {
  yield* ignoreNotFound(send('logs', new DeleteLogGroupCommand({ logGroupName: name })));
});

export const listLogGroups = Effect.fn('listLogGroups')(function* (prefix: string) {
  const out: string[] = [];
  let nextToken: string | undefined;
  do {
    const res = yield* send('logs', new DescribeLogGroupsCommand({ logGroupNamePrefix: prefix, nextToken }));
    for (const g of res.logGroups ?? []) if (g.logGroupName) out.push(g.logGroupName);
    nextToken = res.nextToken;
  } while (nextToken);
  return out;
});

/**
 * The one account-level subscription filter: every log group in the region
 * (except `excludeLogGroups`, to avoid the processor feeding itself) streams
 * lines matching `filterPattern` to `destinationArn`. A Firehose stream (or
 * Kinesis stream) destination takes `roleArn`, the role CloudWatch Logs puts
 * records with; a Lambda function takes its resource policy instead.
 */
export const ensureAccountSubscriptionFilter = Effect.fn('ensureAccountSubscriptionFilter')(function* (spec: {
  name: string;
  destinationArn: string;
  roleArn?: string;
  filterPattern: string;
  excludeLogGroups: string[];
}) {
  yield* send(
    'logs',
    new PutAccountPolicyCommand({
      policyName: spec.name,
      policyType: 'SUBSCRIPTION_FILTER_POLICY',
      scope: 'ALL',
      policyDocument: JSON.stringify({
        DestinationArn: spec.destinationArn,
        ...(spec.roleArn ? { RoleArn: spec.roleArn } : {}),
        FilterPattern: spec.filterPattern,
      }),
      selectionCriteria: spec.excludeLogGroups.length
        ? `LogGroupName NOT IN [${spec.excludeLogGroups.map((g) => JSON.stringify(g)).join(', ')}]`
        : undefined,
    }),
  );
  yield* Effect.logInfo('put account subscription filter').pipe(
    Effect.annotateLogs({ resource: `account-policy ${spec.name}` }),
  );
});

const SubscriptionPolicy = Schema.fromJsonString(
  Schema.Struct({ DestinationArn: Schema.optional(Schema.String) }),
);

/** Where the account-level subscription filter `name` sends lines; undefined while there is none. */
export const accountSubscriptionDestination = Effect.fn('accountSubscriptionDestination')(function* (
  name: string,
) {
  const res = yield* send(
    'logs',
    new DescribeAccountPoliciesCommand({ policyType: 'SUBSCRIPTION_FILTER_POLICY', policyName: name }),
  );
  const doc = res.accountPolicies?.find((p) => p.policyName === name)?.policyDocument;
  return doc
    ? (yield* Effect.orDie(Schema.decodeUnknownEffect(SubscriptionPolicy)(doc))).DestinationArn
    : undefined;
});

/**
 * A subscription filter on one log group, for lines the account-level one
 * can't match (it takes a single pattern): every line of `logGroup` matching
 * `filterPattern` (empty: all of them) streams to `destinationArn`, with
 * `roleArn` as for `ensureAccountSubscriptionFilter`.
 */
export const ensureSubscriptionFilter = Effect.fn('ensureSubscriptionFilter')(function* (spec: {
  name: string;
  logGroup: string;
  destinationArn: string;
  roleArn?: string;
  filterPattern: string;
}) {
  yield* send(
    'logs',
    new PutSubscriptionFilterCommand({
      filterName: spec.name,
      logGroupName: spec.logGroup,
      destinationArn: spec.destinationArn,
      ...(spec.roleArn ? { roleArn: spec.roleArn } : {}),
      filterPattern: spec.filterPattern,
    }),
  );
  yield* Effect.logInfo('put subscription filter').pipe(
    Effect.annotateLogs({ resource: `log-group ${spec.logGroup}` }),
  );
});

/** Where `logGroup`'s subscription filter `name` sends lines; undefined while there is none. */
export const subscriptionDestination = Effect.fn('subscriptionDestination')(function* (
  logGroup: string,
  name: string,
) {
  const res = yield* ignoreNotFound(
    send('logs', new DescribeSubscriptionFiltersCommand({ logGroupName: logGroup, filterNamePrefix: name })),
  );
  return res?.subscriptionFilters?.find((f) => f.filterName === name)?.destinationArn;
});
