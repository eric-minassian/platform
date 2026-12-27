/**
 * Copying to the clipboard, one way everywhere: a trace id, a session id, a
 * log line as JSON, a database item or one of its values, a CLI command.
 * The caller says what was copied in its toast.
 */
import { Effect, Schema } from 'effect';
import { Command } from 'effect/ui';

/** Whether `text` went to the clipboard: the browser may refuse (no focus, no permission). */
export const writeClipboard = (text: string): Effect.Effect<boolean> =>
  Effect.tryPromise({
    try: () => navigator.clipboard.writeText(text),
    catch: () => 'refused' as const,
  }).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

export const CopyText = Command.make('CopyText', { args: { text: Schema.String } }, ({ text }) =>
  writeClipboard(text),
);
