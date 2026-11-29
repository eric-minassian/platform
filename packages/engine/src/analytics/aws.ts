/**
 * The ingest's ports over AWS: its rows in the telemetry table (DynamoDB),
 * the stage's `browser` log group (CloudWatch Logs), source maps in the
 * artifacts bucket and replay chunks in the replay bucket (S3), and the user
 * pool's keys (JWKS). `plat dev` uses the same adapters against the AWS
 * Emulator.
 */
import { randomBytes } from 'node:crypto';
import {
  CloudWatchLogsClient,
  CreateLogStreamCommand,
  PutLogEventsCommand,
} from '@aws-sdk/client-cloudwatch-logs';
import {
  type AttributeValue,
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import {
  ANALYTICS_RETENTION_DAYS,
  CHANNELS,
  type Channel,
  FLAGS_SK,
  type FlagsDocument,
  LISTED_SINCE_SK,
  listKeys,
  REPLAY_SESSIONS_PER_DAY,
  type TelemetryEvent,
  telemetryKeys,
  utcDay,
} from '@ericminassian/platform-core';
import { createRemoteJWKSet, customFetch, type FetchImplementation, jwtVerify } from 'jose';
import { createIngest, type Ingest, type IngestRequest } from './ingest.ts';
import type {
  IngestStore,
  LogSink,
  ReplaySink,
  SessionKey,
  SessionListKey,
  SessionRow,
  TokenVerifier,
} from './ports.ts';
import type { MapSource } from './stack.ts';

type Send = { send(command: never): Promise<unknown> };
/** The AWS SDK's `send`, with its options: an `abortSignal` stops a call (and its retries). */
const sender = <T>(client: Send) =>
  client.send.bind(client) as unknown as (
    command: unknown,
    options?: { readonly abortSignal?: AbortSignal },
  ) => Promise<T>;

const errorName = (e: unknown) => (e as { name?: string } | undefined)?.name ?? '';
const conditionFailed = (e: unknown) => errorName(e) === 'ConditionalCheckFailedException';
const DAY_S = 86_400;

// ---------------------------------------------------------------------- DynamoDB

const S = (v: string): AttributeValue => ({ S: v });
const N = (v: number): AttributeValue => ({ N: String(v) });
const TRUE: AttributeValue = { BOOL: true };

const sessionKey = (k: SessionKey) => ({
  pk: S(telemetryKeys.session(k.app, k.stage, k.visitor)),
  sk: S('-'),
});

const sessionListKey = (k: SessionListKey) => ({
  pk: S(telemetryKeys.sessionList(k.app, k.stage, utcDay(k.start))),
  sk: S(listKeys.sk(k.start, k.sid)),
});

function toSession(item: Record<string, AttributeValue> | undefined): SessionRow | undefined {
  if (!item?.sid?.S) return undefined;
  const ch = item.ch?.S as Channel | undefined;
  return {
    sid: item.sid.S,
    start: Number(item.start?.N ?? 0),
    last: Number(item.last?.N ?? 0),
    n: Number(item.n?.N ?? 1),
    entry: item.entry?.S ?? '/',
    ch: ch && (CHANNELS as readonly string[]).includes(ch) ? ch : 'direct',
    sb: Number(item.sb?.N ?? 0),
    rev: item.rev?.S ?? '',
    ...(item.eng?.BOOL ? { eng: true } : {}),
    ...(item.rp?.BOOL ? { rp: true } : {}),
    ...(item.ls?.BOOL ? { ls: true } : {}),
  };
}

/** A flags document as the control plane writes it; undefined when it isn't one. */
export function parseFlagsDocument(raw: string | undefined): FlagsDocument | undefined {
  if (!raw) return undefined;
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const d = doc as Partial<FlagsDocument> | null;
  if (!d || d.v !== 1 || typeof d.flags !== 'object' || d.flags === null) return undefined;
  const flags = Object.fromEntries(
    Object.entries(d.flags).filter(
      ([, f]) =>
        typeof f === 'object' &&
        f !== null &&
        typeof f.enabled === 'boolean' &&
        typeof f.rollout === 'number' &&
        typeof f.salt === 'string',
    ),
  );
  return { v: 1, updatedAt: typeof d.updatedAt === 'number' ? d.updatedAt : 0, flags };
}

/**
 * The ingest's rows in the telemetry table (`telemetryKeys`: `bs#`, `bu#`, `br#`, `ss#`,
 * `ix#sessions`, `gap#sessions#`, `salt#analytics`, `flags#`).
 */
export function dynamoIngestStore(client: Send, table: string, now: () => number = Date.now): IngestStore {
  const send = sender<{ Item?: Record<string, AttributeValue>; Attributes?: Record<string, AttributeValue> }>(
    client,
  );
  const ttl = (seconds: number) => N(Math.floor(now() / 1000) + seconds);
  const conditional = async (command: unknown, signal?: AbortSignal): Promise<boolean> => {
    try {
      await send(command, signal ? { abortSignal: signal } : undefined);
      return true;
    } catch (e) {
      if (conditionFailed(e)) return false;
      throw e;
    }
  };
  const getSession = async (key: SessionKey, consistent = true) =>
    toSession(
      (await send(new GetItemCommand({ TableName: table, Key: sessionKey(key), ConsistentRead: consistent })))
        .Item,
    );

  return {
    async salt(day, generate) {
      const Key = { pk: S(telemetryKeys.salt), sk: S(day) };
      const read = async (consistent: boolean) =>
        (await send(new GetItemCommand({ TableName: table, Key, ConsistentRead: consistent }))).Item?.v?.S;
      const existing = await read(false);
      if (existing || !generate) return existing;
      const value = generate();
      // The salt job deletes it the day after; the TTL is a backstop.
      const end = Math.floor(Date.parse(`${day}T00:00:00Z`) / 1000) + 2 * DAY_S;
      const created = await conditional(
        new PutItemCommand({
          TableName: table,
          Item: { ...Key, v: S(value), ttl: N(end) },
          ConditionExpression: 'attribute_not_exists(pk)',
        }),
      );
      return created ? value : read(true);
    },

    getSession: (key) => getSession(key),

    putSession: (key, row, expected) =>
      conditional(
        new PutItemCommand({
          TableName: table,
          Item: {
            ...sessionKey(key),
            sid: S(row.sid),
            start: N(row.start),
            last: N(row.last),
            n: N(row.n),
            entry: S(row.entry),
            ch: S(row.ch),
            sb: N(row.sb),
            rev: S(row.rev),
            ...(row.eng ? { eng: TRUE } : {}),
            ...(row.rp ? { rp: TRUE } : {}),
            ...(row.ls ? { ls: TRUE } : {}),
            ttl: ttl(DAY_S + 3_600),
          },
          ...(expected
            ? {
                ConditionExpression: '#sid = :sid AND #last = :last',
                ExpressionAttributeNames: { '#sid': 'sid', '#last': 'last' },
                ExpressionAttributeValues: { ':sid': S(expected.sid), ':last': N(expected.last) },
              }
            : { ConditionExpression: 'attribute_not_exists(pk)' }),
        }),
      ),

    continueSession: (key, expected, view) =>
      conditional(
        new UpdateItemCommand({
          TableName: table,
          Key: sessionKey(key),
          UpdateExpression: 'SET #last = :now, #rev = :rev, #eng = :t, #ttl = :ttl ADD #n :one',
          ConditionExpression: `#sid = :sid AND #last = :last AND ${expected.eng ? '#eng = :t' : 'attribute_not_exists(#eng)'}`,
          // Names throughout: `last` and `ttl` read like keywords.
          ExpressionAttributeNames: {
            '#sid': 'sid',
            '#last': 'last',
            '#rev': 'rev',
            '#eng': 'eng',
            '#ttl': 'ttl',
            '#n': 'n',
          },
          ExpressionAttributeValues: {
            ':now': N(view.last),
            ':rev': S(view.rev),
            ':t': TRUE,
            ':ttl': ttl(DAY_S + 3_600),
            ':one': N(1),
            ':sid': S(expected.sid),
            ':last': N(expected.last),
          },
        }),
      ),

    async engage(key, sid) {
      try {
        const out = await send(
          new UpdateItemCommand({
            TableName: table,
            Key: sessionKey(key),
            UpdateExpression: 'SET #eng = :t',
            ConditionExpression: '#sid = :sid AND attribute_not_exists(#eng)',
            ExpressionAttributeNames: { '#sid': 'sid', '#eng': 'eng' },
            ExpressionAttributeValues: { ':sid': S(sid), ':t': TRUE },
            ReturnValues: 'ALL_NEW',
            ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
          }),
        );
        const row = toSession(out.Attributes);
        return row ? { row } : 'missing';
      } catch (e) {
        if (!conditionFailed(e)) throw e;
        // The row as it was, when the store says; read otherwise.
        const old =
          toSession((e as { Item?: Record<string, AttributeValue> }).Item) ?? (await getSession(key));
        return old?.sid === sid ? 'already' : 'missing';
      }
    },

    firstUserOfDay: (app, stage, day, user) =>
      conditional(
        new PutItemCommand({
          TableName: table,
          Item: {
            pk: S(telemetryKeys.dayUsers(app, stage, day)),
            sk: S(user),
            ttl: N(Math.floor(Date.parse(`${day}T00:00:00Z`) / 1000) + 2 * DAY_S),
          },
          ConditionExpression: 'attribute_not_exists(pk)',
        }),
      ),

    countReplay: (app, stage, day, cap) =>
      conditional(
        new UpdateItemCommand({
          TableName: table,
          Key: { pk: S(telemetryKeys.replays(app, stage)), sk: S(day) },
          UpdateExpression: 'SET #ttl = :ttl ADD #n :one',
          ConditionExpression: 'attribute_not_exists(#n) OR #n < :cap',
          ExpressionAttributeNames: { '#n': 'n', '#ttl': 'ttl' },
          ExpressionAttributeValues: { ':one': N(1), ':cap': N(cap), ':ttl': ttl(3 * DAY_S) },
        }),
      ),

    // `rb` and `rc` on the session row: what the session's recording has stored so far.
    addReplayChunk: (key, sid, bytes, limits) =>
      conditional(
        new UpdateItemCommand({
          TableName: table,
          Key: sessionKey(key),
          UpdateExpression: 'ADD #rb :bytes, #rc :one',
          ConditionExpression:
            '#sid = :sid AND (attribute_not_exists(#rb) OR (#rb <= :room AND #rc < :chunks))',
          ExpressionAttributeNames: { '#sid': 'sid', '#rb': 'rb', '#rc': 'rc' },
          ExpressionAttributeValues: {
            ':sid': S(sid),
            ':bytes': N(bytes),
            ':one': N(1),
            ':room': N(limits.bytes - bytes),
            ':chunks': N(limits.chunks),
          },
        }),
      ),

    async flags(app, stage) {
      const out = await send(
        new GetItemCommand({
          TableName: table,
          Key: { pk: S(telemetryKeys.flags(app, stage)), sk: S(FLAGS_SK) },
          ProjectionExpression: 'doc',
        }),
      );
      return parseFlagsDocument(out.Item?.doc?.S);
    },

    async listSession(key, u, signal) {
      const Key = sessionListKey(key);
      const options = signal ? { abortSignal: signal } : undefined;
      // Names throughout: `last`, `start`, `user` and `ttl` read like keywords.
      const names: Record<string, string> = { '#last': 'last', '#ttl': 'ttl' };
      const values: Record<string, AttributeValue> = { ':last': N(u.last), ':ttl': N(u.ttl) };
      const sets = ['#last = :last', '#ttl = :ttl'];
      const adds: string[] = [];
      const set = (field: string, value: AttributeValue, ifMissing = false) => {
        names[`#${field}`] = field;
        values[`:${field}`] = value;
        sets.push(ifMissing ? `#${field} = if_not_exists(#${field}, :${field})` : `#${field} = :${field}`);
      };
      const add = (field: string, value: AttributeValue) => {
        names[`#${field}`] = field;
        values[`:${field}`] = value;
        adds.push(`#${field} :${field}`);
      };
      const fields: Record<string, string | number> = { ...(u.first ?? u.fill) };
      for (const [field, value] of Object.entries(fields))
        set(field, typeof value === 'number' ? N(value) : S(value), !u.first);
      if (u.pages) add('pages', N(u.pages));
      if (u.events) add('events', N(u.events));
      if (u.errors) add('errors', N(u.errors));
      if (u.views?.length) add('views', { SS: u.views });
      if (u.more) set('more', TRUE);
      if (u.user) set('user', S(u.user));
      if (u.replay) set('replay', TRUE);
      const out = await send(
        new UpdateItemCommand({
          TableName: table,
          Key,
          UpdateExpression: `SET ${sets.join(', ')}${adds.length ? ` ADD ${adds.join(', ')}` : ''}`,
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
          ReturnValues: 'UPDATED_OLD',
        }),
        options,
      );
      // An update can't keep a maximum, and a beacon can land after a newer one: when this one set
      // `last` back, the newer time goes back in, unless a still newer one is there by then.
      const before = Number(out.Attributes?.last?.N);
      if (before > u.last)
        await conditional(
          new UpdateItemCommand({
            TableName: table,
            Key,
            UpdateExpression: 'SET #last = :last',
            ConditionExpression: '#last < :last',
            ExpressionAttributeNames: { '#last': 'last' },
            ExpressionAttributeValues: { ':last': N(before) },
          }),
          signal,
        );
    },

    async markListed(since) {
      const Key = { pk: S(telemetryKeys.listedSince('sessions')), sk: S(LISTED_SINCE_SK) };
      // Read first: each warm ingest asks once, and a read costs less of the table's capacity than
      // a conditional write that fails.
      if ((await send(new GetItemCommand({ TableName: table, Key }))).Item) return;
      await conditional(
        new PutItemCommand({
          TableName: table,
          Item: { ...Key, since: N(since) },
          ConditionExpression: 'attribute_not_exists(pk)',
        }),
      );
    },

    async markListGap(app, stage, day, until) {
      await send(
        new PutItemCommand({
          TableName: table,
          Item: { pk: S(telemetryKeys.listGaps('sessions', app, stage)), sk: S(day), ttl: N(until) },
        }),
      );
    },
  };
}

// ---------------------------------------------------------------------- CloudWatch Logs

/**
 * Lines into a stage's log group, in one stream per instance and UTC day,
 * created on first use. A group that doesn't exist (analytics never on, or
 * the stage destroyed) takes nothing for a minute; the ingest's own role
 * can't create groups, so it can't recreate a destroyed stage's.
 */
export function cloudWatchLogSink(
  client: Send,
  opts: { instance?: string; now?: () => number } = {},
): LogSink {
  const send = sender<unknown>(client);
  const instance = opts.instance ?? randomBytes(6).toString('hex');
  const now = opts.now ?? Date.now;
  const streams = new Set<string>();
  const missing = new Map<string, number>();
  const gone = (e: unknown) => errorName(e) === 'ResourceNotFoundException';
  return {
    async write(group, lines) {
      if (!lines.length || (missing.get(group) ?? 0) > now()) return;
      const stream = `${utcDay(now())}/${instance}`;
      const id = `${group}\n${stream}`;
      try {
        if (!streams.has(id)) {
          try {
            await send(new CreateLogStreamCommand({ logGroupName: group, logStreamName: stream }));
          } catch (e) {
            if (errorName(e) !== 'ResourceAlreadyExistsException') throw e;
          }
          if (streams.size > 1_000) streams.clear();
          streams.add(id);
        }
        await send(
          new PutLogEventsCommand({
            logGroupName: group,
            logStreamName: stream,
            logEvents: lines.map((l: TelemetryEvent) => ({ timestamp: l.ts, message: JSON.stringify(l) })),
          }),
        );
      } catch (e) {
        if (!gone(e)) throw e;
        streams.delete(id);
        missing.set(group, now() + 60_000);
      }
    },
  };
}

// ---------------------------------------------------------------------- S3

/**
 * Source maps in the artifacts bucket. The ingest may read only `*\/maps/*`
 * there and can't list, so a missing map is a 403 as well as a 404.
 */
export function s3MapSource(client: Send, bucket: string): MapSource {
  const send = sender<{ Body?: { transformToString(): Promise<string> } }>(client);
  return async (key) => {
    try {
      const out = await send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      return await out.Body?.transformToString();
    } catch (e) {
      const status = (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      if (errorName(e) === 'NoSuchKey' || errorName(e) === 'AccessDenied' || status === 403 || status === 404)
        return undefined;
      throw e;
    }
  };
}

/**
 * Replay chunks in the replay bucket. A gzipped chunk is stored with
 * `Content-Encoding: gzip`, so a browser reading it through a presigned URL
 * gets the JSON. Each key is written once (S3's conditional write), so no
 * one can replace a chunk of someone else's recording.
 */
export function s3ReplaySink(client: Send, bucket: string): ReplaySink {
  const send = sender<unknown>(client);
  return {
    async put(key, body, { gzip }) {
      try {
        await send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: key,
            Body: body,
            ContentType: 'application/json',
            ...(gzip ? { ContentEncoding: 'gzip' } : {}),
            IfNoneMatch: '*',
          }),
        );
        return 'stored';
      } catch (e) {
        // 412: the key exists. 409: another write of it is in flight.
        const status = (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
        if (status === 412 || status === 409 || errorName(e) === 'PreconditionFailed') return 'exists';
        throw e;
      }
    },
  };
}

// ---------------------------------------------------------------------- tokens

/** An id token that expired this long ago still counts: it only attributes data, and grants nothing. */
export const EXPIRED_TOKEN_GRACE_SECONDS = 30 * DAY_S;

/**
 * The platform session's id token (`AUTH_COOKIES.id`), checked against the
 * user pool's keys and issuer. Not its audience: the pool is shared, and the
 * cookie is the app host's own, set by the app's server.
 */
export function jwksTokenVerifier(opts: {
  jwksUri: string;
  issuer: string | string[];
  /** For a JWKS endpoint the default `fetch` can't reach (the emulator's own CA). */
  fetch?: FetchImplementation;
}): TokenVerifier {
  const keys = createRemoteJWKSet(new URL(opts.jwksUri), {
    cooldownDuration: 30_000,
    cacheMaxAge: 3_600_000,
    ...(opts.fetch ? { [customFetch]: opts.fetch } : {}),
  });
  return {
    async verify(token) {
      try {
        const { payload } = await jwtVerify(token, keys, {
          issuer: opts.issuer,
          clockTolerance: EXPIRED_TOKEN_GRACE_SECONDS,
        });
        if (payload.token_use !== 'id' || typeof payload.sub !== 'string' || !payload.sub) return undefined;
        const expired = typeof payload.exp !== 'number' || payload.exp * 1000 <= Date.now();
        return {
          sub: payload.sub,
          ...(typeof payload.email === 'string' ? { email: payload.email } : {}),
          ...(expired ? { expired: true } : {}),
        };
      } catch {
        return undefined;
      }
    },
  };
}

// ---------------------------------------------------------------------- the function

/** The environment of the foundation's `platform-analytics` function. */
export const INGEST_ENV = {
  table: 'PLATFORM_TELEMETRY_TABLE',
  artifactsBucket: 'PLATFORM_ARTIFACTS_BUCKET',
  replayBucket: 'PLATFORM_REPLAY_BUCKET',
  secretParameter: 'PLATFORM_ANALYTICS_SECRET_PARAMETER',
  issuer: 'PLATFORM_USER_POOL_ISSUER',
  jwksUri: 'PLATFORM_USER_POOL_JWKS_URI',
  replaySessionsPerDay: 'PLATFORM_REPLAY_SESSIONS_PER_DAY',
  /** JSON `{ "prod": days, "other": days }`: platform.config.ts `telemetry.analyticsRetentionDays`. */
  analyticsRetentionDays: 'PLATFORM_ANALYTICS_RETENTION_DAYS',
} as const;

/** `INGEST_ENV.analyticsRetentionDays`'s value, or the default for a missing or broken one. */
export function parseRetentionDays(raw: string | undefined): { prod: number; other: number } {
  try {
    const v = JSON.parse(raw ?? '') as { prod?: unknown; other?: unknown };
    const days = (d: unknown) => typeof d === 'number' && Number.isInteger(d) && d > 0;
    if (days(v.prod) && days(v.other)) return { prod: v.prod as number, other: v.other as number };
  } catch {
    // Not JSON: the default.
  }
  return { ...ANALYTICS_RETENTION_DAYS };
}

/** The ingest over AWS, configured from `INGEST_ENV`. */
export function ingestFromEnvironment(env: Readonly<Record<string, string | undefined>>): Ingest {
  const need = (name: string) => {
    const v = env[name];
    if (!v) throw new Error(`${name} is not set`);
    return v;
  };
  const ssm = new SSMClient({});
  const s3 = new S3Client({});
  const perDay = Number(env[INGEST_ENV.replaySessionsPerDay]);
  return createIngest({
    // The telemetry table is provisioned (foundation/src/stack.ts): more attempts wait out a
    // throttled burst instead of dropping the beacon.
    store: dynamoIngestStore(new DynamoDBClient({ maxAttempts: 6 }), need(INGEST_ENV.table)),
    logs: cloudWatchLogSink(new CloudWatchLogsClient({})),
    maps: s3MapSource(s3, need(INGEST_ENV.artifactsBucket)),
    replays: s3ReplaySink(s3, need(INGEST_ENV.replayBucket)),
    tokens: jwksTokenVerifier({ jwksUri: need(INGEST_ENV.jwksUri), issuer: need(INGEST_ENV.issuer) }),
    secret: async () => {
      const out = await ssm.send(
        new GetParameterCommand({ Name: need(INGEST_ENV.secretParameter), WithDecryption: true }),
      );
      const value = out.Parameter?.Value;
      if (!value) throw new Error('the analytics secret parameter is empty');
      return value;
    },
    replaySessionsPerDay: Number.isInteger(perDay) && perDay >= 0 ? perDay : REPLAY_SESSIONS_PER_DAY,
    retentionDays: parseRetentionDays(env[INGEST_ENV.analyticsRetentionDays]),
    onError: (e) => console.error(JSON.stringify({ level: 'error', msg: String((e as Error)?.stack ?? e) })),
  });
}

/** A Lambda function URL event (payload format 2.0), as much of it as the ingest reads. */
export interface FunctionUrlEvent {
  rawPath?: string;
  rawQueryString?: string;
  headers?: Record<string, string | undefined>;
  cookies?: string[];
  body?: string;
  isBase64Encoded?: boolean;
  requestContext?: { http?: { method?: string } };
}

export interface FunctionUrlResult {
  statusCode: number;
  headers: Record<string, string>;
  body?: string;
}

/** The function URL's handler around an ingest. */
export function functionUrlHandler(ingest: Ingest): (event: FunctionUrlEvent) => Promise<FunctionUrlResult> {
  return async (event) => {
    const headers: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(event.headers ?? {})) headers[k.toLowerCase()] = v;
    // Function URLs move cookies out of the headers.
    if (event.cookies?.length) headers.cookie = event.cookies.join('; ');
    const body = event.body
      ? new Uint8Array(Buffer.from(event.body, event.isBase64Encoded ? 'base64' : 'utf8'))
      : new Uint8Array();
    const req: IngestRequest = {
      method: event.requestContext?.http?.method ?? 'GET',
      path: event.rawPath ?? '/',
      query: event.rawQueryString ?? '',
      headers,
      body,
    };
    const res = await ingest(req);
    return { statusCode: res.status, headers: res.headers, ...(res.body ? { body: res.body } : {}) };
  };
}
