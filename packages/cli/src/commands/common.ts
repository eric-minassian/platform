import { type Command, Option } from 'commander';
import { ApiClient, ApiError } from '../api.ts';
import { resolveAppName } from '../project.ts';
import { CliError, EXIT, reportError, setJsonMode } from '../util/output.ts';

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

export function apiFor(opts: CommonOpts): ApiClient {
  return new ApiClient(opts.apiUrl ? { baseUrl: opts.apiUrl } : {});
}

export function appFor(opts: CommonOpts): Promise<string> {
  return resolveAppName(opts.app);
}

/**
 * Wraps a command action: applies `--json`, turns errors into a concise
 * message + hint and a meaningful exit code.
 */
export function action<A extends unknown[]>(fn: (...args: A) => Promise<void> | void) {
  return async (...args: A) => {
    const cmd = args[args.length - 1] as Command;
    const opts = typeof cmd?.optsWithGlobals === 'function' ? cmd.optsWithGlobals() : {};
    setJsonMode(!!opts.json);
    try {
      await fn(...args);
    } catch (err) {
      process.exitCode = reportError(err);
    }
  };
}

/** A usage error: exits with `EXIT.usage`. */
export const usage = (message: string): CliError => new CliError(message, { exitCode: EXIT.usage });

/** `value` if it is one of `literals`, else a usage error naming them. */
export function oneOf<L extends string>(literals: readonly L[], value: string, flag: string): L {
  const found = literals.find((l) => l === value);
  if (found === undefined) throw usage(`${flag} is one of ${literals.join(', ')}, not "${value}"`);
  return found;
}

/** A repeatable option's values. */
export function collect(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

/**
 * Hints for a call's API errors in place of the client's generic ones (which
 * point at apps and stages), keyed by error code (`last_owner`) or HTTP status
 * (`404`); a code's wins.
 */
export async function withHints<T>(call: Promise<T>, hints: Readonly<Record<string, string>>): Promise<T> {
  try {
    return await call;
  } catch (err) {
    if (!(err instanceof ApiError)) throw err;
    const hint = hints[err.code] ?? hints[String(err.status)];
    if (hint === undefined) throw err;
    throw new CliError(err.message, { hint, exitCode: err.exitCode });
  }
}
