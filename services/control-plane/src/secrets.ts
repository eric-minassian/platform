/**
 * App secrets as SSM SecureStrings. Stage values live under
 * `names.secretsPath(app, stage)`; app-wide values under `names.sharedSecretsPath(app)`
 * (the SDK prefers the stage value). Values are write-only through the API.
 */
import { ENV_NAME_PATTERN, names, type SecretInfo, TAGS } from '@ericminassian/platform-core';
import { Context, Effect, Layer, Redacted, Stream } from 'effect';
import { Aws } from './aws/clients.ts';
import { AwsError } from './aws/error.ts';
import { pagedItems } from './aws/paginate.ts';

/** SSM parameter name of a secret: the stage's value, or the app-wide one without `stage`. */
export function secretPath(app: string, name: string, stage?: string): string {
  if (!ENV_NAME_PATTERN.test(name)) throw new Error(`secret name ${name} must match ${ENV_NAME_PATTERN}`);
  return `${stage ? names.secretsPath(app, stage) : names.sharedSecretsPath(app)}${name}`;
}

export class AppSecrets extends Context.Service<
  AppSecrets,
  {
    /** Shared secrets plus the stage's overrides (names and dates, never values). */
    list(app: string, stage?: string): Effect.Effect<ReadonlyArray<SecretInfo>>;
    /** Sets the stage's value, or the app-wide one without `stage`. */
    put(app: string, name: string, value: Redacted.Redacted, stage?: string): Effect.Effect<void>;
    /** Deleting a secret that isn't set succeeds. */
    remove(app: string, name: string, stage?: string): Effect.Effect<void>;
  }
>()('@ericminassian/platform-control-plane/AppSecrets') {
  static readonly layer: Layer.Layer<AppSecrets, never, Aws> = Layer.effect(
    AppSecrets,
    Effect.gen(function* () {
      const aws = yield* Aws;

      const listPath = (path: string) =>
        pagedItems(
          (NextToken) =>
            aws.ssm.send(
              (m) => new m.GetParametersByPathCommand({ Path: path, WithDecryption: false, NextToken }),
            ),
          (page) => page.NextToken,
          (page) => page.Parameters,
        ).pipe(
          Stream.flatMap((p) =>
            p.Name
              ? Stream.make({
                  name: p.Name.slice(path.length),
                  ...(p.LastModifiedDate ? { updatedAt: p.LastModifiedDate.toISOString() } : {}),
                })
              : Stream.empty,
          ),
          Stream.runCollect,
        );

      const list = Effect.fn('AppSecrets.list')(function* (app: string, stage?: string) {
        const shared = (yield* listPath(names.sharedSecretsPath(app))).map((s): SecretInfo => ({
          ...s,
          scope: 'shared',
        }));
        const staged = stage
          ? (yield* listPath(names.secretsPath(app, stage))).map((s): SecretInfo => ({
              ...s,
              scope: 'stage',
              stage,
            }))
          : [];
        return [...staged, ...shared].toSorted((a, b) => a.name.localeCompare(b.name));
      }, Effect.orDie);

      const put = Effect.fn('AppSecrets.put')(function* (
        app: string,
        name: string,
        secret: Redacted.Redacted,
        stage?: string,
      ) {
        const Name = secretPath(app, name, stage);
        // Unwrapped only for SSM, which stores it encrypted.
        const value = Redacted.value(secret);
        // SSM accepts tags only on create (not together with Overwrite), so create first, then overwrite.
        yield* aws.ssm
          .send(
            (m) =>
              new m.PutParameterCommand({
                Name,
                Value: value,
                Type: 'SecureString',
                Tags: [
                  { Key: TAGS.managed, Value: 'true' },
                  { Key: TAGS.app, Value: app },
                  ...(stage ? [{ Key: TAGS.stage, Value: stage }] : []),
                ],
              }),
          )
          .pipe(
            Effect.catchIf(AwsError.is('ParameterAlreadyExists'), () =>
              aws.ssm.send(
                (m) =>
                  new m.PutParameterCommand({ Name, Value: value, Type: 'SecureString', Overwrite: true }),
              ),
            ),
          );
      }, Effect.orDie);

      const remove = Effect.fn('AppSecrets.remove')(function* (app: string, name: string, stage?: string) {
        yield* aws.ssm
          .send((m) => new m.DeleteParameterCommand({ Name: secretPath(app, name, stage) }))
          .pipe(Effect.catchIf(AwsError.is('ParameterNotFound'), () => Effect.void));
      }, Effect.orDie);

      return AppSecrets.of({ list, put, remove });
    }),
  );
}
