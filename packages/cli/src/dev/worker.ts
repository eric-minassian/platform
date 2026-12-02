import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import {
  ListRulesCommand,
  ListTargetsByRuleCommand,
  PutTargetsCommand,
  RemoveTargetsCommand,
} from '@aws-sdk/client-eventbridge';
import {
  CreateQueueCommand,
  DeleteMessageBatchCommand,
  GetQueueAttributesCommand,
  type Message,
  ReceiveMessageCommand,
  SendMessageCommand,
  SetQueueAttributesCommand,
} from '@aws-sdk/client-sqs';
import {
  type HandlerKind,
  handlerFunctionName,
  handlerSettings,
  type JobPayload,
  LOCAL_MAIL_URL_ENV,
  names,
  type ResolvedManifest,
  toJob,
} from '@ericminassian/platform-core';
import { type Aws, send } from '@ericminassian/platform-engine';
import { Cause, Clock, Effect, FiberSet } from 'effect';
import { SDK_WORKER } from '../build.ts';
import { resolveFromApp } from '../project.ts';
import { freePort, waitForPort } from '../util/net.ts';
import { CliError } from '../util/output.ts';
import { tsxArgs } from './entries.ts';
import { type LocalStage, localEnv } from './local-stage.ts';
import { killTree } from './proc.ts';

/**
 * Local worker: the app's worker in a real Node process (see worker-host.ts
 * for why), fed by a dispatcher that does what Lambda and Scheduler would for
 * a deployed stage (`startWorkerDispatch`). One process runs every handler,
 * each invoked as the function it runs in when deployed (its name, timeout
 * and memory).
 */
export interface InvokeResult {
  ok: boolean;
  result?: unknown;
  error?: { name: string; message: string; stack?: string };
}

/** A queue, event or cron handler; anything else is invoked as the worker's own function. */
export interface HandlerRef {
  kind: HandlerKind;
  name: string;
}

export interface LocalWorker {
  port: number;
  child: ChildProcess;
  invoke(event: unknown, handler?: HandlerRef): Promise<InvokeResult>;
}

/** Headers that tell worker-host.ts which function an invocation stands for. */
const INVOKE_HEADERS = {
  function: 'x-platform-function',
  timeoutMs: 'x-platform-timeout-ms',
  memoryMb: 'x-platform-memory-mb',
} as const;

/**
 * The worker process for as long as the current scope: `tsx watch` on the
 * app's worker behind worker-host.ts. Closing the scope kills it and its
 * process group, whether or not it ever came up.
 */
export const acquireLocalWorker = Effect.fn('acquireLocalWorker')(function* (
  stage: LocalStage,
  manifest: ResolvedManifest,
  root: string,
  opts: {
    watch?: boolean;
    /** `PLATFORM_LOCAL_MAIL_URL`: the local inbox the SDK posts mail to. */
    mailUrl?: string;
    /** `PLATFORM_LOCAL_WORKER_URL`: the dispatcher, where the worker's retries and sends go. */
    jobsUrl?: string;
    /** More environment for the worker process. */
    env?: Record<string, string>;
  } = {},
) {
  const worker = manifest.worker;
  if (!worker) return yield* Effect.die(new Error('manifest has no worker'));
  const port = yield* Effect.promise(() => freePort());
  const env = localEnv(stage, manifest, {
    PLATFORM_WORKER_ENTRY: resolve(root, worker.entry),
    PLATFORM_SDK_WORKER: resolveFromApp(root, SDK_WORKER),
    PLATFORM_WORKER_PORT: String(port),
    PLATFORM_WORKER_TIMEOUT_MS: String(worker.timeoutSeconds * 1000),
    PLATFORM_WORKER_MEMORY_MB: String(worker.memoryMb),
    PLATFORM_WORKER_FUNCTION:
      stage.result.workerFunction?.name ?? names.workerFunction(manifest.name, stage.stage),
    PLATFORM_LOG_PRETTY: '1',
    ...(opts.mailUrl ? { [LOCAL_MAIL_URL_ENV]: opts.mailUrl } : {}),
    ...(opts.jobsUrl ? { PLATFORM_LOCAL_WORKER_URL: opts.jobsUrl } : {}),
    ...opts.env,
  });
  const child = yield* Effect.acquireRelease(
    Effect.sync(() =>
      spawn(process.execPath, tsxArgs('worker-host', opts.watch !== false), {
        cwd: root,
        env,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    ),
    (spawned) => Effect.sync(() => killTree(spawned)),
  );
  yield* Effect.tryPromise({
    try: () => waitForPort(port, '127.0.0.1', 60_000),
    catch: (cause) =>
      new CliError(`the worker did not start: ${cause instanceof Error ? cause.message : String(cause)}`),
  });
  const local: LocalWorker = {
    port,
    child,
    async invoke(event, handler) {
      // tsx watch restarts the host on edits; wait for it to come back.
      await waitForPort(port, '127.0.0.1', 30_000);
      const res = await fetch(`http://127.0.0.1:${port}/`, {
        method: 'POST',
        body: JSON.stringify(event),
        headers: handler ? invokeHeaders(stage, manifest, handler) : {},
      });
      return (await res.json()) as InvokeResult;
    },
  };
  return local;
});

function invokeHeaders(stage: LocalStage, manifest: ResolvedManifest, handler: HandlerRef) {
  const settings = handlerSettings(manifest, handler.kind, handler.name);
  return {
    [INVOKE_HEADERS.function]: handlerFunctionName(
      manifest.name,
      stage.stage,
      manifest,
      handler.kind,
      handler.name,
    ),
    [INVOKE_HEADERS.timeoutMs]: String(settings.timeoutSeconds * 1000),
    [INVOKE_HEADERS.memoryMb]: String(settings.memoryMb),
  };
}

export type DispatchLog = (
  kind: 'queue' | 'event' | 'cron' | 'invoke',
  name: string,
  outcome: 'ok' | 'error',
  detail?: string,
) => void;

export interface Dispatcher {
  /**
   * Where the SDK hands jobs and invokes (`PLATFORM_LOCAL_WORKER_URL`): the
   * server and the worker itself (retries) post here.
   */
  url: string;
  runCron(name: string): Promise<InvokeResult>;
  /** Jobs waiting for their time: retries and delayed sends. */
  pending(): number;
}

/** What the SDK sets on a job due later (`LOCAL_DELIVER_AT_HEADER` in its runtime/jobs.ts). */
const DELIVER_AT_HEADER = 'x-platform-deliver-at';

/**
 * Does what Lambda and Scheduler do for a deployed stage: runs each job the
 * SDK hands over (now, or once its time comes), runs EventBridge events
 * through a tap queue, and fires crons on demand. Waiting jobs live here, not
 * in the worker process, so they survive its restarts on edits (not `plat
 * dev`'s own). A job whose run crashed goes to the dead-letter queue the way
 * Lambda's on-failure destination would put it there.
 */
export const acquireWorkerDispatch = Effect.fn('acquireWorkerDispatch')(
  function* (
    stage: LocalStage,
    manifest: ResolvedManifest,
    worker: Pick<LocalWorker, 'invoke'>,
    log: DispatchLog = () => {},
    opts: { port?: number } = {},
  ) {
    const functionName = stage.result.workerFunction?.name;
    // Every job the dispatcher runs or waits on is a fiber here: they stop with its scope.
    const jobs = yield* FiberSet.make();
    const runFork = yield* FiberSet.runtime(jobs)<Aws>();
    let waiting = 0;

    const crashed = (job: JobPayload, error: InvokeResult['error']) => {
      const dead = stage.bindings.jobs?.dead;
      if (!dead) return Effect.void;
      return send(
        'sqs',
        new SendMessageCommand({
          QueueUrl: dead,
          MessageBody: JSON.stringify({
            version: '1.0',
            timestamp: new Date().toISOString(),
            requestContext: { condition: 'RetriesExhausted', approximateInvokeCount: 1 },
            requestPayload: job,
            responsePayload: { errorType: error?.name ?? 'Error', errorMessage: error?.message ?? 'crashed' },
          }),
        }),
      );
    };

    const run = (job: JobPayload) =>
      Effect.gen(function* () {
        if (!manifest.worker) return;
        const r = yield* Effect.promise(() => worker.invoke(job, { kind: job.kind, name: job.name }));
        log(job.kind, job.name, r.ok ? 'ok' : 'error', r.error?.message);
        if (!r.ok) yield* crashed(job, r.error);
      }).pipe(
        Effect.catchCause((cause) => Effect.sync(() => log(job.kind, job.name, 'error', failure(cause)))),
      );

    /** Runs `job` at `at` (epoch ms), now if that has passed. */
    const runAt = (job: JobPayload, at: number) =>
      Effect.gen(function* () {
        waiting++;
        const wait = Math.max(0, at - (yield* Clock.currentTimeMillis));
        yield* Effect.sleep(wait).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              waiting--;
            }),
          ),
        );
        yield* run(job);
      });

    const intake = createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        let payload: unknown;
        try {
          payload = JSON.parse(body || '{}');
        } catch {
          res.writeHead(400).end();
          return;
        }
        const job = toJob(payload, randomUUID(), Date.now());
        if (job) {
          // Like an async invoke: accepted now, run on its own.
          res.writeHead(202).end();
          runFork(runAt(job, Number(req.headers[DELIVER_AT_HEADER] ?? 0)));
          return;
        }
        // A direct invoke (`invokeJob`, the control plane's `call`): answered with the worker's reply.
        runFork(
          Effect.promise(async () => {
            const r = await worker.invoke(payload);
            log(
              'invoke',
              (payload as { name?: string }).name ?? '?',
              r.ok ? 'ok' : 'error',
              r.error?.message,
            );
            res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(r));
          }),
        );
      });
    });
    const port = opts.port ?? (yield* Effect.promise(() => freePort()));
    yield* Effect.acquireRelease(
      Effect.callback<void>((resume) => {
        intake.listen(port, '127.0.0.1', () => resume(Effect.void));
      }),
      () => Effect.sync(() => intake.close()),
    );

    if (functionName && stage.bindings.bus) {
      const tapUrl = yield* tapEventRules(stage);
      if (tapUrl) {
        yield* pollQueue(tapUrl, 1, (messages) =>
          Effect.forEach(
            messages,
            (m) => {
              const job = toJob(JSON.parse(m.Body ?? '{}'), m.MessageId ?? randomUUID(), Date.now());
              return job ? run(job) : Effect.void;
            },
            { discard: true },
          ).pipe(Effect.as(messages)),
        ).pipe(Effect.forkScoped);
      }
    }

    const dispatcher: Dispatcher = {
      url: `http://127.0.0.1:${port}/`,
      async runCron(name) {
        const r = await worker.invoke({ __platform: 'cron', name }, { kind: 'cron', name });
        log('cron', name, r.ok ? 'ok' : 'error', r.error?.message);
        return r;
      },
      pending: () => waiting,
    };
    return dispatcher;
  },
  (effect, stage) => Effect.provide(effect, stage.services),
);

const failure = (cause: Cause.Cause<unknown>) => {
  const e = Cause.squash(cause);
  return e instanceof Error ? e.message : String(e);
};

/**
 * Re-point the stage's EventBridge rules from the (sandboxed) emulator Lambda
 * to a tap queue the dispatcher polls. Returns the tap queue URL.
 */
const tapEventRules = Effect.fnUntraced(function* (stage: LocalStage) {
  const bus = stage.bindings.bus!.name;
  const rules =
    (yield* send('events', new ListRulesCommand({ EventBusName: bus })).pipe(
      Effect.orElseSucceed(() => undefined),
    ))?.Rules ?? [];
  if (rules.length === 0) return null;
  const tapName = names.devEventTap(stage.bindings.app, stage.stage);
  const tapUrl = (yield* send('sqs', new CreateQueueCommand({ QueueName: tapName }))).QueueUrl!;
  const tapArn = (yield* send(
    'sqs',
    new GetQueueAttributesCommand({ QueueUrl: tapUrl, AttributeNames: ['QueueArn'] }),
  )).Attributes!.QueueArn!;
  yield* send(
    'sqs',
    new SetQueueAttributesCommand({
      QueueUrl: tapUrl,
      Attributes: {
        Policy: JSON.stringify({
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Principal: { Service: 'events.amazonaws.com' },
              Action: 'sqs:SendMessage',
              Resource: tapArn,
            },
          ],
        }),
      },
    }),
  );
  for (const rule of rules) {
    if (!rule.Name) continue;
    const targets =
      (yield* send('events', new ListTargetsByRuleCommand({ Rule: rule.Name, EventBusName: bus }))).Targets ??
      [];
    // Every function under the stage's base is the worker's or a handler's own.
    const base = names.base(stage.bindings.app, stage.stage);
    const lambdaTargets = targets.filter((t) => t.Arn?.includes(`:function:${base}--`));
    if (lambdaTargets.length === 0) continue;
    yield* send(
      'events',
      new RemoveTargetsCommand({ Rule: rule.Name, EventBusName: bus, Ids: lambdaTargets.map((t) => t.Id!) }),
    );
    yield* send(
      'events',
      new PutTargetsCommand({
        Rule: rule.Name,
        EventBusName: bus,
        Targets: [{ Id: 'plat-dev-tap', Arn: tapArn }],
      }),
    );
  }
  return tapUrl;
});

/**
 * Long-polls a queue until interrupted; `handle` answers the messages to
 * delete. A failed receive or handler is a warning, and polling goes on (a
 * second later after a failed receive); messages not deleted come back after
 * their visibility timeout.
 */
const pollQueue = <E, R>(
  url: string,
  batchSize: number,
  handle: (messages: Message[]) => Effect.Effect<Message[], E, R>,
  waitSeconds = 5,
): Effect.Effect<never, never, R | Aws> => {
  const receive = send(
    'sqs',
    new ReceiveMessageCommand({
      QueueUrl: url,
      MaxNumberOfMessages: batchSize,
      WaitTimeSeconds: waitSeconds,
      MessageSystemAttributeNames: ['All'],
      MessageAttributeNames: ['All'],
    }),
  ).pipe(
    Effect.map((r) => r.Messages ?? []),
    Effect.catch((e) =>
      Effect.logWarning(`could not receive from ${url}: ${e.message}`).pipe(
        Effect.andThen(Effect.sleep('1 second')),
        Effect.as([]),
      ),
    ),
  );
  return receive.pipe(
    Effect.flatMap((messages) =>
      messages.length === 0
        ? Effect.void
        : handle(messages).pipe(
            Effect.flatMap((done) =>
              done.length
                ? send(
                    'sqs',
                    new DeleteMessageBatchCommand({
                      QueueUrl: url,
                      Entries: done.map((m, i) => ({ Id: String(i), ReceiptHandle: m.ReceiptHandle! })),
                    }),
                  )
                : Effect.void,
            ),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning(
                    `messages from ${url} not handled; they come back after their visibility timeout`,
                    cause,
                  ),
            ),
          ),
    ),
    Effect.forever,
  );
};
