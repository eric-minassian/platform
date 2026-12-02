/**
 * The terminal a command talks to: stdout for its result, stderr for
 * progress and failures, stdin for what is piped in or typed. A service, so
 * tests capture what a command printed and say what stdin holds without
 * patching `process`.
 */
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { Context, Effect, Layer } from 'effect';

export interface StdioService {
  readonly stdout: (text: string) => Effect.Effect<void>;
  readonly stderr: (text: string) => Effect.Effect<void>;
  /** Whether stdin is a terminal (someone typing) rather than a pipe, a file or nothing. */
  readonly isTTY: boolean;
  /** Everything piped to stdin, without its final newline; empty when stdin can't be read. */
  readonly readAll: Effect.Effect<string>;
  /** Asks `question` on stderr and reads one line typed at the terminal. */
  readonly prompt: (question: string) => Effect.Effect<string>;
}

/** What a command printed and what it reads, for `Stdio.layerTest`. */
export interface TestIo {
  out: string;
  err: string;
  /** What stdin holds. */
  stdin?: string;
  isTTY?: boolean;
  /** Answers to prompts, in order. */
  answers?: string[];
}

export class Stdio extends Context.Service<Stdio, StdioService>()('@ericminassian/plat/Stdio') {
  static readonly layer: Layer.Layer<Stdio> = Layer.sync(Stdio, () =>
    Stdio.of({
      stdout: (text) => Effect.sync(() => void process.stdout.write(text)),
      stderr: (text) => Effect.sync(() => void process.stderr.write(text)),
      isTTY: process.stdin.isTTY,
      readAll: Effect.sync(() => {
        try {
          return readFileSync(0, 'utf8').replace(/\r?\n$/, '');
        } catch {
          return '';
        }
      }),
      prompt: (question) =>
        Effect.acquireUseRelease(
          Effect.sync(() => createInterface({ input: process.stdin, output: process.stderr })),
          (rl) => Effect.promise((signal) => rl.question(question, { signal })),
          (rl) => Effect.sync(() => rl.close()),
        ),
    }),
  );

  /**
   * Writes into `io` and reads stdin from it, as it is when each command
   * starts; `io` outlives the command, so tests read it after.
   */
  static layerTest(io: TestIo): Layer.Layer<Stdio> {
    return Layer.sync(Stdio, () =>
      Stdio.of({
        stdout: (text) => Effect.sync(() => void (io.out += text)),
        stderr: (text) => Effect.sync(() => void (io.err += text)),
        isTTY: io.isTTY ?? false,
        readAll: Effect.sync(() => (io.stdin ?? '').replace(/\r?\n$/, '')),
        prompt: (question) =>
          Effect.sync(() => {
            io.err += question;
            return io.answers?.shift() ?? '';
          }),
      }),
    );
  }
}
