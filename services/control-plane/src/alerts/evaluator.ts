/**
 * Alert rules, evaluated every minute (the worker's `alerts` cron). Each
 * enabled rule on a live stage reads its window from minute rollups
 * (`TelemetryQuery.seriesWindow`), moves its state with `nextAlertState`,
 * keeps a history row of every change, and emails the alerts topic when a
 * `notify` rule that nobody muted fires or recovers. A platform without rules
 * does one read.
 *
 * Writes follow change: a rule whose value and state stay the same is
 * recorded again only every `RECORD_EVERY_MS`, so a quiet app's rules cost
 * reads, not writes.
 */
import {
  type AlertEvent,
  type AlertRule,
  type AlertState,
  alertWindow,
  describeQuery,
  nextAlertState,
  seriesUnit,
} from '@ericminassian/platform-core';
import { Clock, Context, Effect, Exit, Layer, Option } from 'effect';
import { Settings } from '../config.ts';
import { AlertRules } from '../repos/alert-rules.ts';
import { Mutes } from '../repos/mutes.ts';
import { Stages } from '../repos/stages.ts';
import type { Patch } from '../repos/state.ts';
import { TelemetryQuery } from '../telemetry/query.ts';
import { AlertsTopic } from './topic.ts';

/** How often a rule whose state and value didn't change is recorded anyway, so `evaluatedAt` shows it runs. */
export const RECORD_EVERY_MS = 10 * 60_000;

/** Rules evaluated at once. */
const CONCURRENCY = 8;

export interface AlertNotification {
  readonly subject: string;
  readonly message: string;
}

export interface AlertDecision {
  readonly state: AlertState;
  /** What to record on the rule; none when nothing changed since a recent record. */
  readonly patch: Patch<AlertRule> | undefined;
  /** The history row, when the state changes. */
  readonly event: AlertEvent | undefined;
  /** The email, when a `notify` rule goes into alarm or out of it. */
  readonly notification: AlertNotification | undefined;
}

const STATE_LABEL: Record<AlertState, string> = { alarm: 'ALARM', ok: 'OK', no_data: 'NO DATA' };

export const UNIT_SUFFIX: Record<string, string> = { percent: '%', ms: 'ms', per_second: '/s' };

/** A value as an alert shows it: whole numbers as they are, others to two decimals. */
export const formatAlertValue = (v: number): string =>
  Number.isInteger(v) ? String(v) : String(Math.round(v * 100) / 100);

/** What a rule watches, as a subject line ends: `5xx rate above 2% over 5 min`. */
export function describeRule(rule: Pick<AlertRule, 'query' | 'condition'>): string {
  const { op, threshold, minutes } = rule.condition;
  const unit = UNIT_SUFFIX[seriesUnit(rule.query)] ?? '';
  return `${describeQuery(rule.query)} ${op} ${formatAlertValue(threshold)}${unit} over ${minutes} min`;
}

/** The email for a rule's change from `from` to `to` (pure). */
export function alertNotification(
  rule: AlertRule,
  from: AlertState,
  to: AlertState,
  value: number | null,
  window: { readonly to: number },
  consoleUrl: string,
): AlertNotification {
  const unit = UNIT_SUFFIX[seriesUnit(rule.query)] ?? '';
  const until = new Date(window.to).toISOString().slice(11, 16);
  const headline =
    to === 'alarm'
      ? `${rule.name} is firing.`
      : to === 'ok'
        ? `${rule.name} is back to normal.`
        : `${rule.name} has no data${from === 'alarm' ? ', so it is no longer firing' : ''}.`;
  // SNS takes a subject of at most 100 printable ASCII characters.
  const subject = `[${STATE_LABEL[to]}] ${rule.app}/${rule.stage}: ${describeRule(rule)}`
    .replace(/[^\x20-\x7e]/g, '?')
    .slice(0, 100);
  return {
    subject,
    message: [
      headline,
      '',
      `${describeQuery(rule.query)}, ${rule.condition.minutes} min to ${until} UTC: ${
        value === null ? 'no data' : `${formatAlertValue(value)}${unit}`
      }`,
      `Fires when ${rule.condition.op} ${formatAlertValue(rule.condition.threshold)}${unit}.`,
      '',
      `${consoleUrl}/apps/${rule.app}/alerts?stage=${encodeURIComponent(rule.stage)}`,
    ].join('\n'),
  };
}

/**
 * What an evaluation of `rule` at `now` that read `value` does (pure): the
 * state it moves to, what to record, the history row of a change, and the
 * email of a `notify` rule going into alarm or out of it.
 */
export function decideAlert(
  rule: AlertRule,
  value: number | null,
  now: number,
  consoleUrl: string,
): AlertDecision {
  const state = nextAlertState(rule.state, value, rule);
  const changed = state !== rule.state;
  const at = new Date(now).toISOString();
  const due =
    changed ||
    rule.value === undefined ||
    rule.value !== value ||
    !rule.evaluatedAt ||
    now - Date.parse(rule.evaluatedAt) >= RECORD_EVERY_MS;
  return {
    state,
    patch: due ? { state, value, evaluatedAt: at, ...(changed ? { stateSince: at } : {}) } : undefined,
    event: changed
      ? {
          ts: at,
          rule: rule.id,
          name: rule.name,
          stage: rule.stage,
          from: rule.state,
          to: state,
          value,
          threshold: rule.condition.threshold,
          unit: seriesUnit(rule.query),
        }
      : undefined,
    notification:
      changed && rule.notify && (state === 'alarm' || rule.state === 'alarm')
        ? alertNotification(
            rule,
            rule.state,
            state,
            value,
            alertWindow(now, rule.condition.minutes),
            consoleUrl,
          )
        : undefined,
  };
}

export class AlertEvaluator extends Context.Service<
  AlertEvaluator,
  {
    /** Evaluates every enabled rule on a live stage; fails when any of them couldn't be. */
    readonly run: Effect.Effect<{ readonly rules: number; readonly changed: number }>;
  }
>()('@ericminassian/platform-control-plane/AlertEvaluator') {
  static readonly layer: Layer.Layer<
    AlertEvaluator,
    never,
    AlertRules | AlertsTopic | Mutes | Settings | Stages | TelemetryQuery
  > = Layer.effect(
    AlertEvaluator,
    Effect.gen(function* () {
      const alerts = yield* AlertsTopic;
      const mutes = yield* Mutes;
      const rules = yield* AlertRules;
      const settings = yield* Settings;
      const stageRepo = yield* Stages;
      const telemetry = yield* TelemetryQuery;

      /** Emails the topic, unless someone muted the rule: it's still evaluated, and notifies no one. */
      const notify = Effect.fnUntraced(function* (rule: AlertRule, n: AlertNotification) {
        const mute = yield* mutes.get(rule.app, rule.stage, `alert:${rule.id}`).pipe(
          // Better one email too many than an alert nobody hears of.
          Effect.catchCause((cause) =>
            Effect.as(Effect.logWarning('could not read whether a rule is muted', cause), Option.none()),
          ),
        );
        if (Option.isNone(mute)) yield* Effect.orDie(alerts.publish(n.subject, n.message));
      });

      /** Evaluates one rule; answers whether its state changed. */
      const evaluate = Effect.fnUntraced(function* (rule: AlertRule, now: number) {
        const { from, to } = alertWindow(now, rule.condition.minutes);
        const value = yield* telemetry.seriesWindow(rule.app, rule.stage, rule.query, from, to);
        const decision = decideAlert(rule, value, now, settings.consoleUrl);
        if (!decision.patch) return false;
        // Conditional on the state read: of two overlapping runs, only one moves it and notifies.
        if (!(yield* rules.record(rule, decision.patch)) || !decision.event) return false;
        // The state has moved; a failed history row or email fails the run (each tried either way).
        const event = decision.event;
        const notification = decision.notification;
        const done = yield* Effect.all(
          [
            Effect.exit(rules.addEvent(rule.app, event)),
            Effect.exit(notification ? notify(rule, notification) : Effect.void),
          ],
          { concurrency: 2 },
        );
        yield* Exit.asVoidAll(done);
        return true;
      });

      const run = Effect.gen(function* () {
        const enabled = (yield* rules.listAll).filter((r) => r.enabled);
        if (enabled.length === 0) return { rules: 0, changed: 0 };
        const live = new Set(
          (yield* stageRepo.listAll)
            .filter((s) => s.status !== 'destroyed')
            .map((s) => `${s.app}#${s.stage}`),
        );
        const due = enabled.filter((r) => live.has(`${r.app}#${r.stage}`));
        const now = yield* Clock.currentTimeMillis;
        const results = yield* Effect.forEach(
          due,
          (rule) =>
            Effect.exit(
              evaluate(rule, now).pipe(
                Effect.tapCause((cause) =>
                  Effect.logError('could not evaluate an alert rule', cause).pipe(
                    Effect.annotateLogs({ app: rule.app, stage: rule.stage, rule: rule.id }),
                  ),
                ),
              ),
            ),
          { concurrency: CONCURRENCY },
        );
        yield* Exit.asVoidAll(results);
        return {
          rules: due.length,
          changed: results.filter((r) => Exit.isSuccess(r) && r.value).length,
        };
      }).pipe(Effect.withSpan('AlertEvaluator.run'));

      return AlertEvaluator.of({ run });
    }),
  );
}
