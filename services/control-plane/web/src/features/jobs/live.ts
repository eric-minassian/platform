/**
 * A stage's live deployment as the Jobs pages read it: what its config says of each job, and the
 * schema of what's sent to it.
 */
import {
  type HandlerSettings,
  handlerSettings,
  type JobKind,
  type ResolvedManifest,
  unloggedHandlers,
} from '@ericminassian/platform-core';
import { absurd } from 'effect';

/** A job's settings with the worker's for those it doesn't set; an `invoke` handler has none of its own. */
export interface JobConfig extends Partial<Omit<HandlerSettings, 'kind' | 'name' | 'own'>> {
  readonly schedule?: string | undefined;
  readonly timezone?: string | undefined;
  /** The worker's log keeps what each run was given. */
  readonly logged: boolean;
}

/** Whether the live config has the job. It names every handler but an `invoke` one, the worker's own code. */
const declares = (manifest: ResolvedManifest, kind: JobKind, name: string): boolean => {
  switch (kind) {
    case 'queue':
      return name in manifest.queues;
    case 'event':
      return manifest.events.includes(name);
    case 'cron':
      return name in manifest.crons;
    case 'invoke':
      return manifest.worker !== undefined;
    default:
      return absurd<never>(kind);
  }
};

/** What the job is in the live config: undefined when it isn't in it any more. */
export const configOf = (
  manifest: ResolvedManifest | undefined,
  kind: JobKind,
  name: string,
): JobConfig | undefined => {
  if (manifest === undefined || !declares(manifest, kind, name)) return undefined;
  const unlogged = unloggedHandlers(manifest);
  if (kind === 'invoke') return { logged: !unlogged.includes('invoke') };
  const { kind: _, name: __, own: ___, ...settings } = handlerSettings(manifest, kind, name);
  const cron = kind === 'cron' ? manifest.crons[name] : undefined;
  return {
    ...settings,
    ...(cron === undefined ? {} : { schedule: cron.schedule, timezone: cron.timezone }),
    logged: !unlogged.includes(`${kind}:${name}`),
  };
};

/** The JSON Schema of what's sent to it, as the config declares it. */
export const payloadSchemaOf = (
  manifest: ResolvedManifest | undefined,
  kind: JobKind,
  name: string,
): unknown =>
  kind === 'queue'
    ? manifest?.schemas?.queues[name]
    : kind === 'event'
      ? manifest?.schemas?.events[name]
      : undefined;
