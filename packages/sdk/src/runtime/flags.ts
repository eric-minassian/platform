import { GetCommand } from '@aws-sdk/lib-dynamodb';
import {
  APP_CONFIG_FILE,
  evaluateFlag,
  FLAGS_CACHE_MS,
  FLAGS_SK,
  type FlagEvaluation,
  FlagsDocument,
  type FlagUnit,
  telemetryKeys,
} from '@ericminassian/platform-core';
import { Cache, Duration, Effect, Option, Ref, Schema } from 'effect';
import { Bindings } from './bindings.ts';
import { AwsClients, aws } from './clients.ts';
import { RequestContext } from './context.ts';
import { evaluated } from './tallies.ts';
import { line } from './telemetry.ts';
import { sdkSpan } from './tracer.ts';

/**
 * Feature flags on the server and worker. The control plane writes the
 * stage's rules (`FlagsDocument`) to the platform's telemetry table on every
 * change and deploy; this reads them with one GetItem (the stage role may
 * read only its own row), keeps them `FLAGS_CACHE_MS`, and evaluates each
 * flag for the request's unit as the ingest does for its browsers.
 */

/** The stored document, as JSON in its `doc` attribute; anything else reads as no rules. */
const decodeDocument = Schema.decodeUnknownOption(Schema.fromJsonString(FlagsDocument));

/** A `plat dev --flag` value as an evaluation. */
const fixed = (value: boolean | string): FlagEvaluation => ({
  variant: String(value),
  value,
  reason: 'override',
});

export const makeFlagRules = Effect.gen(function* () {
  const b = yield* Bindings;
  const clients = yield* AwsClients;
  /** The rules last read, served while a read fails. */
  const lastRead = yield* Ref.make<FlagsDocument | undefined>(undefined);

  const read = Effect.fnUntraced(function* (table: string) {
    const ddb = yield* clients.ddb;
    const out = yield* aws((signal) =>
      ddb.send(
        new GetCommand({
          TableName: table,
          Key: { pk: telemetryKeys.flags(b.app, b.stage), sk: FLAGS_SK },
          ProjectionExpression: '#doc',
          ExpressionAttributeNames: { '#doc': 'doc' },
        }),
        { abortSignal: signal },
      ),
    );
    return Option.getOrUndefined(decodeDocument(out.Item?.doc));
  });

  // Flags fall back rather than fail a request: the last rules read, else the defaults.
  const rules = yield* Cache.make({
    capacity: 1,
    timeToLive: Duration.millis(FLAGS_CACHE_MS),
    lookup: (table: string) =>
      read(table).pipe(
        sdkSpan('flags.read'),
        Effect.tap((doc) => Ref.set(lastRead, doc)),
        Effect.catchTag('AwsError', (e) =>
          Effect.logWarning('flags: could not read the flags document').pipe(
            Effect.annotateLogs({ error: e.cause instanceof Error ? e.cause.message : String(e.cause) }),
            Effect.andThen(Ref.get(lastRead)),
          ),
        ),
      ),
  });

  /** Flag `name` for `unit`, from the stage's rules (or `plat dev`'s fixed values). */
  const evaluate = Effect.fnUntraced(function* (name: string, unit: FlagUnit) {
    if (!b.flags)
      return yield* Effect.die(new Error(`This app declares no flags. Add \`flags\` to ${APP_CONFIG_FILE}.`));
    const held = (yield* RequestContext)?.spans;
    if (held && !held.ended) evaluated(held.flags, name);
    const local = b.flags.local;
    if (local && Object.hasOwn(local, name)) return fixed(local[name]!);
    const state = local ? undefined : (yield* Cache.get(rules, b.flags.table))?.flags[name];
    // A flag not in the rules (yet: the control plane writes them after each deploy) is off.
    return evaluateFlag(name, state, unit);
  });

  return { evaluate };
});

/**
 * Whether this is the first read of `name` in the current request or job,
 * which then counts it. Outside any, every read is.
 */
export const firstExposure = (name: string): Effect.Effect<boolean> =>
  Effect.map(RequestContext, (ctx) => {
    if (!ctx) return true;
    ctx.exposed ??= new Set();
    if (ctx.exposed.has(name)) return false;
    ctx.exposed.add(name);
    return true;
  });

/** The `exposure` line of a flag read (once per request or job and flag). */
export const exposureLine = (name: string, evaluation: FlagEvaluation, unit: FlagUnit): Effect.Effect<void> =>
  Effect.flatMap(firstExposure(name), (first) =>
    first
      ? line('exposure', {
          flag: name,
          variant: evaluation.variant,
          ...(evaluation.unit ? { unit: evaluation.unit } : {}),
          src: 'server',
          ...(unit.user ? { user: unit.user } : {}),
          ...(unit.sid ? { sid: unit.sid } : {}),
        })
      : Effect.void,
  );
