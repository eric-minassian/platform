/**
 * What the SDK's tests run on: the stage's live infrastructure (its bindings,
 * environment, sessions and job delivery) over fake AWS clients, so a test
 * runs the deployed code paths and sees the commands they send.
 */
import type { Bindings as StageBindings } from '@ericminassian/platform-core';
import { Layer } from 'effect';
import { AuthSessions } from '../src/runtime/auth/index.ts';
import { Bindings, PlatformEnv } from '../src/runtime/bindings.ts';
import { type AwsCommand, AwsClients, type ClientName } from '../src/runtime/clients.ts';
import { JobDelivery } from '../src/runtime/jobs.ts';
import { testBindings } from '../src/testing.ts';

export type Fakes = {
  readonly [K in ClientName]?: (
    command: AwsCommand,
    options?: { readonly abortSignal?: AbortSignal },
  ) => unknown;
};

export interface StageOptions {
  readonly bindings?: Partial<StageBindings>;
  readonly env?: Partial<PlatformEnv['Service']>;
  readonly aws?: Fakes;
}

/** The stage's infrastructure on `testBindings(bindings)`, its AWS clients `aws`'s fakes. */
export const stage = (options: StageOptions = {}) =>
  Layer.mergeAll(AuthSessions.layer, JobDelivery.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(Bindings, testBindings(options.bindings)),
        PlatformEnv.layerTest(options.env),
        AwsClients.layerFake(options.aws ?? {}),
      ),
    ),
  );

/** In the sampled share of traces, and not. */
export const SAMPLED = '00000000000000000000000000000080';
export const UNSAMPLED = '0123456789abcdef0123456789abcdef';

/** Records the commands a fake client is sent, answering each with `answer`. */
export function recorder(answer: (command: AwsCommand) => unknown = () => ({})) {
  const sent: AwsCommand[] = [];
  return {
    sent,
    fake: (command: AwsCommand) => {
      sent.push(command);
      return answer(command);
    },
    inputs: (name?: string) =>
      sent.filter((c) => name === undefined || c.constructor.name === name).map((c) => c.input),
  };
}
