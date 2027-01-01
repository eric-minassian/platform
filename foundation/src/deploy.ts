/**
 * Deploy the platform itself, in four phases (src/phases.ts). Safe to re-run.
 *
 *  1. foundation     the platform-foundation stack (CDK), plus the session
 *                    key and the analytics ingest's secret (generated secrets
 *                    CloudFormation can't hold), and the router's entry for
 *                    the ingest
 *  2. control-plane  services/control-plane as the `platform` app, through
 *                    the engine like any other app; then realtime's public
 *                    subscribe key and route-store entry, the route-store
 *                    entries of `hosts`, every app client's sign-in page
 *                    style, and the edge floor alarm's permission to invoke
 *                    the worker
 *  3. vault          services/vault as the `vault` app, through the engine
 *                    like any other app, with a stage role of its own; the
 *                    API refuses to deploy it, so its code comes from here alone
 *  4. telemetry      the account-level log subscription and the router access
 *                    log's, into the telemetry stream (foundation stack), and
 *                    the worker's permission for the rules that hand it each
 *                    buffer and SES's events; the worker exists only from
 *                    phase 2
 *
 *   node src/deploy.ts                       # everything (admin credentials)
 *   node src/deploy.ts --only control-plane  # a subset of phases
 *
 * See docs/SETUP.md for the one-time manual steps around it.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { NodeRuntime } from '@effect/platform-node';
import {
  ANALYTICS_KVS_KEY,
  type AnalyticsKvsEntry,
  names,
  type PlatformRuntimeConfig,
  PlatformRuntimeConfigSchema,
  PROD_STAGE,
  platformNames,
  TELEMETRY_FILTER_PATTERN,
  UNSUBSCRIBED_LOG_GROUPS,
} from '@ericminassian/platform-core';
import {
  accountSubscriptionDestination,
  type EngineLogEntry,
  engineLogger,
  ensureAccountSubscriptionFilter,
  ensureParameterOnce,
  ensurePermission,
  ensureSubscriptionFilter,
  getKey,
  getParameter,
  putKey,
  removePermission,
  StageEngine,
  subscriptionDestination,
  syncPlatformEntry,
} from '@ericminassian/platform-engine';
import { Cause, Effect, Layer, Logger, References, Schema } from 'effect';
import config from '../../platform.config.ts';
import { CONTROL_PLANE, deployPlatformApp, VAULT } from './control-plane.ts';
import { parsePhases } from './phases.ts';
import {
  ANALYTICS_URL_OUTPUT,
  CONTROL_PLANE_APP,
  EMAIL_EVENTS_OUTPUT,
  FOUNDATION_STACK,
  TELEMETRY_OUTPUTS,
} from './stack.ts';

/** The worker's resource-policy statement that lets the edge floor's trigger invoke it. */
const EDGE_FLOOR_PERMISSION = 'platform-edge-floor';
/** The one that lets the telemetry buffers' rule invoke it. */
const TELEMETRY_PERMISSION = 'platform-telemetry';
/** The one that lets the rule for SES's events invoke it. */
const EMAIL_EVENTS_PERMISSION = 'platform-email-events';
/** The one that let CloudWatch Logs deliver to it, before the subscriptions went to the stream. */
const LOGS_PERMISSION = 'cloudwatch-logs-account-subscription';
const ACCOUNT_SUBSCRIPTION = 'platform-telemetry';

const foundationDir = fileURLToPath(new URL('..', import.meta.url));
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

function printEngineLog(e: EngineLogEntry) {
  const mark = e.level === 'error' ? '✗' : e.level === 'warn' ? '!' : '·';
  console.log(`    ${mark} ${e.msg}${e.resource ? `  (${e.resource})` : ''}`);
}

/** A line of the deploy's own (`say`): printed as written, where the engine's print as progress. */
const OWN = 'foundation';
const say = (line: string) => Effect.logInfo(line).pipe(Effect.annotateLogs({ [OWN]: true }));

/** The deploy's lines on stdout: its own as written, the engine's as `printEngineLog` puts them. */
const engineLines = engineLogger(printEngineLog);
const deployLogger = Logger.make((options) => {
  if (!options.fiber.getRef(References.CurrentLogAnnotations)[OWN]) return engineLines.log(options);
  const { message } = options;
  console.log((Array.isArray(message) ? message : [message]).join(' '));
});

/** The foundation stack isn't there (yet), or lacks what this phase needs. */
class FoundationMissing extends Schema.TaggedError<FoundationMissing, { readonly brand: unique symbol }>()(
  'FoundationMissing',
  { message: Schema.String },
) {}

async function describeStack() {
  const cfn = new CloudFormationClient({ region: config.region });
  try {
    return (await cfn.send(new DescribeStacksCommand({ StackName: FOUNDATION_STACK }))).Stacks?.[0];
  } catch (e) {
    if (/does not exist/.test((e as Error).message)) return undefined;
    throw e;
  }
}

/** `cdk deploy` with the CLI pinned in this package. */
async function deployStack(): Promise<void> {
  const cdk = createRequire(import.meta.url).resolve('aws-cdk/bin/cdk');
  const args = [cdk, 'deploy', FOUNDATION_STACK, '--require-approval', 'never', '--progress', 'events'];
  // The template is the source of truth: a drift-aware change set also undoes
  // changes made outside it (console edits). CloudFormation only offers it
  // for stacks that already exist.
  if (await describeStack()) args.push('--revert-drift');
  const code = await new Promise<number | null>((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: foundationDir, stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', resolve);
  });
  if (code !== 0) throw new Error(`cdk deploy exited with ${code}`);
}

const stackOutputs = <K extends string>(keys: readonly K[]) =>
  Effect.gen(function* () {
    const outputs = (yield* Effect.promise(() => describeStack()))?.Outputs ?? [];
    const values = {} as Record<K, string>;
    for (const key of keys) {
      const value = outputs.find((o) => o.OutputKey === key)?.OutputValue;
      if (!value)
        return yield* new FoundationMissing({
          message: `stack ${FOUNDATION_STACK} has no output ${key}; deploy the foundation first`,
        });
      values[key] = value;
    }
    return values;
  });

const stackOutput = (key: string) => Effect.map(stackOutputs([key] as const), (o) => o[key] as string);

const runtimeConfig = Effect.gen(function* () {
  const raw = yield* getParameter(platformNames.runtimeConfigParameter);
  if (!raw)
    return yield* new FoundationMissing({
      message: `${platformNames.runtimeConfigParameter} is missing; deploy the foundation first`,
    });
  const decoded: PlatformRuntimeConfig = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(PlatformRuntimeConfigSchema),
  )(raw);
  return decoded;
});

/**
 * The router's entry for the analytics ingest (`ANALYTICS_KVS_KEY`): its
 * function URL's domain and the secret it answers to, created once. Beacons
 * reach the ingest only once both exist. The store is read only when the
 * entry changed since the last deploy wrote it, or a week on.
 */
const ensureAnalyticsEntry = Effect.fnUntraced(function* (runtime: PlatformRuntimeConfig) {
  const secret = yield* ensureParameterOnce({
    name: platformNames.analyticsSecretParameter,
    secure: true,
    description: 'The secret the router sends the browser analytics ingest',
    generate: () => randomBytes(32).toString('base64url'),
  });
  const kvsArn = runtime.kvsArn;
  if (!kvsArn) return;
  const entry: AnalyticsKvsEntry = { o: new URL(yield* stackOutput(ANALYTICS_URL_OUTPUT)).host, k: secret };
  const value = JSON.stringify(entry);
  // Reading the store is billed: skipped while the entry is what the last deploy wrote.
  yield* syncPlatformEntry(
    { kvsArn, entry: 'analytics', content: value },
    Effect.gen(function* () {
      if ((yield* getKey(kvsArn, ANALYTICS_KVS_KEY)) === value) return;
      yield* putKey(kvsArn, ANALYTICS_KVS_KEY, value);
      yield* say(`    analytics: the router sends beacons to ${entry.o}`);
    }),
  );
});

const main = Effect.gen(function* () {
  const phases = parsePhases(process.argv.slice(2));
  const engine = yield* StageEngine;

  if (phases.includes('foundation')) {
    yield* say(`▸ foundation: stack ${FOUNDATION_STACK}`);
    yield* Effect.promise(() => deployStack());
    yield* ensureParameterOnce({
      name: platformNames.sessionKeyParameter,
      secure: true,
      description: 'HMAC key for platform sessions and CLI tokens',
      generate: () => randomBytes(32).toString('base64url'),
    });
    yield* ensureAnalyticsEntry(yield* runtimeConfig);
  }

  if (phases.includes('control-plane')) {
    yield* say(`▸ control-plane: app "${CONTROL_PLANE_APP}" (stage ${PROD_STAGE})`);
    const runtime = yield* runtimeConfig;
    const result = yield* deployPlatformApp({
      app: CONTROL_PLANE,
      config,
      runtime,
      roleArn: yield* stackOutput('ControlPlaneRoleArn'),
      repoRoot,
    });
    yield* say(`    control plane ${result.deploymentId} → ${result.url}`);
    // The edge floor's trigger (stack.ts) invokes the worker, which only exists from here on.
    // The sid doesn't start with `events-`: the engine prunes those it didn't make for the stage.
    if (runtime.edgeFloor) {
      yield* ensurePermission({
        functionName: names.workerFunction(CONTROL_PLANE_APP, PROD_STAGE),
        statementId: EDGE_FLOOR_PERMISSION,
        principal: 'events.amazonaws.com',
        action: 'lambda:InvokeFunction',
        sourceArn: runtime.edgeFloor.ruleArn,
      });
      yield* say('    edge floor: its alarm can reach the worker');
    } else {
      yield* removePermission(names.workerFunction(CONTROL_PLANE_APP, PROD_STAGE), EDGE_FLOOR_PERMISSION);
    }
    // The public subscribe key and the router's realtime entry live outside the stack (the
    // control plane extends the key nightly); make sure both exist as soon as the API does.
    if (yield* engine.ensureRealtimePlatform(runtime))
      yield* say('    realtime: key and route entry current');
    // platform.config.ts `hosts`: each is an entry in the route store, which no app deploy writes.
    const hosts = yield* engine.ensureHosts(runtime);
    yield* say(`    hosts: ${hosts.length ? `updated ${hosts.join(', ')}` : 'current'}`);
    // After the control plane: until it's replaced, its deploys style clients the way it knows.
    const styles = yield* engine.convergeLoginStyles(runtime);
    yield* say(
      `    sign-in pages: ${styles.deleted ? `${styles.moved} stages moved to the platform's style, ${styles.deleted} old styles deleted` : 'current'}`,
    );
  }

  if (phases.includes('vault')) {
    yield* say(`▸ vault: app "${VAULT.name}" (stage ${PROD_STAGE})`);
    // No role passed: the engine makes the vault's stage a scoped role of its own, as for any app.
    const result = yield* deployPlatformApp({ app: VAULT, config, runtime: yield* runtimeConfig, repoRoot });
    yield* say(`    vault ${result.deploymentId} → ${result.url}`);
  }

  if (phases.includes('telemetry')) {
    yield* say('▸ telemetry: log subscriptions → telemetry stream → control plane worker');
    const runtime = yield* runtimeConfig;
    const workerArn = runtime.telemetryFunctionArn;
    if (!workerArn)
      return yield* new FoundationMissing({ message: 'runtime config has no telemetryFunctionArn' });
    const telemetry = yield* stackOutputs([...Object.values(TELEMETRY_OUTPUTS), EMAIL_EVENTS_OUTPUT]);
    const streamArn = telemetry[TELEMETRY_OUTPUTS.stream];
    const roleArn = telemetry[TELEMETRY_OUTPUTS.logsRole];
    // Before the subscriptions move, so the first buffer finds the worker open to its rule.
    yield* ensurePermission({
      functionName: workerArn,
      statementId: TELEMETRY_PERMISSION,
      principal: 'events.amazonaws.com',
      action: 'lambda:InvokeFunction',
      sourceArn: telemetry[TELEMETRY_OUTPUTS.trigger],
    });
    yield* ensurePermission({
      functionName: workerArn,
      statementId: EMAIL_EVENTS_PERMISSION,
      principal: 'events.amazonaws.com',
      action: 'lambda:InvokeFunction',
      sourceArn: telemetry[EMAIL_EVENTS_OUTPUT],
    });
    const before = yield* Effect.all(
      [
        accountSubscriptionDestination(ACCOUNT_SUBSCRIPTION),
        subscriptionDestination(platformNames.edgeLogGroup, platformNames.edgeLogDelivery),
      ],
      { concurrency: 'unbounded' },
    );
    // A subscription has one destination, so moving it from the worker to the stream neither
    // copies nor drops a line: each goes to one or the other, and the worker processes both.
    // The processor's own log group is excluded so it can't feed itself, and the router's access
    // log has a filter of its own: none of its lines are telemetry lines, and all of them count.
    // Stages' browser log groups (the analytics ingest's lines) are under it like their others.
    // The trace list knows a stage with a group left out isn't listed (`UNSUBSCRIBED_LOG_GROUPS`).
    yield* ensureAccountSubscriptionFilter({
      name: ACCOUNT_SUBSCRIPTION,
      destinationArn: streamArn,
      roleArn,
      filterPattern: TELEMETRY_FILTER_PATTERN,
      excludeLogGroups: [...UNSUBSCRIBED_LOG_GROUPS],
    });
    yield* ensureSubscriptionFilter({
      name: platformNames.edgeLogDelivery,
      logGroup: platformNames.edgeLogGroup,
      destinationArn: streamArn,
      roleArn,
      filterPattern: '',
    });
    // CloudWatch Logs retries a delivery Lambda throttled for up to a day, so the worker's grant to
    // it goes a deploy after the switch rather than with it.
    if (before.every((d) => d === streamArn)) {
      yield* removePermission(workerArn, LOGS_PERMISSION);
    } else {
      yield* say(
        '    subscriptions now go to the telemetry stream; the next deploy drops the worker’s logs grant',
      );
    }
  }

  yield* say('\nPlatform is up to date.');
  return undefined;
});

main.pipe(
  Effect.tapCause((cause) =>
    Effect.sync(() => {
      const e = Cause.squash(cause);
      console.error(
        `\n✗ ${Cause.hasDies(cause) ? Cause.pretty(cause) : e instanceof Error ? e.message : String(e)}`,
      );
    }),
  ),
  Effect.provide(
    Layer.mergeAll(StageEngine.layerAws({ region: config.region }), Logger.layer([deployLogger])),
  ),
  NodeRuntime.runMain({ disableErrorReporting: true }),
);
