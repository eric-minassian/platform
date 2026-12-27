/**
 * AWS clients, and the boundary every AWS SDK call goes through: `send`
 * hands the SDK the fiber's abort signal (an interrupted or timed-out effect
 * cancels its request), turns a rejection into an `AwsError`, and retries
 * with `retryAws` while the failure is retryable. Clients are built with
 * `maxAttempts: 1`, so that retry is the only one.
 *
 * Importing an AWS SDK package is most of what a cold start spends (13 of them
 * cost the server ~0.7 s), so only DynamoDB and SSM, which nearly every
 * request calls, load with the module. The others load on their first call,
 * client and commands together: `send` builds its command from the package
 * it is given (`(m) => new m.InvokeCommand(…)`), which esbuild keeps in a file
 * of its own.
 */
import type * as CloudFront from '@aws-sdk/client-cloudfront';
import type * as CloudWatch from '@aws-sdk/client-cloudwatch';
import type * as CloudWatchLogs from '@aws-sdk/client-cloudwatch-logs';
import type * as CostExplorer from '@aws-sdk/client-cost-explorer';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type * as Lambda from '@aws-sdk/client-lambda';
import type * as S3 from '@aws-sdk/client-s3';
import type * as Scheduler from '@aws-sdk/client-scheduler';
import type * as SESv2 from '@aws-sdk/client-sesv2';
import type * as SNS from '@aws-sdk/client-sns';
import type * as SQS from '@aws-sdk/client-sqs';
import * as SSM from '@aws-sdk/client-ssm';
import * as DynamoDB from '@aws-sdk/lib-dynamodb';
import type { MetadataBearer } from '@smithy/types';
import { Config, Context, Effect, Layer, Option } from 'effect';
import { tableOf, type Table } from './dynamodb.ts';
import { type AwsError, retryAws, toAwsError } from './error.ts';

/**
 * A command whose `send` answers `O`, as far as its type tells: the SDK's
 * `CommandIO` takes its input invariantly, which no one type of all commands
 * satisfies.
 */
export interface Command<O> {
  resolveMiddleware(...args: never[]): (args: never) => Promise<{ readonly output: O }>;
}

/** A client as the control plane uses it. */
export interface AwsClient<M, C> {
  /**
   * Sends the command `make` builds from the client's package, and answers its
   * output. `retries` gives a call with a known tight quota more patience
   * than the client's default (`retryAws`). `abortSignal` also aborts the
   * request: for an answer that streams on after `send` returns (a live
   * tail), whose life is the caller's.
   */
  send<O extends MetadataBearer>(
    make: (m: M) => Command<O>,
    options?: { readonly retries?: number; readonly abortSignal?: AbortSignal },
  ): Effect.Effect<O, AwsError>;
  /** The SDK client itself, for what takes one rather than sending a command (presigning). */
  readonly client: Effect.Effect<C>;
  /** The client's package (loaded with it), for a command something other than `send` takes. */
  readonly package: Effect.Effect<M>;
}

/** The DynamoDB document client, and its tables. */
export interface DynamoClient extends AwsClient<typeof DynamoDB, DynamoDB.DynamoDBDocumentClient> {
  /** A table by name (read where each call starts: names come from `Settings.runtime`). */
  table(name: Effect.Effect<string>): Table;
}

type Packages = {
  readonly ddb: typeof DynamoDB;
  readonly ssm: typeof SSM;
  readonly s3: typeof S3;
  readonly lambda: typeof Lambda;
  readonly sqs: typeof SQS;
  readonly scheduler: typeof Scheduler;
  readonly sns: typeof SNS;
  readonly logs: typeof CloudWatchLogs;
  readonly cloudwatch: typeof CloudWatch;
  readonly sesv2: typeof SESv2;
  readonly ce: typeof CostExplorer;
  readonly wafv2: typeof import('@aws-sdk/client-wafv2');
  readonly cloudfront: typeof CloudFront;
};

type Clients = {
  readonly ddb: DynamoDB.DynamoDBDocumentClient;
  readonly ssm: SSM.SSMClient;
  readonly s3: S3.S3Client;
  readonly lambda: Lambda.LambdaClient;
  readonly sqs: SQS.SQSClient;
  readonly scheduler: Scheduler.SchedulerClient;
  readonly sns: SNS.SNSClient;
  readonly logs: CloudWatchLogs.CloudWatchLogsClient;
  readonly cloudwatch: CloudWatch.CloudWatchClient;
  readonly sesv2: SESv2.SESv2Client;
  readonly ce: CostExplorer.CostExplorerClient;
  readonly wafv2: import('@aws-sdk/client-wafv2').WAFV2Client;
  readonly cloudfront: CloudFront.CloudFrontClient;
};

export type ClientName = keyof Packages;

/** What a fake client answers a command with (`command.input`, `command.constructor`). */
export type FakeSend = (command: FakeCommand, options?: { readonly abortSignal?: AbortSignal }) => unknown;

/**
 * A command as a fake receives it: its class, and its input, which a fake
 * reads by narrowing the command (`instanceof GetCommand`) or by declaring
 * the input it expects.
 */
export interface FakeCommand {
  readonly input: never;
  readonly constructor: { readonly name: string };
}

const loaders: { readonly [K in ClientName]: () => Promise<Packages[K]> } = {
  ddb: () => Promise.resolve(DynamoDB),
  ssm: () => Promise.resolve(SSM),
  s3: () => import('@aws-sdk/client-s3'),
  lambda: () => import('@aws-sdk/client-lambda'),
  sqs: () => import('@aws-sdk/client-sqs'),
  scheduler: () => import('@aws-sdk/client-scheduler'),
  sns: () => import('@aws-sdk/client-sns'),
  logs: () => import('@aws-sdk/client-cloudwatch-logs'),
  cloudwatch: () => import('@aws-sdk/client-cloudwatch'),
  sesv2: () => import('@aws-sdk/client-sesv2'),
  ce: () => import('@aws-sdk/client-cost-explorer'),
  wafv2: () => import('@aws-sdk/client-wafv2'),
  cloudfront: () => import('@aws-sdk/client-cloudfront'),
};

/** Client options for every client: one attempt (the retry is `send`'s), and the region. */
interface Options {
  readonly region: string;
  readonly maxAttempts: 1;
  readonly forcePathStyle?: boolean;
  readonly credentials?: { readonly accessKeyId: string; readonly secretAccessKey: string };
}

/** Cost Explorer, WAF for CloudFront and CloudFront itself are global services, served from us-east-1. */
const GLOBAL: ReadonlySet<ClientName> = new Set(['ce', 'wafv2', 'cloudfront']);

const constructors: { readonly [K in ClientName]: (m: Packages[K], o: Options) => Clients[K] } = {
  ddb: (m, o) =>
    m.DynamoDBDocumentClient.from(new DynamoDBClient(o), {
      marshallOptions: { removeUndefinedValues: true },
    }),
  ssm: (m, o) => new m.SSMClient(o),
  // A presigned PUT would otherwise carry the checksum of an empty body, which no real one matches.
  s3: (m, o) => new m.S3Client({ ...o, requestChecksumCalculation: 'WHEN_REQUIRED' }),
  lambda: (m, o) => new m.LambdaClient(o),
  sqs: (m, o) => new m.SQSClient(o),
  scheduler: (m, o) => new m.SchedulerClient(o),
  sns: (m, o) => new m.SNSClient(o),
  logs: (m, o) => new m.CloudWatchLogsClient(o),
  cloudwatch: (m, o) => new m.CloudWatchClient(o),
  sesv2: (m, o) => new m.SESv2Client(o),
  ce: (m, o) => new m.CostExplorerClient(o),
  wafv2: (m, o) => new m.WAFV2Client(o),
  cloudfront: (m, o) => new m.CloudFrontClient(o),
};

/** Retries per client: DynamoDB's tables throttle in bursts (see `retryAws`). */
const retriesOf = (name: ClientName) => (name === 'ddb' ? 7 : 2);

/** A client made on its first use, its package imported then; an import that failed is tried again. */
const lazyClient = <K extends ClientName>(
  name: K,
  make: (m: Packages[K]) => Clients[K],
): AwsClient<Packages[K], Clients[K]> => {
  let loading: Promise<{ readonly m: Packages[K]; readonly c: Clients[K] }> | undefined;
  const load = Effect.promise(() => {
    loading ??= loaders[name]().then(
      (m) => ({ m, c: make(m) }),
      (e: unknown) => {
        loading = undefined;
        throw e;
      },
    );
    return loading;
  });
  const schedule = retryAws(retriesOf(name));
  return {
    send: (command, options) =>
      Effect.flatMap(load, ({ m, c }) =>
        Effect.tryPromise({
          try: (signal) =>
            (c as unknown as { send: (cmd: unknown, o: object) => Promise<MetadataBearer> }).send(
              command(m),
              {
                abortSignal: options?.abortSignal ? AbortSignal.any([signal, options.abortSignal]) : signal,
              },
            ) as Promise<never>,
          catch: toAwsError,
        }).pipe(Effect.retry(options?.retries === undefined ? schedule : retryAws(options.retries))),
      ),
    client: Effect.map(load, ({ c }) => c),
    package: Effect.map(load, ({ m }) => m),
  };
};

type Senders = { readonly [K in Exclude<ClientName, 'ddb'>]: AwsClient<Packages[K], Clients[K]> };

const make = (clientOf: <K extends ClientName>(name: K) => AwsClient<Packages[K], Clients[K]>) => {
  const ddb = clientOf('ddb');
  const senders = Object.fromEntries(
    (Object.keys(loaders) as ClientName[]).filter((n) => n !== 'ddb').map((n) => [n, clientOf(n)]),
  ) as unknown as Senders;
  const accountConcurrency = senders.lambda
    .send((m) => new m.GetAccountSettingsCommand({}))
    .pipe(
      Effect.map((r) => r.AccountLimit?.ConcurrentExecutions),
      Effect.orElseSucceed(() => undefined),
      Effect.withSpan('Aws.accountConcurrency'),
    );
  return Aws.of({
    ...senders,
    ddb: { ...ddb, table: (name) => tableOf(ddb, name) },
    accountConcurrency,
  });
};

/** Clients are created on first use: an instance only pays for the ones it calls. */
export class Aws extends Context.Service<
  Aws,
  Senders & {
    readonly ddb: DynamoClient;
    /**
     * The account's Lambda concurrency limit, which decides whether `auto` may
     * run a server in request mode (core `requestModeBlocked`); undefined when
     * it can't be read, which leaves the choice to the setting.
     */
    readonly accountConcurrency: Effect.Effect<number | undefined>;
  }
>()('@ericminassian/platform-control-plane/Aws') {
  /**
   * The region from the Lambda environment (`AWS_REGION`), and S3 by path when
   * an endpoint is set (`AWS_ENDPOINT_URL`, the AWS Emulator), read once.
   */
  static readonly layer: Layer.Layer<Aws> = Layer.effect(
    Aws,
    Effect.gen(function* () {
      const env = yield* Config.all({
        region: Config.String('AWS_REGION').pipe(
          Config.orElse(() => Config.String('AWS_DEFAULT_REGION')),
          Config.withDefault('us-east-1'),
        ),
        endpoint: Config.option(Config.String('AWS_ENDPOINT_URL')),
      }).pipe(Effect.orDie);
      return make((name) =>
        lazyClient(name, (m) =>
          constructors[name](m, {
            region: GLOBAL.has(name) ? 'us-east-1' : env.region,
            maxAttempts: 1,
            ...(name === 's3' && Option.isSome(env.endpoint) ? { forcePathStyle: true } : {}),
          }),
        ),
      );
    }),
  );

  /**
   * Real clients whose `send` is `sends[name]`, for tests and the demo: the
   * wrapper, retry and command classes are the real ones. A client not given
   * dies when called. The clients have fixed credentials, so S3 presigns.
   */
  static readonly layerFake = (sends: { readonly [K in ClientName]?: FakeSend }): Layer.Layer<Aws> =>
    Layer.sync(Aws, () =>
      make((name) =>
        lazyClient(name, (m) => {
          const client = constructors[name](m, {
            region: 'us-east-1',
            maxAttempts: 1,
            credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
          });
          const send = sends[name];
          (client as unknown as { send: FakeSend }).send = async (command, options) => {
            if (!send) throw new Error(`the test gave no ${name} client`);
            return send(command, options);
          };
          return client;
        }),
      ),
    );
}
