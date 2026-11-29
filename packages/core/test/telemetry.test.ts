import { Schema } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  isPageView,
  listKeys,
  newTraceId,
  telemetryKeys,
  TelemetryEvent,
  TRACE_SAMPLE_RATE,
  traceSampled,
} from '../src/index.ts';

describe('trace sampling', () => {
  it('samples about TRACE_SAMPLE_RATE of trace ids', () => {
    const n = 40_000;
    let sampled = 0;
    for (let i = 0; i < n; i++) if (traceSampled(newTraceId())) sampled++;
    // Within 5 standard deviations of the binomial's mean (4.5% to 5.5%): a flake about once in 1.7M runs.
    const sd = Math.sqrt(n * TRACE_SAMPLE_RATE * (1 - TRACE_SAMPLE_RATE));
    expect(Math.abs(sampled - n * TRACE_SAMPLE_RATE)).toBeLessThan(5 * sd);
  });

  it('decides from the trace id alone, for any string a client sends', () => {
    const trace = newTraceId();
    expect(new Set(Array.from({ length: 5 }, () => traceSampled(trace))).size).toBe(1);
    expect(traceSampled('00000000000000000000000000000080')).toBe(true);
    expect(traceSampled('0123456789abcdef0123456789abcdef')).toBe(false);
    expect(typeof traceSampled('not a hex id ✓')).toBe('boolean');
    expect(typeof traceSampled('')).toBe('boolean');
  });
});

describe('telemetry lines', () => {
  const decode = Schema.decodeUnknownSync(TelemetryEvent);
  const base = { _p: 1, ts: 1, app: 'todo', stage: 'prod', rev: 'd1', trace: 't' };

  it('read a request without its path and with the spans it counted', () => {
    const line = {
      ...base,
      t: 'req',
      method: 'GET',
      route: '/api/todos',
      status: 200,
      dur: 4,
      calls: 3,
      callMs: 12,
    };
    expect(decode(line)).toEqual(line);
  });

  it('read a job without its attempt and with the spans it counted', () => {
    const line = {
      ...base,
      t: 'job',
      kind: 'queue',
      name: 'emails',
      status: 'ok',
      dur: 4,
      calls: 1,
      callMs: 2,
    };
    expect(decode(line)).toEqual(line);
  });
});

describe('page views', () => {
  it('are GETs answered with an HTML document, or revalidated pages', () => {
    expect(isPageView('GET', '/', 200, 'text/html')).toBe(true);
    expect(isPageView('GET', '/about', 200, 'text/html; charset=utf-8')).toBe(true);
    expect(isPageView('GET', '/app.js', 200, 'text/javascript')).toBe(false);
    expect(isPageView('GET', '/missing', 404, 'text/html')).toBe(false);
    expect(isPageView('HEAD', '/', 200, 'text/html')).toBe(false);
    expect(isPageView('POST', '/api/form', 200, 'text/html')).toBe(false);
    expect(isPageView('GET', '/', 200, undefined)).toBe(false);
    // A 304 has no content type: a path that names no file, or an HTML file, is a page.
    expect(isPageView('GET', '/docs', 304, '-')).toBe(true);
    expect(isPageView('GET', '/index.html', 304, '-')).toBe(true);
    expect(isPageView('GET', '/assets/app-1a2b.css', 304, '-')).toBe(false);
  });
});

describe('list keys', () => {
  const t = Date.parse('2026-11-29T00:00:00.000Z');

  it('sort as the times they start with, then by what follows', () => {
    const keys = [t + 10, t + 9, t, t - 1, 5, 0].map((ms) => listKeys.sk(ms, '0a'));
    expect(keys.toSorted().toReversed()).toEqual(keys);
    expect(listKeys.sk(t, 'ab')).toBe(`${t}#ab`);
    expect(listKeys.sk(5, 'x')).toBe('0000000000005#x');
    expect([listKeys.time(listKeys.sk(t, 'cd')), listKeys.id(listKeys.sk(t, 'cd'))]).toEqual([t, 'cd']);
  });

  it('bound a time range with both ends in, whatever follows the time', () => {
    const [a, b] = listKeys.between(t, t + 1);
    for (const ms of [t, t + 1])
      for (const id of ['0', 'ffffffff', '0123456789abcdef'])
        expect(listKeys.sk(ms, id) >= a && listKeys.sk(ms, id) <= b).toBe(true);
    for (const ms of [t - 1, t + 2])
      expect(listKeys.sk(ms, '0') >= a && listKeys.sk(ms, '0') <= b).toBe(false);
  });

  it('name each UTC day a range touches, newest first', () => {
    expect(listKeys.days(t - 1, t)).toEqual(['2026-11-29', '2026-11-28']);
    expect(listKeys.days(t, t + 86_399_999)).toEqual(['2026-11-29']);
    expect(listKeys.days(t - 3 * 86_400_000 + 5, t - 1)).toEqual(['2026-11-28', '2026-11-27', '2026-11-26']);
    expect(listKeys.days(t + 1, t)).toEqual([]);
    expect(telemetryKeys.traceList('shop', 'prod', '2026-11-29')).toBe('tr#shop#prod#2026-11-29');
    expect(telemetryKeys.sessionList('shop', 'prod', '2026-11-29')).toBe('ss#shop#prod#2026-11-29');
    expect(telemetryKeys.listedSince('traces')).toBe('ix#traces');
  });
});
