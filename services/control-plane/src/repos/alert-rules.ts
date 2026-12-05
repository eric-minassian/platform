/**
 * Alert rules and their history. A rule is an item of the state table
 * (records.ts); its state changes are rows of the telemetry table
 * (`telemetryKeys.alerts`), kept `ALERT_HISTORY_DAYS` like other telemetry.
 */
import {
  ALERT_HISTORY_DAYS,
  type AlertEvent,
  AlertRule,
  AlertState,
  telemetryKeys,
} from '@ericminassian/platform-core';
import { Context, Effect, Layer, Option, Schema, SchemaGetter, Stream } from 'effect';
import { alertRuleItem, alertRuleKey } from '../records.ts';
import { type Patch, setExpression, StateTable } from './state.ts';
import { Counter, TelemetryTable } from './telemetry.ts';

/** State changes a history read returns per stage at most, newest first. */
export const MAX_HISTORY_EVENTS = 500;

/** A history row's sort key: when, then which rule, so a range is a `BETWEEN`. */
const eventSk = (event: Pick<AlertEvent, 'ts' | 'rule'>) => `${event.ts}#${event.rule}`;

/** A state a history row names; one this code doesn't know reads as `no_data`. */
const StoredState = Schema.String.pipe(
  Schema.decodeTo(AlertState, {
    decode: SchemaGetter.transform((s) => (Schema.is(AlertState)(s) ? s : 'no_data')),
    encode: SchemaGetter.passthrough(),
  }),
  Schema.withDecodingDefault(Effect.succeed('no_data')),
);

/** `a#<app>#<stage>`, sk `<time>#<rule>`: one state change of a rule. */
export const AlertEventRow = Schema.Struct({
  sk: Schema.String,
  rule: Schema.String,
  name: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(''))),
  stage: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(''))),
  from: StoredState,
  to: StoredState,
  /** Null when the window had no data. */
  value: Schema.optional(Schema.NullOr(Schema.Finite)),
  threshold: Counter,
  unit: Schema.optional(Schema.String),
});
export type AlertEventRow = typeof AlertEventRow.Type;

/** A history row as the API shows it (pure); its time is the sort key's. */
export function toAlertEvent(row: AlertEventRow): AlertEvent {
  return {
    ts: row.sk.slice(0, row.sk.indexOf('#')),
    rule: row.rule,
    name: row.name,
    stage: row.stage,
    from: row.from,
    to: row.to,
    value: row.value ?? null,
    threshold: row.threshold,
    ...(row.unit === undefined ? {} : { unit: row.unit }),
  };
}

export class AlertRules extends Context.Service<
  AlertRules,
  {
    /** The app's rules on every stage, oldest first. */
    list(app: string): Effect.Effect<ReadonlyArray<AlertRule>>;
    /** Every app's rules: what the evaluator runs, and the apps list's counts. */
    readonly listAll: Effect.Effect<ReadonlyArray<AlertRule>>;
    get(app: string, id: string): Effect.Effect<Option.Option<AlertRule>>;
    create(rule: AlertRule): Effect.Effect<void>;
    /** Changes a rule's fields (an `undefined` value removes one); none when there is no such rule. */
    update(app: string, id: string, patch: Patch<AlertRule>): Effect.Effect<Option.Option<AlertRule>>;
    /**
     * Records an evaluation of `rule` as it was read. Applies only while its
     * state and `updatedAt` are unchanged, so of two overlapping runs only one
     * moves it (and notifies), and an evaluation of settings someone just
     * changed is dropped; answers whether it applied.
     */
    record(rule: AlertRule, patch: Patch<AlertRule>): Effect.Effect<boolean>;
    /** False when there was no such rule. */
    remove(app: string, id: string): Effect.Effect<boolean>;
    /** Deletes every rule of an app that is being removed. */
    removeAll(app: string): Effect.Effect<void>;
    /** Keeps a state change for `ALERT_HISTORY_DAYS`. */
    addEvent(app: string, event: AlertEvent): Effect.Effect<void>;
    /** A stage's state changes from `from` to `to` (epoch ms), newest first. */
    history(app: string, stage: string, from: number, to: number): Effect.Effect<ReadonlyArray<AlertEvent>>;
  }
>()('@ericminassian/platform-control-plane/AlertRules') {
  static readonly layer: Layer.Layer<AlertRules, never, StateTable | TelemetryTable> = Layer.effect(
    AlertRules,
    Effect.gen(function* () {
      const table = yield* StateTable;
      const telemetry = yield* TelemetryTable;
      const decodeRule = Schema.decodeUnknownEffect(AlertRule);
      const rules = (input: Parameters<typeof table.query>[0]) =>
        table.query(input).pipe(
          Stream.mapEffect((item) => decodeRule(item)),
          Stream.runCollect,
        );

      const list = Effect.fn('AlertRules.list')(function* (app: string) {
        return yield* rules({
          KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
          ExpressionAttributeValues: { ':p': `APP#${app}`, ':s': 'ALERT#' },
        });
      }, Effect.orDie);

      const listAll = rules({
        IndexName: 'gsi1',
        KeyConditionExpression: 'gsi1pk = :p',
        ExpressionAttributeValues: { ':p': 'ALERTS' },
      }).pipe(Effect.orDie, Effect.withSpan('AlertRules.listAll'));

      const get = Effect.fn('AlertRules.get')(function* (app: string, id: string) {
        const item = yield* table.get(alertRuleKey(app, id));
        return Option.isSome(item) ? Option.some(yield* decodeRule(item.value)) : Option.none();
      }, Effect.orDie);

      const create = Effect.fn('AlertRules.create')(function* (rule: AlertRule) {
        yield* table.put({ Item: alertRuleItem(rule), ConditionExpression: 'attribute_not_exists(pk)' });
      }, Effect.orDie);

      const update = Effect.fn('AlertRules.update')(function* (
        app: string,
        id: string,
        patch: Patch<AlertRule>,
      ) {
        const { expr, names, values } = setExpression(patch);
        const res = yield* table
          .update({
            Key: alertRuleKey(app, id),
            UpdateExpression: expr,
            ExpressionAttributeNames: names,
            ...(Object.keys(values).length ? { ExpressionAttributeValues: values } : {}),
            ConditionExpression: 'attribute_exists(pk)',
            ReturnValues: 'ALL_NEW',
          })
          .pipe(
            Effect.map((r) => Option.fromNullishOr(r.Attributes)),
            Effect.catchTag('ConditionFailed', () => Effect.succeedNone),
          );
        return Option.isSome(res) ? Option.some(yield* decodeRule(res.value)) : Option.none<AlertRule>();
      }, Effect.orDie);

      const record = Effect.fn('AlertRules.record')(function* (rule: AlertRule, patch: Patch<AlertRule>) {
        const { expr, names, values } = setExpression(patch);
        return yield* table
          .update({
            Key: alertRuleKey(rule.app, rule.id),
            UpdateExpression: expr,
            ConditionExpression: '#readState = :readState AND #readUpdatedAt = :readUpdatedAt',
            ExpressionAttributeNames: { ...names, '#readState': 'state', '#readUpdatedAt': 'updatedAt' },
            ExpressionAttributeValues: {
              ...values,
              ':readState': rule.state,
              ':readUpdatedAt': rule.updatedAt,
            },
          })
          .pipe(
            Effect.as(true),
            Effect.catchTag('ConditionFailed', () => Effect.succeed(false)),
          );
      }, Effect.orDie);

      const remove = Effect.fn('AlertRules.remove')(function* (app: string, id: string) {
        const res = yield* table.delete({ Key: alertRuleKey(app, id), ReturnValues: 'ALL_OLD' });
        return res.Attributes !== undefined;
      }, Effect.orDie);

      const removeAll = Effect.fn('AlertRules.removeAll')(function* (app: string) {
        const all = yield* list(app);
        yield* Effect.forEach(all, (r) => remove(app, r.id), { concurrency: 8, discard: true });
      });

      const addEvent = Effect.fn('AlertRules.addEvent')(function* (app: string, event: AlertEvent) {
        const { ts, ...rest } = event;
        yield* telemetry.put({
          Item: {
            pk: telemetryKeys.alerts(app, event.stage),
            sk: eventSk(event),
            ...rest,
            ttl: Math.floor(Date.parse(ts) / 1000) + ALERT_HISTORY_DAYS * 86_400,
          },
        });
      }, Effect.orDie);

      const history = Effect.fn('AlertRules.history')(function* (
        app: string,
        stage: string,
        from: number,
        to: number,
      ) {
        const rows = yield* telemetry.range(
          AlertEventRow,
          telemetryKeys.alerts(app, stage),
          telemetryKeys.time(from),
          `${telemetryKeys.time(to)}￿`,
          { newestFirst: true, limit: MAX_HISTORY_EVENTS },
        );
        return rows.map(toAlertEvent);
      }, Effect.orDie);

      return AlertRules.of({
        list,
        listAll,
        get,
        create,
        update,
        record,
        remove,
        removeAll,
        addEvent,
        history,
      });
    }),
  );
}
