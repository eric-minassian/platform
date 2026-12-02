/**
 * Feature flags' rules on a stage, and experiments on them. Flags are
 * declared in `plat.config.ts`; who gets what changes here without a deploy,
 * and reaches servers and browsers within half a minute.
 */
import {
  BOOLEAN_VARIANTS,
  Experiment,
  ExperimentResults,
  ExperimentsResponse,
  type FlagState,
  FlagSummary,
  FlagsResponse,
  type UpdateFlagRequest,
} from '@ericminassian/platform-core';
import type { Command } from 'commander';
import { Effect } from 'effect';
import pc from 'picocolors';
import { Api } from '../api.ts';
import { targetApp, targetStage } from '../runtime/project.ts';
import { CliError, EXIT, Output, table } from '../util/output.ts';
import { confirmByTyping } from '../util/prompt.ts';
import { shortTime } from '../util/time.ts';
import { formatStep, parseStep } from './analytics.ts';
import { action, collect, type CommonOpts, usage, withTarget } from './common.ts';

// ---------------------------------------------------------------- parsing

/** A percentage option, 0 to 100. */
export function percent(value: string, option: string): Effect.Effect<number, CliError> {
  const n = Number(value);
  if (value.trim() === '' || !Number.isFinite(n) || n < 0 || n > 100)
    return Effect.fail(usage(`${option} takes a percentage from 0 to 100`));
  return Effect.succeed(n);
}

/** What a viewer types for an on/off flag's variants: on and off, as well as true and false. */
export function variantOf(flag: Pick<FlagSummary, 'variants'>, value: string): string {
  if (flag.variants) return value;
  if (value === 'on') return 'true';
  if (value === 'off') return 'false';
  return value;
}

/**
 * `--user who=variant` flags over a flag's current overrides (the API
 * replaces them): an empty variant removes that user. Emails and hashes are
 * lowercase, as the API keeps them.
 */
export function mergeUsers(
  flag: Pick<FlagSummary, 'variants'>,
  current: Readonly<Record<string, string>> | undefined,
  pairs: readonly string[],
): Effect.Effect<Record<string, string>, CliError> {
  const users: Record<string, string> = { ...current };
  for (const pair of pairs) {
    const at = pair.indexOf('=');
    const who = pair.slice(0, Math.max(at, 0)).trim().toLowerCase();
    if (at <= 0 || !who)
      return Effect.fail(usage(`--user expects <email or user hash>=<variant>, got "${pair}"`));
    const variant = pair.slice(at + 1).trim();
    if (variant) users[who] = variantOf(flag, variant);
    else delete users[who];
  }
  return Effect.succeed(users);
}

/** `--split a=50,b=50`: weights by variant. */
export function parseSplit(value: string): Effect.Effect<Record<string, number>, CliError> {
  const split: Record<string, number> = {};
  for (const part of value
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)) {
    const at = part.indexOf('=');
    const weight = Number(part.slice(at + 1));
    if (at <= 0 || part.slice(at + 1).trim() === '' || !Number.isFinite(weight) || weight < 0)
      return Effect.fail(usage(`--split expects variant=weight pairs separated by commas, got "${part}"`));
    split[part.slice(0, at).trim()] = weight;
  }
  if (Object.keys(split).length < 2) return Effect.fail(usage('--split names at least two variants'));
  return Effect.succeed(split);
}

// ---------------------------------------------------------------- formatting

const variantsOf = (f: Pick<FlagState, 'variants'>) => f.variants ?? BOOLEAN_VARIANTS;

/** The variant units in the rollout get without a split: `serve`, else `true` or the second variant. */
export const servedOf = (s: FlagState): string =>
  s.serve && variantsOf(s).includes(s.serve) ? s.serve : (variantsOf(s)[1] ?? variantsOf(s)[0]!);

const weights = (split: Readonly<Record<string, number>>) =>
  Object.entries(split)
    .map(([v, w]) => `${v} ${w}`)
    .join(' · ');

/** What units in a flag's rollout get: its split, or the one variant served. */
function serves(s: FlagState): string {
  return s.split && Object.keys(s.split).length ? weights(s.split) : servedOf(s);
}

/** `plat flags`: every flag with its rules, the last day's exposures by variant, and a running experiment. */
export function formatFlags(flags: readonly FlagSummary[], stage: string): string {
  if (flags.length === 0)
    return pc.dim(`(no flags on ${stage}; declare them in plat.config.ts \`flags\` and deploy)`);
  return table(
    flags.map((f) => ({
      flag: f.declared ? f.name : `${f.name} ${pc.yellow('(undeclared)')}`,
      state: f.state.enabled ? pc.green('on') : pc.dim('off'),
      rollout: `${f.state.rollout}%`,
      serves: f.state.enabled ? serves(f.state) : pc.dim(variantsOf(f.state)[0]),
      overrides: Object.keys(f.state.users ?? {}).length || '',
      'exposures, 24h': Object.keys(f.exposures).length ? weights(f.exposures) : '',
      experiment: f.state.experiment?.id ?? '',
    })),
  );
}

/** A flag after a change, in a sentence. */
export function describeFlag(f: FlagSummary, stage: string): string {
  const s = f.state;
  const fallback = variantsOf(s)[0]!;
  const rules = !s.enabled
    ? `off: everyone gets ${fallback}`
    : `on: ${s.rollout}% get ${serves(s)}${s.rollout < 100 ? `, the rest ${fallback}` : ''}`;
  const pinned = Object.keys(s.users ?? {}).length;
  return `${f.name} on ${stage} is ${rules}${pinned ? `; ${pinned} ${pinned === 1 ? 'user' : 'users'} pinned` : ''}`;
}

export function formatExperiments(experiments: readonly Experiment[], stage: string): string {
  if (experiments.length === 0)
    return pc.dim(`(no experiments on ${stage}; start one with \`plat experiments start\`)`);
  return table(
    experiments.map((x) => ({
      id: x.id,
      flag: x.flag,
      status: x.status === 'running' ? pc.green('running') : pc.dim('stopped'),
      goal: formatStep(x.goal),
      split: weights(x.split),
      rollout: `${x.rollout}%`,
      started: `${shortTime(x.startedAt)} by ${x.startedBy}`,
      outcome: x.status === 'running' ? '' : x.shipped ? `shipped ${x.shipped}` : 'flag turned off',
    })),
  );
}

const pct = (n: number | null, digits = 1) => (n === null ? '-' : `${(n * 100).toFixed(digits)}%`);
const signed = (n: number, digits = 1) => `${n >= 0 ? '+' : '-'}${Math.abs(n * 100).toFixed(digits)}`;

/** An experiment's results: each variant against the control, and whether it's decided. */
export function formatExperimentResults(r: ExperimentResults): string {
  const x = r.experiment;
  const head = [
    pc.bold(`${x.id} on ${x.flag}`),
    pc.dim(
      [
        x.status === 'running'
          ? `running since ${shortTime(x.startedAt)}`
          : `stopped ${x.stoppedAt ? shortTime(x.stoppedAt) : ''}`.trim(),
        `goal ${formatStep(x.goal)}`,
        `${x.rollout}% of units`,
      ].join(' · '),
    ),
  ];
  const rows = table(
    r.variants.map((v) => {
      const control = v.variant === r.control;
      return {
        variant: control ? `${v.variant} ${pc.dim('(control)')}` : v.variant,
        exposed: v.exposed,
        converted: v.converted,
        rate: pct(v.rate),
        lift: v.lift === null ? '-' : `${signed(v.lift)}%`,
        '95% interval': v.interval ? `${signed(v.interval.low)} to ${signed(v.interval.high)} pts` : '-',
        'chance to beat control': pct(v.chanceToBeatControl),
      };
    }),
  );
  const leader = r.variants.find(
    (v) => v.chanceToBeatControl !== null && (v.chanceToBeatControl > 0.95 || v.chanceToBeatControl < 0.05),
  );
  const verdict = r.decided
    ? `decided: ${leader ? `${leader.variant} ${leader.chanceToBeatControl! > 0.5 ? 'beats' : 'does worse than'} ${r.control}` : 'a variant is clear of the control'}`
    : 'not decided: no variant is above 95% or below 5% to beat the control with 100 units in each';
  const outcome =
    x.status === 'stopped'
      ? [x.shipped ? `shipped ${x.shipped} to everyone` : `${x.flag} was turned off`]
      : [];
  return [
    ...head,
    '',
    rows,
    '',
    r.decided ? pc.green(verdict) : pc.dim(verdict),
    ...outcome.map((o) => pc.dim(o)),
    ...(r.sampled !== undefined && r.sampled < 1
      ? [pc.dim(`sampled: ${pct(r.sampled, 0)} of sessions`)]
      : []),
  ].join('\n');
}

// ---------------------------------------------------------------- commands

type SetOpts = CommonOpts & {
  on?: boolean;
  off?: boolean;
  rollout?: string;
  serve?: string;
  user?: string[];
};

/** The change `flags set` asks for, over the flag as it is (read only when a value needs its variants). */
export const flagChange = Effect.fnUntraced(function* (
  opts: SetOpts,
  flag: Pick<FlagSummary, 'variants' | 'state'> | undefined,
): Effect.fn.Return<UpdateFlagRequest, CliError> {
  if (opts.on && opts.off) return yield* usage('--on and --off contradict each other');
  const change: UpdateFlagRequest = {
    ...(opts.on ? { enabled: true } : opts.off ? { enabled: false } : {}),
    ...(opts.rollout !== undefined ? { rollout: yield* percent(opts.rollout, '--rollout') } : {}),
    ...(opts.serve !== undefined ? { serve: flag ? variantOf(flag, opts.serve) : opts.serve } : {}),
    ...(opts.user?.length ? { users: yield* mergeUsers(flag ?? {}, flag?.state.users, opts.user) } : {}),
  };
  if (Object.keys(change).length === 0)
    return yield* usage('nothing to change: give --on, --off, --rollout, --serve or --user');
  return change;
});

export function registerFlags(program: Command): void {
  const flags = program
    .command('flags')
    .description("feature flags' rules on a stage: who gets which variant");

  // The default subcommand, so `plat flags --stage pr-3` lists; options on `flags` itself would
  // swallow the same options given to its subcommands.
  withTarget(
    flags.command('list', { isDefault: true }).description('every flag with its rules and exposures'),
  ).action(
    action(
      Effect.fn('flags.list')(function* () {
        const r = yield* (yield* Api).flags.list({
          params: { app: yield* targetApp },
          query: { stage: yield* targetStage },
        });
        yield* (yield* Output).encoded(FlagsResponse, r, (v) => formatFlags(v.flags, v.stage));
      }),
    ),
  );

  withTarget(
    flags
      .command('set <name>')
      .description("change a flag's rules; what isn't given keeps its value")
      .option('--on', 'turn it on: units in the rollout get the served variant')
      .option('--off', 'turn it off: everyone gets the default')
      .option('--rollout <pct>', 'share of units, 0 to 100, in the rollout')
      .option('--serve <variant>', 'the variant units in the rollout get (on or off for an on/off flag)')
      .option(
        '--user <who=variant>',
        'pin a user, by email or user hash, to a variant; an empty variant unpins (repeatable)',
        collect,
      ),
  ).action(
    action(
      Effect.fn('flags.set')(function* (name: string, opts: SetOpts) {
        const api = yield* Api;
        const out = yield* Output;
        const app = yield* targetApp;
        const stage = yield* targetStage;
        const query = { stage };
        // Variants and the current overrides come from the flag itself; the API replaces the overrides whole.
        const current =
          opts.serve !== undefined || opts.user?.length
            ? (yield* api.flags.list({ params: { app }, query })).flags.find((f) => f.name === name)
            : undefined;
        if ((opts.serve !== undefined || opts.user?.length) && !current)
          return yield* new CliError(`no flag ${name} on ${stage}`, {
            hint: 'see `plat flags`',
            exitCode: EXIT.notFound,
          });
        const change = yield* flagChange(opts, current);
        const updated = yield* api.flags.update({ params: { app, flag: name }, query, payload: change });
        yield* out.encoded(FlagSummary, updated, (f) => `${pc.green('✓')} ${describeFlag(f, stage)}`);
        const s = updated.state;
        return yield* !out.json && s.enabled && s.rollout === 0 && !s.split
          ? out.warn(
              `${name} is on with a 0% rollout, so only pinned users get ${servedOf(s)}; add --rollout`,
            )
          : Effect.void;
      }),
    ),
  );

  withTarget(
    flags
      .command('rm <name>')
      .description('delete the rules of a flag the live deployment no longer declares')
      .option('--yes', 'skip the confirmation prompt'),
  ).action(
    action(
      Effect.fn('flags.rm')(function* (name: string, opts: CommonOpts & { yes?: boolean }) {
        const app = yield* targetApp;
        const stage = yield* targetStage;
        yield* confirmByTyping(`delete ${name}'s rules on ${stage}?`, name, opts.yes);
        yield* (yield* Api).flags.remove({ params: { app, flag: name }, query: { stage } });
        yield* (yield* Output).result(
          { flag: name, stage, deleted: true },
          () => `${pc.green('✓')} deleted ${name}'s rules on ${stage}`,
        );
      }),
    ),
  );

  const experiments = program
    .command('experiments')
    .description('experiments on flags: their results, starting and stopping them');

  withTarget(
    experiments
      .command('list [id]', { isDefault: true })
      .description("the stage's experiments, running and past; with an id, its results"),
  ).action(
    action(
      Effect.fn('experiments.list')(function* (id: string | undefined) {
        const api = yield* Api;
        const out = yield* Output;
        const app = yield* targetApp;
        const stage = yield* targetStage;
        const query = { stage };
        if (id) {
          const r = yield* api.flags.experiment({ params: { app, id }, query });
          yield* out.encoded(ExperimentResults, r, formatExperimentResults);
          return;
        }
        const r = yield* api.flags.experiments({ params: { app }, query });
        yield* out.encoded(ExperimentsResponse, r, (v) => formatExperiments(v.experiments, stage));
      }),
    ),
  );

  withTarget(
    experiments
      .command('start <flag>')
      .description('start an experiment on a flag: units are reshuffled and split across its variants')
      .requiredOption(
        '--goal <step>',
        'what counts as a conversion: event:<name> (a declared event) or page:<route>',
      )
      .option(
        '--split <weights>',
        'weights by variant, e.g. control=50,cheap=50 (false and true for an on/off flag; default: equal)',
      )
      .option('--rollout <pct>', 'share of units in the experiment, the rest get the default (default: 100)'),
  ).action(
    action(
      Effect.fn('experiments.start')(function* (
        flag: string,
        opts: CommonOpts & { goal: string; split?: string; rollout?: string },
      ) {
        const goal = yield* parseStep(opts.goal, '--goal');
        const split = opts.split === undefined ? undefined : yield* parseSplit(opts.split);
        const rollout = opts.rollout === undefined ? undefined : yield* percent(opts.rollout, '--rollout');
        const x = yield* (yield* Api).flags.startExperiment({
          params: { app: yield* targetApp, flag },
          query: { stage: yield* targetStage },
          payload: {
            goal,
            ...(rollout === undefined ? {} : { rollout }),
            ...(split ? { split } : {}),
          },
        });
        yield* (yield* Output).encoded(
          Experiment,
          x,
          (v) =>
            `${pc.green('✓')} started ${v.id} on ${v.flag}: ${weights(v.split)}, goal ${formatStep(v.goal)}`,
        );
      }),
    ),
  );

  withTarget(
    experiments
      .command('stop <id>')
      .description('stop an experiment: ship a variant to everyone, or without --ship turn the flag off')
      .option('--ship <variant>', 'the variant everyone gets from now on (true for an on/off flag)'),
  ).action(
    action(
      Effect.fn('experiments.stop')(function* (id: string, opts: CommonOpts & { ship?: string }) {
        const x = yield* (yield* Api).flags.stopExperiment({
          params: { app: yield* targetApp, id },
          query: { stage: yield* targetStage },
          payload: opts.ship ? { ship: opts.ship } : {},
        });
        yield* (yield* Output).encoded(
          Experiment,
          x,
          (v) =>
            `${pc.green('✓')} stopped ${v.id}: ${v.shipped ? `everyone gets ${v.shipped}` : `${v.flag} is off`}`,
        );
      }),
    ),
  );
}
