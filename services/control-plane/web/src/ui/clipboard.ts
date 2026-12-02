/**
 * Copying to the clipboard, one way everywhere: a trace id, a session id, a
 * log line as JSON, a database item or one of its values, a CLI command.
 * The caller says what was copied in its toast.
 */
import { Effect, Schema } from 'effect';
import { Command } from 'effect/ui';

/** Writes `text` to the clipboard; fails when the browser refuses (no focus, no permission). */
export const CopyText = Command.make('CopyText', { args: { text: Schema.String } }, ({ text }) =>
  Effect.tryPromise({
    try: () => navigator.clipboard.writeText(text),
    catch: () => 'refused' as const,
  }).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  ),
);
