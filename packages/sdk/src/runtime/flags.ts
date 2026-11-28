import { GetCommand } from '@aws-sdk/lib-dynamodb';
import {
  APP_CONFIG_FILE,
  evaluateFlag,
  FLAGS_CACHE_MS,
  FLAGS_SK,
  type FlagEvaluation,
  type FlagsDocument,
  type FlagUnit,
  telemetryKeys,
} from '@ericminassian/platform-core';
import { getBindings } from './bindings.ts';
import { ddbClient } from './clients.ts';
import { currentContext } from './context.ts';
import { emit, log, span } from './telemetry.ts';

/**
 * Feature flags on the server and worker. The control plane writes the
 * stage's rules (`FlagsDocument`) to the platform's telemetry table on every
 * change and deploy; this reads them with one GetItem (the stage role may
 * read only its own row), keeps them `FLAGS_CACHE_MS`, and evaluates each
 * flag for the request's unit as the ingest does for its browsers.
 */

let cached: { doc: FlagsDocument | undefined; at: number; key: string } | undefined;
let reading: Promise<FlagsDocument | undefined> | undefined;

/** Forget the cached rules (tests). */
export function resetFlagsCache(): void {
  cached = undefined;
  reading = undefined;
}

function decodeDocument(raw: unknown): FlagsDocument | undefined {
  if (typeof raw !== 'string') return undefined;
  const doc = JSON.parse(raw) as Partial<FlagsDocument> | null;
  return doc?.v === 1 && doc.flags && typeof doc.flags === 'object' ? (doc as FlagsDocument) : undefined;
}

async function readDocument(table: string, app: string, stage: string): Promise<FlagsDocument | undefined> {
  const key = `${table}\u0000${app}\u0000${stage}`;
  if (cached?.key === key && Date.now() - cached.at < FLAGS_CACHE_MS) return cached.doc;
  reading ??= span('flags.read', undefined, async () => {
    const out = await ddbClient().send(
      new GetCommand({
        TableName: table,
        Key: { pk: telemetryKeys.flags(app, stage), sk: FLAGS_SK },
        ProjectionExpression: '#doc',
        ExpressionAttributeNames: { '#doc': 'doc' },
      }),
    );
    return decodeDocument(out.Item?.doc);
  })
    .then((doc) => {
      cached = { doc, at: Date.now(), key };
      return doc;
    })
    .catch((e: unknown) => {
      // Flags fall back rather than fail a request: the last rules read, else the defaults.
      log.warn('flags: could not read the flags document', { error: (e as Error).message });
      if (cached?.key === key) cached = { ...cached, at: Date.now() };
      return cached?.key === key ? cached.doc : undefined;
    })
    .finally(() => {
      reading = undefined;
    });
  return reading;
}

/** A `plat dev --flag` value as an evaluation. */
const fixed = (value: boolean | string): FlagEvaluation => ({
  variant: String(value),
  value,
  reason: 'override',
});

/** Flag `name` for `unit`, from the stage's rules (or `plat dev`'s fixed values). */
export async function evaluate(name: string, unit: FlagUnit): Promise<FlagEvaluation> {
  const b = getBindings();
  if (!b.flags) throw new Error(`This app declares no flags. Add \`flags\` to ${APP_CONFIG_FILE}.`);
  const local = b.flags.local;
  const state = local ? undefined : (await readDocument(b.flags.table, b.app, b.stage))?.flags[name];
  if (local && Object.hasOwn(local, name)) return fixed(local[name]!);
  // A flag not in the rules (yet: the control plane writes them after each deploy) is off.
  return evaluateFlag(name, state, unit);
}

/**
 * Whether this is the first read of `name` in the current request or job,
 * which then counts it. Outside any, every read is.
 */
export function firstExposure(name: string): boolean {
  const ctx = currentContext();
  if (!ctx) return true;
  ctx.exposed ??= new Set();
  if (ctx.exposed.has(name)) return false;
  ctx.exposed.add(name);
  return true;
}

/** The `exposure` line of a flag read (once per request or job and flag). */
export function emitExposure(name: string, evaluation: FlagEvaluation, unit: FlagUnit): void {
  if (!firstExposure(name)) return;
  emit('exposure', {
    flag: name,
    variant: evaluation.variant,
    ...(evaluation.unit ? { unit: evaluation.unit } : {}),
    src: 'server',
    ...(unit.user ? { user: unit.user } : {}),
    ...(unit.sid ? { sid: unit.sid } : {}),
  });
}
