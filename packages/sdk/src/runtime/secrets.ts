import { Cache, Duration, Effect, Exit, Option, Redacted } from 'effect';
import type { SecretName } from '../register.ts';
import { Bindings } from './bindings.ts';
import { AwsClients, aws, catchAws, orDieAws } from './clients.ts';
import { sdkSpan } from './tracer.ts';

/** How long a value read from SSM serves before it's read again. */
const TTL = Duration.minutes(5);

/**
 * Secrets from SSM: the stage's value, else the app-wide shared one. Each
 * name is read once per 5 minutes however many ask at once; a failed read
 * isn't kept, so the next one tries again.
 */
export const makeSecrets = Effect.gen(function* () {
  const { app, stage, secrets } = yield* Bindings;
  const clients = yield* AwsClients;

  const read = Effect.fnUntraced(function* (path: string) {
    const ssm = yield* clients.ssm;
    const { GetParameterCommand } = yield* Effect.promise(() => import('@aws-sdk/client-ssm'));
    return yield* aws((signal) =>
      ssm.send(new GetParameterCommand({ Name: path, WithDecryption: true }), { abortSignal: signal }),
    ).pipe(
      Effect.map((out) => out.Parameter?.Value),
      catchAws(['ParameterNotFound'], () => Effect.undefined),
      orDieAws,
    );
  });

  const values = yield* Cache.makeWith(
    (name: string) =>
      read(`${secrets.path}${name}`).pipe(
        Effect.filterOrElse(
          (value) => value !== undefined,
          () => read(`${secrets.sharedPath}${name}`),
        ),
        sdkSpan('secrets.get', name),
      ),
    { capacity: 1_000, timeToLive: (exit) => (Exit.isSuccess(exit) ? TTL : Duration.zero) },
  );

  const getOptional = (name: SecretName): Effect.Effect<Option.Option<Redacted.Redacted>> =>
    Cache.get(values, name).pipe(
      Effect.map((value) => Option.map(Option.fromUndefinedOr(value), Redacted.make)),
    );

  const get = (name: SecretName): Effect.Effect<Redacted.Redacted> =>
    Effect.flatMap(getOptional(name), (value) =>
      Option.isSome(value)
        ? Effect.succeed(value.value)
        : Effect.die(
            new Error(
              `Secret ${name} is not set. Run: plat secrets set ${app} ${name} --stage ${stage}  (or without --stage for all stages)`,
            ),
          ),
    );

  return { get, getOptional };
});
