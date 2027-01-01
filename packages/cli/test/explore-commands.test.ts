import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import {
  collectList,
  formatContext,
  formatInsights,
  formatOccurrences,
  formatTraceList,
  lineTime,
  logFilters,
} from '../src/commands/observe.ts';
import { fakePlat, refusal, type Sent } from './helpers.ts';

const plain = stripVTControlCharacters;

const at = '2026-11-16T10:00:00.000Z';
describe('log filter options', () => {
  it('builds the structured filters, checking levels and status classes', () => {
    expect(
      Effect.runSync(
        logFilters({ level: ['error', 'warn'], route: ['/a'], status: ['5xx'], rev: [], trace: 'abcdef01' }),
      ),
    ).toEqual({ levels: ['error', 'warn'], routes: ['/a'], status: ['5xx'], trace: 'abcdef01' });
    expect(Effect.runSync(logFilters({ level: [], route: [], status: [], rev: [] }))).toEqual({});
    expect(() => Effect.runSync(logFilters({ level: ['fatal'], route: [], status: [], rev: [] }))).toThrow(
      /--level takes/,
    );
    expect(() => Effect.runSync(logFilters({ level: [], route: [], status: ['500'], rev: [] }))).toThrow(
      /--status takes/,
    );
    expect(collectList('error, warn', ['info'])).toEqual(['info', 'error', 'warn']);
    expect(Effect.runSync(lineTime('1794823200000'))).toBe(1794823200000);
    expect(Effect.runSync(lineTime('2026-11-16T10:00:00Z'))).toBe(Date.parse('2026-11-16T10:00:00Z'));
    expect(() => Effect.runSync(lineTime('noon'))).toThrow(/--around takes/);
  });
});

describe('output', () => {
  it('lists traces with how they ended and whether their calls were recorded', () => {
    const out = plain(
      formatTraceList({
        traces: [
          {
            trace: 't1',
            ts: at,
            kind: 'req',
            name: 'GET /a',
            status: 503,
            failed: true,
            dur: 1_500,
            recorded: true,
            rev: 'd1',
          },
          {
            trace: 't2',
            ts: at,
            kind: 'job',
            name: 'queue refresh',
            failed: false,
            dur: 20,
            recorded: false,
            calls: 3,
          },
        ],
        truncated: true,
      }),
    ).split('\n');
    expect(out[1]?.trimEnd()).toMatch(/^2026-11-16 10:00:00Z\s+GET \/a\s+503\s+1\.5s\s+recorded\s+t1$/);
    expect(out[2]?.trimEnd()).toMatch(/queue refresh\s+ok\s+20ms\s+3 not recorded\s+t2$/);
    expect(out[3]).toBe('more traces matched; narrow --since or the filters to see them');
  });

  it('prints a Logs Insights result as a table', () => {
    const out = plain(
      formatInsights({
        columns: ['route', 'n'],
        rows: [
          ['/a', '2'],
          ['/b', null],
        ],
        recordsMatched: 2,
        recordsScanned: 40,
        bytesScanned: 12_345,
      }),
    );
    expect(out.split('\n')).toEqual(['route  n', '/a     2', '/b      ', '2 matched, 40 scanned (12.3 kB)']);
  });

  it('marks the line context is around, and hides runtime records unless asked', () => {
    const line = (message: string, level?: string) => ({
      ts: at,
      stream: 'web',
      message,
      ...(level ? { level } : {}),
    });
    const r = { lines: [line('a'), line('runtime: init', 'system'), line('b'), line('c')], anchor: 2 };
    expect(plain(formatContext(r, { runtime: false })).split('\n')).toEqual([
      '  2026-11-16 10:00:00Z web     a',
      '> 2026-11-16 10:00:00Z web     b',
      '  2026-11-16 10:00:00Z web     c',
    ]);
    expect(plain(formatContext(r, { runtime: true })).split('\n')).toHaveLength(4);
  });

  it('shows an error group’s occurrences over time and by deployment', () => {
    const out = plain(
      formatOccurrences(
        { res: '1h', timestamps: [at, at], counts: [1, 3], revs: [{ value: 'd2', count: 4 }] },
        '7d',
      ),
    );
    expect(out.split('\n')).toEqual([
      '4 in the last 7d (1h buckets)  ▁█',
      '',
      'deployment  count',
      'd2          4    ',
    ]);
  });
});

/** What each endpoint answers in these tests: empty, but as the contract has it. */
function emptyAnswer({ url }: Sent): Response {
  const path = url.pathname;
  const body = path.endsWith('/logs')
    ? { lines: [] }
    : path.endsWith('/traces')
      ? { traces: [], truncated: false }
      : /\/traces\/[^/]+$/.test(path)
        ? { events: [] }
        : path.endsWith('/insights')
          ? { columns: [], rows: [], recordsMatched: 0, recordsScanned: 0, bytesScanned: 0 }
          : path.endsWith('/occurrences')
            ? { res: '1h', timestamps: [], counts: [], revs: [] }
            : path.endsWith('/context')
              ? { lines: [], anchor: 0 }
              : {};
  return Response.json(body);
}

describe('requests', () => {
  it('sends filters as JSON and calls the new endpoints', async () => {
    const plat = fakePlat(emptyAnswer);
    const calls: string[] = [];
    const run = async (...args: string[]) => {
      await plat.run(...args, '--app', 'shop', '--api-url', 'https://api.test');
      expect(plat.exitCode, args.join(' ')).toBeUndefined();
      calls.push(
        ...plat.sent.map((s) =>
          `${s.method} ${decodeURIComponent(s.url.href)}${s.body === null ? '' : ` ${JSON.stringify(s.body)}`}`
            .replace(/from=\d+&to=\d+/, 'from=…&to=…')
            .replace(/"from":"\d+","to":"\d+"/, '"from":"…","to":"…"'),
        ),
      );
    };
    await run('logs', '--level', 'error');
    await run('logs');
    await run('traces', '--failed', '--limit', '5');
    await run('logs', '--around', '5', '--stream', 'web', '--context', '2');
    await run('logs', '--insights', 'fields @message');
    await run('errors', '0a1b2c3d', '--occurrences');
    expect(calls).toEqual([
      'GET https://api.test/v1/apps/shop/logs?stage=prod&from=…&to=…&f={"levels":["error"]}&limit=200&hideRuntime=1',
      'GET https://api.test/v1/apps/shop/logs?stage=prod&from=…&to=…&limit=200&hideRuntime=1',
      'GET https://api.test/v1/apps/shop/traces?stage=prod&from=…&to=…&f={"outcome":"error"}&limit=5',
      'GET https://api.test/v1/apps/shop/logs/context?stage=prod&stream=web&ts=5&before=2&after=2',
      'POST https://api.test/v1/apps/shop/insights {"stage":"prod","query":"fields @message","from":"…","to":"…"}',
      'GET https://api.test/v1/apps/shop/errors/0a1b2c3d/occurrences?stage=prod&from=…&to=…',
    ]);
  });
});

describe('plat data', () => {
  const options = ['--app', 'shop', '--api-url', 'https://api.test'];

  it('asks for a partition by its key’s fields', async () => {
    const plat = fakePlat(() => Response.json({ items: [{ id: '1' }] }));
    await plat.run('data', 'todos', '--partition', 'userId=u 1', 'kind.of=a=b', ...options);
    expect(plat.exitCode).toBeUndefined();
    expect(plat.sent[0]?.url.pathname).toBe('/v1/apps/shop/data/items');
    expect(plat.sent[0]?.url.searchParams.get('partition')).toBe('userId=u+1&kind.of=a%3Db');
    expect(plat.io.out).toContain('{"id":"1"}');

    await plat.run('data', 'todos', ...options);
    expect(plat.sent[0]?.url.searchParams.has('partition')).toBe(false);
  });

  it('fails with what the API says of a field that isn’t the key’s', async () => {
    const message = 'a query of todos takes a value for userId, and none for owner';
    const plat = fakePlat(() => refusal(400, 'bad_request', message));
    await plat.run('data', 'todos', '--partition', 'owner=u1', ...options);
    expect(plat.exitCode).toBeGreaterThan(0);
    expect(plat.io.err).toContain(message);
  });
});

describe('commands', () => {
  const plat = fakePlat(emptyAnswer);
  const run = (...args: string[]) => plat.run(...args, '--api-url', 'https://api.test');
  const calls: Sent[] = [];
  const runAll = async (...args: string[]) => {
    await run(...args);
    calls.push(...plat.sent);
  };
  const filtersOf = (call: { url: URL } | undefined) =>
    JSON.parse(call?.url.searchParams.get('f') ?? 'null') as unknown;

  it('searches logs with structured filters, runs Logs Insights and reads context', async () => {
    calls.length = 0;
    await runAll(
      'logs',
      '--app',
      'shop',
      '--level',
      'error,warn',
      '--status',
      '5xx',
      '--route',
      '/api/x',
      '--rev',
      'd1',
      '--since',
      '30m',
    );
    expect(calls[0]?.url.pathname).toBe('/v1/apps/shop/logs');
    expect(filtersOf(calls[0])).toEqual({
      levels: ['error', 'warn'],
      routes: ['/api/x'],
      status: ['5xx'],
      revs: ['d1'],
    });

    await runAll('logs', '--app', 'shop', '--insights', 'stats count(*) by route', '--stage', 'pr-1');
    expect(calls[1]?.method).toBe('POST');
    expect(calls[1]?.body).toMatchObject({ stage: 'pr-1', query: 'stats count(*) by route' });

    await runAll(
      'logs',
      '--app',
      'shop',
      '--around',
      '2026-11-16T10:00:00Z',
      '--stream',
      'worker',
      '--context',
      '10',
    );
    expect(calls[2]?.url.pathname).toBe('/v1/apps/shop/logs/context');
    expect(calls[2]?.url.search).toBe(
      `?stage=prod&stream=worker&ts=${Date.parse('2026-11-16T10:00:00Z')}&before=10&after=10`,
    );

    await runAll('logs', '--app', 'shop', '--around', '1794823200000');
    expect(plat.exitCode).toBe(2);
    expect(calls).toHaveLength(3);
  });

  it('checks every numeric option the same way, before calling the API', async () => {
    for (const [args, message] of [
      [['logs', '--limit', 'lots'], '--limit takes a whole number of at least 1'],
      [['logs', '--limit', '0'], '--limit takes a whole number of at least 1'],
      [['data', 'todos', '--limit', '1.5'], '--limit takes a whole number of at least 1'],
      [['traces', '--limit', '1001'], '--limit takes a whole number up to 1000'],
      [['traces', '--min-ms', '-5'], '--min-ms takes a whole number'],
      [
        ['logs', '--around', '5', '--stream', 'web', '--context', '201'],
        '--context takes a whole number up to 200',
      ],
      [['analytics', '--limit', '501'], '--limit takes a whole number from 1 to 500'],
    ] as const) {
      await run(...args, '--app', 'shop');
      expect(plat.exitCode, args.join(' ')).toBe(2);
      expect(stripVTControlCharacters(plat.io.err), args.join(' ')).toContain(message);
      expect(plat.sent, args.join(' ')).toEqual([]);
    }
    await run('data', 'todos', '--limit', '25', '--app', 'shop');
    expect(plat.sent[0]?.url.searchParams.get('limit')).toBe('25');
  });

  it('says how to go on with a log search that has more or stopped early, never that there is nothing', async () => {
    const line = (message: string, level = 'info') => ({ ts: at, stream: 'web', level, message });
    const logs = async (answer: object, ...args: string[]) => {
      const answering = fakePlat(() => Response.json(answer));
      await answering.run('logs', '--app', 'shop', '--api-url', 'https://api.test', ...args);
      expect(answering.exitCode).toBeUndefined();
      return { out: plain(answering.io.out), sent: answering.sent[0]?.url.searchParams };
    };
    const shown = '2026-11-16 10:00:00Z web     a';
    const incomplete = 'the search is incomplete: part of the range is still to be searched';
    const more = 'more: the same command with --cursor next1';
    expect((await logs({ lines: [] })).out).toBe('(no log lines)\n');
    expect((await logs({ lines: [line('a')] })).out).toBe(`${shown}\n`);
    expect((await logs({ lines: [line('a')], nextToken: 'next1' })).out).toBe(`${shown}\n${more}\n`);
    expect((await logs({ lines: [line('a')], nextToken: 'next1', incomplete: true })).out).toBe(
      `${shown}\n${incomplete}\n${more}\n`,
    );
    // A control plane from before `incomplete`, which also answers the runtime's records.
    for (const lines of [[], [line('runtime: init', 'system')]])
      expect((await logs({ lines, nextToken: 'next1' })).out).toBe(`${incomplete}\n${more}\n`);

    const json = await logs({ lines: [], nextToken: 'next1', incomplete: true }, '--json');
    expect(JSON.parse(json.out)).toEqual({ lines: [], nextToken: 'next1', incomplete: true });

    const next = await logs({ lines: [] }, '--filter', 'x', '--cursor', 'next1', '--runtime');
    expect(next.sent?.get('next')).toBe('next1');
    expect(next.sent?.has('hideRuntime')).toBe(false);
  });

  it('lists traces with filters, or shows one', async () => {
    calls.length = 0;
    await runAll(
      'traces',
      '--app',
      'shop',
      '--failed',
      '--route',
      'GET /api/x',
      '--job',
      'queue:refresh',
      '--min-ms',
      '500',
      '--recorded',
      '--limit',
      '20',
    );
    expect(calls[0]?.url.pathname).toBe('/v1/apps/shop/traces');
    expect(calls[0]?.url.searchParams.get('limit')).toBe('20');
    expect(filtersOf(calls[0])).toEqual({
      routes: ['GET /api/x'],
      jobs: ['queue:refresh'],
      outcome: 'error',
      minMs: 500,
      recorded: true,
    });
    await runAll('traces', 'abcdef0123', '--app', 'shop');
    expect(calls[1]?.url.pathname).toBe('/v1/apps/shop/traces/abcdef0123');
  });

  it('reads an error group’s occurrences', async () => {
    await run('errors', '0a1b2c3d', '--occurrences', '--since', '1d', '--app', 'shop', '--json');
    expect(plat.sent[0]?.url.pathname).toBe('/v1/apps/shop/errors/0a1b2c3d/occurrences');
    expect(JSON.parse(plat.io.out)).toEqual({ res: '1h', timestamps: [], counts: [], revs: [] });
  });
});
