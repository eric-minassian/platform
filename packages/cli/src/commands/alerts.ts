import { readFileSync } from 'node:fs';
import {
  ALERT_METRICS,
  ALERT_WINDOWS,
  type AlertCondition,
  type AlertEvent,
  AlertHistoryResponse,
  AlertMissingData,
  AlertRule,
  AlertRuleInput,
  type AlertState,
  describeQuery,
  PROD_STAGE,
  seriesUnit,
} from '@ericminassian/platform-core';
import type { Command } from 'commander';
import { Effect, Schema, Struct } from 'effect';
import pc from 'picocolors';
import { Api } from '../api.ts';
import { givenStage, targetApp } from '../runtime/project.ts';
import { Stdio } from '../runtime/stdio.ts';
import { CliError, EXIT, Output, table } from '../util/output.ts';
import { shortTime, sinceRange } from '../util/time.ts';
import { action, type CommonOpts, usage, withTarget } from './common.ts';
import { formatSeriesValue, type SeriesFlags, seriesQueryOf } from './observe.ts';

/** The flags that make a rule's settings (`AlertRuleInput`). */
export interface AlertFlags extends Omit<SeriesFlags, 'by'> {
  name?: string;
  stage?: string;
  op?: string;
  threshold?: string;
  minutes?: string;
  missing?: string;
  notify?: boolean;
  enable?: boolean;
  disable?: boolean;
}

/**
 * A rule's settings from flags over `base` (pure): a `--file`'s, or the rule
 * being changed. What neither gives defaults to prod, `--missing ok`, and a
 * rule that notifies and is enabled; name, metric and condition must be given.
 */
export const alertRuleInputOf = Effect.fnUntraced(function* (
  flags: AlertFlags,
  base: Partial<AlertRuleInput> = {},
): Effect.fn.Return<AlertRuleInput, CliError> {
  if (flags.enable && flags.disable) return yield* usage('--enable and --disable contradict each other');
  const missing = [
    !(flags.name ?? base.name) && '--name',
    !(flags.metric ?? base.query?.metric) && '--metric',
    !(flags.op ?? base.condition?.op) && '--op',
    flags.threshold === undefined && base.condition?.threshold === undefined && '--threshold',
    !(flags.minutes ?? base.condition?.minutes) && '--minutes',
  ].filter((f): f is string => typeof f === 'string');
  if (missing.length) return yield* usage(`a rule needs ${missing.join(', ')}`);
  const queryFlags = flags.metric !== undefined || flags.stat !== undefined || Boolean(flags.filter?.length);
  const query =
    queryFlags || !base.query
      ? yield* seriesQueryOf(flags, { alert: true, ...(base.query ? { base: base.query } : {}) })
      : base.query;
  const threshold = flags.threshold === undefined ? base.condition!.threshold : Number(flags.threshold);
  if (!Number.isFinite(threshold)) return yield* usage(`--threshold is a number, not "${flags.threshold}"`);
  const minutes = flags.minutes === undefined ? base.condition!.minutes : Number(flags.minutes);
  const window = ALERT_WINDOWS.find((w) => w === minutes);
  if (window === undefined) return yield* usage(`--minutes is one of ${ALERT_WINDOWS.join(', ')}`);
  const op = flags.op ?? base.condition!.op;
  if (op !== 'above' && op !== 'below') return yield* usage(`--op is above or below, not "${op}"`);
  const missingData = flags.missing ?? base.missing ?? 'ok';
  const missingOk = AlertMissingData.literals.find((m) => m === missingData);
  if (!missingOk) return yield* usage(`--missing is one of ${AlertMissingData.literals.join(', ')}`);
  const condition: AlertCondition = { op, threshold, minutes: window };
  return {
    name: (flags.name ?? base.name)!,
    stage: flags.stage ?? base.stage ?? PROD_STAGE,
    query,
    condition,
    missing: missingOk,
    notify: flags.notify ?? base.notify ?? true,
    enabled: flags.enable ? true : flags.disable ? false : (base.enabled ?? true),
  };
});

/** A `--file` (a path, or `-` for stdin): a rule's settings as JSON. */
const readRuleFile = Effect.fnUntraced(function* (path: string) {
  const text =
    path === '-'
      ? yield* (yield* Stdio).readAll
      : yield* Effect.try({
          try: () => readFileSync(path, 'utf8'),
          catch: (err) => usage(`can't read ${path}: ${(err as Error).message}`),
        });
  const parsed = yield* Effect.try({
    try: (): unknown => JSON.parse(text),
    catch: () => usage(`${path === '-' ? 'stdin' : path} is not JSON`),
  });
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    return yield* usage('--file holds one rule: an object like `plat alerts list --json` shows');
  return yield* Schema.decodeEffect(RuleFile)(parsed).pipe(
    Effect.mapError((e) => usage(`${path === '-' ? 'stdin' : path} isn't a rule's settings: ${e.message}`)),
  );
});

/** A rule's settings as `--file` gives them: any of them, each as the API takes it. */
const RuleFile = AlertRuleInput.mapFields(Struct.map(Schema.optional));

/** What a rule watches: `5xx rate above 2% over 5 min`. */
export function describeRule(rule: Pick<AlertRuleInput, 'query' | 'condition'>): string {
  const { op, threshold, minutes } = rule.condition;
  return `${describeQuery(rule.query)} ${op} ${formatSeriesValue(threshold, seriesUnit(rule.query))} over ${minutes} min`;
}

const STATE_COLOR: Record<AlertState, (s: string) => string> = {
  alarm: pc.red,
  ok: pc.green,
  no_data: pc.dim,
};

/** `plat alerts list`: each rule with its state and last value. */
export function formatAlertRules(rules: readonly AlertRule[]): string {
  if (rules.length === 0) return pc.dim('(no alert rules; add one with `plat alerts create`)');
  return table(
    rules.map((r) => ({
      id: r.id,
      name: r.name,
      stage: r.stage,
      state: r.enabled ? STATE_COLOR[r.state](r.state) : pc.dim('off'),
      watches: describeRule(r),
      value: r.value === undefined ? '-' : formatSeriesValue(r.value, seriesUnit(r.query)),
      since: r.stateSince ? shortTime(r.stateSince) : '',
      notify: r.notify ? 'yes' : 'no',
    })),
  );
}

/** `plat alerts history`: state changes, newest first. */
export function formatAlertHistory(events: readonly AlertEvent[]): string {
  if (events.length === 0) return pc.dim('(no state changes in this range)');
  return table(
    events.map((e) => ({
      at: shortTime(e.ts),
      stage: e.stage,
      rule: e.name,
      change: `${e.from} → ${STATE_COLOR[e.to](e.to)}`,
      value: e.value === null ? 'no data' : formatSeriesValue(e.value, e.unit ?? 'count'),
      threshold: formatSeriesValue(e.threshold, e.unit ?? 'count'),
    })),
  );
}

/** The settings flags `create` and `update` share. */
function withRuleFlags(cmd: Command): Command {
  return cmd
    .option('--file <path>', 'the rule as JSON (`-` for stdin); flags given as well override it')
    .option('--name <name>', 'what the rule is called')
    .option('--metric <metric>', `what it watches: ${ALERT_METRICS.join(', ')}`)
    .option('--stat <stat>', "how the window is summarized (default: the metric's own, e.g. count or p95)")
    .option(
      '--filter <key=value>',
      'route, status, job, name (repeatable), outcome or vital',
      (value: string, previous: string[] | undefined) => [...(previous ?? []), value],
    )
    .option('--op <op>', 'above or below')
    .option('--threshold <n>', 'the value it fires past')
    .option('--minutes <n>', `the window: ${ALERT_WINDOWS.join(', ')}`)
    .option('--missing <state>', 'a window without data counts as ok, alarm, or keep (the current state)')
    .option('--notify', 'email the alerts topic when it fires and recovers (the default)')
    .option('--no-notify', "don't email")
    .option('--disable', 'stop evaluating it');
}

type RuleOpts = CommonOpts & AlertFlags & { file?: string };

export function registerAlerts(program: Command): void {
  const alerts = program
    .command('alerts')
    .description("alert rules on an app's stages: state, history, and changing them");

  withTarget(
    alerts
      .command('list', { isDefault: true })
      .description("every stage's rules (or --stage's) and their state"),
    false,
  ).action(
    action(
      Effect.fn('alerts.list')(function* () {
        const app = yield* targetApp;
        const stage = yield* givenStage;
        const rules = yield* (yield* Api).alerts.list({
          params: { app },
          query: stage === undefined ? {} : { stage },
        });
        yield* (yield* Output).encoded(Schema.Array(AlertRule), rules, formatAlertRules);
      }),
    ),
  );

  withTarget(
    withRuleFlags(alerts.command('create').description('add a rule (on prod unless --stage says otherwise)')),
    false,
  ).action(
    action(
      Effect.fn('alerts.create')(function* (opts: RuleOpts) {
        const input = yield* alertRuleInputOf(opts, opts.file ? yield* readRuleFile(opts.file) : {});
        const rule = yield* (yield* Api).alerts.create({ params: { app: yield* targetApp }, payload: input });
        yield* (yield* Output).encoded(
          AlertRule,
          rule,
          (r) => `${pc.green('✓')} created ${r.id} on ${r.stage}: ${r.name} (${describeRule(r)})`,
        );
      }),
    ),
  );

  withTarget(
    withRuleFlags(
      alerts
        .command('update <id>')
        .description('change a rule; a new stage, query or condition starts it over without data'),
    ).option('--enable', 'evaluate it again'),
    false,
  ).action(
    action(
      Effect.fn('alerts.update')(function* (id: string, opts: RuleOpts) {
        const api = yield* Api;
        const app = yield* targetApp;
        const current = (yield* api.alerts.list({ params: { app }, query: {} })).find((r) => r.id === id);
        if (!current)
          return yield* new CliError(`no alert rule ${id} on ${app}`, {
            hint: 'see `plat alerts list`',
            exitCode: EXIT.notFound,
          });
        const input = yield* alertRuleInputOf(opts, opts.file ? yield* readRuleFile(opts.file) : current);
        const rule = yield* api.alerts.update({ params: { app, id }, payload: input });
        return yield* (yield* Output).encoded(
          AlertRule,
          rule,
          (r) => `${pc.green('✓')} updated ${r.id}: ${r.name} (${describeRule(r)}), ${r.state}`,
        );
      }),
    ),
  );

  withTarget(alerts.command('delete <id>').description('remove a rule'), false).action(
    action(
      Effect.fn('alerts.delete')(function* (id: string) {
        yield* (yield* Api).alerts.remove({ params: { app: yield* targetApp, id } });
        yield* (yield* Output).result({ deleted: id }, () => `${pc.green('✓')} deleted ${id}`);
      }),
    ),
  );

  withTarget(
    alerts
      .command('history')
      .description("rules' state changes, newest first")
      .option('--since <duration>', 'how far back', '7d'),
    false,
  ).action(
    action(
      Effect.fn('alerts.history')(function* (opts: CommonOpts & { since: string }) {
        const { from, to } = yield* sinceRange(opts.since);
        const app = yield* targetApp;
        const stage = yield* givenStage;
        const r = yield* (yield* Api).alerts.history({
          params: { app },
          query: { ...(stage === undefined ? {} : { stage }), from: String(from), to: String(to) },
        });
        yield* (yield* Output).encoded(AlertHistoryResponse, r, (v) => formatAlertHistory(v.events));
      }),
    ),
  );
}
