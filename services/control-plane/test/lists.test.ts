import type { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { assert, describe, it } from '@effect/vitest';
import {
  ANALYTICS_APP_HEADER,
  ANALYTICS_ORIGIN_HEADER,
  ANALYTICS_REPLAY_HEADER,
  ANALYTICS_STAGE_HEADER,
  AUTH_COOKIES,
  BEACON_PATH,
  fingerprint,
  JOB_PAYLOAD_PREVIEW_CHARS,
  JobKind,
  listKeys,
  platformNames,
  REPLAY_PATH,
  routeHash,
  type SessionFilters,
  sessionListView,
  type SessionSummary,
  type TelemetryEvent,
  type TraceFilters,
  type TracesResponse,
  telemetryKeys,
} from '@ericminassian/platform-core';
import {
  createIngest,
  type IngestRequest,
  type SessionListUpdate,
  type SessionRow,
} from '@ericminassian/platform-engine/analytics';
import { Effect, Fiber, Layer, Option } from 'effect';
import { TestClock } from 'effect/testing';
import { AlertsTopic } from '../src/alerts/topic.ts';
import { sessionsOf } from '../src/analytics/queries.ts';
import { Analytics } from '../src/analytics/service.ts';
import { GitHub } from '../src/github.ts';
import type { Row } from '../src/insights.ts';
import { Logs } from '../src/logs.ts';
import { TelemetryTable } from '../src/repos/telemetry.ts';
import {
  LIST_BUDGET,
  type ListReader,
  listSessions,
  readNewestFirst,
  type SessionInRange,
  sessionInRange,
  sessionMatches,
  sessionOfItem,
  sessionSummaryOf,
  stageListed,
  stageLogGroup,
  traceListGaps,
  traceListItems,
  traceRootOfItem,
} from '../src/telemetry/lists.ts';
import { TelemetryWriter } from '../src/telemetry/write.ts';
import { awsLayer, memoryState, platform, runtime, settingsLayer } from './support.ts';

type Item = Record<string, unknown>;
type Put = { readonly PutRequest: { readonly Item: Item } };
/** What the tests read of the commands sent: DynamoDB's and CloudWatch Logs' inputs. */
interface Input {
  readonly Key?: { readonly pk: string; readonly sk?: string };
  readonly RequestItems?: Readonly<Record<string, ReadonlyArray<Put>>>;
  readonly ExpressionAttributeValues?: Readonly<Record<string, string>>;
  readonly ScanIndexForward?: boolean;
  readonly Limit?: number;
  readonly ExclusiveStartKey?: { readonly sk: string };
  readonly queryString?: string;
  readonly queryId?: string;
  readonly [k: string]: unknown;
}
type Command = { readonly constructor: { readonly name: string }; readonly input: Input };
/** A BatchWriteItem's puts to the telemetry table. */
const putsOf = (c: Command) => c.input.RequestItems?.['platform-telemetry'] ?? [];
/** The partition a Query read. */
const pkOf = (q: Input) => q.ExpressionAttributeValues?.[':pk'];

const NOW = Date.parse('2026-11-29T12:00:00.000Z');
const HOUR = 3_600_000;
const DAY = 86_400_000;
const WEB = '/platform/apps/shop/prod/web';
const BROWSER = '/platform/apps/shop/prod/browser';
const base = { _p: 1 as const, app: 'shop', stage: 'prod', rev: 'd1' };

// ---------------------------------------------------------------------------
// A telemetry table and Logs Insights, in memory
// ---------------------------------------------------------------------------

/**
 * The telemetry table's list rows as DynamoDB answers them: `since` rows, and Queries of a
 * partition's sort key range (newest first when asked), `Limit` at a time with a
 * `LastEvaluatedKey` whenever a page is full (as DynamoDB does, more rows or not).
 */
function table(items: ReadonlyArray<Item>, o: { since?: { traces?: number; sessions?: number } } = {}) {
  const sent: Command[] = [];
  const state = { fail: false, hang: false };
  const client = {
    send: async (command: Command) => {
      sent.push(command);
      // A throttled table's reads, retried for longer than the list waits.
      if (state.hang && command.constructor.name === 'QueryCommand') return new Promise(() => {});
      if (state.fail)
        throw Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' });
      const { input } = command;
      if (command.constructor.name === 'GetCommand') {
        const list = String(input.Key?.pk).slice('ix#'.length) as 'traces' | 'sessions';
        const since = o.since?.[list];
        return { Item: since === undefined ? undefined : { ...input.Key, since } };
      }
      if (command.constructor.name === 'QueryCommand') {
        const v = input.ExpressionAttributeValues ?? {};
        const listed = /^(tr|ss)#/.test(String(v[':pk']));
        // List partitions are read newest first.
        if (listed) assert.strictEqual(input.ScanIndexForward, false);
        let rows = items
          .filter(
            (i) => i.pk === v[':pk'] && String(i.sk) >= String(v[':a']) && String(i.sk) <= String(v[':b']),
          )
          .toSorted(
            (a, b) => (input.ScanIndexForward === false ? -1 : 1) * String(a.sk).localeCompare(String(b.sk)),
          );
        const after = input.ExclusiveStartKey;
        if (after) rows = rows.filter((r) => String(r.sk) < after.sk);
        const page = rows.slice(0, input.Limit);
        return {
          Items: page,
          ...(page.length === input.Limit ? { LastEvaluatedKey: { pk: v[':pk'], sk: page.at(-1)!.sk } } : {}),
        };
      }
      throw new Error(`unexpected ${command.constructor.name}`);
    },
  } as unknown as DynamoDBDocumentClient;
  const queried = () => sent.filter((c) => c.constructor.name === 'QueryCommand').map((c) => c.input);
  /** The list partitions' queries, and the gaps'. */
  const queries = () => queried().filter((q) => /^(tr|ss)#/.test(String(pkOf(q))));
  const gapQueries = () => queried().filter((q) => String(pkOf(q)).startsWith('gap#'));
  return { client, sent, queries, gapQueries, state };
}

/** The `ListReader` over `table`'s client, as the services make it. */
const readerOf = (t: ReturnType<typeof table>): ListReader => ({
  since: (list) =>
    Effect.promise(async () => {
      const res = (await t.client.send({
        constructor: { name: 'GetCommand' },
        input: { Key: { pk: `ix#${list}` } },
      } as never)) as {
        Item?: { since: number };
      };
      return res.Item?.since;
    }),
  gaps: (list, app, stage, oldest, newest) =>
    Effect.promise(async () => {
      const res = (await t.client.send({
        constructor: { name: 'QueryCommand' },
        input: {
          ExpressionAttributeValues: {
            ':pk': telemetryKeys.listGaps(list, app, stage),
            ':a': oldest,
            ':b': newest,
          },
        },
      } as never)) as { Items: Item[] };
      return new Set(res.Items.map((i) => String(i.sk)));
    }),
  page: (o) =>
    Effect.promise(async () => {
      const res = (await t.client.send({
        constructor: { name: 'QueryCommand' },
        input: {
          ScanIndexForward: false,
          Limit: o.limit,
          ExpressionAttributeValues: { ':pk': o.pk, ':a': o.between[0], ':b': o.between[1] },
          ...(o.start ? { ExclusiveStartKey: o.start } : {}),
        },
      } as never)) as { Items: Item[]; LastEvaluatedKey?: Item };
      return { items: res.Items, next: res.LastEvaluatedKey };
    }),
});

// A small Logs Insights: what the trace list's query selects, evaluated over lines.

type Token =
  | { readonly k: 'punct' | 'word' | 'str'; readonly v: string }
  | { readonly k: 'num'; readonly v: number }
  | { readonly k: 'regex'; readonly v: string };

function tokens(src: string): Token[] {
  const out: Token[] = [];
  for (let i = 0; i < src.length;) {
    const c = src[i]!;
    const rest = src.slice(i);
    if (/\s/.test(c)) i++;
    else if (c === '"' || c === '`') {
      const end = src.indexOf(c, i + 1);
      out.push({ k: c === '"' ? 'str' : 'word', v: src.slice(i + 1, end) });
      i = end + 1;
    } else if (/^(>=|<=|!=)/.test(rest)) {
      out.push({ k: 'punct', v: rest.slice(0, 2) });
      i += 2;
    } else if (c === '/') {
      const m = /^\/((?:\\.|[^/\\])*)\//.exec(rest)!;
      out.push({ k: 'regex', v: m[1]! });
      i += m[0].length;
    } else if ('()[],=<>'.includes(c)) {
      out.push({ k: 'punct', v: c });
      i++;
    } else if (/^-?\d/.test(rest)) {
      const m = /^-?\d+(\.\d+)?/.exec(rest)![0];
      out.push({ k: 'num', v: Number(m) });
      i += m.length;
    } else {
      const m = /^[A-Za-z_@][\w@.]*/.exec(rest)![0];
      out.push({ k: 'word', v: m });
      i += m.length;
    }
  }
  return out;
}

interface Logged {
  readonly timestamp: number;
  readonly fields: Readonly<Record<string, unknown>>;
}

/**
 * A `filter` stage as a predicate: `and`, `or`, `not`, parentheses, comparisons, `in`, `like`, `ispresent`.
 */
function predicate(src: string): (r: Logged) => boolean {
  const ts = tokens(src);
  let i = 0;
  const peek = () => ts[i];
  const take = (v?: string) => {
    const t = ts[i++];
    if (!t || (v !== undefined && t.v !== v)) throw new Error(`expected ${v ?? 'a token'} at ${i} of ${src}`);
    return t;
  };
  const value = (): ((r: Logged) => unknown) => {
    const t = take();
    if (t.k === 'num' || t.k === 'str') return () => t.v;
    if (t.v === 'toMillis') {
      take('(');
      take('@timestamp');
      take(')');
      return (r) => r.timestamp;
    }
    if (t.v === 'concat' || t.v === 'substr') {
      take('(');
      const args = [value()];
      while (peek()?.v === ',') {
        take(',');
        args.push(value());
      }
      take(')');
      return (r) => {
        const read = args.map((a) => a(r));
        if (read.some((v) => v === undefined)) return undefined;
        return t.v === 'concat'
          ? read.join('')
          : String(read[0]).slice(Number(read[1]), Number(read[1]) + Number(read[2]));
      };
    }
    return (r) => r.fields[t.v];
  };
  const same = (a: unknown, b: unknown) => a !== undefined && typeof a === typeof b && a === b;
  const comparison = (): ((r: Logged) => boolean) => {
    const left = value();
    const op = take().v;
    if (op === 'in') {
      take('[');
      const options: Array<(r: Logged) => unknown> = [];
      while (peek()?.v !== ']') {
        options.push(value());
        if (peek()?.v === ',') take(',');
      }
      take(']');
      return (r) => options.some((o) => same(left(r), o(r)));
    }
    if (op === 'like') {
      const t = take();
      if (t.k !== 'regex') throw new Error(`like takes a regex in ${src}`);
      const regex = new RegExp(t.v);
      return (r) => {
        const a = left(r);
        return (typeof a === 'string' || typeof a === 'number') && regex.test(String(a));
      };
    }
    const right = value();
    return (r) => {
      const a = left(r);
      const b = right(r);
      if (op === '=') return same(a, b);
      if (op === '!=') return a !== undefined && !same(a, b);
      if (typeof a !== 'number' || typeof b !== 'number') return false;
      return op === '>=' ? a >= b : op === '<=' ? a <= b : op === '<' ? a < b : a > b;
    };
  };
  const unary = (): ((r: Logged) => boolean) => {
    const t = peek();
    if (t?.v === 'not') {
      take();
      const inner = unary();
      return (r) => !inner(r);
    }
    if (t?.v === '(') {
      take('(');
      const inner = or();
      take(')');
      return inner;
    }
    if (t?.v === 'ispresent') {
      take();
      take('(');
      const field = take().v as string;
      take(')');
      return (r) => r.fields[field] !== undefined;
    }
    return comparison();
  };
  const and = () => {
    const parts = [unary()];
    while (peek()?.v === 'and') {
      take();
      parts.push(unary());
    }
    return (r: Logged) => parts.every((p) => p(r));
  };
  const or = (): ((r: Logged) => boolean) => {
    const parts = [and()];
    while (peek()?.v === 'or') {
      take();
      parts.push(and());
    }
    return (r) => parts.some((p) => p(r));
  };
  const out = or();
  if (i !== ts.length) throw new Error(`unread ${JSON.stringify(ts.slice(i))} of ${src}`);
  return out;
}

/** What Logs Insights answers the trace list's query with: its filter, newest first, its limit. */
function insightsTraces(query: string, logged: ReadonlyArray<Logged>): Row[] {
  const stages = query.split('\n| ');
  assert.deepStrictEqual(stages.slice(1, 3), ['fields @timestamp, @message', 'sort @timestamp desc']);
  const keep = predicate(stages[0]!.replace(/^filter /, ''));
  const limit = Number(/^limit (\d+)$/.exec(stages[3]!)![1]);
  return logged
    .filter(keep)
    .toSorted((a, b) => b.timestamp - a.timestamp)
    .slice(0, limit)
    .map((l) => ({
      '@timestamp': new Date(l.timestamp).toISOString().replace('T', ' ').replace('Z', ''),
      '@message': JSON.stringify(l.fields),
    }));
}

/** CloudWatch Logs whose stage has web, worker and browser groups, answering Insights with `answer`. */
function logsClient(answer: (query: string) => ReadonlyArray<Row>) {
  const queries = new Map<string, string>();
  const started: string[] = [];
  const client = {
    send: async (command: Command) => {
      switch (command.constructor.name) {
        case 'DescribeLogGroupsCommand':
          return {
            logGroups: ['web', 'worker', 'browser'].map((g) => ({
              logGroupName: `${String(command.input.logGroupNamePrefix)}${g}`,
            })),
          };
        case 'StartQueryCommand': {
          const queryId = `q${queries.size}`;
          queries.set(queryId, String(command.input.queryString));
          started.push(String(command.input.queryString));
          return { queryId };
        }
        case 'GetQueryResultsCommand':
          return {
            status: 'Complete',
            results: answer(queries.get(String(command.input.queryId)) ?? '').map((r) =>
              Object.entries(r).map(([field, value]) => ({ field, value })),
            ),
          };
        default:
          throw new Error(`unexpected ${command.constructor.name}`);
      }
    },
  } as unknown as CloudWatchLogsClient;
  return { client, started };
}

/** Runs `effect` to its end, moving the test clock on while it polls Logs Insights. */
const settle = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(effect);
    for (let i = 0; i < 100 && !fiber.pollUnsafe(); i++) {
      yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));
      yield* TestClock.adjust('1 second');
    }
    return yield* Fiber.join(fiber);
  });

// ---------------------------------------------------------------------------
// Root lines
// ---------------------------------------------------------------------------

let seq = 0;
const logged = (group: string, timestamp: number, event: TelemetryEvent) => ({
  group,
  id: `${36_000_000 + seq++}`.padStart(56, '0'),
  timestamp,
  event,
});
const req = (ts: number, over: Partial<Extract<TelemetryEvent, { t: 'req' }>> = {}): TelemetryEvent => ({
  ...base,
  t: 'req',
  ts,
  trace: `t${ts}`,
  method: 'GET',
  route: '/api/items/:id',
  status: 200,
  dur: 40,
  ...over,
});
const job = (ts: number, over: Partial<Extract<TelemetryEvent, { t: 'job' }>> = {}): TelemetryEvent => ({
  ...base,
  t: 'job',
  ts,
  trace: `j${ts}`,
  kind: 'queue',
  name: 'send',
  status: 'ok',
  dur: 300,
  ...over,
});
const pageView = (
  ts: number,
  over: Partial<Extract<TelemetryEvent, { t: 'view' }>> = {},
): TelemetryEvent => ({
  ...base,
  t: 'view',
  ts,
  trace: `v${ts}`,
  span: '00000000000000aa',
  sid: '0123456789abcdef',
  path: '/board/7',
  route: '/board/:id',
  ch: 'direct',
  vis: 'v',
  n: 1,
  entry: '/board/:id',
  sb: 1,
  fcp: 640.4,
  ...over,
});

/** A stage's busy day and a half: every kind of root line, and lines that aren't roots. */
function rootLines() {
  const lines: ReturnType<typeof logged>[] = [];
  const start = NOW - 36 * HOUR;
  for (let i = 0; i < 240; i++) {
    const ts = start + i * 9 * 60_000 + (i % 7) * 13;
    const at = ts + (i % 5);
    switch (i % 8) {
      case 0:
        lines.push(
          logged(WEB, at, req(ts, { status: i % 3 === 0 ? 503 : 200, dur: i * 7, span: 'a1b2c3d4e5f60718' })),
        );
        break;
      case 1:
        lines.push(
          logged(
            WEB,
            at,
            req(ts, { method: 'POST', route: '/api/items', status: 201, dur: 12, calls: 3, callMs: 9 }),
          ),
        );
        break;
      case 2:
        lines.push(
          logged(
            '/platform/apps/shop/prod/worker',
            at,
            job(ts, {
              status: i % 3 ? 'ok' : 'error',
              dur: 1_500,
              said: i % 3 ? 'sent' : 'TimeoutError: too late',
              payload: JSON.stringify({ to: `list-${i}` }),
            }),
          ),
        );
        break;
      case 3:
        lines.push(
          logged('/platform/apps/shop/prod/worker', at, job(ts, { kind: 'cron', name: 'nightly', calls: 2 })),
        );
        break;
      case 4:
        lines.push(logged(BROWSER, at, pageView(ts, i % 3 ? {} : { fcp: undefined, span: undefined })));
        break;
      case 5:
        // Not roots: a span, a log line, a request without a trace.
        lines.push(
          logged(WEB, at, { ...base, t: 'span', ts, trace: 't', op: 'db.get', dur: 3, status: 'ok' }),
        );
        lines.push(logged(WEB, at, { ...base, t: 'log', ts, trace: 't', level: 'info', msg: 'hi' }));
        lines.push(logged(WEB, at, { ...req(ts), trace: undefined }));
        break;
      case 6:
        lines.push(logged(WEB, at, req(ts, { route: '/health', dur: 1, parent: 'p' })));
        break;
      default:
        lines.push(logged(WEB, at, req(ts, { status: 404, dur: 1_000, span: 'ffffffffffffffff' })));
    }
  }
  return lines;
}

/** The trace list rows the processor writes for `lines`, a batch per log group. */
const listRows = (lines: ReturnType<typeof rootLines>) =>
  [...Map.groupBy(lines, (l) => l.group)].flatMap(([group, events]) =>
    traceListItems(group, events, platform),
  );

describe('trace list rows', () => {
  it('are a root line’s fields, by its log event’s time and id, kept as long as the line', () => {
    const t = Date.parse('2026-11-29T00:00:00.004Z');
    const id = '36000000000000000000000000000000000000000000000000000001';
    const rows = traceListItems(
      WEB,
      [
        {
          id,
          timestamp: t,
          event: req(t - 2, { span: 'a1b2c3d4e5f60718', calls: 2, callMs: 5, cold: true, user: 'u' }),
        },
        {
          id: `${id}2`,
          timestamp: t,
          event: { ...base, t: 'span', ts: t, trace: 'x', op: 'fetch', dur: 1, status: 'ok' },
        },
        { id: `${id}3`, timestamp: t, event: { ...req(t), trace: undefined } },
      ],
      platform,
    );
    assert.deepStrictEqual(rows, [
      {
        pk: 'tr#shop#prod#2026-11-29',
        sk: `${t}#${fingerprint([id])}`,
        t: 'req',
        trace: `t${t - 2}`,
        ts: t - 2,
        rev: 'd1',
        span: 'a1b2c3d4e5f60718',
        method: 'GET',
        route: '/api/items/:id',
        status: 200,
        dur: 40,
        calls: 2,
        ttl: Math.floor(t / 1000) + 30 * 86_400,
      },
    ]);
    // A redelivered batch puts the same rows; one event twice in a batch is one row.
    const again = traceListItems(
      WEB,
      [
        { id, timestamp: t, event: req(t - 2) },
        { id, timestamp: t, event: req(t - 2) },
      ],
      platform,
    );
    assert.deepStrictEqual(
      again.map((r) => r.sk),
      [rows[0]!.sk],
    );
    // Page views live in the browser group, kept as long as its lines; other stages' a week.
    const [view] = traceListItems(BROWSER, [{ id, timestamp: t, event: pageView(t) }], platform);
    assert.deepInclude(view, {
      t: 'view',
      span: '00000000000000aa',
      fcp: 640.4,
      ttl: Math.floor(t / 1000) + 90 * 86_400,
    });
    assert.strictEqual(
      traceListItems('/platform/apps/shop/pr-3/worker', [{ id, timestamp: t, event: job(t) }], platform)[0]
        ?.ttl,
      Math.floor(t / 1000) + 7 * 86_400,
    );
  });

  it('say what a job’s run was given, what it said and what comes of it, for the runs list', () => {
    const row = (over: Partial<Extract<TelemetryEvent, { t: 'job' }>>) =>
      traceListItems(
        '/platform/apps/shop/prod/worker',
        [{ id: '1', timestamp: NOW, event: job(NOW, over) }],
        platform,
      )[0]!;
    const failed = row({
      status: 'error',
      attempt: 2,
      next: 'retry',
      said: 'TypeError: no such item',
      payload: JSON.stringify({ item: 'x'.repeat(500) }),
      payloadCut: true,
      uses: [{ op: 'db.get', name: 'items', n: 1, ms: 2 }],
    });
    assert.deepInclude(failed, { attempt: 2, next: 'retry', said: 'TypeError: no such item' });
    // The start of its payload alone, and none of its tallies: a row stays under a write unit.
    assert.strictEqual('payload' in failed && failed.payload?.length, JOB_PAYLOAD_PREVIEW_CHARS);
    assert.isBelow(JSON.stringify(failed).length, 1024);
    assert.notProperty(failed, 'uses');
    const { pk: _pk, sk: _sk, ttl: _ttl, ...root } = failed;
    assert.deepStrictEqual(traceRootOfItem(failed), root);
    // A first run that worked and said nothing has none of them; nor does a line of an older SDK.
    for (const key of ['attempt', 'next', 'said', 'payload']) assert.notProperty(row({}), key);
  });

  it('are only of a stage’s web, worker and browser groups, in the stage the group is', () => {
    assert.deepStrictEqual(stageLogGroup('/platform/apps/shop/pr-3/browser'), {
      app: 'shop',
      stage: 'pr-3',
      stream: 'browser',
    });
    for (const group of [
      '/platform/apps/shop/prod/web.local',
      '/platform/edge',
      '/aws/lambda/x',
      '/platform/apps/shop/web',
    ])
      assert.isUndefined(stageLogGroup(group));
    const rows = traceListItems(
      '/platform/apps/shop/prod/web',
      [{ id: '1', timestamp: NOW, event: req(NOW, { app: 'other', stage: 'x' }) }],
      platform,
    );
    assert.strictEqual(rows[0]?.pk, `tr#shop#prod#2026-11-29`);
  });

  it('read back as the roots they were written from, every job kind; nothing for a row it can’t read', () => {
    for (const row of listRows(rootLines())) {
      const { pk: _pk, sk: _sk, ttl: _ttl, ...root } = row;
      assert.deepStrictEqual(traceRootOfItem(row), root);
    }
    for (const kind of JobKind.literals)
      assert.strictEqual(
        traceRootOfItem({ t: 'job', trace: 'x', ts: 1, rev: 'r', kind, name: 'n', status: 'ok', dur: 1 })?.t,
        'job',
      );
    assert.isUndefined(traceRootOfItem({ t: 'req', trace: 'x', ts: 1, rev: 'r', method: 'GET' }));
    assert.isUndefined(
      traceRootOfItem({
        t: 'job',
        trace: 'x',
        ts: 1,
        rev: 'r',
        kind: 'other',
        name: 'n',
        status: 'ok',
        dur: 1,
      }),
    );
  });

  it('leave a stage to Logs Insights when one of its log groups doesn’t reach the processor', () => {
    assert.isFalse(stageListed(platformNames.controlPlaneApp, 'prod'));
    assert.isTrue(stageListed(platformNames.controlPlaneApp, 'pr-3'));
    assert.isTrue(stageListed('shop', 'prod'));
  });
});

describe('the processor’s trace list writes', () => {
  const writer = (send: (command: Command) => unknown) => {
    const sent: Command[] = [];
    const ddb = {
      send: async (command: Command) => (sent.push(command), send(command)),
    } as unknown as DynamoDBDocumentClient;
    const layer = TelemetryWriter.layer.pipe(
      Layer.provide([Layer.fresh(TelemetryTable.layer), Layer.fresh(AlertsTopic.layer)]),
      Layer.provide([awsLayer({ ddb: () => ddb }), settingsLayer(), memoryState(), Layer.mock(GitHub, {})]),
    );
    return {
      sent,
      use: <A>(f: (w: TelemetryWriter['Service']) => Effect.Effect<A>) =>
        TelemetryWriter.use(f).pipe(Effect.provide(layer)),
    };
  };
  const rows = listRows(rootLines());

  it.effect('puts rows 25 a call, again for those left unprocessed, after recording since when once', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      let left = 3;
      const w = writer((command) => {
        if (command.constructor.name === 'GetCommand') return {};
        if (command.constructor.name === 'PutCommand') return {};
        const items = putsOf(command);
        // The first call's last three are throttled once.
        if (left > 0 && items.length === 25) {
          const unprocessed = items.slice(-left);
          left = 0;
          return { UnprocessedItems: { 'platform-telemetry': unprocessed } };
        }
        return {};
      });
      yield* settle(
        w.use((t) =>
          Effect.gen(function* () {
            yield* t.list(rows);
            yield* t.list(rows.slice(0, 2));
            yield* t.list([]);
          }),
        ),
      );
      const names = w.sent.map((c) => c.constructor.name);
      assert.deepStrictEqual(names.slice(0, 2), ['GetCommand', 'PutCommand']);
      assert.deepStrictEqual(w.sent[1]!.input, {
        TableName: 'platform-telemetry',
        Item: { pk: 'ix#traces', sk: 'since', since: NOW + 2 * 60_000 },
        ConditionExpression: 'attribute_not_exists(pk)',
      });
      const batches = w.sent.filter((c) => c.constructor.name === 'BatchWriteCommand');
      const put = batches.flatMap(putsOf);
      assert.isTrue(batches.every((c) => putsOf(c).length <= 25));
      assert.strictEqual(batches.length, Math.ceil(rows.length / 25) + 1 + 1);
      assert.strictEqual(put.length, rows.length + 3 + 2);
      assert.sameMembers(
        [...new Set(put.map((p) => String(p.PutRequest.Item.sk)))],
        rows.map((r) => r.sk),
      );
      // `since` is asked for once an instance.
      assert.strictEqual(names.filter((n) => n === 'GetCommand').length, 1);
    }),
  );

  it.effect('leaves `since` as an earlier processor wrote it', () =>
    Effect.gen(function* () {
      const w = writer((command) => {
        if (command.constructor.name === 'GetCommand') return { Item: { since: 1 } };
        return {};
      });
      yield* w.use((t) => t.list(rows.slice(0, 1)));
      assert.deepStrictEqual(
        w.sent.map((c) => c.constructor.name),
        ['GetCommand', 'BatchWriteCommand'],
      );
    }),
  );

  /** The gap rows a writer put. */
  const gapsOf = (sent: ReadonlyArray<Command>) =>
    sent.flatMap((c) =>
      c.constructor.name === 'PutCommand' &&
      String(c.input.Item && (c.input.Item as Item).pk).startsWith('gap#')
        ? [c.input.Item as Item]
        : [],
    );
  const days = [...new Set(rows.map((r) => r.pk.slice(r.pk.lastIndexOf('#') + 1)))];

  it.effect('records the days of rows left unprocessed as gaps, and never fails the batch', () =>
    Effect.gen(function* () {
      const w = writer((command) =>
        command.constructor.name === 'BatchWriteCommand'
          ? { UnprocessedItems: command.input.RequestItems }
          : { Item: { since: 1 } },
      );
      const exit = yield* settle(Effect.exit(w.use((t) => t.list(rows.slice(0, 3)))));
      assert.strictEqual(exit._tag, 'Success');
      assert.strictEqual(w.sent.filter((c) => c.constructor.name === 'BatchWriteCommand').length, 8);
      const day = rows[0]!.pk.slice(rows[0]!.pk.lastIndexOf('#') + 1);
      assert.deepStrictEqual(gapsOf(w.sent), [
        {
          pk: 'gap#traces#shop#prod',
          sk: day,
          ttl: Math.max(...rows.slice(0, 3).map((r) => r.ttl)) + 86_400,
        },
      ]);
    }),
  );

  it.effect('records gaps when writes fail, and only logs when the gaps can’t be written either', () =>
    Effect.gen(function* () {
      const throttled = () => {
        throw Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' });
      };
      const failing = writer((command) =>
        command.constructor.name === 'BatchWriteCommand' ? throttled() : { Item: { since: 1 } },
      );
      // Throttled past the client's retries (`settle` moves the clock through them).
      assert.strictEqual((yield* settle(Effect.exit(failing.use((t) => t.list(rows)))))._tag, 'Success');
      assert.sameMembers(
        gapsOf(failing.sent).map((g) => g.sk),
        days,
      );
      // The gaps' writes fail too; the start can't be read: the batch still goes on.
      const down = writer(throttled);
      assert.strictEqual((yield* settle(Effect.exit(down.use((t) => t.list(rows)))))._tag, 'Success');
      assert.isTrue(down.sent.some((c) => c.constructor.name === 'PutCommand'));
    }),
  );

  it.effect('gives up on writes that take too long, and records their days', () =>
    Effect.gen(function* () {
      const w = writer((command) =>
        command.constructor.name === 'BatchWriteCommand' ? new Promise(() => {}) : { Item: { since: 1 } },
      );
      const exit = yield* settle(Effect.exit(w.use((t) => t.list(rows))));
      assert.strictEqual(exit._tag, 'Success');
      assert.sameMembers(
        gapsOf(w.sent).map((g) => g.sk),
        days,
      );
    }),
  );

  it.effect('writes rows when `since` can’t be recorded, and tries recording it again next time', () =>
    Effect.gen(function* () {
      let gets = 0;
      const w = writer((command) => {
        if (command.constructor.name !== 'GetCommand') return {};
        gets++;
        // Throttled through the first read's every attempt (the client tries 8 times).
        if (gets <= 8)
          throw Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' });
        return { Item: { since: 1 } };
      });
      yield* settle(
        w.use((t) =>
          Effect.gen(function* () {
            yield* t.list(rows.slice(0, 1));
            yield* t.list(rows.slice(0, 1));
            yield* t.list(rows.slice(0, 1));
          }),
        ),
      );
      assert.deepStrictEqual(
        w.sent.map((c) => c.constructor.name),
        [
          ...Array.from({ length: 8 }, () => 'GetCommand'),
          'BatchWriteCommand',
          'GetCommand',
          'BatchWriteCommand',
          'BatchWriteCommand',
        ],
      );
      assert.deepStrictEqual(gapsOf(w.sent), []);
      assert.deepStrictEqual(traceListGaps([]), []);
    }),
  );
});

// ---------------------------------------------------------------------------
// The trace list against Logs Insights
// ---------------------------------------------------------------------------

describe('the trace list', () => {
  const lines = rootLines();
  const rows = listRows(lines);
  const asLogged: Logged[] = lines.map((l) => ({ timestamp: l.timestamp, fields: l.event }));

  /** `Logs.traces` over the trace list's rows (`since`, or none) and Logs Insights over the lines. */
  const service = (
    o: { since?: number; rows?: ReadonlyArray<Item>; logged?: ReadonlyArray<Logged> } = {},
  ) => {
    const t = table(o.rows ?? rows, { since: o.since === undefined ? {} : { traces: o.since } });
    const cwl = logsClient((query) => insightsTraces(query, o.logged ?? asLogged));
    const layer = Logs.layer.pipe(
      Layer.provide(Layer.fresh(TelemetryTable.layer)),
      Layer.provide([awsLayer({ ddb: () => t.client, logs: () => cwl.client }), settingsLayer()]),
    );
    return {
      table: t,
      started: cwl.started,
      traces: (q: {
        from: number;
        to: number;
        filters?: TraceFilters;
        q?: string;
        limit?: number;
        app?: string;
      }) =>
        settle(Logs.use((l) => l.traces({ app: 'shop', stage: 'prod', ...q })).pipe(Effect.provide(layer))),
    };
  };

  const FILTERS: ReadonlyArray<TraceFilters | undefined> = [
    undefined,
    {},
    { kind: 'req' },
    { kind: 'job' },
    { kind: 'view' },
    { kind: 'view', recorded: true },
    { kind: 'view', minMs: 0 },
    { kind: 'view', outcome: 'ok' },
    { outcome: 'error' },
    { outcome: 'ok' },
    { recorded: true },
    { recorded: false },
    { minMs: 1_000 },
    { minMs: 999.9999 },
    { minMs: 0 },
    { routes: ['GET /api/items/:id'] },
    { routes: ['POST /api/items', 'GET /health'], outcome: 'ok' },
    { routes: [] },
    { jobs: ['queue:send'] },
    { jobs: ['cron:nightly'], routes: ['GET /api/items/:id'] },
    { jobs: ['queue:send'], outcome: 'error', minMs: 1_000 },
    { kind: 'req', jobs: ['queue:send'] },
    { kind: 'job', routes: ['GET /api/items/:id'], recorded: true },
    { routes: ['/api/items/:id'] },
    { routes: ['/api/items'], status: ['2xx'] },
    { status: ['5xx'] },
    { status: ['2xx', '4xx'], outcome: 'ok' },
    { kind: 'job', status: ['2xx'] },
    { revs: ['nope'] },
    { revs: ['d0', 'd1'] },
  ];
  const TEXTS = ['api', 'GET /api', 'queue send', 'view /board', 'too late', 'list-', 'nothing says this'];

  it.effect('answers what Logs Insights does: the same rows, filters, order, limit and truncation', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const from = NOW - 30 * HOUR;
      let answered = 0;
      for (const filters of FILTERS)
        for (const limit of [1, 7, 50, 1000]) {
          const q = { from, to: NOW - HOUR, limit, ...(filters ? { filters } : {}) };
          const listed = service({ since: from - DAY });
          const insights = service();
          const a = yield* listed.traces(q);
          const b = yield* insights.traces(q);
          assert.deepStrictEqual(a, b, JSON.stringify(q));
          assert.deepStrictEqual(listed.started, [], 'the list answered');
          assert.strictEqual(insights.started.length, 1);
          if (b.traces.length) answered++;
        }
      // Every filter but those that select nothing (a page view by its outcome or duration, a
      // request by a job's name, a job by a route or a status, a deployment there isn't) has rows.
      assert.strictEqual(answered, (FILTERS.length - 6) * 4);
    }),
  );

  it.effect('finds text in a row’s name, trace id, payload and last words, as Logs Insights does', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const from = NOW - 30 * HOUR;
      const found: Record<string, number> = {};
      for (const text of TEXTS)
        for (const filters of [undefined, { outcome: 'error' } as const]) {
          const q = { from, to: NOW - HOUR, limit: 50, q: text, ...(filters ? { filters } : {}) };
          const listed = service({ since: from - DAY });
          const a = yield* listed.traces(q);
          assert.deepStrictEqual(a, yield* service().traces(q), JSON.stringify(q));
          assert.deepStrictEqual(listed.started, [], 'the list answered');
          if (!filters) found[text] = a.traces.length;
        }
      assert.deepStrictEqual(
        TEXTS.filter((t) => found[t] === 0),
        ['nothing says this'],
      );
      const refused = yield* Effect.flip(service().traces({ from, to: NOW, q: '{ $.status >= 500 }' }));
      assert.match(refused.message, /search for plain text/);
    }),
  );

  it.effect('reads a busy day’s first page only, and a quiet week in a few round trips', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const busy = service({ since: 0 });
      const res = yield* busy.traces({ from: NOW - DAY, to: NOW, limit: 20 });
      assert.deepStrictEqual([res.traces.length, res.truncated], [20, true]);
      assert.deepStrictEqual(
        busy.table.queries().map((q) => [pkOf(q), q.Limit]),
        [['tr#shop#prod#2026-11-29', 21]],
      );
      // Five rows over ten days: today's partition, then days asked for two, four, then eight at once.
      const few = [3, 4, 6, 9, 10].map((d) => logged(WEB, NOW - d * DAY, req(NOW - d * DAY)));
      const quiet = service({ since: 0, rows: listRows(few) });
      const week = yield* quiet.traces({ from: NOW - 10 * DAY - HOUR, to: NOW, limit: 50 });
      assert.deepStrictEqual(week, {
        traces: few.map((l) => ({
          trace: `t${l.timestamp}`,
          ts: new Date(l.timestamp - 40).toISOString(),
          kind: 'req',
          name: 'GET /api/items/:id',
          status: 200,
          failed: false,
          dur: 40,
          recorded: false,
          rev: 'd1',
        })),
        truncated: false,
      } satisfies TracesResponse);
      assert.deepStrictEqual(
        quiet.table.queries().map(pkOf),
        listKeys.days(NOW - 10 * DAY - HOUR, NOW).map((d) => telemetryKeys.traceList('shop', 'prod', d)),
      );
      assert.isTrue(quiet.table.queries().every((q) => q.Limit === 51));
    }),
  );

  it.effect(
    'asks Logs Insights for a range from before the list, while it has none, past its budget, or when it fails',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const q = { from: NOW - DAY, to: NOW, limit: 10 };
        const expected = yield* service().traces(q);
        // No `since` yet; a range that starts before it.
        for (const since of [undefined, NOW - DAY + 1]) {
          const s = service(since === undefined ? {} : { since });
          assert.deepStrictEqual(yield* s.traces(q), expected);
          assert.strictEqual(s.started.length, 1);
          assert.deepStrictEqual(s.table.queries(), []);
        }
        // A failed read, and one that takes too long.
        const failing = service({ since: 0 });
        failing.table.state.fail = true;
        assert.deepStrictEqual(yield* failing.traces(q), expected);
        assert.strictEqual(failing.started.length, 1);
        const slow = service({ since: 0 });
        slow.table.state.hang = true;
        assert.deepStrictEqual(yield* slow.traces(q), expected);
        assert.strictEqual(slow.started.length, 1);
        // A filter few rows pass, over more rows than the budget: the list stops there.
        const many = Array.from({ length: LIST_BUDGET.traces + 10 }, (_, i) =>
          logged(WEB, NOW - 1_000 - i, req(NOW - 1_000 - i)),
        );
        const rare = [...many, logged(WEB, NOW - DAY + 5, req(NOW - DAY + 5, { status: 500 }))];
        const busy = service({
          since: 0,
          rows: listRows(rare),
          logged: rare.map((l) => ({ timestamp: l.timestamp, fields: l.event })),
        });
        const failed = yield* busy.traces({ ...q, filters: { outcome: 'error' } });
        assert.deepStrictEqual(
          failed.traces.map((t) => t.status),
          [500],
        );
        assert.strictEqual(busy.started.length, 1);
        const read = busy.table.queries().reduce((n, x) => n + Number(x.Limit), 0);
        assert.isAtMost(read, LIST_BUDGET.traces);
        // Unfiltered, the same rows answer from the list.
        const plain = service({ since: 0, rows: listRows(rare) });
        assert.strictEqual((yield* plain.traces(q)).traces.length, 10);
        assert.deepStrictEqual(plain.started, []);
      }),
  );

  it.effect(
    'asks Logs Insights over a day that may miss rows, for a row it can’t read, and for the control plane',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const q = { from: NOW - 3 * HOUR, to: NOW, limit: 10 };
        const expected = yield* service().traces(q);
        // Yesterday's gap doesn't touch the range; today's does.
        const gap = (day: string) => ({ pk: 'gap#traces#shop#prod', sk: day, ttl: NOW / 1000 + 1_000 });
        const before = service({ since: 0, rows: [...rows, gap('2026-11-28')] });
        assert.deepStrictEqual(yield* before.traces(q), expected);
        assert.deepStrictEqual(before.started, []);
        assert.deepStrictEqual(
          before.table.gapQueries().map((g) => g.ExpressionAttributeValues),
          [{ ':pk': 'gap#traces#shop#prod', ':a': '2026-11-29', ':b': '2026-11-29' }],
        );
        const gapped = service({ since: 0, rows: [...rows, gap('2026-11-29')] });
        assert.deepStrictEqual(yield* gapped.traces(q), expected);
        assert.strictEqual(gapped.started.length, 1);
        assert.deepStrictEqual(gapped.table.queries(), []);
        // A row of a job kind this code doesn't know (a newer processor's) among those read.
        const newer = {
          ...rows.findLast((r) => r.t === 'job')!,
          sk: listKeys.sk(NOW - HOUR, 'ff'),
          kind: 'stream',
        };
        const unknown = service({ since: 0, rows: [...rows, newer] });
        assert.deepStrictEqual(yield* unknown.traces(q), expected);
        assert.strictEqual(unknown.started.length, 1);
        // The control plane's own worker log group doesn't reach the processor.
        const own = service({ since: 0, rows });
        yield* own.traces({ ...q, app: platformNames.controlPlaneApp });
        assert.strictEqual(own.started.length, 1);
        assert.deepStrictEqual(own.table.sent, []);
      }),
  );

  it.effect('leaves out rows past their TTL, which DynamoDB deletes in its own time', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const fresh = logged(WEB, NOW - HOUR, req(NOW - HOUR));
      const [row] = listRows([fresh]);
      const stale = { ...row!, sk: listKeys.sk(NOW - 2 * HOUR, 'aa'), trace: 'old', ttl: NOW / 1000 - 1 };
      const res = yield* service({ since: 0, rows: [row!, stale] }).traces({ from: NOW - DAY, to: NOW });
      assert.deepStrictEqual(
        res.traces.map((t) => t.trace),
        [`t${NOW - HOUR}`],
      );
    }),
  );
});

describe('reading a list newest first', () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({ pk: `p${i % 3}`, sk: listKeys.sk(1_000 - i, 'x') }));

  it.effect('reads partitions in order, a partition’s pages in turn, until told to stop', () =>
    Effect.gen(function* () {
      const t = table(rows);
      const seen: string[] = [];
      const read = yield* readNewestFirst({
        reader: readerOf(t),
        partitions: ['p0', 'p1', 'p2'],
        between: listKeys.between(0, 2_000),
        budget: 100,
        pageSize: 4,
        take: (item) => {
          seen.push(`${String(item.pk)}/${listKeys.time(String(item.sk))}`);
          return seen.length < 13;
        },
      });
      assert.strictEqual(read, 'done');
      assert.deepStrictEqual(seen, [
        ...[1000, 997, 994, 991, 988, 985, 982, 979, 976, 973].map((ms) => `p0/${ms}`),
        'p1/999',
        'p1/996',
        'p1/993',
      ]);
    }),
  );

  it.effect('says when its budget ran out before the rows did', () =>
    Effect.gen(function* () {
      const t = table(rows);
      const read = (budget: number) =>
        readNewestFirst({
          reader: readerOf(t),
          partitions: ['p0', 'p1', 'p2'],
          between: listKeys.between(0, 2_000),
          budget,
          pageSize: 6,
          take: () => true,
        });
      assert.strictEqual(yield* read(25), 'over');
      // Exactly the rows there are: every page was read, and the last one came back short.
      assert.strictEqual(yield* read(31), 'done');
    }),
  );
});

// ---------------------------------------------------------------------------
// The session list against Logs Insights
// ---------------------------------------------------------------------------

const SECRET = 's';
const CHROME =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';

/** A session list row in memory, as DynamoDB keeps it from the ingest's updates. */
function applyListUpdate(row: Item | undefined, u: SessionListUpdate): Item {
  const next: Item = { ...row };
  next.last = Math.max(Number(row?.last ?? Number.NEGATIVE_INFINITY), u.last);
  next.ttl = u.ttl;
  if (u.first) Object.assign(next, u.first);
  else if (u.fill) for (const [k, v] of Object.entries(u.fill)) next[k] ??= v;
  for (const k of ['pages', 'events', 'errors'] as const) if (u[k]) next[k] = Number(next[k] ?? 0) + u[k];
  if (u.views?.length) next.views = new Set([...((next.views as Set<string>) ?? []), ...u.views]);
  if (u.more) next.more = true;
  if (u.user) next.user = u.user;
  if (u.replay) next.replay = true;
  return next;
}

/**
 * The analytics ingest (the platform's own) over an in-memory table: the lines it writes, and the
 * session list rows it keeps as DynamoDB would hold them.
 */
function ingestRun() {
  const clock = { t: NOW - 20 * HOUR };
  const sessions = new Map<string, SessionRow>();
  const listed = new Map<string, Item>();
  const lines: TelemetryEvent[] = [];
  const chunks = new Set<string>();
  const ingest = createIngest({
    store: {
      salt: async () => 'c2FsdA',
      getSession: async (key) => sessions.get(key.visitor),
      async putSession(key, row, expected) {
        const cur = sessions.get(key.visitor);
        if (expected ? cur?.sid !== expected.sid || cur.last !== expected.last : cur) return false;
        sessions.set(key.visitor, { ...row });
        return true;
      },
      async continueSession(key, expected, view) {
        const cur = sessions.get(key.visitor);
        if (cur?.sid !== expected.sid || cur.last !== expected.last) return false;
        sessions.set(key.visitor, { ...cur, n: cur.n + 1, last: view.last, rev: view.rev, eng: true });
        return true;
      },
      async engage(key, sid) {
        const cur = sessions.get(key.visitor);
        if (cur?.sid !== sid) return 'missing';
        if (cur.eng) return 'already';
        cur.eng = true;
        return { row: { ...cur } };
      },
      firstUserOfDay: async () => false,
      countReplay: async () => true,
      addReplayChunk: async () => true,
      flags: async () => undefined,
      async listSession(key, update) {
        const pk = telemetryKeys.sessionList(
          key.app,
          key.stage,
          new Date(key.start).toISOString().slice(0, 10),
        );
        const sk = listKeys.sk(key.start, key.sid);
        listed.set(`${pk} ${sk}`, { pk, sk, ...applyListUpdate(listed.get(`${pk} ${sk}`), update) });
      },
      markListed: async () => {},
      markListGap: async () => {
        throw new Error('no list write fails here');
      },
    },
    logs: { write: async (_group, written) => void lines.push(...written) },
    maps: async () => undefined,
    replays: { put: async (key) => (chunks.has(key) ? 'exists' : (chunks.add(key), 'stored')) },
    tokens: { verify: async (token) => (token === 'ada' ? { sub: 'user-ada' } : undefined) },
    secret: async () => SECRET,
    replaySessionsPerDay: 100,
    now: () => clock.t,
    onError: (e) => {
      throw e;
    },
  });
  const send = async (
    who: { ip: string; ua?: string; country?: string; cookie?: string; replay?: boolean },
    body: unknown,
    path = BEACON_PATH,
    query = '',
  ) => {
    const request: IngestRequest = {
      method: 'POST',
      path,
      query,
      headers: {
        [ANALYTICS_ORIGIN_HEADER]: SECRET,
        [ANALYTICS_APP_HEADER]: 'shop',
        [ANALYTICS_STAGE_HEADER]: 'prod',
        'user-agent': who.ua ?? CHROME,
        'cloudfront-viewer-address': `${who.ip}:443`,
        'cloudfront-viewer-country': who.country ?? 'DE',
        ...(who.cookie ? { cookie: `${AUTH_COOKIES.id}=${who.cookie}` } : {}),
        ...(who.replay ? { [ANALYTICS_REPLAY_HEADER]: '1' } : {}),
      },
      body: body instanceof Uint8Array ? body : new TextEncoder().encode(JSON.stringify(body)),
    };
    const res = await ingest(request);
    return res.body ? (JSON.parse(res.body) as { sid: string }) : undefined;
  };
  let views = 0;
  const view = (path: string, extra: Record<string, unknown> = {}) => {
    views++;
    return {
      t: 'view',
      ts: clock.t,
      view: views.toString(16).padStart(16, '0'),
      trace: views.toString(16).padStart(32, 'b'),
      path,
      ...extra,
    };
  };
  const beacon = (e: unknown[], sid?: string) => ({ v: 1, rev: 'd01jabc', e, ...(sid ? { sid } : {}) });
  return { clock, lines, listed, send, view, beacon };
}

/** Four visitors' sessions, as their browsers' agents would send them. */
async function fourSessions() {
  const run = ingestRun();
  const { clock, send, view, beacon } = run;
  const ada = { ip: '203.0.113.1', cookie: 'ada', replay: true };
  const bob = { ip: '203.0.113.2', ua: IPHONE, country: 'US' };
  const cy = { ip: '203.0.113.3' };
  const dee = { ip: '203.0.113.4', country: 'FR' };

  // Ada: signed in, recorded, three pages of a multi-page site, events, an error.
  const a = (await send(ada, beacon([view('/', { ref: 'www.google.com', fcp: 500 })])))!.sid;
  const replay = (s: number) =>
    send(ada, new Uint8Array([1, 2, 3]), REPLAY_PATH, `sid=${a}&seq=${s}&start=${clock.t - 2_000}`);
  clock.t += 10_000;
  await replay(1000);
  clock.t += 20_000;
  await send(
    ada,
    beacon(
      [
        {
          t: 'track',
          ts: clock.t - 500,
          view: '1'.padStart(16, '0'),
          name: 'signup',
          props: { plan: 'pro' },
        },
      ],
      a,
    ),
  );
  clock.t += 60_000;
  await send(ada, beacon([view('/cart')]));
  await replay(2000);
  clock.t += 5_000;
  await send(
    ada,
    beacon(
      [
        { t: 'err', ts: clock.t, path: '/cart', name: 'TypeError', message: 'x is undefined' },
        { t: 'track', ts: clock.t, name: '$rage_click', props: { el: 'button' } },
      ],
      a,
    ),
  );
  clock.t += 70_000;
  await replay(2001);
  clock.t += 1_000;
  await send(
    ada,
    beacon(
      [
        view('/checkout'),
        { t: 'leave', ts: clock.t, view: '1'.padStart(16, '0'), path: '/cart', ms: 60_000 },
      ],
      a,
    ),
  );
  clock.t += 3_000;
  await send(
    ada,
    beacon(
      [{ t: 'leave', ts: clock.t, view: '3'.padStart(16, '0'), path: '/checkout', ms: 3_000, engaged: true }],
      a,
    ),
  );

  // Bob, an hour later: one page on a phone in the US, a bounce.
  clock.t += HOUR;
  const b = (await send(bob, beacon([view('/pricing', { ref: 't.co' })])))!.sid;
  clock.t += 4_000;
  await send(
    bob,
    beacon([{ t: 'leave', ts: clock.t, view: '4'.padStart(16, '0'), path: '/pricing', ms: 4_000 }], b),
  );

  // Cy: a single-page app's route changes in their own beacons, and a failed call.
  clock.t += HOUR;
  const c = (await send(cy, beacon([view('/app')])))!.sid;
  for (const path of ['/app/boards/1', '/app/boards/2', '/app/settings']) {
    clock.t += 15_000;
    await send(cy, beacon([view(path)], c));
  }
  await send(
    cy,
    beacon(
      [{ t: 'call', ts: clock.t, path: '/api/boards', method: 'GET', status: 503, ms: 120, reason: 'http' }],
      c,
    ),
  );

  // Dee: errors only, after a view.
  clock.t += 2 * HOUR;
  const d = (await send(dee, beacon([view('/docs/a', { ref: 'news.example.org' })])))!.sid;
  clock.t += 1_000;
  await send(dee, beacon([{ t: 'err', ts: clock.t, path: '/docs/a', name: 'Error', message: 'boom' }], d));
  return { ...run, sids: { a, b, c, d } };
}

/**
 * The sessions Logs Insights answers for the same lines: `sessionsWithQuery`, then `sessionsQuery`
 * (per session: its views' first and last time, count, earliest fields and latest user) and
 * `sessionCountsQuery` (its errors, events, replay chunks and last line), through `sessionsOf`.
 */
function insightsSessions(
  lines: ReadonlyArray<TelemetryEvent>,
  o: { from: number; to: number; filters?: SessionFilters; limit: number },
) {
  const f = o.filters ?? {};
  const inRange = lines.filter((l) => l.ts >= o.from && l.ts <= o.to && 'sid' in l && l.sid);
  const sidOf = (l: TelemetryEvent) => (l as { sid: string }).sid;
  // The sessions with the latest error (or replay chunk) lines, as many as the list's limit.
  const kind = f.errors ? 'err' : f.replay ? 'replay' : undefined;
  const only = kind
    ? new Set(
        [
          ...Map.groupBy(
            inRange.filter((l) => l.t === kind),
            sidOf,
          ),
        ]
          .toSorted(([, x], [, y]) => Math.max(...y.map((l) => l.ts)) - Math.max(...x.map((l) => l.ts)))
          .slice(0, o.limit)
          .map(([sid]) => sid),
      )
    : undefined;
  const views = inRange.filter(
    (l): l is Extract<TelemetryEvent, { t: 'view' }> =>
      l.t === 'view' &&
      (!only || only.has(sidOf(l))) &&
      (f.user === undefined || l.user === f.user) &&
      (f.country === undefined || l.country === f.country) &&
      (f.device === undefined || l.dev === f.device),
  );
  const rows: Row[] = [...Map.groupBy(views, sidOf)]
    .map(([sid, vs]) => {
      const sorted = vs.toSorted((x, y) => x.ts - y.ts);
      const earliest = (k: 'entry' | 'ch' | 'ref' | 'country' | 'dev' | 'br' | 'os') =>
        sorted.find((v) => v[k] !== undefined)?.[k] ?? '';
      return {
        sid,
        s_start: String(sorted[0]!.ts),
        s_last: String(sorted.at(-1)!.ts),
        s_pages: String(sorted.length),
        s_hits: String(sorted.filter((v) => v.route === f.page).length),
        s_entry: earliest('entry'),
        s_ch: earliest('ch'),
        s_ref: earliest('ref'),
        s_country: earliest('country'),
        s_dev: earliest('dev'),
        s_br: earliest('br'),
        s_os: earliest('os'),
        s_user: sorted.findLast((v) => v.user)?.user ?? '',
      };
    })
    .filter((r) => f.page === undefined || Number(r.s_hits) > 0)
    .toSorted((x, y) => Number(y.s_start) - Number(x.s_start))
    .slice(0, o.limit);
  const listed = new Set(rows.map((r) => r.sid));
  const counts: Row[] = [
    ...Map.groupBy(
      inRange.filter((l) => listed.has(sidOf(l))),
      sidOf,
    ),
  ].map(([sid, ls]) => ({
    sid,
    errors: String(ls.filter((l) => l.t === 'err').length),
    events: String(ls.filter((l) => l.t === 'track').length),
    replays: String(ls.filter((l) => l.t === 'replay').length),
    last: String(Math.max(...ls.map((l) => l.ts))),
  }));
  const out = sessionsOf(rows, counts);
  return f.errors && f.replay ? out.filter((s) => s.replay) : out;
}

describe('session list rows', () => {
  const item = {
    pk: 'ss#shop#prod#2026-11-29',
    sk: listKeys.sk(NOW, '0123456789abcdef'),
    start: NOW - 3,
    last: NOW + 9_000,
    pages: 2,
    events: 1,
    entry: '/',
    ch: 'search',
    ref: 'www.google.com',
    country: 'DE',
    user: 'abcd1234',
    views: new Set([sessionListView(NOW - 3, '/'), sessionListView(NOW + 4_000, '/b')]),
    ttl: NOW / 1000 + 90 * 86_400,
  };

  it('read back as the ingest wrote them, pending without a first view, nothing when unreadable', () => {
    const found = sessionOfItem(item);
    assert.isTrue(typeof found === 'object');
    if (typeof found !== 'object') return;
    assert.strictEqual(found.sid, '0123456789abcdef');
    const seen = sessionInRange(found.row, NOW - HOUR, NOW + HOUR);
    assert.deepStrictEqual(seen, {
      start: NOW - 3,
      pages: 2,
      routes: new Set([routeHash('/'), routeHash('/b')]),
      path: [routeHash('/'), routeHash('/b')],
      partial: false,
    });
    assert.deepStrictEqual(sessionSummaryOf(found.sid, found.row, seen as SessionInRange, NOW + HOUR), {
      sid: '0123456789abcdef',
      start: new Date(NOW - 3).toISOString(),
      end: new Date(NOW + 9_000).toISOString(),
      durationMs: 9_003,
      pages: 2,
      entry: '/',
      ch: 'search',
      ref: 'www.google.com',
      country: 'DE',
      user: 'abcd1234',
      errors: 0,
      events: 1,
      replay: false,
    } satisfies SessionSummary);
    assert.strictEqual(sessionOfItem({ ...item, start: undefined }), 'pending');
    assert.isUndefined(sessionOfItem({ ...item, start: 'soon' }));
    assert.isUndefined(sessionOfItem({ ...item, sk: 3 }));
    assert.isUndefined(sessionOfItem({ ...item, views: ['a'] }));
  });

  it('say what a session did in a range: its first view there, its views there, or nothing', () => {
    const row = (views: number[], more = false, last = views.at(-1)! + 30_000) => ({
      start: views[0]!,
      last,
      pages: views.length + (more ? 5 : 0),
      events: 0,
      errors: 0,
      entry: '/',
      views: new Set(views.map((t, i) => sessionListView(t, `/p${i}`))),
      ...(more ? { more: true } : {}),
      ttl: 0,
    });
    const at = (h: number, m: number) =>
      Date.parse(`2026-11-29T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`);
    const from = at(11, 0);
    const to = at(12, 0);
    // Started at 10:50, viewed a page at 11:55: listed by its view in the range.
    assert.deepStrictEqual(sessionInRange(row([at(10, 50), at(11, 55)]), from, to), {
      start: at(11, 55),
      pages: 1,
      routes: new Set([routeHash('/p1')]),
      path: [routeHash('/p1')],
      partial: false,
    });
    // Its last line in the range, but no view there.
    assert.strictEqual(sessionInRange(row([at(10, 20), at(10, 50)]), from, to), 'none');
    assert.strictEqual(sessionInRange(row([at(12, 5)]), from, to), 'none');
    // More views than its row keeps: wholly in the range it's all there; else it can't tell.
    assert.deepStrictEqual(sessionInRange(row([at(11, 5), at(11, 6)], true), from, to), {
      start: at(11, 5),
      pages: 7,
      routes: new Set([routeHash('/p0'), routeHash('/p1')]),
      path: [routeHash('/p0'), routeHash('/p1')],
      partial: true,
    });
    // Its kept views are before the range, but its later ones may be in it.
    assert.deepStrictEqual(sessionInRange(row([at(10, 0), at(10, 30)], true, at(11, 30)), from, to), {
      unsure: at(11, 30),
    });
    assert.strictEqual(sessionInRange(row([at(10, 0), at(10, 30)], true), from, to), 'none');
    assert.deepStrictEqual(sessionInRange(row([at(10, 50), at(11, 10)], true), from, to), {
      unsure: at(11, 10),
    });
  });

  it('pass filters as the Insights path selects sessions, and say when a page’s view may be missing', () => {
    const found = sessionOfItem({
      sk: listKeys.sk(NOW, 'x'),
      start: NOW,
      last: NOW,
      errors: 1,
      replay: true,
      user: 'u1',
      country: 'DE',
      dev: 'mobile',
      views: new Set([sessionListView(NOW, '/a')]),
    });
    if (typeof found !== 'object') throw new Error('unread');
    const { row } = found;
    const seen = sessionInRange(row, NOW - HOUR, NOW) as SessionInRange;
    for (const [filters, passes] of [
      [{}, true],
      [{ errors: true, replay: true }, true],
      [{ errors: false }, true],
      [{ user: 'u1', country: 'DE', device: 'mobile', page: '/a' }, true],
      [{ user: 'u2' }, false],
      [{ country: 'US' }, false],
      [{ device: 'desktop' }, false],
      [{ page: '/b' }, false],
    ] as const)
      assert.strictEqual(sessionMatches(row, seen, filters), passes, JSON.stringify(filters));
    assert.isUndefined(sessionMatches(row, { ...seen, partial: true }, { page: '/b' }));
    assert.isFalse(
      sessionMatches({ ...row, errors: 0 }, { ...seen, partial: true }, { page: '/b', errors: true }),
    );
    assert.isFalse(sessionMatches({ ...row, errors: 0 }, seen, { errors: true }));
  });
});

describe('the session list', () => {
  const sessions = (
    rows: ReadonlyArray<Item>,
    o: { from: number; to: number; filters?: SessionFilters; limit: number },
    since = 0,
  ) =>
    listSessions(readerOf(table(rows, { since: { sessions: since } })), platform, {
      app: 'shop',
      stage: 'prod',
      ...o,
    });

  it.effect('answers what Logs Insights does for the same sessions, with every filter', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const run = yield* Effect.promise(fourSessions);
      const rows = [...run.listed.values()];
      assert.strictEqual(rows.length, 4);
      const from = NOW - 21 * HOUR;
      const all: SessionFilters[] = [
        {},
        { errors: true },
        { replay: true },
        { errors: true, replay: true },
        { user: fingerprint(['user-ada']) },
        { user: '0000aaaa' },
        { page: '/cart' },
        { page: '/app/boards/:id' },
        { page: '/nowhere' },
        { country: 'US' },
        { device: 'mobile' },
        { device: 'desktop', errors: true },
      ];
      for (const filters of all)
        for (const limit of [1, 2, 50]) {
          const o = { from, to: NOW, filters, limit };
          const listed = Option.getOrThrow(yield* sessions(rows, o));
          // Insights filters by replay after the limit when both are asked for, so a few sessions
          // with later errors can leave it none to show: the list has the newest that pass both.
          if (filters.errors && filters.replay && limit < 2) {
            assert.deepStrictEqual(insightsSessions(run.lines, o), []);
            assert.deepStrictEqual(
              listed.map((x) => x.sid),
              [run.sids.a],
            );
            continue;
          }
          assert.deepStrictEqual(listed, insightsSessions(run.lines, o), JSON.stringify(o));
        }
      const [ada] = insightsSessions(run.lines, { from, to: NOW, filters: { replay: true }, limit: 1 });
      assert.deepStrictEqual(
        [ada?.sid, ada?.pages, ada?.events, ada?.errors, ada?.replay, ada?.ch, ada?.dev],
        [run.sids.a, 3, 2, 1, true, 'search', 'desktop'],
      );
    }),
  );

  it.effect('lists a session that started before the range by its first view in it, as Insights does', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const run = yield* Effect.promise(fourSessions);
      const rows = [...run.listed.values()];
      const starts = rows.map((r) => Number(r.start)).toSorted((a, b) => a - b);
      // From just after Ada's first view: her later views (and every other line) are in the range.
      const o = { from: starts[0]! + 1, to: NOW, limit: 50 };
      const later = Option.getOrThrow(yield* sessions(rows, o));
      assert.deepStrictEqual(later, insightsSessions(run.lines, o));
      assert.deepStrictEqual(
        later.map((s) => [s.sid, s.pages, s.ref]),
        [
          [run.sids.d, 1, 'news.example.org'],
          [run.sids.c, 4, undefined],
          [run.sids.b, 1, 't.co'],
          [run.sids.a, 2, undefined],
        ],
      );
      // To just before Dee's key: a view line can be up to `BEACON_MAX_AGE_MS` before its row's key.
      const dee = rows.find((r) => Number(r.start) === starts[3])!;
      const early = starts[3]! - 5 * 60_000;
      const shifted = rows.map((r) =>
        r === dee ? { ...r, start: early, views: new Set([sessionListView(early, '/docs/a')]) } : r,
      );
      const before = Option.getOrThrow(
        yield* sessions(shifted, { from: starts[0]! - 1, to: starts[3]! - 60_000, limit: 50 }),
      );
      assert.deepStrictEqual(
        before.map((s) => s.sid),
        [run.sids.d, run.sids.c, run.sids.b, run.sids.a],
      );
    }),
  );

  /** A session list row of views at `views` (epoch ms), its last line `tail` ms after the last. */
  const sessionRow = (sid: string, views: number[], o: { more?: boolean; tail?: number } = {}) => ({
    pk: telemetryKeys.sessionList('shop', 'prod', new Date(views[0]!).toISOString().slice(0, 10)),
    sk: listKeys.sk(views[0]!, sid),
    start: views[0]!,
    last: views.at(-1)! + (o.tail ?? 5_000),
    pages: views.length,
    entry: '/',
    views: new Set(views.map((t) => sessionListView(t, '/'))),
    ...(o.more ? { more: true } : {}),
    ttl: NOW / 1000 + 1_000,
  });

  it.effect('puts a session that started at 10:50 and viewed a page at 11:55 first in 11:00 to 12:00', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const at = (h: number, m: number) => Date.parse(`2026-11-29T${h}:${String(m).padStart(2, '0')}:00Z`);
      const rows = [
        sessionRow('000000000000000a', [at(10, 50), at(11, 55)]),
        sessionRow('000000000000000b', [at(11, 30)]),
        // Over before the range.
        sessionRow('000000000000000c', [at(10, 20), at(10, 40)]),
      ];
      const t = table(rows, { since: { sessions: 0 } });
      const res = Option.getOrThrow(
        yield* listSessions(readerOf(t), platform, {
          app: 'shop',
          stage: 'prod',
          from: at(11, 0),
          to: NOW,
          limit: 50,
        }),
      );
      assert.deepStrictEqual(
        res.map((s) => [s.sid, s.start, s.pages]),
        [
          ['000000000000000a', new Date(at(11, 55)).toISOString(), 1],
          ['000000000000000b', new Date(at(11, 30)).toISOString(), 1],
        ],
      );
      // The read went back a day: a session that started then can still have a view in the range.
      assert.deepStrictEqual(t.queries().map(pkOf), ['ss#shop#prod#2026-11-29', 'ss#shop#prod#2026-11-28']);
      assert.deepStrictEqual(
        t.queries().map((q) => q.ExpressionAttributeValues?.[':a']),
        [
          listKeys.sk(at(11, 0) - 24 * HOUR, '').slice(0, -1),
          listKeys.sk(at(11, 0) - 24 * HOUR, '').slice(0, -1),
        ],
      );
    }),
  );

  it.effect(
    'keeps the limit latest by their first view in the range, whatever order their rows come in',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        // The view lines' clocks lag their keys by up to a few seconds.
        const rows = Array.from({ length: 300 }, (_, i) => {
          const start = NOW - 1_000 * i - (i % 4) * 900;
          return {
            ...sessionRow(i.toString(16).padStart(16, '0'), [start]),
            sk: listKeys.sk(NOW - 1_000 * i, i.toString(16).padStart(16, '0')),
          };
        });
        const t = table(rows, { since: { sessions: 0 } });
        const res = Option.getOrThrow(
          yield* listSessions(readerOf(t), platform, {
            app: 'shop',
            stage: 'prod',
            from: NOW - 12 * HOUR,
            to: NOW,
            limit: 50,
          }),
        );
        assert.deepStrictEqual(
          res.map((s) => s.start),
          rows
            .toSorted((a, b) => b.start - a.start)
            .slice(0, 50)
            .map((r) => new Date(r.start).toISOString()),
        );
        // Every day back to a session's longest before `from`, each in a page.
        assert.deepStrictEqual(
          t.queries().map((q) => [pkOf(q), q.Limit]),
          [
            ['ss#shop#prod#2026-11-29', 1_000],
            ['ss#shop#prod#2026-11-28', 1_000],
          ],
        );
      }),
  );

  it.effect(
    'leaves a request to Logs Insights for a range before the list, over a gap, past its budget, or a session it can’t tell',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const run = yield* Effect.promise(fourSessions);
        const rows = [...run.listed.values()];
        const o = { from: NOW - 21 * HOUR, to: NOW, limit: 50 };
        // `since` after the earliest a session with a view in the range can have started.
        assert.isTrue(Option.isNone(yield* sessions(rows, o, o.from - 24 * HOUR + 1)));
        assert.isTrue(Option.isSome(yield* sessions(rows, o, o.from - 24 * HOUR)));
        assert.isTrue(
          Option.isNone(
            yield* listSessions(readerOf(table(rows)), platform, { app: 'shop', stage: 'prod', ...o }),
          ),
        );
        // A gap on a day the read covers, its lookback included; one past it doesn't matter.
        const gap = (day: string) => ({ pk: 'gap#sessions#shop#prod', sk: day, ttl: NOW / 1000 + 1_000 });
        assert.isTrue(Option.isNone(yield* sessions([...rows, gap('2026-11-27')], o)));
        assert.isTrue(Option.isSome(yield* sessions([...rows, gap('2026-11-26')], o)));
        // A session whose row may not hold the page among its routes, which the list would show.
        const unsure = rows.map((r) => (listKeys.id(String(r.sk)) === run.sids.a ? { ...r, more: true } : r));
        assert.isTrue(Option.isNone(yield* sessions(unsure, { ...o, filters: { page: '/elsewhere' } })));
        assert.deepStrictEqual(
          Option.getOrThrow(yield* sessions(unsure, { ...o, filters: { page: '/cart' } })).map((x) => x.sid),
          [run.sids.a],
        );
        // One it can't tell about only matters if it could be among those listed.
        const at = (h: number) => Date.parse(`2026-11-29T${String(h).padStart(2, '0')}:00:00Z`);
        const known = sessionRow('000000000000000a', [at(11)]);
        const doubt = sessionRow('000000000000000b', [at(8), at(9)], { more: true, tail: 1.5 * HOUR });
        const hour = { from: at(10), to: NOW, limit: 1 };
        assert.deepStrictEqual(
          Option.getOrThrow(yield* sessions([known, doubt], hour)).map((x) => x.sid),
          ['000000000000000a'],
        );
        assert.isTrue(Option.isNone(yield* sessions([known, doubt], { ...hour, limit: 2 })));
        // A row this code can't read.
        assert.isTrue(Option.isNone(yield* sessions([known, { ...doubt, start: 'soon' }], hour)));
        // A filter few sessions pass over more rows than the budget.
        const many = Array.from({ length: LIST_BUDGET.sessions + 5 }, (_, i) =>
          sessionRow(i.toString(16).padStart(16, '0'), [NOW - 10 * i]),
        );
        assert.isTrue(Option.isNone(yield* sessions(many, { ...o, filters: { errors: true } })));
        assert.isTrue(Option.isNone(yield* sessions(many, o)));
        assert.strictEqual(Option.getOrThrow(yield* sessions(many.slice(0, 2_000), o)).length, 50);
      }),
  );

  it.effect('says the pages a session saw in order, and none when one has no name', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const run = yield* Effect.promise(fourSessions);
      const rows = [...run.listed.values()];
      const pathsWith = (names: (hashes: ReadonlySet<string>) => ReadonlyMap<string, string>) =>
        listSessions(readerOf(table(rows, { since: { sessions: 0 } })), platform, {
          app: 'shop',
          stage: 'prod',
          from: NOW - 21 * HOUR,
          to: NOW,
          limit: 10,
          routes: (_entries, hashes) => Effect.succeed(names(hashes)),
        }).pipe(Effect.map((found) => Option.getOrThrow(found).map((s) => s.path)));
      const named = yield* pathsWith((hashes) => new Map([...hashes].map((hash) => [hash, `/${hash}`])));
      assert.isTrue(named.every((path) => path !== undefined && path.length > 0));
      const [first] = named.toSorted((a, b) => b!.length - a!.length);
      assert.isAbove(new Set(first).size, 1);
      // One page of the longest without a name.
      const gap = yield* pathsWith(
        (hashes) => new Map([...hashes].filter((h) => `/${h}` !== first![0]).map((h) => [h, `/${h}`])),
      );
      assert.isTrue(gap.some((path) => path === undefined));
    }),
  );

  it.effect('is what Analytics.sessions answers, and Logs Insights when the list can’t', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const run = yield* Effect.promise(fourSessions);
      const rows = [...run.listed.values()];
      const service = (since?: number) => {
        const t = table(rows, { since: since === undefined ? {} : { sessions: since } });
        const queries: string[] = [];
        const layer = Analytics.layer.pipe(
          Layer.provide(Layer.fresh(TelemetryTable.layer)),
          Layer.provide([
            awsLayer({ ddb: () => t.client }),
            Layer.mock(Logs, { rows: (q) => Effect.sync(() => (queries.push(q.query), [])) }),
            settingsLayer({ runtime: Effect.succeed(runtime) }),
          ]),
        );
        return {
          t,
          queries,
          sessions: (filters?: SessionFilters) =>
            Analytics.use((a) =>
              a.sessions('shop', 'prod', { filters, from: NOW - 21 * HOUR, to: NOW, limit: 10 }),
            ).pipe(Effect.provide(layer)),
        };
      };
      const listed = service(0);
      const res = yield* listed.sessions({ device: 'mobile' });
      // The page it began on, by name: the row keeps only the pages' hashes.
      const { entry, ...rest } = sessionsSummary(rows, run.sids.b, NOW - 21 * HOUR, NOW);
      assert.deepStrictEqual(res, { sessions: [{ entry, ...rest, path: [entry] }] });
      assert.deepStrictEqual(listed.queries, []);
      const unlisted = service();
      assert.deepStrictEqual(yield* unlisted.sessions(), { sessions: [] });
      assert.strictEqual(unlisted.queries.length, 1);
      // A failed read, too.
      const failing = service(0);
      failing.t.state.fail = true;
      // Throttled past the client's retries and the list's wait (`settle` moves the clock).
      yield* settle(failing.sessions());
      assert.strictEqual(failing.queries.length, 1);
    }),
  );
});

/** The list's summary of the session `sid` among `rows`. */
function sessionsSummary(rows: ReadonlyArray<Item>, sid: string, from: number, to: number): SessionSummary {
  for (const r of rows) {
    const found = sessionOfItem(r);
    if (typeof found !== 'object' || found.sid !== sid) continue;
    return sessionSummaryOf(sid, found.row, sessionInRange(found.row, from, to) as SessionInRange, to);
  }
  throw new Error(`no session ${sid}`);
}
