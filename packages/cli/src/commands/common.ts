import type { EngineError } from '@ericminassian/platform-engine';
import { type Command, Option } from 'commander';
import { Cause, Effect, Layer, Option as O } from 'effect';
import { FetchHttpClient, HttpClient } from 'effect/http';
import { Api, type ApiCallError, ApiFailure, isRefusal, REFUSAL_STATUS, type Refusal } from '../api.ts';
import { Credentials } from '../credentials.ts';
import { Project } from '../runtime/project.ts';
import { Stdio } from '../runtime/stdio.ts';
import { CliError, EXIT, type ErrorReport, Output } from '../util/output.ts';

export interface CommonOpts {
  json?: boolean;
  apiUrl?: string;
  app?: string;
  stage?: string;
}

/** `--json` and `--api-url` on every command. */
export function withCommon(cmd: Command): Command {
  return cmd
    .option('--json', 'machine-readable JSON output on stdout')
    .addOption(new Option('--api-url <url>', 'platform API base URL').env('PLATFORM_API_URL'));
}

const appOption = (cmd: Command): Command =>
  cmd.option('--app <name>', 'app name (default: from plat.config.ts)');

/** `--app` (defaults to plat.config.ts) and `--stage` (defaults to prod). */
export function withTarget(cmd: Command, stageDefault: string | false = 'prod'): Command {
  appOption(cmd);
  if (stageDefault) cmd.option('--stage <stage>', 'stage', stageDefault);
  else cmd.option('--stage <stage>', 'stage');
  return withCommon(cmd);
}

/** `--app` alone, for what applies to every stage of an app. */
export function withApp(cmd: Command): Command {
  return withCommon(appOption(cmd));
}

// ---------------------------------------------------------------- running a command

/** What a command needs from outside the process: the terminal, the network and the stored login. */
export type CliRuntime = Stdio | HttpClient.HttpClient | Credentials;

/** The real terminal, `fetch` and `~/.config/plat`. */
export const liveRuntime: Layer.Layer<CliRuntime> = Layer.mergeAll(
  Stdio.layer,
  FetchHttpClient.layer,
  Credentials.layer,
);

/** What a handler may use; the bridge builds it from the command's options. */
export type CommandServices = Output | Api | Project | CliRuntime;

/**
 * What a handler may fail with; anything else is a bug (a defect). The
 * engine's errors come from `plat dev` and `plat test`, which run a stage on
 * the AWS Emulator.
 */
export type CommandError = ApiCallError | EngineError;

export interface ProgramSettings {
  /** The terminal, the network and the stored login (`liveRuntime` unless a test provides its own). */
  readonly runtime: Layer.Layer<CliRuntime>;
  /** Where plat.config.ts is looked for. */
  readonly cwd: string;
  /** Receives a failed command's exit code. */
  readonly exit: (code: number) => void;
}

const programs = new WeakMap<Command, ProgramSettings>();

/** Gives the commands under `program` these settings (`createProgram` does). */
export function configureProgram(program: Command, settings: ProgramSettings): void {
  programs.set(program, settings);
}

function settingsOf(cmd: Command): ProgramSettings {
  let root = cmd;
  while (root.parent) root = root.parent;
  return (
    programs.get(root) ?? {
      runtime: liveRuntime,
      cwd: process.cwd(),
      exit: (code) => {
        process.exitCode = code;
      },
    }
  );
}

/**
 * Wraps a command's handler: runs it once with the services its options ask
 * for (`--json`, `--api-url`, `--app`, `--stage`), and turns its failure into a concise
 * message, hint and exit code, or a bug into its cause with the stack.
 */
export function action<A extends unknown[]>(
  handler: (...args: A) => Effect.Effect<void, CommandError, CommandServices>,
) {
  return async (...args: A): Promise<void> => {
    const cmd = args[args.length - 1] as Command;
    const opts: CommonOpts = typeof cmd?.optsWithGlobals === 'function' ? cmd.optsWithGlobals() : {};
    const settings = settingsOf(cmd);
    const services = Layer.mergeAll(
      Output.layer({ json: !!opts.json }),
      Api.layer({ baseUrl: opts.apiUrl }),
      Project.layer({ cwd: settings.cwd, app: opts.app, stage: opts.stage }),
    ).pipe(
      Layer.provideMerge(settings.runtime),
      // The CLI exports no spans: a `traceparent` would hand the API, S3 and the app's own server
      // (edge checks) a parent span that doesn't exist.
      Layer.provideMerge(Layer.succeed(HttpClient.TracerPropagationEnabled, false)),
    );
    const code = await Effect.runPromise(exitCodeOf(handler(...args)).pipe(Effect.provide(services)));
    if (code !== EXIT.ok) settings.exit(code);
  };
}

/** Runs `command`, printing how it failed; the exit code. */
const exitCodeOf = <R>(
  command: Effect.Effect<void, CommandError, R>,
): Effect.Effect<number, never, R | Output> =>
  Effect.matchCauseEffect(command, {
    onSuccess: () => Effect.succeed(EXIT.ok),
    onFailure: (cause) =>
      Effect.gen(function* () {
        const out = yield* Output;
        const failure = Cause.findErrorOption(cause);
        if (O.isNone(failure)) {
          yield* out.defect(cause);
          return EXIT.error;
        }
        const report = reportOf(failure.value);
        yield* out.error(report);
        return report.exitCode;
      }),
  });

/** How the CLI has always reported an API status: who to ask, or which name to check. */
function statusReport(status: number | undefined, message: string, hint?: string): ErrorReport {
  if (status === 401)
    return {
      message,
      hint: hint ?? 'run `plat login` (or check the CI workflow has `id-token: write`)',
      exitCode: EXIT.auth,
    };
  if (status === 403)
    return {
      message,
      hint: hint ?? 'you are not allowed to do this; ask a platform admin',
      exitCode: EXIT.auth,
    };
  if (status === 404)
    return {
      message,
      hint: hint ?? 'check the app/stage name with `plat apps list` / `plat stages`',
      exitCode: EXIT.notFound,
    };
  return { message, hint, exitCode: EXIT.error };
}

/** What a failed command prints. */
export function reportOf(error: CommandError): ErrorReport {
  if (error instanceof CliError)
    return { message: error.message, hint: error.hint, exitCode: error.exitCode };
  if (isRefusal(error)) return statusReport(REFUSAL_STATUS[error._tag], error.message);
  if (error instanceof ApiFailure) return statusReport(error.status, error.message, error.hint);
  // An answer off the contract, or a request it can't encode: the library's message.
  // An engine error's message is what the engine reports, as the CLI always printed it.
  return { message: error.message, exitCode: EXIT.error };
}

// ---------------------------------------------------------------- options

/** A usage error: exits with `EXIT.usage`. */
export const usage = (message: string): CliError => new CliError(message, { exitCode: EXIT.usage });

/** `value` if it is one of `literals`, else a usage error naming them. */
export const oneOf = <L extends string>(
  literals: readonly L[],
  value: string,
  flag: string,
): Effect.Effect<L, CliError> => {
  const found = literals.find((l) => l === value);
  return found === undefined
    ? Effect.fail(usage(`${flag} is one of ${literals.join(', ')}, not "${value}"`))
    : Effect.succeed(found);
};

/**
 * A numeric option that takes a whole number (digits only), from `min`
 * (default 0) up to `max`; every count, limit and size the commands take.
 */
export const wholeNumber = (
  value: string,
  option: string,
  range: { readonly min?: number; readonly max?: number } = {},
): Effect.Effect<number, CliError> => {
  const { min = 0, max } = range;
  const n = Number(value);
  if (/^\d+$/.test(value.trim()) && n >= min && (max === undefined || n <= max)) return Effect.succeed(n);
  const bounds =
    min > 0 && max !== undefined
      ? ` from ${min} to ${max}`
      : min > 0
        ? ` of at least ${min}`
        : max !== undefined
          ? ` up to ${max}`
          : '';
  return Effect.fail(usage(`${option} takes a whole number${bounds}`));
};

/** A repeatable option's values. */
export function collect(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

/**
 * Hints for a call's refusals in place of the generic ones (which point at
 * apps and stages): by the refusal (`Forbidden`, `NotFound`, …) or by its
 * code (`last_owner`); a code's wins.
 */
export interface Hints extends Partial<Record<Refusal['_tag'], string>> {
  readonly codes?: Readonly<Record<string, string>>;
}

const TAG_OF_STATUS = new Map<number, Refusal['_tag']>(
  Object.entries(REFUSAL_STATUS).map(([tag, status]) => [status, tag as Refusal['_tag']]),
);

export const withHints =
  (hints: Hints) =>
  <A, E, R>(call: Effect.Effect<A, E, R>): Effect.Effect<A, E | CliError, R> =>
    call.pipe(
      Effect.catch((error: E): Effect.Effect<never, E | CliError> => {
        // A refusal without the API's error body still has its status.
        const tag =
          error instanceof ApiFailure && error.status !== undefined
            ? TAG_OF_STATUS.get(error.status)
            : undefined;
        const hint = isRefusal(error)
          ? (hints.codes?.[error.code] ?? hints[error._tag])
          : tag === undefined
            ? undefined
            : hints[tag];
        if (hint === undefined) return Effect.fail(error);
        const { exitCode } = reportOf(error as CommandError);
        return Effect.fail(new CliError((error as Refusal | ApiFailure).message, { hint, exitCode }));
      }),
    );
