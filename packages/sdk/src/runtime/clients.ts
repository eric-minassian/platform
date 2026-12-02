import type { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import type { LambdaClient } from '@aws-sdk/client-lambda';
import type { S3Client } from '@aws-sdk/client-s3';
import type { SchedulerClient } from '@aws-sdk/client-scheduler';
import type { SESv2Client } from '@aws-sdk/client-sesv2';
import type { SQSClient } from '@aws-sdk/client-sqs';
import type { SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { Context, Data, Effect, Layer, Predicate } from 'effect';
import { Bindings, PlatformEnv } from './bindings.ts';

/** The stage's AWS clients, by service. */
export interface Clients {
  ddb: DynamoDBDocumentClient;
  sqs: SQSClient;
  events: EventBridgeClient;
  s3: S3Client;
  ssm: SSMClient;
  lambda: LambdaClient;
  scheduler: SchedulerClient;
  cognito: CognitoIdentityProviderClient;
  sesv2: SESv2Client;
}

export type ClientName = keyof Clients;

/** A command as a fake client sees it (`AwsClients.layerFake`). */
export interface AwsCommand {
  readonly constructor: { readonly name: string };
  readonly input: Record<string, unknown>;
}

/**
 * The stage's AWS clients. Under `plat dev` / `plat test` the standard
 * `AWS_ENDPOINT_URL` points every client at the AWS Emulator; nothing else
 * differs.
 *
 * Only DynamoDB is imported with the SDK (most apps use it, and a function's
 * INIT runs at full CPU where a request's doesn't). Every other client is a
 * dynamic import, which esbuild keeps in the same bundle but evaluates
 * lazily, on the first call that needs it, so cold starts only pay for the
 * services a request actually touches.
 */
export class AwsClients extends Context.Service<
  AwsClients,
  { readonly [K in ClientName]: Effect.Effect<Clients[K]> }
>()('@ericminassian/platform/AwsClients') {
  static readonly layer: Layer.Layer<AwsClients, never, Bindings | PlatformEnv> = Layer.effect(
    AwsClients,
    Effect.gen(function* () {
      const { region } = yield* Bindings;
      const env = yield* PlatformEnv;
      const config = { region, ...(env.endpoint ? { endpoint: env.endpoint } : {}) };
      const ddb = DynamoDBDocumentClient.from(new DynamoDBClient(config), {
        marshallOptions: { removeUndefinedValues: true, convertClassInstanceToMap: true },
      });
      const lazy = <A>(make: () => Promise<A>) => Effect.cached(Effect.promise(make));
      return AwsClients.of({
        ddb: Effect.succeed(ddb),
        sqs: yield* lazy(async () => new (await import('@aws-sdk/client-sqs')).SQSClient(config)),
        events: yield* lazy(
          async () => new (await import('@aws-sdk/client-eventbridge')).EventBridgeClient(config),
        ),
        s3: yield* lazy(
          async () =>
            new (await import('@aws-sdk/client-s3')).S3Client({
              ...config,
              ...(env.endpoint ? { forcePathStyle: true } : {}),
              // By default the SDK adds a CRC32 checksum to every upload, and a presigned PUT carries the
              // one of the empty body it was signed with (`x-amz-checksum-crc32=AAAAAA==`), which isn't the
              // browser's file's. Only when an operation requires one, as S3 itself does.
              requestChecksumCalculation: 'WHEN_REQUIRED',
            }),
        ),
        ssm: yield* lazy(async () => new (await import('@aws-sdk/client-ssm')).SSMClient(config)),
        lambda: yield* lazy(async () => new (await import('@aws-sdk/client-lambda')).LambdaClient(config)),
        scheduler: yield* lazy(
          async () => new (await import('@aws-sdk/client-scheduler')).SchedulerClient(config),
        ),
        cognito: yield* lazy(
          async () =>
            new (await import('@aws-sdk/client-cognito-identity-provider')).CognitoIdentityProviderClient(
              config,
            ),
        ),
        sesv2: yield* lazy(async () => new (await import('@aws-sdk/client-sesv2')).SESv2Client(config)),
      });
    }),
  );

  /**
   * Clients whose `send` answers with `fakes[name](command, options)` (a
   * thrown or rejected value is the call's error), for tests. Using a client
   * without a fake is a defect naming it.
   */
  static readonly layerFake = (fakes: {
    readonly [K in ClientName]?: (
      command: AwsCommand,
      options?: { readonly abortSignal?: AbortSignal },
    ) => unknown;
  }): Layer.Layer<AwsClients> =>
    Layer.succeed(
      AwsClients,
      AwsClients.of(
        Object.fromEntries(
          (Object.keys(clientNames) as ClientName[]).map((name) => {
            const fake = fakes[name];
            return [
              name,
              fake
                ? Effect.succeed({
                    send: async (command: AwsCommand, options?: { readonly abortSignal?: AbortSignal }) =>
                      fake(command, options),
                  })
                : Effect.die(new Error(`the test gave no fake ${name} client (AwsClients.layerFake)`)),
            ];
          }),
        ) as unknown as AwsClients['Service'],
      ),
    );
}

const clientNames: Record<ClientName, true> = {
  ddb: true,
  sqs: true,
  events: true,
  s3: true,
  ssm: true,
  lambda: true,
  scheduler: true,
  cognito: true,
  sesv2: true,
};

/** A failed AWS call: the SDK's error, which callers sort into what they expect and defects. */
export class AwsError extends Data.TaggedError('AwsError')<{ readonly cause: unknown }> {
  /** The AWS SDK's name for it, e.g. `ConditionalCheckFailedException`. */
  get code(): string {
    const name = Predicate.hasProperty(this.cause, 'name') ? this.cause.name : undefined;
    return Predicate.isString(name) ? name : '';
  }
}

/**
 * An AWS SDK call that interrupting its fiber aborts (a client that went
 * away, `Effect.timeout`), instead of leaving it running.
 */
export const aws = <A>(call: (signal: AbortSignal) => Promise<A>): Effect.Effect<A, AwsError> =>
  Effect.tryPromise({ try: (signal) => call(signal), catch: (cause) => new AwsError({ cause }) });

/** Whether an AWS call failed with one of `codes`. */
export const isAwsError =
  (...codes: ReadonlyArray<string>) =>
  (error: unknown): error is AwsError =>
    error instanceof AwsError && codes.includes(error.code);

/** Recovers from the AWS failures named `codes` with `f`; other failures pass through. */
export const catchAws =
  <A2, E2, R2>(codes: ReadonlyArray<string>, f: (error: AwsError) => Effect.Effect<A2, E2, R2>) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A | A2, E | E2, R | R2> =>
    self.pipe(
      Effect.catch((e): Effect.Effect<A2, E | E2, R2> =>
        e instanceof AwsError && codes.includes(e.code) ? f(e) : Effect.fail(e),
      ),
    );

/** Any AWS failure the caller didn't expect is a defect, with the SDK's own error. */
export const orDieAws = <A, E, R>(
  self: Effect.Effect<A, E | AwsError, R>,
): Effect.Effect<A, Exclude<E, AwsError>, R> =>
  Effect.catchIf(
    self,
    (e): e is AwsError => e instanceof AwsError,
    (e) => Effect.die(e.cause),
  ) as Effect.Effect<A, Exclude<E, AwsError>, R>;
