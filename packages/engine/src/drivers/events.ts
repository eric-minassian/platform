import {
  CreateEventBusCommand,
  DeleteEventBusCommand,
  DeleteRuleCommand,
  DescribeEventBusCommand,
  ListRulesCommand,
  ListTargetsByRuleCommand,
  PutRuleCommand,
  PutTargetsCommand,
  RemoveTargetsCommand,
} from '@aws-sdk/client-eventbridge';
import { Effect } from 'effect';
import { type Aws, send } from '../aws.ts';
import { type AwsError, ignoreNotFound } from '../errors.ts';
import { tagList } from '../util.ts';

export const ensureEventBus = Effect.fn('ensureEventBus')(
  function* (spec: { name: string; tags?: Record<string, string> }) {
    const existing = yield* ignoreNotFound(send('events', new DescribeEventBusCommand({ Name: spec.name })));
    if (existing?.Arn) return existing.Arn;
    const res = yield* send(
      'events',
      new CreateEventBusCommand({ Name: spec.name, Tags: spec.tags ? tagList(spec.tags) : undefined }),
    );
    yield* Effect.logInfo('created event bus');
    return res.EventBusArn!;
  },
  (effect, spec) => Effect.annotateLogs(effect, { resource: `bus ${spec.name}` }),
);

export interface RuleSpec {
  bus: string;
  name: string;
  pattern: unknown;
  targets: Array<{
    id: string;
    arn: string;
    input?: string;
    roleArn?: string;
    /**
     * Where an event EventBridge couldn't deliver goes, after it retried for up to a day (the
     * queue's policy must let this rule send to it).
     */
    deadLetterArn?: string;
  }>;
  tags?: Record<string, string>;
  /**
   * Runs once the rule exists, before it targets anything new: where the
   * targets grant the rule access, so no event is refused in between.
   */
  beforeTargets?: (ruleArn: string) => Effect.Effect<void, AwsError, Aws>;
}

export const ensureRule = Effect.fn('ensureRule')(function* (spec: RuleSpec) {
  const rule = yield* send(
    'events',
    new PutRuleCommand({
      Name: spec.name,
      EventBusName: spec.bus,
      EventPattern: JSON.stringify(spec.pattern),
      State: 'ENABLED',
      Tags: spec.tags ? tagList(spec.tags) : undefined,
    }),
  );
  if (spec.beforeTargets) yield* spec.beforeTargets(rule.RuleArn!);
  yield* send(
    'events',
    new PutTargetsCommand({
      Rule: spec.name,
      EventBusName: spec.bus,
      Targets: spec.targets.map((t) => ({
        Id: t.id,
        Arn: t.arn,
        Input: t.input,
        RoleArn: t.roleArn,
        ...(t.deadLetterArn
          ? {
              DeadLetterConfig: { Arn: t.deadLetterArn },
              RetryPolicy: { MaximumRetryAttempts: 185, MaximumEventAgeInSeconds: 86_400 },
            }
          : {}),
      })),
    }),
  );
  const existing = yield* send(
    'events',
    new ListTargetsByRuleCommand({ Rule: spec.name, EventBusName: spec.bus }),
  );
  const wanted = new Set(spec.targets.map((t) => t.id));
  const stale = (existing.Targets ?? []).map((t) => t.Id!).filter((id) => !wanted.has(id));
  if (stale.length)
    yield* send('events', new RemoveTargetsCommand({ Rule: spec.name, EventBusName: spec.bus, Ids: stale }));
  return rule.RuleArn!;
});

export const listRules = Effect.fn('listRules')(function* (bus: string, prefix?: string) {
  const out: string[] = [];
  let NextToken: string | undefined;
  do {
    const res = yield* ignoreNotFound(
      send('events', new ListRulesCommand({ EventBusName: bus, NamePrefix: prefix, NextToken })),
    );
    if (!res) return out;
    for (const r of res.Rules ?? []) if (r.Name) out.push(r.Name);
    NextToken = res.NextToken;
  } while (NextToken);
  return out;
});

export const deleteRule = Effect.fn('deleteRule')(
  function* (bus: string, name: string) {
    const targets = yield* ignoreNotFound(
      send('events', new ListTargetsByRuleCommand({ Rule: name, EventBusName: bus })),
    );
    const ids = (targets?.Targets ?? []).map((t) => t.Id!);
    if (ids.length)
      yield* send(
        'events',
        new RemoveTargetsCommand({ Rule: name, EventBusName: bus, Ids: ids, Force: true }),
      );
    yield* ignoreNotFound(
      send('events', new DeleteRuleCommand({ Name: name, EventBusName: bus, Force: true })),
    );
    yield* Effect.logInfo('deleted rule');
  },
  (effect, _bus, name) => Effect.annotateLogs(effect, { resource: `rule ${name}` }),
);

export const deleteEventBus = Effect.fn('deleteEventBus')(
  function* (name: string) {
    for (const rule of yield* listRules(name)) yield* deleteRule(name, rule);
    yield* ignoreNotFound(send('events', new DeleteEventBusCommand({ Name: name })));
    yield* Effect.logInfo('deleted event bus');
  },
  (effect, name) => Effect.annotateLogs(effect, { resource: `bus ${name}` }),
);
