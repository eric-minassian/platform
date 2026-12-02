import {
  CreateScheduleCommand,
  CreateScheduleGroupCommand,
  DeleteScheduleCommand,
  DeleteScheduleGroupCommand,
  GetScheduleCommand,
  GetScheduleGroupCommand,
  ListSchedulesCommand,
  UpdateScheduleCommand,
} from '@aws-sdk/client-scheduler';
import { Effect } from 'effect';
import { send } from '../aws.ts';
import { ignoreNotFound, isReason } from '../errors.ts';
import { backoff, tagList, waitFor } from '../util.ts';

export const ensureScheduleGroup = Effect.fn('ensureScheduleGroup')(
  function* (spec: { name: string; tags?: Record<string, string> }) {
    const get = ignoreNotFound(send('scheduler', new GetScheduleGroupCommand({ Name: spec.name })));
    let existing = yield* get;
    if (existing?.State === 'DELETING') {
      // Groups are deleted asynchronously; one deleted by the previous deploy may still be going.
      yield* waitFor(
        `schedule group ${spec.name} to finish deleting`,
        Effect.map(get, (group) => !group),
      );
      existing = undefined;
    }
    if (existing?.Arn) return existing.Arn;
    const res = yield* send(
      'scheduler',
      new CreateScheduleGroupCommand({ Name: spec.name, Tags: spec.tags ? tagList(spec.tags) : undefined }),
    );
    yield* Effect.logInfo('created schedule group');
    return res.ScheduleGroupArn!;
  },
  (effect, spec) => Effect.annotateLogs(effect, { resource: `schedule-group ${spec.name}` }),
);

export interface ScheduleSpec {
  group: string;
  name: string;
  /** EventBridge Scheduler expression (`cron(...)` / `rate(...)`). */
  expression: string;
  timezone?: string;
  target: { arn: string; roleArn: string; input: string };
  /** Where a firing Scheduler couldn't deliver goes (the stage's dead-letter queue). */
  deadLetterArn?: string;
}

export const ensureSchedule = Effect.fn('ensureSchedule')(
  function* (spec: ScheduleSpec) {
    const definition = {
      Name: spec.name,
      GroupName: spec.group,
      ScheduleExpression: spec.expression,
      ScheduleExpressionTimezone: spec.timezone,
      FlexibleTimeWindow: { Mode: 'OFF' as const },
      State: 'ENABLED' as const,
      Target: {
        Arn: spec.target.arn,
        RoleArn: spec.target.roleArn,
        Input: spec.target.input,
        RetryPolicy: { MaximumRetryAttempts: 2, MaximumEventAgeInSeconds: 3600 },
        ...(spec.deadLetterArn ? { DeadLetterConfig: { Arn: spec.deadLetterArn } } : {}),
      },
    };
    const existing = yield* ignoreNotFound(
      send('scheduler', new GetScheduleCommand({ Name: spec.name, GroupName: spec.group })),
    );
    // A freshly created role may not be assumable by Scheduler yet.
    yield* (
      existing
        ? send('scheduler', new UpdateScheduleCommand(definition))
        : send('scheduler', new CreateScheduleCommand(definition))
    ).pipe(
      Effect.retry({
        while: isReason('RolePropagation'),
        schedule: backoff({ attempts: 12, delay: '1 second' }),
      }),
    );
    if (!existing) yield* Effect.logInfo('created schedule');
  },
  (effect, spec) => Effect.annotateLogs(effect, { resource: `schedule ${spec.group}/${spec.name}` }),
);

export const listSchedules = Effect.fn('listSchedules')(function* (group: string) {
  const out: string[] = [];
  let NextToken: string | undefined;
  do {
    const res = yield* ignoreNotFound(
      send('scheduler', new ListSchedulesCommand({ GroupName: group, NextToken })),
    );
    if (!res) return out;
    for (const s of res.Schedules ?? []) if (s.Name) out.push(s.Name);
    NextToken = res.NextToken;
  } while (NextToken);
  return out;
});

export const deleteSchedule = Effect.fn('deleteSchedule')(function* (group: string, name: string) {
  const res = yield* ignoreNotFound(
    send('scheduler', new DeleteScheduleCommand({ Name: name, GroupName: group })),
  );
  if (res)
    yield* Effect.logInfo('deleted schedule').pipe(
      Effect.annotateLogs({ resource: `schedule ${group}/${name}` }),
    );
});

/** Delete the group and every schedule in it. */
export const deleteScheduleGroup = Effect.fn('deleteScheduleGroup')(function* (group: string) {
  for (const s of yield* listSchedules(group)) yield* deleteSchedule(group, s);
  const exists = yield* ignoreNotFound(send('scheduler', new GetScheduleGroupCommand({ Name: group })));
  if (!exists || exists.State === 'DELETING') return;
  yield* ignoreNotFound(send('scheduler', new DeleteScheduleGroupCommand({ Name: group })));
});
