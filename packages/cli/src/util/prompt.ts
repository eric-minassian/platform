import { Effect } from 'effect';
import { Stdio } from '../runtime/stdio.ts';
import { CliError, EXIT } from './output.ts';

/** Asks `question` and reads the answer typed at the terminal. */
export const prompt = (question: string): Effect.Effect<string, never, Stdio> =>
  Stdio.use((io) => io.prompt(question));

/** Ask the user to type `expected` back; `--yes` skips it, and non-interactive runs must pass it. */
export const confirmByTyping = (
  question: string,
  expected: string,
  yes?: boolean,
): Effect.Effect<void, CliError, Stdio> =>
  yes
    ? Effect.void
    : Stdio.use((io) =>
        io.isTTY
          ? io
              .prompt(`${question} type ${expected} to confirm: `)
              .pipe(
                Effect.flatMap((answer) =>
                  answer.trim() === expected
                    ? Effect.void
                    : Effect.fail(new CliError('aborted', { exitCode: EXIT.usage })),
                ),
              )
          : Effect.fail(new CliError('confirmation needed', { hint: 'pass --yes', exitCode: EXIT.usage })),
      );
