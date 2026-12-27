/**
 * What needs attention on an app (`issues`) and what changed on it (`activity`), and putting a change
 * back as it was.
 */
import {
  ACTIVITY_GROUPS,
  type ActivityEvent,
  type AlertRule,
  type AlertRuleInput,
  type FlagState,
  MAX_ALERT_RULES_PER_APP,
} from '@ericminassian/platform-core';
import {
  BadRequest,
  Conflict,
  LimitReached,
  NotFound,
  PlatformApi,
} from '@ericminassian/platform-core/platform-api';
import { DateTime, Effect, Option, Schema } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';
import { DataBrowser, type DocumentChange } from '../data.ts';
import { canonical, changesBetween } from '../diff.ts';
import { Flags } from '../flags.ts';
import { Issues } from '../issues.ts';
import type { DeploymentSummary, FlagItem } from '../records.ts';
import { Activity, isSortKey, type NewEvent, sortKeyOf, type Undo } from '../repos/activity.ts';
import { AlertRules } from '../repos/alert-rules.ts';
import { Deployments } from '../repos/deployments.ts';
import { StageFlags } from '../repos/stage-flags.ts';
import { Stages } from '../repos/stages.ts';
import { Access, stageOf } from './access.ts';

const DEFAULT_LIMIT = 50;
const LIMIT_MAX = 200;
/** Deployments a page of someone's changes looks through at most. */
const DEPLOYMENTS_READ_MAX = 200;

/** A deployment as a change to its app (pure). */
export const deployEvent = (d: DeploymentSummary): ActivityEvent => ({
  id: d.id,
  ts: d.createdAt,
  app: d.app,
  stage: d.stage,
  actor: d.actor,
  kind: 'deploy',
  deployment: d.id,
  ...(d.commit ? { commit: d.commit } : {}),
  ...(d.message ? { note: d.message } : {}),
  ...(d.status === 'failed' ? { failed: true } : {}),
});

/** Where a page of the merged list stopped in each of its sources: `null` once one has no more. */
const Position = Schema.Struct({
  /** The last recorded change's sort key. */
  a: Schema.optional(Schema.NullOr(Schema.String.check(Schema.makeFilter(isSortKey)))),
  /** The last deployment's id. */
  d: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isPattern(/^[\w-]{1,64}$/)))),
});
type Position = typeof Position.Type;
const Cursor = Schema.StringFromBase64Url.pipe(Schema.decodeTo(Schema.fromJsonString(Position)));
const decodeCursor = Schema.decodeUnknownEffect(Cursor);
const encodeCursor = (p: Position) => Buffer.from(JSON.stringify(p)).toString('base64url');

/** A page read from one source, newest first. */
export interface Source {
  readonly events: ReadonlyArray<ActivityEvent>;
  /** Where to go on, and the time of the last thing read: absent when there's no more. */
  readonly next?: { readonly after: string; readonly ts: string } | undefined;
}

/**
 * One page of recorded changes and deployments together, newest first (pure), and where each source
 * goes on. A source that has more says nothing of what's older than the last thing it read, so the
 * other's older events wait for the next page.
 */
export function mergePage(
  recorded: Source,
  deployed: Source,
  limit: number,
): { readonly events: ReadonlyArray<ActivityEvent>; readonly next?: Position } {
  const events: ActivityEvent[] = [];
  let r = 0;
  let d = 0;
  while (events.length < limit) {
    const a = recorded.events[r];
    const b = deployed.events[d];
    if (a && (!b || a.ts >= b.ts)) {
      if (!b && deployed.next && a.ts < deployed.next.ts) break;
      events.push(a);
      r += 1;
    } else if (b) {
      if (!a && recorded.next && b.ts < recorded.next.ts) break;
      events.push(b);
      d += 1;
    } else break;
  }
  const position = (source: Source, taken: number, after: (e: ActivityEvent) => string) => {
    if (taken === source.events.length) return source.next?.after ?? null;
    const last = source.events[taken - 1];
    // None taken: it goes on from where it was.
    return last && after(last);
  };
  const at = position(recorded, r, sortKeyOf);
  const from = position(deployed, d, (e) => e.id);
  if (at === null && from === null) return { events };
  return {
    events,
    next: { ...(at === undefined ? {} : { a: at }), ...(from === undefined ? {} : { d: from }) },
  };
}

/** What a document write changed, as its event, and what puts it back (pure). */
export function dataEvent(
  collection: string,
  changes: ReadonlyArray<DocumentChange>,
): Pick<NewEvent, 'kind' | 'target' | 'targets' | 'count' | 'changes' | 'undo'> {
  const several = changes.length > 1;
  const kind = changes.every((c) => !c.before)
    ? 'data.insert'
    : changes.every((c) => !c.after)
      ? 'data.delete'
      : 'data.update';
  return {
    kind,
    target: several ? collection : `${collection}/${changes[0]?.name ?? ''}`,
    ...(several ? { count: changes.length, targets: changes.map((c) => `${collection}/${c.name}`) } : {}),
    changes: changes.flatMap((c) =>
      changesBetween(c.before ?? {}, c.after ?? {}).map((change) =>
        several ? { ...change, path: `${c.name}.${change.path}` } : change,
      ),
    ),
    undo: { kind: 'data', collection, writes: changes.map(undoWrite).toReversed() },
  };
}

const undoWrite = ({
  key,
  before,
  after,
}: DocumentChange): Extract<Undo, { kind: 'data' }>['writes'][number] => {
  if (!before) return { op: 'delete', key, expect: after ?? {} };
  if (!after) return { op: 'insert', document: before };
  const fields = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
    (f) => changesBetween(before[f], after[f]).length > 0,
  );
  const had = fields.filter((f) => before[f] !== undefined);
  const added = fields.filter((f) => before[f] === undefined);
  return {
    op: 'update',
    key,
    ...(had.length ? { set: Object.fromEntries(had.map((f) => [f, before[f]])) } : {}),
    ...(added.length ? { remove: added } : {}),
    expect: Object.fromEntries(
      fields.flatMap((f) => (after[f] === undefined ? [] : [[f, after[f]] as const])),
    ),
  };
};

/** A flag's rules without what no one chose: its bucketing salt, and what its declaration says (pure). */
const chosen = (state: FlagState | undefined) => {
  if (!state) return undefined;
  const { salt: _salt, variants: _variants, ...rules } = state;
  return rules;
};

/** A change to a flag's rules, as its event, and what puts it back (pure). */
export const flagEvent = (
  flag: string,
  before: FlagState | undefined,
  after: FlagState | undefined,
): Pick<NewEvent, 'kind' | 'target' | 'changes' | 'undo'> => ({
  kind: after ? 'flag.update' : 'flag.remove',
  target: flag,
  changes: changesBetween(chosen(before) ?? {}, chosen(after) ?? {}),
  ...(before ? { undo: { kind: 'flag', flag, before, ...(after ? { after } : {}) } } : {}),
});

/** A rule's settings: what someone chose, without its state. */
export const ruleSettings = (rule: AlertRule): AlertRuleInput => ({
  name: rule.name,
  stage: rule.stage,
  query: rule.query,
  condition: rule.condition,
  missing: rule.missing,
  notify: rule.notify,
  enabled: rule.enabled,
});

/** A change to an alert rule, as its event, and what puts it back (pure). */
export const alertEvent = (
  before: AlertRule | undefined,
  after: AlertRule | undefined,
): Pick<NewEvent, 'kind' | 'stage' | 'target' | 'changes' | 'undo'> => {
  const rule = (after ?? before)!;
  return {
    kind: !before ? 'alert.create' : after ? 'alert.update' : 'alert.remove',
    stage: rule.stage,
    target: rule.name,
    changes: changesBetween(before ? ruleSettings(before) : {}, after ? ruleSettings(after) : {}),
    undo: { kind: 'alert', rule: rule.id, ...(before ? { before } : {}), ...(after ? { after } : {}) },
  };
};

/** Whether a flag or an alert rule is as a change left it: only then can the change be put back (pure). */
const standsAs = {
  flag: (after: FlagState | undefined, now: FlagState | undefined) => canonical(now) === canonical(after),
  alert: (after: AlertRule | undefined, now: AlertRule | undefined) =>
    canonical(now && ruleSettings(now)) === canonical(after && ruleSettings(after)),
};

/**
 * The flag or the alert rule a change was to, by a name of its own in the app; an experiment sets its flag
 * (pure).
 */
const targetOf = (event: ActivityEvent, undo: Undo | undefined): string | undefined =>
  undo?.kind === 'alert'
    ? `alert ${undo.rule}`
    : event.kind.startsWith('flag.') || event.kind.startsWith('experiment.')
      ? `flag ${stageOf(event.stage)}/${event.target ?? ''}`
      : undefined;

/** Refuses one more rule, made or put back, on an app that has as many as it may. */
export const roomForRule = (rules: AlertRules['Service'], app: string): Effect.Effect<void, LimitReached> =>
  Effect.flatMap(rules.list(app), ({ length }) =>
    length < MAX_ALERT_RULES_PER_APP
      ? Effect.void
      : Effect.fail(LimitReached.of(`an app has at most ${MAX_ALERT_RULES_PER_APP} alert rules`)),
  );

export const ChangesLive = HttpApiBuilder.group(
  PlatformApi,
  'changes',
  Effect.fn(function* (handlers) {
    const access = yield* Access;
    const activity = yield* Activity;
    const alertRules = yield* AlertRules;
    const data = yield* DataBrowser;
    const deploymentRepo = yield* Deployments;
    const flagRepo = yield* StageFlags;
    const flags = yield* Flags;
    const issues = yield* Issues;
    const stageRepo = yield* Stages;

    const stageItem = Effect.fnUntraced(function* (app: string, stage: string) {
      const found = yield* stageRepo.get(app, stage);
      if (Option.isNone(found) || found.value.status === 'destroyed')
        return yield* NotFound.of(`stage ${stage} of ${app}`);
      return found.value;
    });

    /** Deployments as events, older than the one with the id `before`; someone's alone with `actor`. */
    const deploys = Effect.fnUntraced(function* (
      app: string,
      query: {
        readonly stage?: string | undefined;
        readonly actor?: string | undefined;
        readonly before?: string | undefined;
        readonly limit: number;
      },
    ) {
      const size = query.actor === undefined ? query.limit : DEPLOYMENTS_READ_MAX;
      const page = yield* deploymentRepo.list(app, size, query.stage, query.before);
      // One whose files never all arrived changed nothing.
      const mine = page.filter(
        (d) => d.status !== 'awaiting_upload' && (query.actor === undefined || d.actor === query.actor),
      );
      const events = mine.slice(0, query.limit).map(deployEvent);
      const last = mine.length > query.limit ? mine[query.limit - 1] : page.length === size && page.at(-1);
      return { events, ...(last ? { next: { after: last.id, ts: last.createdAt } } : {}) } satisfies Source;
    });

    const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

    /**
     * The changes that can still be put back, as they are now: one to a flag or a rule that has changed
     * again since can't be, though it may have been changed back to the same. A document's is only
     * checked when it's asked for, being any number of reads.
     */
    const standing = Effect.fnUntraced(function* (
      app: string,
      events: ReadonlyArray<ActivityEvent>,
      undos: ReadonlyMap<string, Undo>,
    ) {
      const undoOf = (event: ActivityEvent) =>
        event.revert === 'available' ? undos.get(event.id) : undefined;
      const flagStages = new Set(
        events.flatMap((e) => (undoOf(e)?.kind === 'flag' ? [stageOf(e.stage)] : [])),
      );
      const [states, rules] = yield* Effect.all(
        [
          Effect.forEach(
            flagStages,
            (stage) =>
              Effect.map(flagRepo.list(app, stage), (items) =>
                items.map((item) => [`${stage}/${item.name}`, item.state] as const),
              ),
            { concurrency: 'unbounded' },
          ),
          events.some((e) => undoOf(e)?.kind === 'alert') ? alertRules.list(app) : Effect.succeed([]),
        ],
        { concurrency: 'unbounded' },
      );
      const flagNow = new Map(states.flat());
      const ruleNow = new Map(rules.map((rule) => [rule.id, rule]));
      // Newest first: what has a change of its own since, other than one that was undone and its undoing.
      const changedAgain = new Set<string>();
      return events.map((event) => {
        const undo = undoOf(event);
        const target = targetOf(event, undos.get(event.id));
        const over = target !== undefined && changedAgain.has(target);
        if (target !== undefined && event.revert !== 'reverted' && event.revertOf === undefined)
          changedAgain.add(target);
        const stands =
          undo?.kind === 'flag'
            ? standsAs.flag(undo.after, flagNow.get(`${stageOf(event.stage)}/${undo.flag}`))
            : undo?.kind === 'alert'
              ? standsAs.alert(undo.after, ruleNow.get(undo.rule))
              : true;
        if (stands && !over) return event;
        const { revert: _revert, ...rest } = event;
        return rest;
      });
    });

    /** Refuses to put back what was changed again. */
    const changedSince = (what: string, left: unknown, now: unknown) =>
      new Conflict({
        code: 'changed',
        message: `${what} ${!now ? 'has been removed' : left ? 'has changed' : 'exists again'} since: nothing was put back`,
      });

    /** A flag's rules as they were, if they're still what the change made them. */
    const revertFlag = Effect.fnUntraced(function* (
      app: string,
      stage: string,
      by: string,
      { flag, before, after }: Extract<Undo, { kind: 'flag' }>,
    ) {
      const current = Option.getOrUndefined(yield* flagRepo.get(app, stage, flag));
      if (!standsAs.flag(after, current?.state))
        return yield* changedSince(`Flag ${flag}`, after, current?.state);
      const item: FlagItem = {
        app,
        stage,
        name: flag,
        state: before,
        updatedAt: yield* nowIso,
        updatedBy: by,
      };
      yield* flags.save(item, current).pipe(
        Effect.catchTag(
          'FlagChanged',
          () =>
            new Conflict({
              code: 'changed',
              message: `Flag ${flag} changed just now: nothing was put back`,
            }),
        ),
      );
      return flagEvent(flag, after, before);
    });

    /** An alert rule as it was; one that comes back starts over, without a state. */
    const revertAlert = Effect.fnUntraced(function* (
      app: string,
      { rule, before, after }: Extract<Undo, { kind: 'alert' }>,
    ) {
      const current = Option.getOrUndefined(yield* alertRules.get(app, rule));
      if (!standsAs.alert(after, current))
        return yield* changedSince(`Alert rule ${(after ?? before)?.name ?? rule}`, after, current);
      const now = yield* nowIso;
      const fresh = { state: 'no_data', stateSince: now, updatedAt: now } as const;
      if (!before) {
        yield* alertRules.remove(app, rule);
      } else if (current) {
        yield* alertRules.update(app, rule, {
          ...ruleSettings(before),
          ...fresh,
          value: undefined,
          evaluatedAt: undefined,
        });
      } else {
        yield* roomForRule(alertRules, app);
        const { value: _value, evaluatedAt: _at, ...kept } = before;
        yield* alertRules.create({ ...kept, ...fresh });
      }
      return alertEvent(after, before);
    });

    return handlers.handleAll({
      issues: Effect.fn('changes.issues')(function* ({ params, query }) {
        const { app } = yield* access.memberApp(params.app);
        const stages = (yield* stageRepo.list(app.name)).filter(
          (s) => query.stage === undefined || s.stage === query.stage,
        );
        return { issues: yield* issues.list(app, stages, query.status ?? 'open') };
      }),

      issue: Effect.fn('changes.issue')(function* ({ params, query }) {
        const { app } = yield* access.memberApp(params.app);
        const stage = yield* stageItem(app.name, stageOf(query.stage));
        return yield* issues.detail(app, stage, params.id);
      }),

      updateIssue: Effect.fn('changes.updateIssue')(function* ({ params, query, payload }) {
        const { app, member } = yield* access.memberApp(params.app);
        const stage = yield* stageItem(app.name, stageOf(query.stage));
        const { before, after } = yield* issues.update(app, stage, params.id, payload, member.github);
        const { action } = payload;
        yield* activity.record(app.name, {
          stage: stage.stage,
          actor: member.github,
          kind: action === 'resolve' ? 'issue.resolve' : action === 'reopen' ? 'issue.reopen' : 'issue.mute',
          target: params.id,
          note: after.title,
          changes: changesBetween(
            { status: before.status, muted: before.mute?.until },
            { status: after.status, muted: after.mute?.until },
          ),
        });
        return { issues: [after] };
      }),

      activity: Effect.fn('changes.activity')(function* ({ params, query }) {
        const { app } = yield* access.memberApp(params.app);
        const limit = Math.max(1, Math.min(query.limit || DEFAULT_LIMIT, LIMIT_MAX));
        const at: Position =
          query.cursor === undefined
            ? {}
            : yield* decodeCursor(query.cursor).pipe(
                Effect.mapError(() => BadRequest.of('the cursor is not one this API gave out')),
              );
        const { group, stage, actor, target } = query;
        const done: Source = { events: [] };
        const [recorded, deployed] = yield* Effect.all(
          [
            at.a === null
              ? Effect.succeed({ ...done, undos: new Map<string, Undo>() })
              : activity
                  .list(app.name, {
                    stage,
                    actor,
                    target,
                    kinds: group && [...ACTIVITY_GROUPS[group]],
                    // An app that had the name before this one was someone else's.
                    from: app.createdAt,
                    after: at.a,
                    limit,
                  })
                  .pipe(
                    // A row's sort key starts with its time.
                    Effect.map(({ events, undos, next }) => ({
                      events,
                      undos,
                      ...(next ? { next: { after: next, ts: next.slice(0, next.indexOf('#')) } } : {}),
                    })),
                  ),
            // A deployment is no one thing's change: a target's history has none.
            at.d === null || target !== undefined || (group !== undefined && group !== 'deploys')
              ? Effect.succeed(done)
              : deploys(app.name, { stage, actor, before: at.d, limit }),
          ],
          { concurrency: 'unbounded' },
        );
        const { events, next } = mergePage(recorded, deployed, limit);
        return {
          events: yield* standing(app.name, events, recorded.undos),
          ...(next ? { cursor: encodeCursor({ ...at, ...next }) } : {}),
        };
      }),

      revertActivity: Effect.fn('changes.revertActivity')(function* ({ params }) {
        const { app, member } = yield* access.memberApp(params.app);
        const found = yield* activity.get(app.name, params.id);
        if (Option.isNone(found) || found.value.event.ts < app.createdAt)
          return yield* NotFound.of(`change ${params.id}`);
        const { event, undo } = found.value;
        if (event.revert === 'reverted')
          return yield* new Conflict({ code: 'changed', message: 'This change has been reverted already' });
        if (!undo)
          return yield* new Conflict({
            code: 'changed',
            message:
              'This change can’t be reverted: it is of a kind that has no way back, or too large to keep',
          });
        const stage = stageOf(event.stage);
        const change = yield* undo.kind === 'data'
          ? Effect.map(
              data.write(app.name, stage, undo.collection, undo.writes, { restore: true }),
              ({ changes }) => dataEvent(undo.collection, changes),
            )
          : undo.kind === 'flag'
            ? revertFlag(app.name, stage, member.github, undo)
            : revertAlert(app.name, undo);
        const id = yield* activity.record(app.name, {
          ...(event.stage === undefined ? {} : { stage: event.stage }),
          actor: member.github,
          ...change,
          revertOf: event.id,
        });
        yield* activity.markReverted(app.name, event.id, id);
        const recorded = yield* activity.get(app.name, id);
        return { events: Option.toArray(recorded).map((r) => r.event) };
      }),
    });
  }),
);
