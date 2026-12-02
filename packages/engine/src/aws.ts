/**
 * The AWS SDK, as the engine's drivers call it: one service holding the
 * account's clients, configured for AWS or for the AWS Emulator, and one
 * `send` through which every call goes. `send` hands the SDK the fiber's
 * AbortSignal, so interrupting a deploy stops its calls in flight, and
 * classifies a failure once (`AwsError`).
 */
import { readFileSync } from 'node:fs';
import { Agent } from 'node:https';
import { AppSyncClient } from '@aws-sdk/client-appsync';
import { CloudFrontKeyValueStoreClient } from '@aws-sdk/client-cloudfront-keyvaluestore';
import { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { IAMClient } from '@aws-sdk/client-iam';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { LambdaWebClient } from '@aws-sdk/client-lambda-web';
import { ResourceGroupsTaggingAPIClient } from '@aws-sdk/client-resource-groups-tagging-api';
import { S3Client } from '@aws-sdk/client-s3';
import { SchedulerClient } from '@aws-sdk/client-scheduler';
import { SESv2Client } from '@aws-sdk/client-sesv2';
import { SQSClient } from '@aws-sdk/client-sqs';
import { SSMClient } from '@aws-sdk/client-ssm';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import type { Command } from '@smithy/types';
import { Context, Effect, Layer } from 'effect';
// CloudFront KeyValueStore requests are signed with SigV4a; this registers the
// pure-JS signer with the SDK.
import '@aws-sdk/signature-v4a';
import { addEmulatorCompat } from './compat.ts';
import { AwsError } from './errors.ts';

/** The SDK clients the engine uses, by the name `send` takes. */
export interface AwsClients {
  readonly appsync: AppSyncClient;
  readonly iam: IAMClient;
  readonly sts: STSClient;
  readonly dynamodb: DynamoDBClient;
  readonly sqs: SQSClient;
  readonly events: EventBridgeClient;
  readonly scheduler: SchedulerClient;
  readonly lambda: LambdaClient;
  readonly lambdaWeb: LambdaWebClient;
  readonly logs: CloudWatchLogsClient;
  readonly s3: S3Client;
  readonly ses: SESv2Client;
  readonly ssm: SSMClient;
  readonly cognito: CognitoIdentityProviderClient;
  readonly kvs: CloudFrontKeyValueStoreClient;
  readonly tagging: ResourceGroupsTaggingAPIClient;
}

export type ClientName = keyof AwsClients;

/** Any command of the `K` client, as its `send` takes one. */
type CommandOf<K extends ClientName> = Parameters<AwsClients[K]['send']>[0];
/** Every input the `K` client's commands take. */
type InputOf<K extends ClientName> = CommandOf<K>['input'];
/** Every output its commands answer. */
type OutputOf<K extends ClientName> = Awaited<
  ReturnType<ReturnType<CommandOf<K>['resolveMiddleware']>>
>['output'];
/** The client's resolved configuration, which its commands resolve against. */
type ConfigOf<K extends ClientName> = Parameters<CommandOf<K>['resolveMiddleware']>[1];

/** A command of the `K` client, answering `O`. */
export type AwsCommand<K extends ClientName, I extends InputOf<K>, O extends OutputOf<K>> = Command<
  InputOf<K>,
  I,
  OutputOf<K>,
  O,
  ConfigOf<K>
>;

export interface AwsService {
  readonly region: string;
  readonly target: 'aws' | 'emulator';
  /** The account the credentials belong to (asked once). */
  readonly accountId: Effect.Effect<string, AwsError>;
  /** The clients themselves, built on first use: for SDK helpers such as the S3 presigner. */
  readonly clients: AwsClients;
  /** Sends `command` with the `client` client. Interrupting the fiber aborts the request. */
  send<K extends ClientName, I extends InputOf<K>, O extends OutputOf<K>>(
    client: K,
    command: AwsCommand<K, I, O>,
  ): Effect.Effect<O, AwsError>;
}

/** Static credentials; without them the SDK's default chain applies. */
export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

/** Where the AWS Emulator listens (`EmulatorConnection` has these and more). */
export interface EmulatorTarget {
  endpoint: string;
  /** PEM bundle for the emulator's self-signed TLS certificate. */
  caFile: string;
  credentials: { accessKeyId: string; secretAccessKey: string };
  region: string;
}

/** One call the test layer answers. */
export interface AwsCall {
  readonly client: ClientName;
  /** The command's class name: `GetFunctionConfigurationCommand`. */
  readonly name: string;
  /** The command's input, as the SDK takes it for that command. */
  readonly input: Record<string, unknown>;
  /** Aborted when the call's fiber is interrupted, as the SDK's request would be. */
  readonly signal?: AbortSignal | undefined;
}

export interface AwsTestOptions {
  /**
   * Answers each call: its output, or a thrown (or rejected) error shaped
   * like the SDK's (`name`, `message`, `$metadata`), classified as the SDK's
   * would be.
   */
  respond: (call: AwsCall) => unknown;
  region?: string;
  target?: 'aws' | 'emulator';
  accountId?: string;
}

type ClientConfig = {
  region: string;
  endpoint?: string;
  credentials?: AwsCredentials;
  requestHandler?: NodeHttpHandler;
  disableHostPrefix?: boolean;
  maxAttempts?: number;
};

const CLIENTS: { readonly [K in ClientName]: (config: ClientConfig, emulator: boolean) => AwsClients[K] } = {
  appsync: (c) => new AppSyncClient(c),
  iam: (c) => new IAMClient(c),
  sts: (c) => new STSClient(c),
  dynamodb: (c) => new DynamoDBClient(c),
  sqs: (c) => new SQSClient(c),
  events: (c) => new EventBridgeClient(c),
  scheduler: (c) => new SchedulerClient(c),
  lambda: (c) => new LambdaClient(c),
  lambdaWeb: (c, emulator) => {
    const client = new LambdaWebClient(c);
    if (emulator) addEmulatorCompat(client);
    return client;
  },
  logs: (c) => new CloudWatchLogsClient(c),
  s3: (c, emulator) => new S3Client({ ...c, forcePathStyle: emulator }),
  ses: (c) => new SESv2Client(c),
  ssm: (c) => new SSMClient(c),
  cognito: (c) => new CognitoIdentityProviderClient(c),
  kvs: (c) => new CloudFrontKeyValueStoreClient({ ...c, region: 'us-east-1' }),
  tagging: (c) => new ResourceGroupsTaggingAPIClient(c),
};

type AnyClient = { send(command: unknown, options?: unknown): Promise<unknown>; destroy(): void };

/**
 * The clients behind getters, each built on first use (a deploy touches a few
 * of the 16) and destroyed with the layer, which closes its sockets.
 */
const lazyClients = Effect.fnUntraced(function* (make: (name: ClientName) => AnyClient) {
  const built = new Map<ClientName, AnyClient>();
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const client of built.values()) client.destroy();
      built.clear();
    }),
  );
  const clients = {};
  for (const name of Object.keys(CLIENTS) as ClientName[]) {
    Object.defineProperty(clients, name, {
      enumerable: true,
      get: () => {
        let client = built.get(name);
        if (!client) {
          client = make(name);
          built.set(name, client);
        }
        return client;
      },
    });
  }
  return clients as AwsClients;
});

const clientFor = (clients: AwsClients, name: ClientName): AnyClient => clients[name];

const make = Effect.fnUntraced(function* (options: {
  region: string;
  target: 'aws' | 'emulator';
  config: ClientConfig;
}) {
  const emulator = options.target === 'emulator';
  const clients = yield* lazyClients((name) => CLIENTS[name](options.config, emulator));
  const send: AwsService['send'] = (client, command) =>
    Effect.tryPromise({
      try: (signal) => clientFor(clients, client).send(command, { abortSignal: signal }),
      catch: (cause) => AwsError.classify(command, cause),
    }) as Effect.Effect<never, AwsError>;
  const accountId = yield* Effect.cached(
    Effect.map(send('sts', new GetCallerIdentityCommand({})), (r) => r.Account ?? ''),
  );
  return Aws.of({ region: options.region, target: options.target, accountId, clients, send });
});

export class Aws extends Context.Service<Aws, AwsService>()('@ericminassian/platform-engine/Aws') {
  /** AWS itself, with `credentials` or the SDK's default chain. */
  static layer(options: { region: string; credentials?: AwsCredentials | undefined }): Layer.Layer<Aws> {
    return Layer.effect(
      Aws,
      make({
        region: options.region,
        target: 'aws',
        config: {
          region: options.region,
          ...(options.credentials ? { credentials: options.credentials } : {}),
          maxAttempts: 8,
        },
      }),
    );
  }

  /** The AWS Emulator: its endpoint and CA, its generated credentials, and the compat shims it needs. */
  static layerEmulator(target: EmulatorTarget, credentials?: AwsCredentials): Layer.Layer<Aws> {
    return Layer.effect(
      Aws,
      make({
        region: target.region,
        target: 'emulator',
        config: {
          region: target.region,
          endpoint: target.endpoint,
          credentials: credentials ?? target.credentials,
          requestHandler: new NodeHttpHandler({
            httpsAgent: new Agent({ ca: readFileSync(target.caFile), keepAlive: true }),
          }),
          // Host-prefixed operations (e.g. Cloud Map, KeyValueStore) must hit the emulator host.
          disableHostPrefix: true,
          maxAttempts: 5,
        },
      }),
    );
  }

  /**
   * An account answered by `respond`, for tests. The clients are real (an S3
   * presigner can sign with one) but send nowhere: every call goes to
   * `respond`.
   */
  static layerTest(options: AwsTestOptions): Layer.Layer<Aws> {
    return Layer.effect(
      Aws,
      Effect.gen(function* () {
        const region = options.region ?? 'us-east-1';
        const target = options.target ?? 'aws';
        // Every SDK command's input is an object of its parameters.
        const answer = (client: ClientName, command: { input: unknown }, signal?: AbortSignal) =>
          Promise.resolve().then(() =>
            options.respond({
              client,
              name: command.constructor.name,
              input: command.input as Record<string, unknown>,
              signal,
            }),
          );
        const clients = yield* lazyClients((name) => {
          const client = CLIENTS[name](
            { region, credentials: { accessKeyId: 'AKID', secretAccessKey: 'secret' } },
            target === 'emulator',
          ) as unknown as AnyClient;
          return Object.assign(client, { send: (command: { input: unknown }) => answer(name, command) });
        });
        const send: AwsService['send'] = (client, command) =>
          Effect.tryPromise({
            try: (signal) => answer(client, command, signal),
            catch: (cause) => AwsError.classify(command, cause),
          }) as Effect.Effect<never, AwsError>;
        return Aws.of({
          region,
          target,
          accountId: Effect.succeed(options.accountId ?? '111122223333'),
          clients,
          send,
        });
      }),
    );
  }
}

/** `Aws.send` from the context: `yield* send('lambda', new GetFunctionCommand({ … }))`. */
export const send = <K extends ClientName, I extends InputOf<K>, O extends OutputOf<K>>(
  client: K,
  command: AwsCommand<K, I, O>,
): Effect.Effect<O, AwsError, Aws> => Aws.use((aws) => aws.send(client, command));
