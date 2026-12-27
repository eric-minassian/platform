import { CreateApiCommand, GetApiCommand } from '@aws-sdk/client-appsync';
import { CreateFunctionCommand, GetFunctionConfigurationCommand } from '@aws-sdk/client-lambda';
import {
  emailDomain,
  NODE_RUNTIME,
  type PlatformRuntimeConfig,
  platformNames,
  type RealtimeRuntimeConfig,
} from '@ericminassian/platform-core';
import { Effect } from 'effect';
import { strToU8, zipSync } from 'fflate';
import { Aws, send } from './aws.ts';
import { findEventApi } from './drivers/appsync.ts';
import { ensureUserPool } from './drivers/cognito.ts';
import { ensureTable } from './drivers/dynamodb.ts';
import { ensureRole } from './drivers/iam.ts';
import { ensureBucket } from './drivers/s3.ts';
import { ensureEmailIdentity } from './drivers/ses.ts';
import { type AwsError, ignoreNotFound, ResourceFailed } from './errors.ts';
import { serviceTrustPolicy } from './policy.ts';
import { platformTags, waitFor } from './util.ts';

/**
 * Inside a fresh AWS Emulator, create the shared resources a stage deploy
 * expects (the ones the foundation stack holds in AWS, minus CloudFront, DNS,
 * certificates and IAM) and describe them as a runtime config.
 */
export const ensureLocal = Effect.fn('ensureLocal')(function* (opts: {
  domain?: string;
  port: number;
  jwksBaseUrl: string;
}): Effect.fn.Return<PlatformRuntimeConfig, AwsError | ResourceFailed, Aws> {
  const aws = yield* Aws;
  if (aws.target !== 'emulator')
    return yield* Effect.die('ensureLocalPlatform only runs against the AWS Emulator');
  const accountId = yield* aws.accountId;
  const region = aws.region;
  const tags = platformTags('local');
  const artifactsBucket = platformNames.artifactsBucket(accountId, region);
  const sitesBucket = platformNames.sitesBucket(accountId, region);
  const storageBucket = platformNames.storageBucket(accountId, region);
  const replayBucket = platformNames.replayBucket(accountId, region);
  const domain = opts.domain ?? 'localhost';

  // Nothing here depends on anything else, and the tables spend seconds becoming ACTIVE, so
  // everything is created at once: this is most of `plat dev`'s and every emulator test's startup.
  const [userPoolId, realtime, mail] = yield* Effect.all(
    [
      ensureUserPool({ name: platformNames.userPool, tags }),
      ensureLocalRealtime(tags),
      // Stages get real tenants and configuration sets in the emulator, so the domain they're
      // associated with must exist. It never verifies and nothing is sent: local stages hand
      // their mail to the CLI (`email.mode: 'local'`).
      ensureEmailIdentity({ domain: emailDomain(domain), tags }),
      ensureBucket({ name: artifactsBucket, versioned: true, tags }),
      ensureBucket({ name: sitesBucket, tags }),
      ensureBucket({
        name: storageBucket,
        tags,
        cors: [
          {
            AllowedOrigins: [`http://*.${domain}:${opts.port}`, `http://localhost:${opts.port}`],
            AllowedMethods: ['GET', 'PUT', 'POST', 'HEAD'],
            AllowedHeaders: ['*'],
            ExposeHeaders: ['ETag'],
            MaxAgeSeconds: 3600,
          },
        ],
      }),
      // Session replay chunks (`plat dev`'s ingest writes them, as the platform's does).
      ensureBucket({ name: replayBucket, tags }),
      ensureTable({
        name: platformNames.stateTable,
        pk: 'pk',
        sk: 'sk',
        gsis: [['gsi1', 'gsi1pk', 'gsi1sk']],
        tags,
      }),
      ensureTable({
        name: platformNames.telemetryTable,
        pk: 'pk',
        sk: 'sk',
        ttlAttribute: 'ttl',
        tags,
      }),
    ],
    { concurrency: 'unbounded' },
  );

  return {
    v: 1,
    target: 'emulator',
    accountId,
    region,
    domain,
    publicScheme: 'http',
    publicPort: opts.port,
    artifactsBucket,
    sitesBucket,
    storageBucket,
    stateTable: platformNames.stateTable,
    telemetryTable: platformNames.telemetryTable,
    userPoolId,
    loginUrl: `http://localhost:${opts.port}`,
    jwksBaseUrl: opts.jwksBaseUrl,
    realtime,
    email: { domain: mail.domain, identityArn: mail.arn },
    analytics: { replayBucket },
  };
});

/**
 * The emulator never invokes an Event API's Lambda authorizer (it accepts any
 * token), but the API still needs one to accept the AWS_LAMBDA mode signed-in
 * namespaces use. So this one only satisfies the API's configuration.
 */
const STUB_AUTHORIZER = `// plat dev: the AWS Emulator doesn't invoke Event API authorizers, so subscribe tokens
// aren't checked locally. The platform's real authorizer runs in AWS.
export const handler = async () => ({ isAuthorized: true });
`;

/**
 * The platform's Event API inside the emulator, configured like the
 * foundation's (same auth providers and defaults). The emulator serves its
 * HTTP and realtime endpoints on local ports (`dns` is `127.0.0.1:<port>`).
 */
const ensureLocalRealtime = Effect.fnUntraced(function* (tags: Record<string, string>) {
  const found = yield* findEventApi(platformNames.realtimeApi);
  // The listing has no endpoints (`dns`): the one found is read in full.
  let api = found?.apiId
    ? (yield* send('appsync', new GetApiCommand({ apiId: found.apiId }))).api
    : undefined;
  if (!api) {
    const authorizerArn = yield* ensureStubAuthorizer(tags);
    const res = yield* send(
      'appsync',
      new CreateApiCommand({
        name: platformNames.realtimeApi,
        tags,
        eventConfig: {
          authProviders: [
            { authType: 'API_KEY' },
            { authType: 'AWS_IAM' },
            { authType: 'AWS_LAMBDA', lambdaAuthorizerConfig: { authorizerUri: authorizerArn } },
          ],
          connectionAuthModes: [{ authType: 'API_KEY' }, { authType: 'AWS_IAM' }, { authType: 'AWS_LAMBDA' }],
          defaultPublishAuthModes: [{ authType: 'AWS_IAM' }],
          defaultSubscribeAuthModes: [{ authType: 'AWS_LAMBDA' }],
        },
      }),
    );
    api = res.api;
  }
  const httpDomain = api?.dns?.HTTP;
  const realtimeDomain = api?.dns?.REALTIME;
  if (!api?.apiId || !httpDomain || !realtimeDomain)
    return yield* new ResourceFailed({ message: 'the AWS Emulator returned an Event API without endpoints' });
  return { apiId: api.apiId, httpDomain, realtimeDomain } satisfies RealtimeRuntimeConfig;
});

const ensureStubAuthorizer = Effect.fnUntraced(function* (tags: Record<string, string>) {
  const name = platformNames.realtimeAuthorizer;
  const existing = yield* ignoreNotFound(
    send('lambda', new GetFunctionConfigurationCommand({ FunctionName: name })),
  );
  if (existing?.FunctionArn) return existing.FunctionArn;
  const role = yield* ensureRole({
    name,
    trust: serviceTrustPolicy('lambda.amazonaws.com'),
    description: 'plat dev stub realtime authorizer',
    tags,
  });
  const res = yield* send(
    'lambda',
    new CreateFunctionCommand({
      FunctionName: name,
      Role: role.arn,
      Runtime: NODE_RUNTIME,
      Handler: 'index.handler',
      Code: { ZipFile: zipSync({ 'index.mjs': strToU8(STUB_AUTHORIZER) }) },
      Tags: tags,
    }),
  );
  yield* waitFor(
    `${name} to become active`,
    Effect.map(
      send('lambda', new GetFunctionConfigurationCommand({ FunctionName: name })),
      (c) => c.State === 'Active',
    ),
  );
  return res.FunctionArn!;
});
