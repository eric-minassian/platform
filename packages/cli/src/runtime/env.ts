import { Context } from 'effect';

/** Environment variables, as `process.env` holds them. */
export type EnvRecord = Readonly<Record<string, string | undefined>>;

/**
 * The environment commands read: where credentials live, whether this is a
 * GitHub Actions run (and its OIDC token, outputs and event). `process.env`
 * unless a test provides another, so CI's own variables don't leak into tests.
 */
export const Env = Context.Reference<EnvRecord>('@ericminassian/plat/Env', {
  defaultValue: () => process.env,
});
