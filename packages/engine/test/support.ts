import { Effect, Fiber, Layer, Logger } from 'effect';
import { TestClock } from 'effect/testing';
import { Aws, type AwsCall, type AwsTestOptions, type EngineLogEntry, engineLogger } from '../src/index.ts';

/** A command the fake account answers: its class name (`GetFunctionConfigurationCommand`) and input. */
export type Call = AwsCall;

/** The SDK's shape of a service error, which the classifier reads. */
export const awsError = (name: string, message = name) => Object.assign(new Error(message), { name });

/**
 * Lets every fiber get as far as it can without the clock moving: the fake
 * account answers in promises, which settle across a few event-loop turns,
 * and some answers wait on real work (hashing, presigning) in libuv's thread
 * pool, which a moment of real time lets finish even on a busy machine.
 */
const turn = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
const moment = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 2)));
const settle = Effect.andThen(turn.pipe(Effect.repeat({ times: 4 })), moment).pipe(
  Effect.repeat({ times: 2 }),
);

/**
 * Waits for `fiber` on the test clock: whenever it can get no further, the
 * clock moves a second, so its polls, retries and backoffs run at once, in
 * the order their delays put them.
 */
export const finish = <A, E>(fiber: Fiber.Fiber<A, E>): Effect.Effect<A, E> =>
  Effect.gen(function* () {
    for (let tick = 0; tick < 24 * 3600; tick++) {
      yield* settle;
      if (fiber.pollUnsafe()) break;
      yield* TestClock.adjust('1 second');
    }
    return yield* Fiber.join(fiber);
  });

/** Runs `effect` to its end on the test clock (`finish`). */
export const runToEnd = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.flatMap(Effect.forkChild(effect), finish);

/** Moves the test clock a second at a time until `condition` holds (at most an hour). */
export const until = (what: string, condition: () => boolean): Effect.Effect<void> =>
  Effect.gen(function* () {
    let tick = 0;
    for (; tick < 3600 && !(yield* Effect.andThen(settle, Effect.sync(condition))); tick++)
      yield* TestClock.adjust('1 second');
    if (tick === 3600) return yield* Effect.die(new Error(`never got to ${what}`));
    return undefined;
  });

/**
 * An account in memory: `respond` answers every call, the engine's progress
 * lines land in `logs` (`<level> <msg>`), and `run` runs an engine effect on
 * it to its end on the test clock.
 */
export function fakeAws(
  respond: (call: Call) => unknown,
  { onLog, ...options }: Omit<AwsTestOptions, 'respond'> & { onLog?: (entry: EngineLogEntry) => void } = {},
) {
  const logs: string[] = [];
  const layer = Layer.mergeAll(
    Aws.layerTest({ respond, ...options }),
    Logger.layer([
      engineLogger((e) => {
        logs.push(`${e.level} ${e.msg}`);
        onLog?.(e);
      }),
    ]),
  );
  const run = <A, E>(effect: Effect.Effect<A, E, Aws>): Effect.Effect<A, E> =>
    runToEnd(Effect.provide(effect, layer));
  return { layer, logs, run };
}

/** What `effect` fails with, thrown by the function it answers: `expect(yield* rejection(e)).toThrow(/…/)`. */
export const rejection = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<() => never, A, R> =>
  Effect.map(Effect.flip(effect), (error) => () => {
    throw error instanceof Error ? error : new Error(String(error));
  });

/** A call as the SDK's command object, for fakes written against `cmd.constructor.name` and `cmd.input`. */
export const asCommand = (call: Call) => ({ constructor: { name: call.name }, input: call.input });
