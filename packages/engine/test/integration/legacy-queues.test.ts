import {
  CreateQueueCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
} from '@aws-sdk/client-sqs';
import { names, type PlatformRuntimeConfig, readDeadLetter } from '@ericminassian/platform-core';
import { beforeAll, describe, expect, it } from 'vitest';
import { type Engine, engineContext } from '../../src/index.ts';
import { hasEmulator, useEmulator } from './emulator.ts';
import { workerStage } from './worker-stage.ts';

// A stage of its own, beside stage.test.ts's, so the two run at once.
const stage = 'itest4';

describe.skipIf(!hasEmulator)('a stage with queues from before 0.4.0 on the AWS Emulator', () => {
  let engine: Engine;
  let platform: PlatformRuntimeConfig;
  const { deploy, triggers, waitForLine } = workerStage(stage, () => ({ engine, platform }));

  beforeAll(async () => {
    ({ engine, platform } = useEmulator());
    await deploy();
  });

  it('drains a queue from before 0.4.0 and moves its dead letters into the stage’s', async () => {
    const ctx = engineContext(engine);
    const legacy = (
      await ctx.clients.sqs.send(
        new CreateQueueCommand({ QueueName: names.legacyQueue('itest', stage, 'jobs') }),
      )
    ).QueueUrl!;
    const legacyDlq = (
      await ctx.clients.sqs.send(
        new CreateQueueCommand({ QueueName: names.legacyDeadLetterQueue('itest', stage, 'jobs') }),
      )
    ).QueueUrl!;
    await ctx.clients.sqs.send(new SendMessageCommand({ QueueUrl: legacy, MessageBody: '{"n":44}' }));
    await ctx.clients.sqs.send(new SendMessageCommand({ QueueUrl: legacyDlq, MessageBody: '{"n":45}' }));

    const deployed = await deploy();
    // The queue still held a message, so its mapping drains it into the worker.
    expect(await triggers()).toMatchObject({ workerMappings: [names.legacyQueue('itest', stage, 'jobs')] });
    expect(await waitForLine('queue {"n":44}')).toContain('PLATFORM_TEST queue');
    const moved = await ctx.clients.sqs.send(
      new ReceiveMessageCommand({ QueueUrl: deployed.bindings.jobs!.dead, WaitTimeSeconds: 2 }),
    );
    expect(readDeadLetter(moved.Messages![0]!.Body!)).toMatchObject({
      kind: 'queue',
      name: 'jobs',
      redrive: { body: { n: 45 } },
    });
    const gone = await ctx.clients.sqs
      .send(new GetQueueUrlCommand({ QueueName: names.legacyDeadLetterQueue('itest', stage, 'jobs') }))
      .then(
        () => undefined,
        (e: unknown) => (e as Error).name,
      );
    expect(gone).toMatch(/NonExistentQueue|QueueDoesNotExist/);

    // Once drained, the next deploy deletes it and its mapping.
    for (const deadline = Date.now() + 30_000; Date.now() < deadline;) {
      const left = await ctx.clients.sqs.send(
        new GetQueueAttributesCommand({
          QueueUrl: legacy,
          AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
        }),
      );
      if (
        Number(left.Attributes?.ApproximateNumberOfMessages) +
          Number(left.Attributes?.ApproximateNumberOfMessagesNotVisible) ===
        0
      )
        break;
      await new Promise((r) => setTimeout(r, 200));
    }
    await deploy();
    expect(await triggers()).toMatchObject({ workerMappings: [] });
    const queues = (await engine.listStageResources('itest', stage)).filter((r) => r.type === 'queue');
    expect(queues.map((r) => r.name)).toEqual([names.deadLetters('itest', stage)]);
  });
});
