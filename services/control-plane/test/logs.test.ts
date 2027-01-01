import type { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import { assert, describe, it } from '@effect/vitest';
import type { TelemetryEvent } from '@ericminassian/platform-core';
import { Clock, type Duration, Effect, Fiber, Layer, Stream } from 'effect';
import { TestClock } from 'effect/testing';
import { decodeInsightsCursor, INSIGHTS_MAX_ROWS } from '../src/insights.ts';
import {
  CONTEXT_READ_CAP,
  lastEventsBefore,
  Logs,
  occurrencesPlan,
  occurrenceWindow,
  seenOf,
  type TimedEvent,
  toLogLine,
  type WindowReader,
} from '../src/logs.ts';
import { TelemetryTable } from '../src/repos/telemetry.ts';
import { awsLayer, settingsLayer } from './support.ts';

type Command = { readonly constructor: { readonly name: string }; readonly input: Record<string, unknown> };

const PREFIX = '/platform/apps/shop/prod/';
const T0 = Date.parse('2026-11-16T10:00:00Z');
const base = { _p: 1 as const, app: 'shop', stage: 'prod', rev: 'd1', trace: 'abcdef0123456789' };

/** `Logs` over a CloudWatch Logs client whose stage has `groups`, answering everything else with `answer`. */
const logsWith = (answer: (command: Command) => unknown, groups = ['web', 'web.local', 'worker']) => {
  const sent: Command[] = [];
  const client = {
    send: async (command: Command) => {
      sent.push(command);
      if (command.constructor.name === 'DescribeLogGroupsCommand')
        return { logGroups: groups.map((g) => ({ logGroupName: `${PREFIX}${g}` })) };
      return answer(command);
    },
  } as unknown as CloudWatchLogsClient;
  const layer = Logs.layer.pipe(
    Layer.provide(Layer.fresh(TelemetryTable.layer)),
    Layer.provide([awsLayer({ logs: () => client, ddb: () => ({ send: () => ({}) }) }), settingsLayer()]),
  );
  return {
    sent,
    started: () => sent.filter((c) => c.constructor.name === 'StartQueryCommand').map((c) => c.input),
    use: <A, E>(f: (l: Logs['Service']) => Effect.Effect<A, E>) => Effect.provide(Logs.use(f), layer),
  };
};

/** Logs Insights answering every query with the rows `rows` gives for its query string. */
const insights = (rows: (query: string) => ReadonlyArray<Record<string, string>>) => {
  const queries = new Map<string, string>();
  return (command: Command) => {
    if (command.constructor.name === 'StartQueryCommand') {
      const queryId = `q${queries.size}`;
      queries.set(queryId, String(command.input.queryString));
      return { queryId };
    }
    if (command.constructor.name === 'GetQueryResultsCommand') {
      const query = queries.get(String(command.input.queryId)) ?? '';
      return {
        status: 'Complete',
        results: rows(query).map((r) => Object.entries(r).map(([field, value]) => ({ field, value }))),
        statistics: { recordsMatched: 2, recordsScanned: 10, bytesScanned: 1_000 },
      };
    }
    throw new Error(`unexpected ${command.constructor.name}`);
  };
};

/** Runs `effect` to its end, moving the test clock on while it polls Logs Insights. */
const settle = <A, E>(effect: Effect.Effect<A, E>, step: Duration.Input = '1 second') =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(effect);
    for (let i = 0; i < 100 && !fiber.pollUnsafe(); i++) {
      yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));
      yield* TestClock.adjust(step);
    }
    return yield* Fiber.join(fiber);
  });

const insightsTime = (ms: number) => new Date(ms).toISOString().replace('T', ' ').replace('Z', '');
const awsError = (name: string, message: string) => Object.assign(new Error(message), { name });

describe('a log line', () => {
  it('leaves off an event that older CLIs refuse, and says what it was', () => {
    const line = (e: object) => toLogLine('web', T0, JSON.stringify({ ...base, ts: T0, src: 'web', ...e }));
    const coll = line({ t: 'coll', def: { name: 'notes', partition: ['id'], sort: [], indexes: [] } });
    assert.strictEqual(coll.message, 'collection notes in use');
    assert.notProperty(coll, 'event');
    assert.property(line({ t: 'log', level: 'info', msg: 'hi' }), 'event');
  });
});

describe('filtered log search', () => {
  const line = (ms: number, stream: string, event: Record<string, unknown>) => ({
    '@timestamp': insightsTime(ms),
    '@log': `000000000000:${PREFIX}${stream}`,
    '@logStream': 'ls',
    '@message': JSON.stringify({ ...base, ts: ms, ...event }),
    '@ptr': 'p',
  });
  const rows = [
    line(T0 + 3_000, 'web', { t: 'err', source: 'http', name: 'E', message: 'one', fingerprint: '0a1b2c3d' }),
    line(T0 + 2_000, 'worker', { t: 'log', level: 'error', msg: 'two' }),
    line(T0 + 2_000, 'web', { t: 'log', level: 'error', msg: 'three' }),
  ];
  /** The rows at or before the query's upper time bound, newest first. */
  const upTo = (query: string) => {
    const upper = Number(/toMillis\(@timestamp\) <= (\d+)/.exec(query)?.[1]);
    return rows.filter((r) => Date.parse(`${r['@timestamp'].replace(' ', 'T')}Z`) <= upper);
  };

  it.effect('runs on Logs Insights over the chosen streams, paging back in time', () =>
    Effect.gen(function* () {
      const logs = logsWith(insights(upTo));
      const search = (nextToken?: string) =>
        settle(
          logs.use((l) =>
            l.search({
              app: 'shop',
              stage: 'prod',
              from: T0,
              to: T0 + 60_000,
              q: 'o',
              filters: { levels: ['error'], streams: ['web', 'worker'] },
              limit: 2,
              nextToken,
            }),
          ),
        );
      const first = yield* search();
      assert.deepStrictEqual(
        first.lines.map((l) => [l.stream, l.level, l.message]),
        [
          ['web', 'error', 'E: one'],
          ['worker', 'error', 'two'],
        ],
      );
      const [start] = logs.started();
      assert.strictEqual(start?.queryLanguage, 'CWLI');
      assert.deepStrictEqual(start?.logGroupNames, [`${PREFIX}web`, `${PREFIX}worker`]);
      assert.deepStrictEqual([start?.startTime, start?.endTime], [T0 / 1000, T0 / 1000 + 60]);
      assert.match(
        String(start?.queryString),
        /and @message like \/o\/\n\| fields .*\n\| sort @timestamp desc\n\| limit 3$/,
      );
      const cursor = yield* decodeInsightsCursor(first.nextToken ?? '');
      assert.strictEqual(cursor.b, T0 + 2_000);
      assert.strictEqual(cursor.s.length, 1);

      const second = yield* search(first.nextToken);
      assert.deepStrictEqual(
        second.lines.map((l) => l.message),
        ['three'],
      );
      assert.strictEqual(second.nextToken, undefined);
      assert.match(
        String(logs.started()[1]?.queryString),
        new RegExp(`<= ${T0 + 2_000} and .*\\| limit 4$`, 's'),
      );
    }),
  );

  it.effect('refuses what it can’t query before asking AWS', () =>
    Effect.gen(function* () {
      const logs = logsWith(insights(() => []));
      const search = (options: Partial<Parameters<Logs['Service']['search']>[0]>) =>
        Effect.flip(
          logs.use((l) =>
            l.search({
              app: 'shop',
              stage: 'prod',
              from: 0,
              to: 1,
              filters: { levels: ['warn'] },
              ...options,
            }),
          ),
        );
      assert.strictEqual((yield* search({ nextToken: 'nope' })).message, 'invalid next token');
      assert.match((yield* search({ q: '{ $.status = 500 }' })).message, /filter pattern/);
      assert.strictEqual(
        (yield* search({ filters: { levels: ['warn'], streams: ['../other'] } })).message,
        'stream must be web, worker or browser',
      );
      assert.match((yield* search({ filters: { routes: ['/a" or "'] } })).message, /path pattern/);
      assert.deepStrictEqual(logs.started(), []);
    }),
  );

  it.effect('asks for results soon after starting a query, and reads the log groups once a minute', () =>
    Effect.gen(function* () {
      const logs = logsWith(insights(() => []));
      const described = () => logs.sent.filter((c) => c.constructor.name === 'DescribeLogGroupsCommand');
      yield* logs.use((l) =>
        Effect.gen(function* () {
          const search = l.search({
            app: 'shop',
            stage: 'prod',
            from: 0,
            to: 1,
            filters: { status: ['5xx'] },
          });
          const t0 = yield* Clock.currentTimeMillis;
          yield* settle(search, '50 millis');
          assert.isAtMost((yield* Clock.currentTimeMillis) - t0, 150);
          yield* settle(search, '50 millis');
          assert.strictEqual(described().length, 1);
          yield* TestClock.adjust('61 seconds');
          yield* settle(search, '50 millis');
          assert.strictEqual(described().length, 2);
        }),
      );
    }),
  );

  it.effect('waits out a throttled poll instead of failing the search', () =>
    Effect.gen(function* () {
      let polls = 0;
      const answer = insights(() => []);
      const logs = logsWith((command) => {
        if (command.constructor.name === 'GetQueryResultsCommand' && polls++ < 2)
          throw awsError('ThrottlingException', 'Rate exceeded');
        return answer(command);
      });
      const result = yield* settle(
        logs.use((l) =>
          l.search({ app: 'shop', stage: 'prod', from: 0, to: 1, filters: { status: ['5xx'] } }),
        ),
        '100 millis',
      );
      assert.deepStrictEqual(result.lines, []);
      assert.strictEqual(polls, 3);
    }),
  );

  it.effect('stops a query that runs past 25 s, freeing it for others', () =>
    Effect.gen(function* () {
      const logs = logsWith((command) => {
        if (command.constructor.name === 'StartQueryCommand') return { queryId: 'slow' };
        if (command.constructor.name === 'GetQueryResultsCommand') return { status: 'Running' };
        return {};
      });
      const error = yield* settle(
        Effect.flip(
          logs.use((l) =>
            l.search({ app: 'shop', stage: 'prod', from: 0, to: 1, filters: { status: ['5xx'] } }),
          ),
        ),
        '5 seconds',
      );
      assert.match(error.message, /took longer than 25 s/);
      const stop = logs.sent.find((c) => c.constructor.name === 'StopQueryCommand');
      assert.deepStrictEqual(stop?.input, { queryId: 'slow' });
    }),
  );
});

describe('filter pattern search', () => {
  interface Stored {
    readonly timestamp: number;
    readonly message: string;
    readonly eventId: string;
  }
  const FROM = T0 - 24 * 3_600_000;
  const stored = (stream: string, n: number, ago: (i: number) => number, text = 'hit') =>
    Array.from({ length: n }, (_, i): Stored => ({
      timestamp: T0 - ago(i),
      message: `${text} ${stream}${i}`,
      eventId: `${stream}${text}${i}`,
    }));

  /**
   * Log groups in memory, read as FilterLogEvents reads them: newest first
   * with `startFromHead: false`, a page being the matches among the next
   * `scan` events, so one can be empty and still have a token after it. A
   * token is only good for the range and pattern it came with.
   */
  const cloudWatch = (groups: Record<string, ReadonlyArray<Stored>>, scan: number) => (command: Command) => {
    assert.strictEqual(command.constructor.name, 'FilterLogEventsCommand');
    const input = command.input as {
      logGroupName: string;
      startTime: number;
      endTime: number;
      startFromHead?: boolean;
      limit: number;
      filterPattern?: string;
      nextToken?: string;
    };
    const events = groups[input.logGroupName.slice(PREFIX.length)];
    if (!events) throw awsError('ResourceNotFoundException', 'no such log group');
    const request = `${input.startTime} ${input.endTime} ${input.filterPattern ?? ''}`;
    const [at = 0, madeBy = request] = input.nextToken
      ? (JSON.parse(input.nextToken) as [number, string])
      : [];
    if (madeBy !== request)
      throw awsError('InvalidParameterException', 'The specified nextToken is invalid.');
    const order = input.startFromHead === false ? -1 : 1;
    const inRange = events
      .filter((e) => e.timestamp >= input.startTime && e.timestamp <= input.endTime)
      .toSorted((a, b) => order * (a.timestamp - b.timestamp));
    const text = input.filterPattern?.replaceAll('"', '') ?? '';
    const page: Stored[] = [];
    let i = at;
    for (; i < inRange.length && i < at + scan && page.length < input.limit; i++)
      if (inRange[i]!.message.includes(text)) page.push(inRange[i]!);
    return { events: page, ...(i < inRange.length ? { nextToken: JSON.stringify([i, request]) } : {}) };
  };

  type Options = Partial<Parameters<Logs['Service']['search']>[0]>;
  const searching = (answer: (command: Command) => unknown, groups: string[]) => {
    const logs = logsWith(answer, groups);
    const search = (options: Options = {}) =>
      logs.use((l) => l.search({ app: 'shop', stage: 'prod', from: FROM, to: T0, ...options }));
    return {
      search,
      reads: () => logs.sent.filter((c) => c.constructor.name === 'FilterLogEventsCommand'),
      /** Every page of the search. */
      pages: (options: Options = {}) =>
        Effect.gen(function* () {
          const pages = [yield* search(options)];
          while (pages.at(-1)?.nextToken && pages.length < 100)
            pages.push(yield* search({ ...options, nextToken: pages.at(-1)?.nextToken }));
          return pages;
        }),
    };
  };
  const messages = (r: { readonly lines: ReadonlyArray<{ readonly message: string }> }) =>
    r.lines.map((l) => l.message);

  it.effect('reads on past pages without a match, however wide the range', () =>
    Effect.gen(function* () {
      // Two matches at the start of the day, and 500 other lines after them: 50 pages of 10.
      const web = [
        ...stored('web', 2, (i) => 23 * 3_600_000 + i),
        ...stored('web', 500, (i) => i * 60_000, 'miss'),
      ];
      const logs = searching(cloudWatch({ web }, 10), ['web']);
      for (const from of [FROM, T0 - 840 * 3_600_000, 0])
        assert.deepStrictEqual(yield* logs.search({ q: 'hit', from }), {
          lines: [
            { ts: new Date(T0 - 23 * 3_600_000).toISOString(), stream: 'web', message: 'hit web0' },
            { ts: new Date(T0 - 23 * 3_600_000 - 1).toISOString(), stream: 'web', message: 'hit web1' },
          ],
        });
      // CloudWatch refuses to read newest first from before 2024.
      assert.strictEqual(logs.reads().at(-1)?.input.startTime, Date.UTC(2024, 0, 1));
      assert.deepStrictEqual(yield* logs.search({ from: 0, to: 1 }), { lines: [] });
    }),
  );

  it.effect('answers the newest lines of the range, across streams', () =>
    Effect.gen(function* () {
      const web = stored('web', 300, (i) => i * 1_000);
      const worker = stored('worker', 300, (i) => 500 + i * 2_000);
      const logs = searching(cloudWatch({ web, worker }, 1_000), ['web', 'worker']);
      const page = yield* logs.search({ limit: 5 });
      assert.deepStrictEqual(messages(page), [
        'hit web0',
        'hit worker0',
        'hit web1',
        'hit web2',
        'hit worker1',
      ]);
      assert.isString(page.nextToken);
      assert.notProperty(page, 'incomplete');
    }),
  );

  it.effect('stops reading a stream once its next lines can’t be on the page', () =>
    Effect.gen(function* () {
      const web = stored('web', 300, (i) => i);
      const worker = stored('worker', 300, (i) => 1_000 + i * 60_000);
      const logs = searching(cloudWatch({ web, worker }, 10), ['web', 'worker']);
      assert.strictEqual((yield* logs.search({ limit: 100 })).lines.length, 100);
      const workerReads = logs.reads().filter((c) => c.input.logGroupName === `${PREFIX}worker`);
      // 10 pages fill the page with web's; the worker's are all older, and its 30 pages aren't read.
      assert.isAtMost(workerReads.length, 11);
    }),
  );

  it.effect('pages through every line once, newest first, whatever a page cuts off', () =>
    Effect.gen(function* () {
      const web = stored('web', 137, (i) => i * 700);
      // 7 lines a millisecond, more than a page holds.
      const worker = stored('worker', 90, (i) => 10_000 + Math.floor(i / 7));
      const browser = stored('browser', 3, (i) => 40_000 * i);
      const all = [...web, ...worker, ...browser];
      for (const [limit, scan] of [
        [5, 1_000],
        [5, 3],
        [50, 20],
      ] as const) {
        const logs = searching(cloudWatch({ web, worker, browser }, scan), ['web', 'worker', 'browser']);
        const pages = yield* logs.pages({ limit });
        const lines = pages.flatMap((p) => p.lines);
        assert.deepStrictEqual(lines.map((l) => l.message).toSorted(), all.map((e) => e.message).toSorted());
        assert.deepStrictEqual(
          lines.map((l) => l.ts),
          lines.map((l) => l.ts).toSorted((a, b) => b.localeCompare(a)),
        );
        assert.ok(pages.slice(0, -1).every((p) => p.lines.length === limit));
      }
    }),
  );

  it.effect('continues over the range the search began with, and only the streams that had more', () =>
    Effect.gen(function* () {
      const web = stored('web', 20, (i) => i * 1_000);
      const worker = stored('worker', 1, () => 0);
      const logs = searching(cloudWatch({ web, worker }, 4), ['web', 'worker']);
      const first = yield* logs.search({ limit: 5 });
      const before = logs.reads().length;
      // A window of "the last day" has moved on by then.
      const second = yield* logs.search({
        limit: 5,
        from: FROM + 60_000,
        to: T0 + 60_000,
        nextToken: first.nextToken,
      });
      assert.deepStrictEqual(messages(second), ['hit web4', 'hit web5', 'hit web6', 'hit web7', 'hit web8']);
      for (const { input } of logs.reads().slice(before)) {
        assert.strictEqual(input.logGroupName, `${PREFIX}web`);
        assert.strictEqual(input.startTime, FROM);
      }
    }),
  );

  it.effect('says when it ran out of time, with what it found, and goes on from there', () =>
    Effect.gen(function* () {
      const web = stored('web', 3, (i) => i);
      const worker = [
        ...stored('worker', 1, () => 20 * 3_600_000),
        ...stored('worker', 400, (i) => 1 + i * 60_000, 'miss'),
      ];
      const answer = cloudWatch({ web, worker }, 10);
      let reads = 0;
      // The worker's sixth page doesn't come in time.
      const logs = searching(
        (command) =>
          command.input.logGroupName === `${PREFIX}worker` && ++reads === 6
            ? new Promise(() => undefined)
            : answer(command),
        ['web', 'worker'],
      );
      const first = yield* settle(logs.search({ q: 'hit' }));
      assert.deepStrictEqual(messages(first), ['hit web0', 'hit web1', 'hit web2']);
      assert.strictEqual(first.incomplete, true);
      const second = yield* logs.search({ q: 'hit', nextToken: first.nextToken });
      assert.deepStrictEqual(messages(second), ['hit worker0']);
      assert.notProperty(second, 'incomplete');
      assert.notProperty(second, 'nextToken');
      // It went on from the sixth page: 41 in all, and the one asked for twice.
      assert.strictEqual(reads, 42);
    }),
  );

  it.effect('leaves the runtime’s records out on request, without counting them', () =>
    Effect.gen(function* () {
      const report = (i: number): Stored => ({
        timestamp: T0 - i * 1_000,
        message: JSON.stringify({ type: 'platform.report', record: { metrics: { durationMs: i } } }),
        eventId: `r${i}`,
      });
      const web = [
        ...Array.from({ length: 40 }, (_, i) => report(i)),
        ...stored('web', 3, (i) => 60_000 + i),
      ];
      const logs = searching(cloudWatch({ web }, 10), ['web']);
      assert.deepStrictEqual(messages(yield* logs.search({ limit: 2, hideRuntime: true })), [
        'hit web0',
        'hit web1',
      ]);
      const all = yield* logs.search({ limit: 2 });
      assert.deepStrictEqual(
        all.lines.map((l) => l.level),
        ['system', 'system'],
      );
    }),
  );

  it.effect('passes on why CloudWatch refused a pattern or a cursor, and refuses a made-up cursor', () =>
    Effect.gen(function* () {
      const refused = searching(() => {
        throw awsError('InvalidParameterException', 'Invalid filter pattern');
      }, ['web']);
      const error = yield* Effect.flip(refused.search({ q: '{ $.status = ' }));
      assert.deepStrictEqual([error._tag, error.message], ['BadRequest', 'Invalid filter pattern']);

      const logs = searching(cloudWatch({ web: [] }, 10), ['web']);
      const cursor = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
      for (const nextToken of [
        'nope',
        cursor({ web: 'token' }),
        cursor({ from: FROM, streams: { '../../other': { to: T0, seen: [] } } }),
      ])
        assert.strictEqual(
          (yield* Effect.flip(logs.search({ nextToken }))).message,
          'invalid next token',
          nextToken,
        );
      assert.deepStrictEqual(logs.reads(), []);
    }),
  );
});

describe('log stats', () => {
  it.effect('runs its queries side by side and counts what they found', () =>
    Effect.gen(function* () {
      const logs = logsWith(
        insights((query) => {
          if (query.includes('as bucket'))
            return [
              {
                bucket: insightsTime(T0),
                tele: '1',
                tkind: 'log',
                tlevel: 'warn',
                sclass: '0',
                rtype: '',
                n: '2',
              },
              {
                bucket: insightsTime(T0 + 60_000),
                tele: '1',
                tkind: 'req',
                tlevel: '',
                sclass: '5',
                rtype: '',
                n: '1',
              },
            ];
          if (query.includes('by @log')) return [{ '@log': `000000000000:${PREFIX}web`, n: '3' }];
          if (query.includes('by route')) return [{ route: '/api/x', n: '1' }];
          if (query.includes('by sclass')) return [{ sclass: '5', n: '1' }];
          if (query.includes('by rev')) return [{ rev: 'd1', n: '3' }];
          return [];
        }),
      );
      const stats = yield* settle(
        logs.use((l) =>
          l.stats({ app: 'shop', stage: 'prod', from: T0, to: T0 + 3 * 60_000, filters: { revs: ['d1'] } }),
        ),
      );
      assert.strictEqual(logs.started().length, 5);
      assert.strictEqual(stats.res, '1m');
      assert.deepStrictEqual(stats.levels.warn, [2, 0, 0]);
      assert.deepStrictEqual(stats.levels.error, [0, 1, 0]);
      assert.strictEqual(stats.total, 3);
      assert.deepStrictEqual(stats.facets.stream, [{ value: 'web', count: 3 }]);
      assert.deepStrictEqual(stats.facets.status, [{ value: '5xx', count: 1 }]);
      assert.deepStrictEqual(stats.facets.rev, [{ value: 'd1', count: 3 }]);
    }),
  );

  it.effect('buckets by the page’s res when it’s wider than the range’s own, never finer', () =>
    Effect.gen(function* () {
      const logs = logsWith(insights(() => []));
      const day = { app: 'shop', stage: 'prod', from: T0, to: T0 + 24 * 3_600_000 } as const;
      const wide = yield* settle(logs.use((l) => l.stats({ ...day, res: '30m' })));
      assert.strictEqual(wide.res, '30m');
      // A day's 48 half hours: none starts at the range's end.
      assert.strictEqual(wide.timestamps.length, 48);
      assert.match(String(logs.started()[0]?.queryString), /bin\(30m\)/);
      const fine = yield* settle(logs.use((l) => l.stats({ ...day, res: '1m' })));
      assert.strictEqual(fine.res, '10m');
    }),
  );

  it.effect('answers empty for a stage that never logged', () =>
    Effect.gen(function* () {
      const logs = logsWith(
        insights(() => []),
        [],
      );
      const stats = yield* logs.use((l) =>
        l.stats({ app: 'shop', stage: 'prod', from: T0, to: T0 + 60_000 }),
      );
      assert.strictEqual(stats.total, 0);
      assert.deepStrictEqual(logs.started(), []);
    }),
  );
});

describe('Logs Insights', () => {
  it.effect('runs a member’s query on the stage’s own log groups only', () =>
    Effect.gen(function* () {
      const logs = logsWith(
        insights(() => [
          { route: '/a', n: '2', '@ptr': 'p' },
          { route: '/b', n: '1', '@ptr': 'p' },
        ]),
        // `services/ais`: a long-running service's, left from before services were removed.
        ['web', 'web.local', 'worker', 'services/ais'],
      );
      const res = yield* settle(
        logs.use((l) =>
          l.insights({
            app: 'shop',
            stage: 'prod',
            query: 'stats count(*) as n by route',
            from: 0,
            to: 3_600_000,
          }),
        ),
      );
      assert.deepStrictEqual(res, {
        columns: ['route', 'n'],
        rows: [
          ['/a', '2'],
          ['/b', '1'],
        ],
        recordsMatched: 2,
        recordsScanned: 10,
        bytesScanned: 1_000,
      });
      const [start] = logs.started();
      assert.strictEqual(start?.queryLanguage, 'CWLI');
      assert.deepStrictEqual(start?.logGroupNames, [`${PREFIX}web`, `${PREFIX}worker`]);
    }),
  );

  it.effect('refuses a query that picks its own log groups, without running it', () =>
    Effect.gen(function* () {
      const logs = logsWith(insights(() => []));
      const error = yield* Effect.flip(
        logs.use((l) =>
          l.insights({
            app: 'shop',
            stage: 'prod',
            query: 'fields @message\n| SOURCE logGroups(namePrefix: ["/platform/apps/other"])',
            from: 0,
            to: 1,
          }),
        ),
      );
      assert.strictEqual(error._tag, 'BadRequest');
      assert.match(error.message, /SOURCE isn’t allowed/);
      assert.deepStrictEqual(logs.sent, []);
    }),
  );

  it.effect('passes on why AWS refused a query', () =>
    Effect.gen(function* () {
      const logs = logsWith(() => {
        throw awsError('MalformedQueryException', 'unexpected symbol found ) at line 1');
      });
      const error = yield* Effect.flip(
        logs.use((l) => l.insights({ app: 'shop', stage: 'prod', query: 'fields )', from: 0, to: 1 })),
      );
      assert.strictEqual(error._tag, 'BadRequest');
      assert.strictEqual(error.message, 'unexpected symbol found ) at line 1');
    }),
  );
});

describe('trace list', () => {
  it.effect('lists root lines newest first and says when more matched', () =>
    Effect.gen(function* () {
      const req = (ts: number, status: number): TelemetryEvent => ({
        ...base,
        ts,
        t: 'req',
        method: 'GET',
        route: '/api/x',
        status,
        dur: 100,
      });
      const logs = logsWith(
        insights(() =>
          [req(T0 + 3_000, 500), req(T0 + 2_000, 200), req(T0 + 1_000, 200)].map((e) => ({
            '@timestamp': insightsTime(e.ts),
            '@message': JSON.stringify(e),
          })),
        ),
      );
      const res = yield* settle(
        logs.use((l) =>
          l.traces({
            app: 'shop',
            stage: 'prod',
            from: T0,
            to: T0 + 60_000,
            limit: 2,
            filters: { kind: 'req' },
          }),
        ),
      );
      assert.strictEqual(res.truncated, true);
      assert.deepStrictEqual(
        res.traces.map((t) => [t.ts, t.name, t.failed]),
        [
          [new Date(T0 + 2_900).toISOString(), 'GET /api/x', true],
          [new Date(T0 + 1_900).toISOString(), 'GET /api/x', false],
        ],
      );
      assert.match(String(logs.started()[0]?.queryString), /\| limit 3$/);
      const bad = yield* Effect.flip(
        logs.use((l) => l.traces({ app: 'shop', stage: 'prod', from: 0, to: 1, filters: { jobs: ['x'] } })),
      );
      assert.match(bad.message, /kind:name/);
    }),
  );

  /** The trace list over lines Logs Insights answers (newest first), as `Logs.traces` reads them. */
  const listOf = (lines: ReadonlyArray<TelemetryEvent>, limit: number) =>
    settle(
      logsWith(
        insights(() =>
          lines.map((e) => ({ '@timestamp': insightsTime(e.ts), '@message': JSON.stringify(e) })),
        ),
      ).use((l) => l.traces({ app: 'shop', stage: 'prod', from: T0, to: T0 + 60_000, limit })),
    );

  it.effect('fills a busy app’s list: one row per root line, read once', () =>
    Effect.gen(function* () {
      // 301 requests in under a second, each its own trace.
      const lines = Array.from({ length: 301 }, (_, i): TelemetryEvent => ({
        ...base,
        trace: `t${i}`,
        ts: T0 + 1_000 - i * 3,
        t: 'req',
        method: 'GET',
        route: '/api/x',
        status: 200,
        dur: 20,
      }));
      const res = yield* listOf(lines, 300);
      assert.deepStrictEqual([res.traces.length, res.truncated], [300, true]);
    }),
  );

  it.effect(
    'lists every root line of a trace: a request and the job it queued, a page view and its calls',
    () =>
      Effect.gen(function* () {
        const res = yield* listOf(
          [
            {
              ...base,
              trace: 'tq',
              ts: T0 + 9_000,
              t: 'job',
              kind: 'queue',
              name: 'send',
              status: 'error',
              dur: 300,
            },
            {
              ...base,
              trace: 'tq',
              ts: T0 + 8_000,
              t: 'req',
              method: 'POST',
              route: '/api/send',
              status: 202,
              dur: 15,
            },
            {
              ...base,
              trace: 'tv',
              ts: T0 + 6_000,
              t: 'req',
              method: 'GET',
              route: '/api/board',
              status: 200,
              dur: 40,
              parent: 'v1',
            },
            {
              ...base,
              trace: 'tv',
              span: 'v1',
              sid: 'sess12345678',
              ts: T0 + 5_000,
              t: 'view',
              path: '/board/7',
              route: '/board/:id',
              ch: 'direct',
              vis: 'v',
              n: 1,
              entry: '/board/:id',
              sb: 1,
              fcp: 640,
            },
          ],
          10,
        );
        assert.deepStrictEqual(
          res.traces.map((t) => [t.trace, t.kind, t.name, t.failed]),
          [
            ['tq', 'job', 'queue send', true],
            ['tq', 'req', 'POST /api/send', false],
            ['tv', 'req', 'GET /api/board', false],
            ['tv', 'view', 'view /board/:id', false],
          ],
        );
      }),
  );

  it.effect('checks an error group’s fingerprint before querying', () =>
    Effect.gen(function* () {
      const logs = logsWith(insights(() => []));
      const error = yield* Effect.flip(
        logs.use((l) =>
          l.errorOccurrences({
            app: 'shop',
            stage: 'prod',
            fingerprint: '") | fields @message',
            from: 0,
            to: 1,
          }),
        ),
      );
      assert.strictEqual(error.message, 'invalid fingerprint');
      assert.deepStrictEqual(logs.sent, []);
    }),
  );

  it.effect('counts an error group’s events in wider buckets on request, never finer', () =>
    Effect.gen(function* () {
      const DAY = 86_400_000;
      const occurrences = (res: '1m' | '30m') =>
        Effect.gen(function* () {
          const logs = logsWith(insights(() => []));
          const answer = yield* settle(
            logs.use((l) =>
              l.errorOccurrences({
                app: 'shop',
                stage: 'prod',
                fingerprint: '0a1b2c3d',
                from: 0,
                to: DAY,
                res,
              }),
            ),
          );
          return {
            res: answer.res,
            buckets: answer.timestamps.length,
            query: logs.started()[0]?.queryString,
          };
        });
      const wide = yield* occurrences('30m');
      assert.strictEqual(wide.res, '30m');
      assert.strictEqual(wide.buckets, 48);
      assert.match(String(wide.query), /bin\(30m\)/);
      // A day is 10-minute buckets at its finest.
      assert.strictEqual((yield* occurrences('1m')).res, '10m');
    }),
  );
});

describe('log context', () => {
  /** A log group's events in memory, read the way FilterLogEvents reads them: oldest first, `limit` at a time. */
  const filterLogEvents = (events: ReadonlyArray<TimedEvent>) => {
    const reads: Array<{ start: number; end: number }> = [];
    const answer = (command: Command) => {
      const { startTime, endTime, limit, nextToken } = command.input as {
        startTime: number;
        endTime: number;
        limit: number;
        nextToken?: string;
      };
      if (!nextToken) reads.push({ start: startTime, end: endTime });
      const inWindow = events.filter((e) => e.timestamp >= startTime && e.timestamp <= endTime);
      const from = Number(nextToken ?? 0);
      const page = inWindow.slice(from, from + limit);
      return {
        events: page,
        ...(from + limit < inWindow.length ? { nextToken: String(from + limit) } : {}),
      };
    };
    return { reads, answer };
  };

  const reader =
    (events: ReadonlyArray<TimedEvent>): WindowReader<never> =>
    (start, end, cap) =>
      Effect.sync(() => {
        const inWindow = events
          .filter((e) => e.timestamp >= start && e.timestamp < end)
          .toSorted((a, b) => a.timestamp - b.timestamp);
        return { events: inWindow.slice(0, cap), complete: inWindow.length <= cap };
      });

  it.effect('looks further back until it has enough lines', () =>
    Effect.gen(function* () {
      // One line a minute for a day: the first window (a minute) holds one, the next nine more…
      const events = Array.from({ length: 24 * 60 }, (_, i) => ({
        timestamp: T0 - i * 60_000 - 1,
        message: `m${i}`,
      }));
      const last = yield* lastEventsBefore(reader(events), T0, 30);
      assert.strictEqual(last.length, 30);
      assert.deepStrictEqual(last.at(-1), events[0]);
      assert.deepStrictEqual(last[0], events[29]);
    }),
  );

  it.effect('splits a window too busy to read at once, keeping the lines nearest the anchor', () =>
    Effect.gen(function* () {
      // A burst of 5,000 lines, 10 a millisecond, in the second before the anchor.
      const events = Array.from({ length: 5_000 }, (_, i) => ({
        timestamp: T0 - 1 - Math.floor(i / 10),
        message: `m${i}`,
      })).toSorted((a, b) => a.timestamp - b.timestamp);
      const last = yield* lastEventsBefore(reader(events), T0, 25);
      assert.deepStrictEqual(last, events.slice(-25));
      assert.ok(events.length > CONTEXT_READ_CAP);
    }),
  );

  it.effect('answers the lines around one line of a stream, oldest first', () =>
    Effect.gen(function* () {
      const log = (ts: number, msg: string) => ({
        timestamp: ts + 2,
        message: JSON.stringify({ ...base, ts, t: 'log', level: 'info', msg }),
      });
      const events = [
        log(T0 - 5_000, 'a'),
        log(T0 - 10, 'b'),
        log(T0, 'anchor'),
        log(T0 + 5, 'c'),
        log(T0 + 9_000, 'd'),
      ];
      const fake = filterLogEvents(events);
      const logs = logsWith(fake.answer);
      const res = yield* logs.use((l) =>
        l.context({ app: 'shop', stage: 'prod', stream: 'worker', ts: T0, before: 1, after: 2 }),
      );
      assert.deepStrictEqual(
        res.lines.map((l) => [l.stream, l.message]),
        [
          ['worker', 'b'],
          ['worker', 'anchor'],
          ['worker', 'c'],
          ['worker', 'd'],
        ],
      );
      assert.strictEqual(res.anchor, 1);
      const groups = logs.sent.map((c) => c.input.logGroupName);
      assert.ok(groups.every((g) => g === `${PREFIX}worker`));

      const none = yield* Effect.flip(
        logsWith(filterLogEvents([]).answer).use((l) =>
          l.context({ app: 'shop', stage: 'prod', stream: 'web', ts: T0, before: 5, after: 5 }),
        ),
      );
      assert.strictEqual(none._tag, 'NotFound');
    }),
  );
});

describe('live tail', () => {
  it.effect('keeps the live lines the filters select', () =>
    Effect.gen(function* () {
      const message = (event: Record<string, unknown>) => JSON.stringify({ ...base, ts: T0, ...event });
      let input: Record<string, unknown> = {};
      const logs = logsWith((command) => {
        input = command.input;
        return {
          responseStream: (async function* () {
            yield {
              sessionUpdate: {
                sessionResults: [
                  {
                    logGroupIdentifier: `${PREFIX}web`,
                    timestamp: T0,
                    message: message({ t: 'log', level: 'info', msg: 'fine' }),
                  },
                  {
                    logGroupIdentifier: `${PREFIX}web`,
                    timestamp: T0,
                    message: message({ t: 'log', level: 'error', msg: 'bad' }),
                  },
                ],
              },
            };
          })(),
        };
      });
      const lines = yield* logs.use((l) =>
        Stream.runCollect(
          l.tail({ app: 'shop', stage: 'prod', q: 'ba', filters: { levels: ['error'], streams: ['web'] } }),
        ),
      );
      assert.deepStrictEqual(
        [...lines].map((l) => l.message),
        ['bad'],
      );
      assert.strictEqual(input.logEventFilterPattern, '"ba"');
      assert.deepStrictEqual(input.logGroupIdentifiers, [
        `arn:aws:logs:us-east-1:000000000000:log-group:${PREFIX}web`,
      ]);
    }),
  );
});

describe('error occurrences', () => {
  const H = 3_600_000;
  const now = T0;
  it('reads only where the group’s occurrences can be', () => {
    const week = { from: now - 168 * H, to: now };
    // Seen over the last two days: up to now, as the newest may not be on the group yet.
    assert.deepStrictEqual(
      occurrenceWindow(week.from, week.to, { first: now - 48 * H, last: now - H }, now),
      {
        from: now - 48 * H - 300_000,
        to: now,
      },
    );
    // A window in the past ends a little after the last one.
    assert.deepStrictEqual(
      occurrenceWindow(now - 100 * H, now - 50 * H, { first: now - 90 * H, last: now - 80 * H }, now),
      { from: now - 90 * H - 300_000, to: now - 80 * H + 300_000 },
    );
    // Last seen before the window: nothing to read.
    assert.isUndefined(
      occurrenceWindow(now - 24 * H, now - 12 * H, { first: now - 90 * H, last: now - 80 * H }, now),
    );
    assert.deepStrictEqual(occurrenceWindow(week.from, week.to, undefined, now), week);
    // Last seen days ago, in a window up to now: only the last minutes, where a new one may not be on it yet.
    assert.deepStrictEqual(
      occurrenceWindow(now - 24 * H, now, { first: now - 90 * H, last: now - 80 * H }, now),
      { from: now - 900_000, to: now },
    );
  });

  describe('every group’s, in one read', () => {
    const DAY = 24 * H;
    // A day in the past, on bucket boundaries.
    const day = { from: Date.parse('2026-11-10T00:00:00Z'), to: Date.parse('2026-11-11T00:00:00Z') };
    const throughout = { first: day.from - DAY, last: day.to + DAY };
    const plan = (o: Partial<Parameters<typeof occurrencesPlan>[0]>) =>
      occurrencesPlan({ ...day, now, res: '30m', seen: [], maxRows: 100, ...o });

    it('reads in the asked buckets from where the first group’s lines can be to where the last’s can', () => {
      assert.deepStrictEqual(
        plan({
          seen: [
            { first: day.from + 2 * H, last: day.from + 3 * H },
            { first: day.from + 5 * H, last: day.from + 6 * H },
          ],
        }),
        { res: '30m', parts: [{ from: day.from + 2 * H - 300_000, to: day.from + 6 * H + 300_000 }] },
      );
      // A group not seen when or what its sightings are, all of it.
      assert.deepStrictEqual(plan({ seen: [undefined] }), { res: '30m', parts: [day] });
    });

    it('reads nothing when no group’s lines can be in the range', () => {
      assert.deepStrictEqual(plan({ seen: [{ first: day.from - 3 * DAY, last: day.from - 2 * DAY }] }), {
        res: '30m',
        parts: [],
      });
      assert.deepStrictEqual(plan({ seen: [] }), { res: '30m', parts: [] });
    });

    it('takes wider buckets when a row per group and bucket would be more than an answer holds', () => {
      // Three groups all day: 49 half hours each is 147 rows; 25 hours, 75.
      assert.deepStrictEqual(plan({ seen: [throughout, throughout, throughout] }), {
        res: '1h',
        parts: [day],
      });
      // A group seen from 4:00 to 6:00 has rows in six half hours at most, its margins' included.
      const brief = { first: day.from + 4 * H, last: day.from + 6 * H };
      assert.strictEqual(plan({ seen: [throughout, brief], maxRows: 55 })?.res, '30m');
      assert.strictEqual(plan({ seen: [throughout, brief], maxRows: 54 })?.res, '1h');
    });

    it('counts a group long gone only in a live window’s last minutes', () => {
      const old = { first: now - 300 * H, last: now - 200 * H };
      assert.deepStrictEqual(
        occurrencesPlan({
          from: now - DAY,
          to: now,
          now,
          res: '30m',
          seen: Array.from({ length: 40 }, () => old),
          maxRows: 100,
        }),
        { res: '30m', parts: [{ from: now - 900_000, to: now }] },
      );
    });

    it('reads in runs of days when even daily buckets don’t fit, and refuses when one day can’t', () => {
      const ten = { from: day.from, to: day.from + 10 * DAY };
      const seen = [throughout, throughout, throughout].map(() => ({
        first: ten.from - DAY,
        last: ten.to + DAY,
      }));
      const split = occurrencesPlan({ ...ten, now, res: '3h', seen, maxRows: 10 });
      // Eleven days of three rows each: three days a part, each ending a millisecond before the next.
      assert.deepStrictEqual(split, {
        res: '1d',
        parts: [
          { from: ten.from, to: ten.from + 3 * DAY - 1 },
          { from: ten.from + 3 * DAY, to: ten.from + 6 * DAY - 1 },
          { from: ten.from + 6 * DAY, to: ten.from + 9 * DAY - 1 },
          { from: ten.from + 9 * DAY, to: ten.to },
        ],
      });
      assert.isUndefined(occurrencesPlan({ ...ten, now, res: '3h', seen, maxRows: 2 }));
    });
  });

  describe('Logs.errorsOccurrences', () => {
    const DAY = 24 * H;
    const group = { first: now - 6 * H, last: now - 2 * H };
    const read = (logs: ReturnType<typeof logsWith>, seen: ReadonlyArray<{ first: number; last: number }>) =>
      settle(
        Effect.andThen(
          TestClock.setTime(now),
          logs.use((l) =>
            l.errorsOccurrences({
              app: 'shop',
              stage: 'prod',
              from: now - 2 * DAY,
              to: now - H,
              res: '1h',
              seen,
            }),
          ),
        ),
      );

    it('leaves a group whose times don’t read to be anywhere in the range', () => {
      const row = { firstSeen: '2026-11-15T09:00:00.000Z', lastSeen: '2026-11-15T10:00:00.000Z' };
      assert.deepStrictEqual(seenOf(row), {
        first: Date.parse(row.firstSeen),
        last: Date.parse(row.lastSeen),
      });
      assert.isUndefined(seenOf({ ...row, lastSeen: 'garbled' }));
    });

    it.effect('answers every group from one query over where their lines can be', () =>
      Effect.gen(function* () {
        const bucket = insightsTime(now - 3 * H);
        const logs = logsWith(
          insights(() => [
            { fingerprint: '0a1b2c3d', bucket, n: '3' },
            { fingerprint: 'ffff0000', bucket, n: '1' },
          ]),
        );
        const answer = yield* read(logs, [group, { first: now - 4 * H, last: now - 3 * H }]);
        const started = logs.started();
        assert.strictEqual(started.length, 1);
        assert.deepStrictEqual(
          [started[0]?.startTime, started[0]?.endTime],
          [(now - 6 * H - 300_000) / 1000, (now - 2 * H + 300_000) / 1000],
        );
        assert.match(String(started[0]?.queryString), /by fingerprint, bin\(1h\) as bucket\n\| limit 10000$/);
        assert.strictEqual(answer.res, '1h');
        assert.strictEqual(answer.timestamps.length, 47);
        assert.deepStrictEqual(
          answer.groups.map((g) => [g.fingerprint, g.counts.reduce((n, c) => n + c, 0), g.counts.indexOf(3)]),
          [
            ['0a1b2c3d', 3, 45],
            ['ffff0000', 1, -1],
          ],
        );
      }),
    );

    it.effect('asks Logs Insights nothing when no group’s lines can be in the range', () =>
      Effect.gen(function* () {
        const logs = logsWith(insights(() => []));
        const answer = yield* read(logs, [{ first: now - 9 * DAY, last: now - 8 * DAY }]);
        assert.deepStrictEqual(logs.sent, []);
        assert.strictEqual(answer.timestamps.length, 47);
        assert.deepStrictEqual(answer.groups, []);
      }),
    );

    it.effect('fails rather than answer with counts a full answer may be short of', () =>
      Effect.gen(function* () {
        const bucket = insightsTime(now - 3 * H);
        const logs = logsWith(
          insights(() =>
            Array.from({ length: INSIGHTS_MAX_ROWS }, (_, i) => ({
              fingerprint: i.toString(16).padStart(8, '0'),
              bucket,
              n: '1',
            })),
          ),
        );
        const error = yield* Effect.flip(read(logs, [group]));
        assert.match(error.message, /too many errors in this range/);
      }),
    );
  });
});
