import { describe, expect, it } from '@effect/vitest';
import { spanColor, traceAxis } from './Waterfall.ts';

describe('trace axis', () => {
  it('runs from the start to the end of the trace, with round ticks inside it', () => {
    for (const total of [1, 7, 11, 81, 120, 700, 950, 1250, 2400, 4100, 15_000, 61_000]) {
      const { ticks, end, step } = traceAxis(total);
      expect(ticks[0], `${total}ms`).toBe(0);
      expect(ticks.at(-1), `${total}ms`).toBe(total);
      expect(end, `${total}ms`).toBe(total);
      const inside = ticks.slice(1, -1);
      for (const t of inside) expect(t % step, `${total}ms: ${t} on ${step}`).toBe(0);
      // Room for the end's own label: no round tick crowds it.
      expect(total - (inside.at(-1) ?? 0), `${total}ms`).toBeGreaterThanOrEqual(total * 0.25);
    }
  });

  it('labels about three round ticks inside a trace', () => {
    expect(traceAxis(81).ticks).toEqual([0, 20, 40, 60, 81]);
    expect(traceAxis(2000).ticks).toEqual([0, 500, 1000, 1500, 2000]);
    expect(traceAxis(11).ticks).toEqual([0, 2, 4, 6, 8, 11]);
    expect(traceAxis(924).ticks).toEqual([0, 200, 400, 600, 924]);
    expect(traceAxis(700).ticks).toEqual([0, 250, 500, 700]);
  });

  it('labels only the ends of a trace too short for a step', () => {
    expect(traceAxis(1).ticks).toEqual([0, 1]);
  });
});

describe('span colours', () => {
  const event = (t: 'req' | 'job' | 'view') => ({ t }) as Parameters<typeof spanColor>[0]['event'];
  it('draws a page view in its own colour, apart from the requests it made', () => {
    expect(spanColor({ op: 'view', failed: false, event: event('view') })).not.toBe(
      spanColor({ op: 'GET', failed: false, event: event('req') }),
    );
  });
});
