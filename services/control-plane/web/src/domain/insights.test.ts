import { describe, expect, it } from '@effect/vitest';
import type { InsightsResponse } from '@ericminassian/platform-core';
import { chartOf, columnKinds, insightsCommand, TEMPLATES } from './insights.ts';
import { CATEGORICAL, shadeOf, STATUS_COLORS } from './series.ts';

const answer = (columns: string[], rows: Array<Array<string | null>>): InsightsResponse => ({
  columns,
  rows,
  recordsMatched: rows.length,
  recordsScanned: rows.length,
  bytesScanned: 0,
});

describe('an answer’s columns', () => {
  it('are figures where every row has one, in ms where the query computes them from a duration', () => {
    const [routes] = TEMPLATES;
    const r = answer(
      ['method', 'route', 'requests', 'errors', 'p95'],
      [
        ['GET', '/api/search', '120', '0', '412.5'],
        ['POST', '/api/items', '8', '2', null],
      ],
    );
    expect(columnKinds(routes.query, r)).toEqual(['text', 'text', 'count', 'count', 'ms']);
  });

  it('without a name are read from what they compute', () => {
    const r = answer(['count(*)', 'pct(dur, 95)', 'note'], [['3', '20', '']]);
    expect(columnKinds('stats count(*), pct(dur, 95) by note', r)).toEqual(['count', 'ms', 'text']);
  });
});

describe('a binned answer', () => {
  it('draws a line a group, whatever order its columns come in', () => {
    const chart = chartOf(
      'stats pct(dur, 95) as p95 by bin(30m), route',
      answer(
        ['bin(30m)', 'route', 'p95'],
        [
          ['2026-12-10 10:00:00.000', '/a', '10'],
          ['2026-12-10 10:30:00.000', '/a', '20'],
          ['2026-12-10 10:30:00.000', '/b', '5'],
        ],
      ),
    );
    expect(chart?.stepMs).toBe(1_800_000);
    expect(chart?.series.map((s) => [s.label, s.values])).toEqual([
      ['/a', [10, 20]],
      ['/b', [null, 5]],
    ]);
  });

  it('groups by a status though it reads as a figure, and by two columns together', () => {
    const at = '2026-12-10 10:00:00.000';
    const byStatus = chartOf(
      'filter t = "req" | stats count(*) by bin(1h), status',
      answer(
        ['bin(1h)', 'status', 'count(*)'],
        [
          [at, '500', '2'],
          [at, '200', '90'],
        ],
      ),
    );
    expect(byStatus?.series.map((s) => [s.label, s.values])).toEqual([
      ['200', [90]],
      ['500', [2]],
    ]);
    const byRoute = chartOf(
      'stats count(*) as n by bin(1h), method, route',
      answer(
        ['bin(1h)', 'method', 'route', 'n'],
        [
          [at, 'GET', '/a', '3'],
          [at, 'GET', '/b', '4'],
        ],
      ),
    );
    expect(byRoute?.series.map((s) => s.label)).toEqual(['GET /a', 'GET /b']);
  });

  it('draws statuses in the colours of what they mean, those of a class in its shades', () => {
    const at = '2026-12-10 10:00:00.000';
    const colors = (statuses: ReadonlyArray<string>) =>
      chartOf(
        'stats count(*) by bin(1h), status',
        answer(
          ['bin(1h)', 'status', 'count(*)'],
          statuses.map((status) => [at, status, '1']),
        ),
      )?.series.map((s) => s.color);
    expect(colors(['200', '404', '500'])).toEqual(['2xx', '4xx', '5xx'].map((c) => STATUS_COLORS[c]));
    expect(colors(['500', '503'])).toEqual([0, 1].map((i) => shadeOf(STATUS_COLORS['5xx']!, i)));
    expect(colors(['ok', 'error', 'skipped'])).toEqual([
      STATUS_COLORS.ok,
      STATUS_COLORS.error,
      CATEGORICAL[2],
    ]);
  });
});

it('the command quotes the query whole', () => {
  expect(insightsCommand('atlas', 'prod', `filter msg like 'x'`, '24h')).toBe(
    String.raw`plat logs --app atlas --since 24h --insights 'filter msg like '\''x'\'''`,
  );
});
