import { DescribeTableCommand, DescribeTimeToLiveCommand } from '@aws-sdk/client-dynamodb';
import { PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { GetRoleCommand, GetRolePolicyCommand } from '@aws-sdk/client-iam';
import { GetFunctionConfigurationCommand, InvokeCommand } from '@aws-sdk/client-lambda';
import { GetParameterCommand } from '@aws-sdk/client-ssm';
import { names, type PlatformRuntimeConfig } from '@ericminassian/platform-core';
import { beforeAll, describe, expect, it } from 'vitest';
import { type Engine, type EngineLogEntry, engineContext } from '../../src/index.ts';
import { hasEmulator, type SharedEmulator, useEmulator } from './emulator.ts';
import { ownFunctions, workerStage } from './worker-stage.ts';

const stage = 'itest1';

describe.skipIf(!hasEmulator)('deployStage on the AWS Emulator', () => {
  let conn: SharedEmulator['conn'];
  let engine: Engine;
  let platform: PlatformRuntimeConfig;
  let stageKey: string | undefined;
  const logs: EngineLogEntry[] = [];

  beforeAll(() => {
    ({ conn, engine, platform } = useEmulator({ log: (e) => logs.push(e) }));
  });
  const { handlerFunctions, deploy, triggers, waitForLine } = workerStage(stage, () => ({
    engine,
    platform,
  }));

  it('provisions a stage and wires its triggers', async () => {
    const result = await deploy();
    expect(result.host).toBe('itest--itest1.localhost');
    expect(result.url).toBe('http://itest--itest1.localhost:3000');
    expect(result.bindings.table).toBe('itest--itest1');
    const jobs = result.bindings.jobs!;
    expect([jobs.queues, jobs.fns, jobs.attempts, jobs.group]).toEqual([
      ['jobs'],
      {},
      { 'queue:jobs': 2 },
      'itest--itest1',
    ]);
    expect(jobs.dead).toMatch(/itest--itest1--jobs--dead$/);
    expect(jobs.role).toMatch(/:role\/platform\/apps\/itest--itest1$/);
    expect(result.bindings.auth?.mode).toBe('local');
    expect(result.bindings.auth?.jwksUri).toBe(
      `${conn.endpoint}/${platform.userPoolId}/.well-known/jwks.json`,
    );
    expect(result.bindings.storage).toEqual({
      bucket: platform.storageBucket,
      prefix: 'itest/itest1/',
      stores: ['files'],
    });
    expect(result.bindings.worker).toBe('itest--itest1--worker');
    expect(result.bindings.stageKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    stageKey = result.bindings.stageKey;
    expect(result.route).toBeUndefined(); // external web mode: no route flip

    const ctx = engineContext(engine);
    const table = await ctx.clients.dynamodb.send(new DescribeTableCommand({ TableName: 'itest--itest1' }));
    expect((table.Table?.GlobalSecondaryIndexes ?? []).map((g) => g.IndexName!).toSorted()).toEqual([
      'gsi1',
      'gsi2',
      'gsi3',
    ]);
    const ttl = await ctx.clients.dynamodb.send(
      new DescribeTimeToLiveCommand({ TableName: 'itest--itest1' }),
    );
    expect(ttl.TimeToLiveDescription?.AttributeName).toBe('_ttl');

    const role = await ctx.clients.iam.send(new GetRoleCommand({ RoleName: 'itest--itest1' }));
    expect(role.Role?.Path).toBe('/platform/apps/');
  });

  it('runs queue messages invoked the way the SDK sends them', async () => {
    const ctx = engineContext(engine);
    const resources = await engine.listStageResources('itest', stage);
    expect(resources.filter((r) => r.type === 'queue').map((r) => r.name)).toEqual([
      names.deadLetters('itest', stage),
    ]);
    await ctx.clients.lambda.send(
      new InvokeCommand({
        FunctionName: names.workerFunction('itest', stage),
        InvocationType: 'Event',
        Payload: new TextEncoder().encode(
          JSON.stringify({
            __platform: 'job',
            kind: 'queue',
            name: 'jobs',
            id: 'm1',
            attempt: 1,
            sentAt: 1,
            body: { n: 42 },
          }),
        ),
      }),
    );
    expect(await waitForLine('job queue {"n":42}')).toContain('PLATFORM_TEST job');
  });

  it('delivers published events to the worker', async () => {
    const ctx = engineContext(engine);
    await ctx.clients.events.send(
      new PutEventsCommand({
        Entries: [
          {
            EventBusName: names.eventBus('itest', stage),
            Source: 'platform.itest',
            DetailType: 'thing.happened',
            Detail: JSON.stringify({ data: { id: 7 }, trace: 't1' }),
          },
        ],
      }),
    );
    const line = await waitForLine('event thing.happened');
    expect(line).toContain('"id":7');
  });

  it('redeploys idempotently and keeps the last static deployments', async () => {
    const before = await engine.listStageResources('itest', stage);
    const again = await deploy();
    const after = await engine.listStageResources('itest', stage);
    expect(after.map((r) => `${r.type}:${r.name}`).toSorted()).toEqual(
      before.map((r) => `${r.type}:${r.name}`).toSorted(),
    );
    expect(again.bindings.revision).not.toBe('');
    expect(again.bindings.stageKey).toBe(stageKey);
  });

  it('runs handlers with their own memory or timeout in functions of their own', async () => {
    const ctx = engineContext(engine);
    const deployed = await deploy(ownFunctions);
    expect(deployed.workerFunction?.name).toBe(names.workerFunction('itest', stage));

    const functions = (await engine.listStageResources('itest', stage))
      .filter((r) => r.type === 'function')
      .map((r) => r.name)
      .toSorted();
    expect(functions).toEqual(
      [...Object.values(handlerFunctions), names.workerFunction('itest', stage)].toSorted(),
    );
    const config = await ctx.clients.lambda.send(
      new GetFunctionConfigurationCommand({ FunctionName: handlerFunctions.queue }),
    );
    expect([config.MemorySize, config.Timeout]).toEqual([256, 20]);
    expect(config.LoggingConfig?.LogGroup).toBe(names.logGroup('itest', stage, 'worker'));
    const cron = await ctx.clients.lambda.send(
      new GetFunctionConfigurationCommand({ FunctionName: handlerFunctions.cron }),
    );
    // The setting a handler doesn't set is the worker's (default 512 MB).
    expect([cron.MemorySize, cron.Timeout]).toEqual([512, 30]);

    expect(await triggers()).toEqual({
      workerMappings: [],
      queueFunctionMappings: [],
      workerGrants: [],
      eventFunctionGrants: ['events-itest--itest1--thing_happened'],
      ruleTargets: [handlerFunctions.event],
      scheduleTarget: handlerFunctions.cron,
      deadLetters: [true, true, true],
    });
    expect(deployed.bindings.jobs?.fns).toEqual({
      'queue:jobs': handlerFunctions.queue,
      'event:thing.happened': handlerFunctions.event,
      'cron:tick': handlerFunctions.cron,
    });

    const role = await ctx.clients.iam.send(
      new GetRolePolicyCommand({ RoleName: names.role('itest', stage), PolicyName: 'runtime' }),
    );
    expect(decodeURIComponent(role.PolicyDocument!)).toContain(`function:${handlerFunctions.queue}"`);
  });

  it('moves them back to the worker when their settings go, and removes their functions', async () => {
    await deploy();
    const functions = (await engine.listStageResources('itest', stage)).filter((r) => r.type === 'function');
    expect(functions.map((r) => r.name)).toEqual([names.workerFunction('itest', stage)]);
    const worker = names.workerFunction('itest', stage);
    expect(await triggers()).toEqual({
      workerMappings: [],
      queueFunctionMappings: [],
      workerGrants: ['events-itest--itest1--thing_happened'],
      eventFunctionGrants: [],
      ruleTargets: [worker],
      scheduleTarget: worker,
      deadLetters: [true, true, true],
    });
  });

  it('destroys everything for the stage, handlers’ own functions included', async () => {
    await deploy(ownFunctions);
    await engine.destroyStage({ app: 'itest', stage, platform });
    const left = await engine.listStageResources('itest', stage);
    expect(left).toEqual([]);
    await expect(
      engineContext(engine).clients.ssm.send(
        new GetParameterCommand({ Name: names.stageKeyParameter('itest', stage) }),
      ),
    ).rejects.toMatchObject({ name: 'ParameterNotFound' });
  });
});
