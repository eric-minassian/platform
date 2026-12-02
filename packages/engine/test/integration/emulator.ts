import type { PlatformRuntimeConfig } from '@ericminassian/platform-core';
import { Effect, ManagedRuntime } from 'effect';
import { inject } from 'vitest';
import {
  Aws,
  type AwsClients,
  createEngine,
  type EmulatorConnection,
  type Engine,
  type EngineLogEntry,
} from '../../src/index.ts';

/** The run's emulator (started by `setup.ts`, which also stops it) and the local platform in it. */
export interface SharedEmulator {
  conn: Pick<EmulatorConnection, 'endpoint' | 'caFile' | 'credentials' | 'region' | 'accountId'>;
  platform: PlatformRuntimeConfig;
}

declare module 'vitest' {
  export interface ProvidedContext {
    emulator?: SharedEmulator;
  }
}

const provided = inject('emulator');

/** Whether the run has the emulator (`setup.ts`): suites skip without it. */
export const hasEmulator: boolean = provided !== undefined;

/**
 * The shared emulator, and an engine of the file's own on it. Every file shares the platform, so
 * each deploys an app and stage no other file uses.
 */
export function useEmulator(opts: { log?: (e: EngineLogEntry) => void } = {}): SharedEmulator & {
  engine: Engine;
} {
  if (!provided) throw new Error('integration tests need the AWS Emulator (see setup.ts)');
  const { conn } = provided;
  const engine = createEngine({
    region: conn.region,
    emulator: { endpoint: conn.endpoint, caFile: conn.caFile, credentials: conn.credentials },
    ...(opts.log ? { log: opts.log } : {}),
  });
  const aws = ManagedRuntime.make(Aws.layerEmulator(conn));
  awsOfEngine.set(engine, {
    clients: aws.runSync(Aws.use((a) => Effect.succeed(a.clients))),
    run: (effect) => aws.runPromise(effect),
  });
  return { ...provided, engine };
}

/** The emulator's clients and a runner for drivers, beside an engine `useEmulator` made. */
export interface EmulatorAws {
  readonly clients: AwsClients;
  run<A, E>(effect: Effect.Effect<A, E, Aws>): Promise<A>;
}

const awsOfEngine = new WeakMap<Engine, EmulatorAws>();

/** The `Aws` next to `engine` (from `useEmulator`): drivers and raw SDK calls for checking what it did. */
export function awsOf(engine: Engine): EmulatorAws {
  const aws = awsOfEngine.get(engine);
  if (!aws) throw new Error('not an engine from useEmulator');
  return aws;
}
