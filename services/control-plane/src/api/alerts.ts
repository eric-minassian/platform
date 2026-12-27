/** Alert rules of an app's stages, and their state changes. The evaluator is alerts/evaluator.ts. */
import {
  type AlertRule,
  type AlertRuleInput,
  checkAlertThreshold,
  checkSeriesQuery,
  newId,
} from '@ericminassian/platform-core';
import { BadRequest, NotFound, PlatformApi } from '@ericminassian/platform-core/platform-api';
import { Clock, DateTime, Effect, Option } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';
import { canonical } from '../diff.ts';
import { Activity } from '../repos/activity.ts';
import { AlertRules } from '../repos/alert-rules.ts';
import { Stages } from '../repos/stages.ts';
import { parseRange } from '../telemetry/query.ts';
import { Access, stageIn, stageOf } from './access.ts';
import { alertEvent, roomForRule } from './changes.ts';

/**
 * Whether new settings make a rule's state meaningless: another stage, query
 * or condition watches something else, so it starts over in `no_data` (pure).
 */
export function resetsState(rule: AlertRuleInput, next: AlertRuleInput): boolean {
  return (
    rule.stage !== next.stage ||
    canonical(rule.query) !== canonical(next.query) ||
    canonical(rule.condition) !== canonical(next.condition)
  );
}

export const AlertsLive = HttpApiBuilder.group(
  PlatformApi,
  'alerts',
  Effect.fn(function* (handlers) {
    const access = yield* Access;
    const activity = yield* Activity;
    const rules = yield* AlertRules;
    const stageRepo = yield* Stages;

    /**
     * A rule's settings, checked: a valid stage name, a query a rule can watch, and a threshold its
     * unit can take (the CLI and API skip the console's editor, which holds the same range).
     */
    const checked = Effect.fnUntraced(function* (input: AlertRuleInput) {
      const stage = yield* stageIn(input.stage);
      const problem =
        checkSeriesQuery(input.query, { alert: true }) ??
        checkAlertThreshold(input.query, input.condition.threshold);
      if (problem) return yield* BadRequest.of(problem);
      return { ...input, stage };
    });

    const found = Effect.fnUntraced(function* (app: string, id: string) {
      const rule = yield* rules.get(app, id);
      if (Option.isNone(rule)) return yield* NotFound.of(`alert rule ${id}`);
      return rule.value;
    });

    return handlers.handleAll({
      list: Effect.fn('alerts.list')(function* ({ params, query }) {
        const { app } = yield* access.memberApp(params.app);
        const stage = query.stage === undefined ? undefined : stageOf(query.stage);
        const all = yield* rules.list(app.name);
        return stage ? all.filter((r) => r.stage === stage) : all;
      }),

      create: Effect.fn('alerts.create')(function* ({ params, payload }) {
        const { app, member } = yield* access.memberApp(params.app);
        const input = yield* checked(payload);
        yield* roomForRule(rules, app.name);
        const now = DateTime.formatIso(yield* DateTime.now);
        const rule: AlertRule = {
          id: newId('a'),
          app: app.name,
          ...input,
          state: 'no_data',
          stateSince: now,
          createdBy: member.github,
          createdAt: now,
          updatedAt: now,
        };
        yield* rules.create(rule);
        yield* activity.record(app.name, { actor: member.github, ...alertEvent(undefined, rule) });
        return rule;
      }),

      update: Effect.fn('alerts.update')(function* ({ params, payload }) {
        const { app, member } = yield* access.memberApp(params.app);
        const input = yield* checked(payload);
        const current = yield* found(app.name, params.id);
        const now = DateTime.formatIso(yield* DateTime.now);
        const reset = resetsState(current, input);
        const updated = yield* rules.update(app.name, params.id, {
          ...input,
          updatedAt: now,
          ...(reset ? { state: 'no_data', stateSince: now, value: undefined, evaluatedAt: undefined } : {}),
        });
        if (Option.isNone(updated)) return yield* NotFound.of(`alert rule ${params.id}`);
        yield* activity.record(app.name, { actor: member.github, ...alertEvent(current, updated.value) });
        return updated.value;
      }),

      remove: Effect.fn('alerts.remove')(function* ({ params }) {
        const { app, member } = yield* access.memberApp(params.app);
        const rule = yield* found(app.name, params.id);
        yield* rules.remove(app.name, params.id).pipe(
          Effect.filterOrFail(
            (removed) => removed,
            () => NotFound.of(`alert rule ${params.id}`),
          ),
        );
        yield* activity.record(app.name, { actor: member.github, ...alertEvent(rule, undefined) });
      }),

      history: Effect.fn('alerts.history')(function* ({ params, query }) {
        const { app } = yield* access.memberApp(params.app);
        const range = parseRange({ ...query, range: query.range ?? '7d' }, yield* Clock.currentTimeMillis);
        // Every stage that has or had rules: the app's stages, and those its rules name.
        const stages =
          query.stage !== undefined
            ? [stageOf(query.stage)]
            : [
                ...new Set([
                  ...(yield* stageRepo.list(app.name)).map((s) => s.stage),
                  ...(yield* rules.list(app.name)).map((r) => r.stage),
                ]),
              ];
        const perStage = yield* Effect.forEach(
          stages,
          (stage) => rules.history(app.name, stage, range.from, range.to),
          { concurrency: 4 },
        );
        return {
          events: perStage
            .flat()
            .toSorted((a, b) => b.ts.localeCompare(a.ts) || b.rule.localeCompare(a.rule)),
        };
      }),
    });
  }),
);
