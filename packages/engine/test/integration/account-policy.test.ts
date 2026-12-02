import { type PlatformRuntimeConfig, TELEMETRY_FILTER_PATTERN } from '@ericminassian/platform-core';
import { strToU8, zipSync } from 'fflate';
import { beforeAll, describe, expect, it } from 'vitest';
import { ensureRole } from '../../src/drivers/iam.ts';
import { ensureFunction, ensurePermission } from '../../src/drivers/lambda.ts';
import { ensureAccountSubscriptionFilter } from '../../src/drivers/logs.ts';
import { type Engine, AwsError, policies } from '../../src/index.ts';
import { hasEmulator, useEmulator, awsOf } from './emulator.ts';

// The foundation's last step: the account-level subscription filter that feeds telemetry.
describe.skipIf(!hasEmulator)('account subscription filter', () => {
  let engine: Engine;
  let platform: PlatformRuntimeConfig;
  beforeAll(() => {
    ({ engine, platform } = useEmulator());
  });

  it('targets a Lambda with a logs permission', async () => {
    const ctx = awsOf(engine);
    const role = await ctx.run(
      ensureRole({
        name: 'telemetry-test',
        trust: policies.serviceTrustPolicy('lambda.amazonaws.com'),
      }),
    );
    const code = await engine.putArtifact(
      platform,
      'sys/worker.zip',
      zipSync({ 'index.mjs': strToU8('export const handler = async () => {}') }),
    );
    const fn = await ctx.run(
      ensureFunction({
        name: 'platform--prod--worker',
        roleArn: role.arn,
        runtime: 'nodejs24.x',
        handler: 'index.handler',
        architecture: 'arm64',
        memoryMb: 256,
        timeoutSeconds: 30,
        code,
        env: {},
      }),
    );
    await ctx.run(
      ensurePermission({
        functionName: fn.arn,
        statementId: 'cloudwatch-logs-account-subscription',
        principal: 'logs.amazonaws.com',
        action: 'lambda:InvokeFunction',
        sourceArn: 'arn:aws:logs:us-east-1:000000000000:log-group:*',
      }),
    );
    // Idempotent re-run.
    await ctx.run(
      ensurePermission({
        functionName: fn.arn,
        statementId: 'cloudwatch-logs-account-subscription',
        principal: 'logs.amazonaws.com',
        action: 'lambda:InvokeFunction',
        sourceArn: 'arn:aws:logs:us-east-1:000000000000:log-group:*',
      }),
    );
    try {
      await ctx.run(
        ensureAccountSubscriptionFilter({
          name: 'platform-telemetry',
          destinationArn: fn.arn,
          filterPattern: TELEMETRY_FILTER_PATTERN,
          excludeLogGroups: ['/platform/apps/platform/prod/worker'],
        }),
      );
    } catch (e) {
      if (!(e instanceof AwsError && e.reason._tag === 'NotImplemented')) throw e;
    }
    expect(fn.arn).toContain('platform--prod--worker');
  });
});
