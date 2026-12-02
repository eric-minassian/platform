import { Effect } from 'effect';

/**
 * Succeeds with the first SIGINT or SIGTERM. Raced against a command, it
 * interrupts the command, whose finalizers then stop what it started: the
 * emulator runs in a process group of its own, so the terminal's Ctrl+C
 * never reaches it directly.
 */
export const signalled = Effect.callback<NodeJS.Signals>((resume) => {
  const on = (signal: NodeJS.Signals) => resume(Effect.succeed(signal));
  process.once('SIGINT', on);
  process.once('SIGTERM', on);
  return Effect.sync(() => {
    process.off('SIGINT', on);
    process.off('SIGTERM', on);
  });
});
