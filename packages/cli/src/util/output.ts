import { Cause, Context, Data, Effect, Layer, Schema } from 'effect';
import pc from 'picocolors';
import { Stdio } from '../runtime/stdio.ts';

/**
 * Output conventions: human-readable by default, `--json` prints exactly one
 * JSON document on stdout (progress goes to stderr) so agents can parse it.
 */

export const EXIT = {
  ok: 0,
  error: 1,
  usage: 2,
  auth: 3,
  notFound: 4,
  deployFailed: 5,
} as const;

/**
 * A failure the command reports as a message and a hint, exiting with
 * `exitCode` (1 unless given): bad input, a refusal, a failed deployment.
 * Anything else that goes wrong is a bug, and prints with its stack.
 *
 * A `Data` error rather than a schema class: it is never decoded, and the
 * promise-based modules (dev/*, build.ts) construct it positionally.
 */
export class CliError extends Data.TaggedError('CliError')<{
  readonly message: string;
  readonly hint?: string | undefined;
  readonly exitCode: number;
}> {
  constructor(
    message: string,
    opts: { readonly hint?: string | undefined; readonly exitCode?: number } = {},
  ) {
    super({ message, hint: opts.hint, exitCode: opts.exitCode ?? EXIT.error });
  }
}

/** A thrown `CliError` as the failure, anything else thrown as a defect. */
const rethrown = (thrown: unknown): Effect.Effect<never, CliError> =>
  thrown instanceof CliError ? Effect.fail(thrown) : Effect.die(thrown);

/** Runs synchronous code that throws `CliError` for what it refuses (`initApp`, `deriveStage`). */
export const attempt = <A>(f: () => A): Effect.Effect<A, CliError> =>
  Effect.suspend(() => {
    try {
      return Effect.succeed(f());
    } catch (thrown) {
      return rethrown(thrown);
    }
  });

/**
 * Runs promise-based code (plat.config.ts loading, the build, `plat dev`)
 * that rejects with `CliError` for what it refuses. `signal` aborts when the
 * effect is interrupted.
 */
export const attemptPromise = <A>(f: (signal: AbortSignal) => Promise<A>): Effect.Effect<A, CliError> =>
  Effect.flatten(Effect.promise((signal) => f(signal).then((value) => Effect.succeed(value), rethrown)));

/** What a failed command prints: `✗ message` and the hint, or with `--json` this as `{ error }`. */
export interface ErrorReport {
  readonly message: string;
  readonly hint?: string | undefined;
  readonly exitCode: number;
}

const stepLine = (msg: string) => `${pc.cyan('›')} ${msg}`;
const successLine = (msg: string) => `${pc.green('✓')} ${msg}`;
const warnLine = (msg: string) => `${pc.yellow('!')} ${msg}`;

/** A document as `--json` prints it. */
const document = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

export interface OutputService {
  /** `--json`: the result is one JSON document on stdout. */
  readonly json: boolean;
  /** A progress or status line, on stderr so `--json` stdout stays clean. */
  readonly info: (msg: string) => Effect.Effect<void>;
  readonly step: (msg: string) => Effect.Effect<void>;
  readonly success: (msg: string) => Effect.Effect<void>;
  readonly warn: (msg: string) => Effect.Effect<void>;
  /** The command's result, made by the CLI: JSON in `--json` mode, else `human`'s text (if any). */
  readonly result: <T>(value: T, human: (v: T) => string | undefined) => Effect.Effect<void>;
  /**
   * A result the API answered, decoded with `schema`: printed with `--json`
   * as the API sent it (encoded with the same schema), else `human`'s text.
   */
  readonly encoded: <S extends Schema.ConstraintEncoder<unknown>>(
    schema: S,
    value: S['Type'],
    human: (v: S['Type']) => string | undefined,
  ) => Effect.Effect<void>;
  /** One line on stdout as it comes, e.g. a live log line. */
  readonly line: (text: string) => Effect.Effect<void>;
  /** A failure: `{ error }` on stdout with `--json`, else the message and hint on stderr. */
  readonly error: (report: ErrorReport) => Effect.Effect<void>;
  /** A bug: the cause with its stack on stderr (and with `--json`, a one-line `{ error }` on stdout). */
  readonly defect: (cause: Cause.Cause<unknown>) => Effect.Effect<void>;
}

export class Output extends Context.Service<Output, OutputService>()('@ericminassian/plat/Output') {
  static layer(opts: { readonly json: boolean }): Layer.Layer<Output, never, Stdio> {
    return Layer.effect(
      Output,
      Effect.gen(function* () {
        const io = yield* Stdio;
        const toStderr = (msg: string) => io.stderr(`${msg}\n`);
        const error = (report: ErrorReport): Effect.Effect<void> => {
          const { message, hint, exitCode } = report;
          if (opts.json) return io.stdout(document({ error: { message, hint, exitCode } }));
          return Effect.andThen(
            toStderr(`${pc.red('✗')} ${message}`),
            hint ? toStderr(`  ${pc.dim(hint)}`) : Effect.void,
          );
        };
        return Output.of({
          json: opts.json,
          info: toStderr,
          step: (msg) => toStderr(stepLine(msg)),
          success: (msg) => toStderr(successLine(msg)),
          warn: (msg) => toStderr(warnLine(msg)),
          result: (value, human) => {
            if (opts.json) return io.stdout(document(value));
            const text = human(value);
            return text ? io.stdout(`${text}\n`) : Effect.void;
          },
          encoded: (schema, value, human) => {
            if (opts.json) return io.stdout(document(Schema.encodeSync(schema)(value)));
            const text = human(value);
            return text ? io.stdout(`${text}\n`) : Effect.void;
          },
          line: (text) => io.stdout(`${text}\n`),
          error,
          defect: (cause) =>
            Effect.andThen(
              io.stderr(`${Cause.pretty(cause)}\n`),
              opts.json
                ? io.stdout(
                    document({ error: { message: messageOf(Cause.squash(cause)), exitCode: EXIT.error } }),
                  )
                : Effect.void,
            ),
        });
      }),
    );
  }

  /** `layer` on `Stdio.layerTest(io)`: what the command printed lands in `io`. */
  static layerTest(
    opts: { readonly json: boolean },
    io: Parameters<typeof Stdio.layerTest>[0],
  ): Layer.Layer<Output | Stdio> {
    return Output.layer(opts).pipe(Layer.provideMerge(Stdio.layerTest(io)));
  }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// The promise-based modules (dev/*, build.ts) print progress with these; Effect code uses `Output`.

/** Progress/status lines; stderr so `--json` stdout stays clean. */
export function info(msg: string): void {
  process.stderr.write(`${msg}\n`);
}

export function step(msg: string): void {
  info(stepLine(msg));
}

export function success(msg: string): void {
  info(successLine(msg));
}

export function warn(msg: string): void {
  info(warnLine(msg));
}

export function formatBytes(n: number): string {
  if (n < 1_000) return `${n} B`;
  if (n < 1_000_000) return `${(n / 1_000).toFixed(1)} kB`;
  if (n < 1_000_000_000) return `${(n / 1_000_000).toFixed(1)} MB`;
  return `${(n / 1_000_000_000).toFixed(2)} GB`;
}

/** Plain-text table with padded columns. */
export function table(rows: Array<Record<string, unknown>>, columns?: string[]): string {
  if (rows.length === 0) return pc.dim('(none)');
  const cols = columns ?? Object.keys(rows[0]!);
  const cell = (v: unknown): string => {
    if (typeof v === 'string') return v;
    if (typeof v === 'object' && v !== null) return JSON.stringify(v);
    // Not JSON.stringify for these: it throws on a bigint and drops a symbol.
    if (typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean' || typeof v === 'symbol')
      return v.toString();
    return '';
  };
  const widths = cols.map((c) => Math.max(c.length, ...rows.map((r) => visibleLength(cell(r[c])))));
  const line = (vals: string[]) =>
    vals.map((v, i) => v + ' '.repeat(widths[i]! - visibleLength(v))).join('  ');
  return [pc.bold(line(cols)), ...rows.map((r) => line(cols.map((c) => cell(r[c]))))].join('\n');
}

// oxlint-disable-next-line eslint/no-control-regex -- matching ANSI escape codes is the point
const ANSI = /\x1b\[[0-9;]*m/g;
function visibleLength(s: string): number {
  return s.replace(ANSI, '').length;
}

const SPARKS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];

/** Unicode sparkline; nulls render as spaces. */
export function sparkline(values: Array<number | null>): string {
  const nums = values.filter((v): v is number => v !== null && Number.isFinite(v));
  if (nums.length === 0) return '';
  const min = Math.min(...nums);
  const max = Math.max(...nums);
  return values
    .map((v) => {
      if (v === null || !Number.isFinite(v)) return ' ';
      if (max === min) return v === 0 ? SPARKS[0] : SPARKS[3];
      return SPARKS[Math.round(((v - min) / (max - min)) * (SPARKS.length - 1))];
    })
    .join('');
}
