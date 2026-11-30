/**
 * AWS clients, and the boundary every AWS SDK call goes through: a rejected
 * call becomes an `AwsError` carrying the service's error code, which callers
 * either handle (`ConditionalCheckFailedException`, `ResourceNotFoundException`)
 * or turn into a defect.
 *
 * Importing an AWS SDK package is most of what a cold start spends (13 of them
 * cost the server ~0.7 s), so only DynamoDB and SSM, which nearly every
 * request calls, load with the module. The others load on their first call:
 * their clients here, and their commands where they're sent (`sdk`), which
 * esbuild keeps in files of their own.
 */
import type { CloudFrontClient } from '@aws-sdk/client-cloudfront';
import type { CloudWatchClient } from '@aws-sdk/client-cloudwatch';
import type { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import type { CostExplorerClient } from '@aws-sdk/client-cost-explorer';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type { LambdaClient } from '@aws-sdk/client-lambda';
import type { S3Client } from '@aws-sdk/client-s3';
import type { SchedulerClient } from '@aws-sdk/client-scheduler';
import type { SESv2Client } from '@aws-sdk/client-sesv2';
import type { SNSClient } from '@aws-sdk/client-sns';
import type { SQSClient } from '@aws-sdk/client-sqs';
import { SSMClient } from '@aws-sdk/client-ssm';
import type { WAFV2Client } from '@aws-sdk/client-wafv2';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { Context, Data, Effect, Layer, Option, Predicate } from 'effect';

/** A rejected AWS SDK call. `code` is the service's error name, e.g. `ParameterNotFound`. */
export class AwsError extends Data.TaggedError('AwsError')<{
  readonly code: string;
  readonly message: string;
  readonly cause: unknown;
}> {
  /** Matches errors with one of `codes`, for `Effect.catchIf`. */
  static readonly is =
    (...codes: ReadonlyArray<string>) =>
    (error: AwsError): boolean =>
      codes.includes(error.code);
}

/** The `AwsError` for what an AWS SDK call threw or rejected with. */
export const toAwsError = (cause: unknown): AwsError =>
  new AwsError({
    code: Predicate.hasProperty(cause, 'name') ? String(cause.name) : 'Error',
    message: Predicate.hasProperty(cause, 'message') ? String(cause.message) : String(cause),
    cause,
  });

/** Runs one AWS SDK call (`(signal) => client.send(command, { abortSignal: signal })`). */
export const tryAws = <A>(call: (signal: AbortSignal) => Promise<A>): Effect.Effect<A, AwsError> =>
  Effect.tryPromise({ try: call, catch: toAwsError });

/** A client as the control plane uses it: `send`, which loads its package on the first call. */
export type Sender<C extends { readonly send: unknown }> = Pick<C, 'send'>;

/** An AWS SDK package (`sdk(() => import('@aws-sdk/client-s3'))`), imported on first use. */
export const sdk = <M>(load: () => Promise<M>): Effect.Effect<M> => Effect.promise(load);

/** `tryAws` once `pkg` (an `sdk` import) is loaded: `tryAwsWith(ses, (m) => client.send(new m.GetTenantCommand(…)))`. */
export const tryAwsWith = <M, A>(
  pkg: Effect.Effect<M>,
  call: (m: M, signal: AbortSignal) => Promise<A>,
): Effect.Effect<A, AwsError> => Effect.flatMap(pkg, (m) => tryAws((signal) => call(m, signal)));

/** Clients are created on first use: an instance only pays for the ones it calls. */
export class Aws extends Context.Service<
  Aws,
  {
    readonly ddb: () => DynamoDBDocumentClient;
    readonly ssm: () => SSMClient;
    readonly s3: () => Sender<S3Client>;
    /** The S3 client itself, for presigning, which reads its credentials and middleware. */
    readonly s3Client: () => Promise<S3Client>;
    readonly lambda: () => Sender<LambdaClient>;
    readonly sqs: () => Sender<SQSClient>;
    readonly scheduler: () => Sender<SchedulerClient>;
    readonly sns: () => Sender<SNSClient>;
    readonly logs: () => Sender<CloudWatchLogsClient>;
    readonly cloudwatch: () => Sender<CloudWatchClient>;
    readonly sesv2: () => Sender<SESv2Client>;
    /** Cost Explorer is a global service served from us-east-1. */
    readonly ce: () => Sender<CostExplorerClient>;
    /** CloudFront web ACLs (the router's) are managed in us-east-1. */
    readonly wafv2: () => Sender<WAFV2Client>;
    /** The router distribution (CloudFront is a global service served from us-east-1). */
    readonly cloudfront: () => Sender<CloudFrontClient>;
  }
>()('@ericminassian/platform-control-plane/Aws') {
  /** Region from the Lambda environment (`AWS_REGION`). */
  static readonly layer: Layer.Layer<Aws> = Layer.sync(Aws, () => {
    const region = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? 'us-east-1';
    const once = <T>(make: () => T): (() => T) => {
      let client: T | undefined;
      return () => {
        client ??= make();
        return client;
      };
    };
    /** A client made on its first call, its package imported then; an import that failed is tried again. */
    const later = <C extends { send: (...args: never[]) => unknown }>(make: () => Promise<C>) => {
      let client: Promise<C> | undefined;
      const load = () => {
        client ??= make().catch((e: unknown) => {
          client = undefined;
          throw e;
        });
        return client;
      };
      const sender = {
        send: (...args: Parameters<C['send']>) => load().then((c) => c.send(...args)),
      } as unknown as Sender<C>;
      return { sender: () => sender, load };
    };
    const s3 = later(
      async () =>
        new (await import('@aws-sdk/client-s3')).S3Client({
          region,
          forcePathStyle: Boolean(process.env.AWS_ENDPOINT_URL),
        }),
    );
    const lambda = later(async () => new (await import('@aws-sdk/client-lambda')).LambdaClient({ region }));
    const sqs = later(async () => new (await import('@aws-sdk/client-sqs')).SQSClient({ region }));
    const scheduler = later(
      async () => new (await import('@aws-sdk/client-scheduler')).SchedulerClient({ region }),
    );
    const sns = later(async () => new (await import('@aws-sdk/client-sns')).SNSClient({ region }));
    const logs = later(
      async () => new (await import('@aws-sdk/client-cloudwatch-logs')).CloudWatchLogsClient({ region }),
    );
    const cloudwatch = later(
      async () => new (await import('@aws-sdk/client-cloudwatch')).CloudWatchClient({ region }),
    );
    const sesv2 = later(async () => new (await import('@aws-sdk/client-sesv2')).SESv2Client({ region }));
    const ce = later(
      async () =>
        new (await import('@aws-sdk/client-cost-explorer')).CostExplorerClient({ region: 'us-east-1' }),
    );
    const wafv2 = later(
      async () => new (await import('@aws-sdk/client-wafv2')).WAFV2Client({ region: 'us-east-1' }),
    );
    const cloudfront = later(
      async () => new (await import('@aws-sdk/client-cloudfront')).CloudFrontClient({ region: 'us-east-1' }),
    );
    return Aws.of({
      ddb: once(() =>
        // The telemetry table is provisioned (foundation/src/stack.ts): a burst past its units is
        // throttled, and more attempts (with the SDK's backoff) wait it out instead of failing a
        // telemetry batch, whose retry comes a minute or more later.
        DynamoDBDocumentClient.from(new DynamoDBClient({ region, maxAttempts: 8 }), {
          marshallOptions: { removeUndefinedValues: true },
        }),
      ),
      ssm: once(() => new SSMClient({ region })),
      s3: s3.sender,
      s3Client: s3.load,
      lambda: lambda.sender,
      sqs: sqs.sender,
      scheduler: scheduler.sender,
      sns: sns.sender,
      logs: logs.sender,
      cloudwatch: cloudwatch.sender,
      sesv2: sesv2.sender,
      ce: ce.sender,
      wafv2: wafv2.sender,
      cloudfront: cloudfront.sender,
    });
  });
}

/**
 * The account's Lambda concurrency limit, which decides whether `auto` may run
 * a server in request mode (core `requestModeBlocked`); undefined when it
 * can't be read, which leaves the choice to the setting.
 */
export const accountConcurrency: Effect.Effect<number | undefined, never, Aws> = Effect.gen(function* () {
  const aws = yield* Aws;
  const { GetAccountSettingsCommand } = yield* sdk(() => import('@aws-sdk/client-lambda'));
  const res = yield* tryAws(() => aws.lambda().send(new GetAccountSettingsCommand({}))).pipe(Effect.option);
  return Option.match(res, { onNone: () => undefined, onSome: (r) => r.AccountLimit?.ConcurrentExecutions });
});
