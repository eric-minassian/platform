import { Schema } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  AlertRuleInput,
  autoQueryResolution,
  checkAlertThreshold,
  checkSeriesQuery,
  describeQuery,
  isSampled,
  MetricsView,
  nextAlertState,
  QUERY_RESOLUTION_MS,
  type QueryResolution,
  sampledResolution,
  type SeriesQuery,
  thresholdRange,
  widerSampledNote,
} from '../src/index.ts';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 16, 14, 0);

describe('autoQueryResolution', () => {
  const minuteHorizon = 3 * DAY;
  const res = (spanMs: number, from = NOW - spanMs) => autoQueryResolution(from, NOW, NOW, minuteHorizon);

  it('keeps a chart near 150 buckets', () => {
    expect(res(60 * 60_000)).toBe('1m');
    expect(res(6 * 3_600_000)).toBe('5m');
    expect(res(DAY)).toBe('10m');
    expect(res(2 * DAY)).toBe('15m');
    expect(res(7 * DAY)).toBe('1h');
    expect(res(30 * DAY)).toBe('6h');
  });

  it('uses hours for a range that starts before minute rollups expire', () => {
    expect(res(60 * 60_000, NOW - 5 * DAY)).toBe('1h');
  });

  it('takes coarser buckets when a chart has room for fewer', () => {
    const fit = (spanMs: number, maxPoints: number) =>
      autoQueryResolution(NOW - spanMs, NOW, NOW, minuteHorizon, maxPoints);
    expect(fit(DAY, 80)).toBe('30m');
    expect(fit(DAY, 100)).toBe('15m');
    expect(fit(DAY, 24)).toBe('1h');
    expect(fit(7 * DAY, 24)).toBe('1d');
  });

  it('sums hours into 3 and 6 hour buckets, so a week or two still charts as ~60', () => {
    const fit = (spanMs: number) => autoQueryResolution(NOW - spanMs, NOW, NOW, minuteHorizon, 60);
    expect(fit(DAY)).toBe('30m');
    expect(fit(7 * DAY)).toBe('3h');
    expect(fit(14 * DAY)).toBe('6h');
    expect(fit(30 * DAY)).toBe('1d');
  });
});

describe('isSampled', () => {
  it('is true for estimates from requests: latency percentiles and shares of requests', () => {
    expect(isSampled({ metric: 'latency', stat: 'p95' })).toBe(true);
    expect(isSampled({ metric: 'requests', stat: 'percent' })).toBe(true);
    expect(isSampled({ metric: 'cold_starts', stat: 'percent' })).toBe(true);
    expect(isSampled({ metric: 'requests', stat: 'count' })).toBe(false);
    expect(isSampled({ metric: 'latency', stat: 'histogram' })).toBe(false);
    expect(isSampled({ metric: 'job_duration', stat: 'p95' })).toBe(false);
  });
});

describe('sampledResolution', () => {
  // A day at `perHour` requests an hour, evenly: each bucket's count at a resolution.
  const steady = (perHour: number) => (res: QueryResolution) =>
    Array.from(
      { length: DAY / QUERY_RESOLUTION_MS[res] },
      () => (perHour * QUERY_RESOLUTION_MS[res]) / 3_600_000,
    );

  it('keeps the asked buckets when they hold enough requests', () => {
    expect(sampledResolution('10m', steady(600), 20)).toBe('10m');
    expect(sampledResolution('1h', steady(1), 20)).toBe('1h');
    expect(sampledResolution('3h', steady(1), 20)).toBe('3h');
  });

  it('widens the buckets of a quiet app until most hold enough, up to an hour', () => {
    expect(sampledResolution('10m', steady(60), 20)).toBe('30m');
    expect(sampledResolution('10m', steady(1), 20)).toBe('1h');
  });

  it('says why in a note that names what needs the requests', () => {
    expect(widerSampledNote('1h')).toBe('1-hour buckets (low traffic)');
    expect(widerSampledNote('30m')).toBe('30-minute buckets (low traffic)');
  });

  it('keeps the asked buckets when nothing was requested', () => {
    expect(sampledResolution('5m', steady(0), 20)).toBe('5m');
  });
});

describe('checkSeriesQuery', () => {
  const ok: SeriesQuery = { metric: 'requests', stat: 'percent', filter: { status: ['5xx'] } };

  it('accepts a query each metric can answer', () => {
    expect(checkSeriesQuery(ok)).toBeUndefined();
    expect(checkSeriesQuery({ metric: 'latency', stat: 'p95', groupBy: 'route' })).toBeUndefined();
    expect(
      checkSeriesQuery({ metric: 'custom', stat: 'sum', filter: { names: ['signups'] } }),
    ).toBeUndefined();
    expect(
      checkSeriesQuery({ metric: 'realtime', stat: 'sum', filter: { measure: 'events' } }),
    ).toBeUndefined();
  });

  it('names what is wrong', () => {
    expect(checkSeriesQuery({ metric: 'latency', stat: 'count' })).toMatch(/latency answers/);
    expect(checkSeriesQuery({ metric: 'latency', stat: 'p95', groupBy: 'status' })).toMatch(
      /grouped by route/,
    );
    expect(checkSeriesQuery({ metric: 'jobs', stat: 'count', filter: { status: ['5xx'] } })).toMatch(
      /status/,
    );
    expect(checkSeriesQuery({ metric: 'jobs', stat: 'count', filter: { outcome: 'denied' } })).toMatch(
      /ok or error/,
    );
    expect(checkSeriesQuery({ metric: 'custom', stat: 'sum' })).toMatch(/names its metric/);
    expect(checkSeriesQuery({ metric: 'requests', stat: 'count', filter: { measure: 'events' } })).toMatch(
      /only realtime queries take a measure/,
    );
  });

  it('refuses what an alert rule cannot watch', () => {
    expect(checkSeriesQuery(ok, { alert: true })).toBeUndefined();
    expect(
      checkSeriesQuery({ metric: 'realtime', stat: 'sum', filter: { measure: 'events' } }, { alert: true }),
    ).toMatch(/can't watch realtime/);
    expect(checkSeriesQuery({ metric: 'latency', stat: 'histogram' }, { alert: true })).toMatch(/histogram/);
    expect(
      checkSeriesQuery({ metric: 'requests', stat: 'count', groupBy: 'route' }, { alert: true }),
    ).toMatch(/one series/);
    expect(checkSeriesQuery({ ...ok, stage: 'dev' }, { alert: true })).toMatch(/own stage/);
    // The router's access log arrives too late for a rule's minute windows.
    expect(checkSeriesQuery({ metric: 'page_views', stat: 'count' }, { alert: true })).toMatch(
      /can't watch page_views/,
    );
  });

  it('takes edge traffic by status, and page views as counts', () => {
    expect(
      checkSeriesQuery({ metric: 'edge_requests', stat: 'percent', filter: { status: ['4xx'] } }),
    ).toBeUndefined();
    expect(checkSeriesQuery({ metric: 'edge_requests', stat: 'count', groupBy: 'status' })).toBeUndefined();
    expect(checkSeriesQuery({ metric: 'page_views', stat: 'percent' })).toMatch(/answers count, rate/);
    expect(checkSeriesQuery({ metric: 'page_views', stat: 'count', filter: { status: ['2xx'] } })).toMatch(
      /only requests and edge requests filter by status/,
    );
    expect(checkSeriesQuery({ metric: 'edge_requests', stat: 'count', groupBy: 'route' })).toMatch(
      /grouped by status/,
    );
    expect(describeQuery({ metric: 'page_views', stat: 'count' })).toBe('page views');
  });

  it('names one job as its list does, without its kind', () => {
    const failed: SeriesQuery = { metric: 'jobs', stat: 'count', filter: { outcome: 'error' } };
    const of = (...jobs: ReadonlyArray<string>) =>
      describeQuery({ ...failed, filter: { ...failed.filter, jobs } });
    expect(of('queue:refresh')).toBe('failed job runs of refresh');
    expect(of('event:source.updated')).toBe('failed job runs of source.updated');
    expect(of('queue:refresh', 'cron:digest')).toBe('failed job runs of 2 jobs');
  });
});

describe('checkAlertThreshold', () => {
  const errors: SeriesQuery = { metric: 'requests', stat: 'percent', filter: { status: ['5xx'] } };

  it('keeps a threshold within what its unit can measure', () => {
    expect(thresholdRange(errors)).toEqual({ min: 0, max: 100 });
    expect(thresholdRange({ metric: 'latency', stat: 'p95' })).toEqual({ min: 0 });
    expect(thresholdRange({ metric: 'requests', stat: 'count' })).toEqual({ min: 0 });
    // An app's own metric can go below zero (a balance, a temperature).
    expect(thresholdRange({ metric: 'custom', stat: 'sum', filter: { names: ['delta'] } })).toEqual({});
  });

  it('accepts the ends of the range and names what is wrong outside it', () => {
    expect(checkAlertThreshold(errors, 0)).toBeUndefined();
    expect(checkAlertThreshold(errors, 100)).toBeUndefined();
    expect(checkAlertThreshold(errors, 500)).toBe('a percentage threshold is between 0 and 100, not 500');
    expect(checkAlertThreshold(errors, -1)).toBe('a percentage threshold is between 0 and 100, not -1');
    expect(checkAlertThreshold({ metric: 'latency', stat: 'p95' }, -5)).toBe(
      'a duration threshold is 0 or more, not -5',
    );
    expect(checkAlertThreshold({ metric: 'requests', stat: 'rate' }, -0.5)).toBe(
      'a rate threshold is 0 or more, not -0.5',
    );
    expect(
      checkAlertThreshold({ metric: 'custom', stat: 'sum', filter: { names: ['delta'] } }, -40),
    ).toBeUndefined();
  });
});

describe('describeQuery', () => {
  it('reads like a chart title', () => {
    expect(describeQuery(ok())).toBe('5xx rate');
    expect(describeQuery({ metric: 'latency', stat: 'p95', filter: { routes: ['GET /api/x'] } })).toBe(
      'p95 latency of GET /api/x',
    );
    expect(describeQuery({ metric: 'jobs', stat: 'percent', filter: { outcome: 'error' } })).toBe(
      'job failure rate',
    );
    expect(describeQuery({ metric: 'rate_limit', stat: 'percent' })).toBe('rate limit denial rate');
    expect(describeQuery({ metric: 'requests', stat: 'percent', groupBy: 'route' })).toBe(
      'share of requests by route',
    );
    expect(describeQuery({ metric: 'requests', stat: 'count', groupBy: 'status' })).toBe(
      'requests by status',
    );
    expect(
      describeQuery({ metric: 'custom', stat: 'sum', filter: { names: ['signups'] }, stage: 'dev' }),
    ).toBe('sum of signups (dev)');
  });
  function ok(): SeriesQuery {
    return { metric: 'requests', stat: 'percent', filter: { status: ['5xx'] } };
  }
});

describe('nextAlertState', () => {
  const rule = (missing: 'ok' | 'alarm' | 'keep') => ({
    condition: { op: 'above' as const, threshold: 2, minutes: 5 as const },
    missing,
  });

  it('alarms past the threshold and recovers below it', () => {
    expect(nextAlertState('ok', 2.5, rule('keep'))).toBe('alarm');
    expect(nextAlertState('alarm', 2, rule('keep'))).toBe('ok');
    expect(nextAlertState('no_data', 0, rule('keep'))).toBe('ok');
  });

  it('treats a window without data as the rule says', () => {
    expect(nextAlertState('alarm', null, rule('ok'))).toBe('ok');
    expect(nextAlertState('ok', null, rule('alarm'))).toBe('alarm');
    expect(nextAlertState('alarm', null, rule('keep'))).toBe('alarm');
    expect(nextAlertState('no_data', null, rule('keep'))).toBe('no_data');
  });
});

describe('schemas', () => {
  it('accepts an alert rule and a metrics view', () => {
    const decodeRule = Schema.decodeUnknownSync(AlertRuleInput);
    expect(() =>
      decodeRule({
        name: 'Errors',
        stage: 'prod',
        query: { metric: 'requests', stat: 'percent', filter: { status: ['5xx'] } },
        condition: { op: 'above', threshold: 2, minutes: 5 },
        missing: 'ok',
        notify: true,
        enabled: true,
      }),
    ).not.toThrow();
    expect(() =>
      decodeRule({
        name: 'Errors',
        stage: 'prod',
        query: { metric: 'requests', stat: 'percent' },
        condition: { op: 'above', threshold: 2, minutes: 7 },
        missing: 'ok',
        notify: true,
        enabled: true,
      }),
    ).toThrow(/minutes/);
    expect(() =>
      Schema.decodeUnknownSync(MetricsView)({
        kind: 'metrics',
        queries: [{ id: 'a', metric: 'requests', stat: 'count' }],
        expressions: [{ id: 'e1', expr: '100 * a / b' }],
        chart: 'line',
      }),
    ).not.toThrow();
    expect(() =>
      Schema.decodeUnknownSync(MetricsView)({
        kind: 'metrics',
        queries: [{ id: 'a', metric: 'requests', stat: 'count' }],
        chart: 'number',
      }),
    ).toThrow(/chart/);
  });
});
