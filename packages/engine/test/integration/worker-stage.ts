import {
  DescribeLogGroupsCommand,
  DescribeLogStreamsCommand,
  GetLogEventsCommand,
} from '@aws-sdk/client-cloudwatch-logs';
import { ListTargetsByRuleCommand } from '@aws-sdk/client-eventbridge';
import { GetFunctionEventInvokeConfigCommand } from '@aws-sdk/client-lambda';
import { GetScheduleCommand } from '@aws-sdk/client-scheduler';
import {
  names,
  newDeploymentId,
  type PlatformRuntimeConfig,
  type ResolvedManifest,
} from '@ericminassian/platform-core';
import { parseManifestSync } from '@ericminassian/platform-core/parse-manifest';
import { strToU8, zipSync } from 'fflate';
import { listEventSourceMappings, listPermissionIds } from '../../src/drivers/lambda.ts';
import type { Engine } from '../../src/index.ts';
import { awsOf } from './emulator.ts';

/** A worker that logs what it is handed, for the tests to find. */
const WORKER = `
export const handler = async (event) => {
  if (Array.isArray(event.Records)) {
    for (const r of event.Records) console.log('PLATFORM_TEST queue ' + r.body);
    return { batchItemFailures: [] };
  }
  if (event.__platform === 'job') {
    console.log('PLATFORM_TEST job ' + event.kind + ' ' + JSON.stringify(event.body));
    return;
  }
  if (event['detail-type']) {
    console.log('PLATFORM_TEST event ' + event['detail-type'] + ' ' + JSON.stringify(event.detail));
    return;
  }
  console.log('PLATFORM_TEST direct ' + JSON.stringify(event));
  return { ok: true };
};
`;

/** An app with a worker: a queue, an event, a cron, and what they use. */
export const manifest = parseManifestSync({
  name: 'itest',
  db: true,
  auth: true,
  queues: { jobs: { maxAttempts: 2 } },
  events: ['thing.happened'],
  crons: { tick: '*/5 * * * *' },
  storage: ['files'],
  secrets: ['API_KEY'],
  env: { GREETING: 'hi' },
});
/** The same app, with a queue, an event and a cron that each set their own memory or timeout. */
export const ownFunctions = parseManifestSync({
  name: 'itest',
  db: true,
  auth: true,
  queues: { jobs: { memoryMb: 256, timeoutSeconds: 20 } },
  events: { 'thing.happened': { memoryMb: 256 } },
  crons: { tick: { schedule: '*/5 * * * *', timeoutSeconds: 30 } },
  storage: ['files'],
  secrets: ['API_KEY'],
  env: { GREETING: 'hi' },
});

/**
 * Stage `stage` of the `itest` app, deployed with its worker, and what a test asks of it. Its
 * engine and platform are the file's (`use`), read when each is called.
 */
export function workerStage(stage: string, use: () => { engine: Engine; platform: PlatformRuntimeConfig }) {
  const handlerFunctions = {
    queue: names.handlerFunction('itest', stage, 'queue', 'jobs'),
    event: names.handlerFunction('itest', stage, 'event', 'thing.happened'),
    cron: names.handlerFunction('itest', stage, 'cron', 'tick'),
  };

  async function workerLines(): Promise<string[]> {
    const ctx = awsOf(use().engine);
    const out: string[] = [];
    // Lambda's default groups too, in case the emulator writes there.
    const defaults = await ctx.clients.logs.send(
      new DescribeLogGroupsCommand({ logGroupNamePrefix: `/aws/lambda/${names.base('itest', stage)}--` }),
    );
    for (const group of [
      names.logGroup('itest', stage, 'worker'),
      ...(defaults.logGroups ?? []).map((g) => g.logGroupName!),
    ]) {
      const streams = await ctx.clients.logs
        .send(new DescribeLogStreamsCommand({ logGroupName: group }))
        .catch(() => ({ logStreams: [] }));
      for (const s of streams.logStreams ?? []) {
        const ev = await ctx.clients.logs.send(
          new GetLogEventsCommand({
            logGroupName: group,
            logStreamName: s.logStreamName,
            startFromHead: true,
          }),
        );
        for (const e of ev.events ?? []) {
          const line = loggedMessage(e.message ?? '');
          if (line.includes('PLATFORM_TEST')) out.push(line);
        }
      }
    }
    return out;
  }

  /**
   * What the worker logged. The engine sets Lambda's JSON log format, which wraps console
   * output in an envelope's `message` (the emulator applies it too since 1.0.610).
   */
  function loggedMessage(event: string): string {
    let parsed: unknown;
    try {
      parsed = JSON.parse(event);
    } catch {
      return event;
    }
    const message = (parsed as { message?: unknown } | null)?.message;
    return typeof message === 'string' ? message : event;
  }

  async function waitForLine(match: string, timeoutMs = 60_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const line = (await workerLines()).find((l) => l.includes(match));
      if (line) return line;
      if (Date.now() > deadline) throw new Error(`no worker log line matching "${match}"`);
      // The emulator writes a line within moments of the invocation: poll often, not every second.
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  async function deploy(m: ResolvedManifest = manifest) {
    const { engine, platform } = use();
    const deploymentId = newDeploymentId();
    const zip = zipSync({ 'index.mjs': strToU8(WORKER) });
    const worker = await engine.putArtifact(
      platform,
      names.artifactKey('itest', stage, deploymentId, 'worker.zip'),
      zip,
    );
    const staticZip = zipSync({
      'index.html': strToU8('<h1>hi</h1>'),
      'assets/app-AbC12345.js': strToU8('1'),
    });
    const stat = await engine.putArtifact(
      platform,
      names.artifactKey('itest', stage, deploymentId, 'static.zip'),
      staticZip,
    );
    return engine.deployStage({
      manifest: m,
      stage,
      deploymentId,
      platform,
      artifacts: { worker, static: stat },
      webMode: 'external',
    });
  }

  /** Where each trigger points now. */
  async function triggers() {
    const ctx = awsOf(use().engine);
    // Mappings being deleted aren't listed.
    const mappings = async (fn: string) =>
      (await ctx.run(listEventSourceMappings(fn))).map((m) => m.sourceArn.split(':').pop());
    const grants = async (fn: string) =>
      (await ctx.run(listPermissionIds(fn))).filter((sid) => sid.startsWith('events-'));
    const rule = await ctx.clients.events.send(
      new ListTargetsByRuleCommand({
        Rule: names.eventRule('itest', stage, 'thing.happened'),
        EventBusName: names.eventBus('itest', stage),
      }),
    );
    const schedule = await ctx.clients.scheduler.send(
      new GetScheduleCommand({ GroupName: names.scheduleGroup('itest', stage), Name: 'tick' }),
    );
    const worker = names.workerFunction('itest', stage);
    const failures = await ctx.clients.lambda.send(
      new GetFunctionEventInvokeConfigCommand({ FunctionName: worker }),
    );
    const dead = names.deadLetters('itest', stage);
    return {
      workerMappings: await mappings(worker),
      queueFunctionMappings: await mappings(handlerFunctions.queue),
      workerGrants: await grants(worker),
      eventFunctionGrants: await grants(handlerFunctions.event),
      ruleTargets: rule.Targets?.map((t) => t.Arn!.split(':').pop()),
      scheduleTarget: schedule.Target?.Arn?.split(':').pop(),
      // Everything that gives up on a job sends it to the stage's dead-letter queue.
      deadLetters: [
        failures.DestinationConfig?.OnFailure?.Destination,
        rule.Targets?.[0]?.DeadLetterConfig?.Arn,
        schedule.Target?.DeadLetterConfig?.Arn,
      ].map((arn) => arn?.split(':').pop() === dead),
    };
  }

  return { handlerFunctions, deploy, triggers, waitForLine };
}
