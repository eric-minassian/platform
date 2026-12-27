/**
 * What changed on each app and who changed it (core activity.ts): one row of the telemetry table
 * per change (`telemetryKeys.activity`), kept `ACTIVITY_DAYS`, with what putting it back takes.
 *
 * Recording a change never fails or holds up the change: the row is written after it, within
 * `RECORD_TIMEOUT`, and one that can't be is logged instead.
 */
import {
  ACTIVITY_CHANGES_MAX_CHARS,
  ACTIVITY_DAYS,
  ActivityChange,
  ActivityEvent,
  type ActivityKind,
  AlertRule,
  DataWrite,
  FlagState,
  newId,
  telemetryKeys,
} from '@ericminassian/platform-core';
import { Clock, Context, Effect, Layer, Option, Schema } from 'effect';
import type { Key } from '../aws/dynamodb.ts';
import { outdateCounts } from './issue-counts.ts';
import { TelemetryTable } from './telemetry.ts';

const RECORD_TIMEOUT = '2 seconds';

/** Rows a filtered read looks at before it answers with a cursor: a rare kind of change can be far back. */
const ROWS_READ_MAX = 1_000;
const PAGE_ROWS = 250;

/** Fields a change lists at most once it keeps no values. */
const PATHS_MAX = 200;
/** What putting a change back may take, as JSON: twice the values it lists, and its keys. */
const UNDO_MAX_CHARS = 4 * ACTIVITY_CHANGES_MAX_CHARS;

/**
 * What puts a change back, and how it's known that nothing touched the thing since: the writes that
 * undo it (each with the values it left), or the rules on either side of it. An absent side: there
 * were none. A flag's rules are never put back to none: a deploy makes them.
 */
export const Undo = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('data'),
    collection: Schema.String,
    writes: Schema.Array(DataWrite),
  }),
  Schema.Struct({
    kind: Schema.Literal('flag'),
    flag: Schema.String,
    before: FlagState,
    after: Schema.optional(FlagState),
  }),
  Schema.Struct({
    kind: Schema.Literal('alert'),
    rule: Schema.String,
    before: Schema.optional(AlertRule),
    after: Schema.optional(AlertRule),
  }),
]);
export type Undo = typeof Undo.Type;

/** A change to record: an event without what the store gives it. */
export type NewEvent = Omit<ActivityEvent, 'id' | 'ts' | 'app' | 'revert'> & {
  /** Each thing it changed when that's several, so one's history has it (`items/itm_1`). */
  readonly targets?: ReadonlyArray<string>;
  /** Without it the change can't be put back. */
  readonly undo?: Undo;
};

/** A recorded change, and what puts it back. */
export interface StoredEvent {
  readonly event: ActivityEvent;
  readonly undo: Undo | undefined;
}

/** A row: the values it changed and its undo are JSON, which keeps any document's values as they were. */
const ActivityRow = Schema.Struct({
  ...ActivityEvent.fields,
  changes: Schema.optional(Schema.fromJsonString(Schema.Array(ActivityChange))),
  undo: Schema.optional(Schema.fromJsonString(Undo)),
  /** The event that put it back. */
  revertedBy: Schema.optional(Schema.String),
});
const decodeRow = Schema.decodeUnknownOption(ActivityRow);
const encodeChanges = Schema.encodeSync(Schema.fromJsonString(Schema.Array(ActivityChange)));
const encodeUndo = Schema.encodeSync(Schema.fromJsonString(Undo));

/** An id that says when: nine characters of the time in base 36, sixteen random. */
const TIME_CHARS = 9;
const eventId = (now: number) => `${now.toString(36).padStart(TIME_CHARS, '0')}${newId().slice(10)}`;
const eventSk = (ts: string, id: string) => `${ts}#${id}`;
/** Where an event is in its app's list: what `ActivityQuery.after` takes. */
export const sortKeyOf = (event: Pick<ActivityEvent, 'ts' | 'id'>) => eventSk(event.ts, event.id);
/** The sort key of the event with this id; undefined for a string that isn't one. */
const skOf = (id: string): string | undefined => {
  const time = /^[0-9a-z]{25}$/.test(id) ? Number.parseInt(id.slice(0, TIME_CHARS), 36) : Number.NaN;
  // The range a date can hold.
  return time <= 8.64e15 ? eventSk(new Date(time).toISOString(), id) : undefined;
};

/** Whether this is where some event is in its app's list, as `sortKeyOf` says it. */
export const isSortKey = (key: string): boolean => skOf(key.slice(key.indexOf('#') + 1)) === key;

/** A change's fields as its row keeps them, and whether they still say enough to put it back (pure). */
export function storedChanges(changes: ReadonlyArray<ActivityChange> | undefined): {
  readonly changes?: string;
  readonly whole: boolean;
} {
  if (!changes?.length) return { whole: true };
  const json = encodeChanges(changes);
  if (json.length <= ACTIVITY_CHANGES_MAX_CHARS) return { changes: json, whole: true };
  return {
    changes: encodeChanges(changes.slice(0, PATHS_MAX).map(({ path }) => ({ path }))),
    whole: false,
  };
}

/** An event's row as it's written, for a change made at `now` (epoch ms). */
export function activityRow(app: string, now: number, { undo, targets, changes, ...event }: NewEvent) {
  const id = eventId(now);
  const ts = new Date(now).toISOString();
  const kept = storedChanges(changes);
  const back = undo && kept.whole ? encodeUndo(undo) : undefined;
  return {
    pk: telemetryKeys.activity(app),
    sk: eventSk(ts, id),
    ...event,
    id,
    ts,
    app,
    ...(kept.changes ? { changes: kept.changes } : {}),
    ...(targets && targets.length > 1 ? { targets: [...targets] } : {}),
    ...(back && back.length <= UNDO_MAX_CHARS ? { undo: back } : {}),
    ttl: Math.floor(now / 1000) + ACTIVITY_DAYS * 86_400,
  };
}

/** A row as the API shows it (pure): none for one this code can't read, such as a newer kind of change. */
export function toEvent(item: unknown): Option.Option<StoredEvent> {
  return Option.map(decodeRow(item), ({ undo, revertedBy, ...event }) => ({
    undo,
    event: {
      ...event,
      ...(revertedBy !== undefined
        ? { revert: 'reverted' as const }
        : undo
          ? { revert: 'available' as const }
          : {}),
    },
  }));
}

export interface ActivityQuery {
  readonly stage?: string | undefined;
  readonly kinds?: ReadonlyArray<ActivityKind> | undefined;
  readonly actor?: string | undefined;
  /** An exact target, or everything under one that ends in `/`. */
  readonly target?: string | undefined;
  /** Changes made from here on (ISO). */
  readonly from?: string | undefined;
  /** Changes made until here (ISO). */
  readonly to?: string | undefined;
  /** Continues after an earlier page: its `next`, or an event's `sortKeyOf`. */
  readonly after?: string | undefined;
  readonly limit: number;
}

/** The query's conditions as a filter over the rows it reads. */
const filterOf = (q: ActivityQuery) => {
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = {};
  const all: string[] = [];
  if (q.stage !== undefined) {
    names['#stage'] = 'stage';
    values[':stage'] = q.stage;
    all.push('#stage = :stage');
  }
  if (q.kinds) {
    names['#kind'] = 'kind';
    q.kinds.forEach((k, i) => (values[`:k${i}`] = k));
    all.push(`#kind IN (${q.kinds.map((_, i) => `:k${i}`).join(', ')})`);
  }
  if (q.actor !== undefined) {
    names['#actor'] = 'actor';
    values[':actor'] = q.actor;
    all.push('#actor = :actor');
  }
  if (q.target !== undefined) {
    names['#target'] = 'target';
    values[':target'] = q.target;
    if (q.target.endsWith('/')) {
      // `items/` is every document of items, and a change of several, whose target is `items`.
      values[':whole'] = q.target.slice(0, -1);
      all.push('(begins_with(#target, :target) OR #target = :whole)');
    } else {
      names['#targets'] = 'targets';
      all.push('(#target = :target OR contains(#targets, :target))');
    }
  }
  return all.length
    ? {
        FilterExpression: all.join(' AND '),
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      }
    : undefined;
};

export class Activity extends Context.Service<
  Activity,
  {
    /** Records a change that was just made, and answers its id. Never fails. */
    record(app: string, event: NewEvent): Effect.Effect<string>;
    /**
     * A page of an app's changes, newest first. One that reads `ROWS_READ_MAX` rows without filling
     * up answers what it found and where it stopped (`next`). `undos` has what puts each back, by id.
     */
    list(
      app: string,
      query: ActivityQuery,
    ): Effect.Effect<{
      readonly events: ReadonlyArray<ActivityEvent>;
      readonly undos: ReadonlyMap<string, Undo>;
      readonly next?: string;
    }>;
    get(app: string, id: string): Effect.Effect<Option.Option<StoredEvent>>;
    /** Marks a change as put back by the event `by`; false when it already was. */
    markReverted(app: string, id: string, by: string): Effect.Effect<boolean>;
  }
>()('@ericminassian/platform-control-plane/Activity') {
  static readonly layer: Layer.Layer<Activity, never, TelemetryTable> = Layer.effect(
    Activity,
    Effect.gen(function* () {
      const telemetry = yield* TelemetryTable;

      const record = Effect.fn('Activity.record')(function* (app: string, event: NewEvent) {
        const row = activityRow(app, yield* Clock.currentTimeMillis, event);
        const about = { app, kind: event.kind, actor: event.actor, target: event.target ?? '' };
        yield* Effect.all(
          [
            telemetry.put({ Item: row }).pipe(
              Effect.timeout(RECORD_TIMEOUT),
              Effect.catchCause((cause) =>
                Effect.logWarning('a change was not recorded in the activity', cause),
              ),
            ),
            outdateCounts(telemetry, app).pipe(
              Effect.timeout(RECORD_TIMEOUT),
              Effect.catchCause((cause) =>
                Effect.logWarning('an app’s issue count is out of date for up to a minute', cause),
              ),
            ),
          ],
          { concurrency: 'unbounded', discard: true },
        ).pipe(Effect.annotateLogs(about));
        return row.id;
      });

      const list = Effect.fn('Activity.list')(function* (app: string, query: ActivityQuery) {
        const pk = telemetryKeys.activity(app);
        const filter = filterOf(query);
        const events: ActivityEvent[] = [];
        const undos = new Map<string, Undo>();
        // Older than all it may show, as is a page of an app that had the name before: DynamoDB
        // refuses to start outside of what it reads.
        if (query.after !== undefined && query.from !== undefined && query.after < query.from)
          return { events, undos };
        // Sort keys start with a time; DynamoDB refuses an empty string as a bound.
        let start: Key | undefined = query.after === undefined ? undefined : { pk, sk: query.after };
        for (let read = 0; read < ROWS_READ_MAX;) {
          const page = yield* telemetry.page(pk, query.from ?? '0', `${query.to ?? ''}\uffff`, {
            newestFirst: true,
            limit: PAGE_ROWS,
            start,
            ...(filter ? { filter } : {}),
          });
          read += page.scanned;
          for (const item of page.items) {
            const found = toEvent(item);
            if (Option.isNone(found)) continue;
            const { event, undo } = found.value;
            events.push(event);
            if (undo) undos.set(event.id, undo);
            if (events.length === query.limit) return { events, undos, next: String(item.sk) };
          }
          if (Option.isNone(page.next)) return { events, undos };
          start = page.next.value;
        }
        return { events, undos, next: String(start?.sk) };
      }, Effect.orDie);

      const get = Effect.fn('Activity.get')(function* (app: string, id: string) {
        const sk = skOf(id);
        if (sk === undefined) return Option.none<StoredEvent>();
        const item = yield* telemetry.item(telemetryKeys.activity(app), sk, { consistent: true });
        return Option.flatMap(item, toEvent);
      }, Effect.orDie);

      const markReverted = Effect.fn('Activity.markReverted')(function* (
        app: string,
        id: string,
        by: string,
      ) {
        const sk = skOf(id);
        if (sk === undefined) return false;
        return yield* telemetry
          .update({
            Key: { pk: telemetryKeys.activity(app), sk },
            UpdateExpression: 'SET revertedBy = :by',
            ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(revertedBy)',
            ExpressionAttributeValues: { ':by': by },
          })
          .pipe(
            Effect.as(true),
            Effect.catchTag('ConditionFailed', () => Effect.succeed(false)),
          );
      }, Effect.orDie);

      return Activity.of({ record, list, get, markReverted });
    }),
  );
}
