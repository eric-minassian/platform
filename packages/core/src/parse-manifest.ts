/**
 * `parseManifest`: a config's JSON form as the deployment it describes, or
 * `InvalidManifest` naming every issue. Its own entry
 * (`@ericminassian/platform-core/parse-manifest`): `InvalidManifest` belongs to
 * the control plane's API, which app bundles never load.
 */
import { Effect, Result } from 'effect';
import { checkManifest, manifestIssuesMessage, type ResolvedManifest } from './manifest.ts';
import { InvalidManifest } from './platform-api.ts';

export const parseManifest = (input: unknown): Effect.Effect<ResolvedManifest, InvalidManifest> =>
  Effect.suspend(() =>
    Result.match(checkManifest(input), {
      onSuccess: Effect.succeed,
      onFailure: (issues) => Effect.fail(InvalidManifest.of(manifestIssuesMessage(issues))),
    }),
  );

/** `parseManifest` for code outside Effect: throws `InvalidManifest`. */
export const parseManifestSync = (input: unknown): ResolvedManifest =>
  Result.getOrThrowWith(checkManifest(input), (issues) => InvalidManifest.of(manifestIssuesMessage(issues)));
