import { randomUUID } from 'node:crypto';
import {
  DeleteWebFunctionRevisionCommand,
  ListWebFunctionRevisionsCommand,
} from '@aws-sdk/client-lambda-web';
import { names, type PlatformRuntimeConfig } from '@ericminassian/platform-core';
import { strToU8, zipSync } from 'fflate';
import { beforeAll, describe, expect, it } from 'vitest';
import { ensureRole } from '../../src/drivers/iam.ts';
import { createRevision, ensureWebFunction, pruneRevisions } from '../../src/drivers/web-function.ts';
import { AwsError, type Engine, policies } from '../../src/index.ts';
import { hasEmulator, useEmulator, awsOf } from './emulator.ts';

// The emulator implements Web Functions, revisions and (since after 1.0.385)
// endpoints and revision deletion; this exercises the driver and the
// timestamp compat middleware.
describe.skipIf(!hasEmulator)('Web Function revisions on the emulator', () => {
  let engine: Engine;
  let platform: PlatformRuntimeConfig;

  beforeAll(() => {
    ({ engine, platform } = useEmulator());
  });

  it('creates a function, revisions, and prunes old ones', async () => {
    const ctx = awsOf(engine);
    const role = await ctx.run(
      ensureRole({
        name: 'web--test',
        path: '/platform/apps/',
        trust: policies.stageTrustPolicy(),
      }),
    );
    const fnName = names.webFunction('web', 'test');
    const revision = async (i: number) => ({
      functionName: fnName,
      code: await engine.putArtifact(
        platform,
        `web/test/d${i}/server.zip`,
        zipSync({ 'index.mjs': strToU8(`console.log(${i})`) }),
      ),
      runtime: 'nodejs24.x',
      roleArn: role.arn,
      env: { AWS_LAMBDA_NODEJS_ENTRYPOINT: 'index.mjs' },
      timeoutSeconds: 30,
      maxConcurrency: 64,
      logGroup: names.logGroup('web', 'test', 'web'),
    });

    // AWS creates a function together with its first revision and endpoint.
    const created = await ctx.run(
      ensureWebFunction({
        name: fnName,
        initial: { revision: await revision(0), endpointName: names.webEndpoints()[0] },
      }),
    );
    expect(created.arn).toContain(':web-function/');
    const again = await ctx.run(
      ensureWebFunction({
        name: fnName,
        initial: { revision: await revision(0), endpointName: names.webEndpoints()[0] },
      }),
    );
    expect(again).toEqual({ arn: created.arn });

    const ids: string[] = created.initialRevisionId ? [created.initialRevisionId] : [];
    while (ids.length < 4) ids.push(await ctx.run(createRevision(await revision(ids.length))));
    expect(new Set(ids).size).toBe(4);
    const lw = ctx.clients.lambdaWeb;

    // The first revision serves the endpoint, so it's kept the way a stage keeps
    // its endpoints' revisions: AWS refuses to delete one serving traffic.
    const [serving, , ...newest] = ids as [string, string, string, string];
    await ctx.run(pruneRevisions(fnName, { keepNewest: 2, keep: [serving] }));
    const after = (await lw.send(new ListWebFunctionRevisionsCommand({ functionName: fnName }))).revisions;
    // Emulator 1.0.385 doesn't implement deleting revisions, so pruning leaves them all there.
    const deletes = await lw
      .send(new DeleteWebFunctionRevisionCommand({ functionName: fnName, revisionId: randomUUID() }))
      .then(
        () => true,
        (e: unknown) => !(e instanceof AwsError && e.reason._tag === 'NotImplemented'),
      );
    expect((after ?? []).map((r) => r.revisionId ?? '').toSorted()).toEqual(
      (deletes ? [serving, ...newest] : ids).toSorted(),
    );
  });
});
