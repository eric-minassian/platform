import { describe, expect, it } from '@effect/vitest';
import { traceAxis } from './ruler.ts';

const at = (total: number) => traceAxis(total).ticks.map((tick) => tick.at);

describe('trace axis', () => {
  it('runs from the start to the end of the trace, with round ticks inside it', () => {
    for (const total of [1, 7, 11, 81, 120, 700, 950, 1250, 2400, 4100, 15_000, 61_000]) {
      const { end, step } = traceAxis(total);
      const ticks = at(total);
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
    expect(at(81)).toEqual([0, 20, 40, 60, 81]);
    expect(at(2000)).toEqual([0, 500, 1000, 1500, 2000]);
    expect(at(11)).toEqual([0, 2, 4, 6, 8, 11]);
    expect(at(924)).toEqual([0, 200, 400, 600, 924]);
    expect(at(700)).toEqual([0, 250, 500, 700]);
  });

  it('labels only the ends of a trace too short for a step', () => {
    expect(at(1)).toEqual([0, 1]);
  });

  it('labels the ends alone, then some of the ticks, then all, as the track widens', () => {
    const shown = (total: number, width: number) =>
      traceAxis(total)
        .ticks.filter(({ least }) => least <= width)
        .map(({ label }) => label);
    expect(shown(924, 60)).toEqual(['0', '924ms']);
    expect(shown(924, 164)).toEqual(['0', '400ms', '924ms']);
    expect(shown(924, 400)).toEqual(['0', '200ms', '400ms', '600ms', '924ms']);
  });

  it('never has two labels touch, whatever the trace and the track', () => {
    // Drawn a little narrower than each character is counted.
    const drawn = (label: string) => label.length * 6.6;
    const touching: Array<string> = [];
    for (let total = 1; total < 90_000; total = Math.ceil(total * 1.07))
      for (let width = 60; width <= 900; width += 13) {
        const { ticks, end } = traceAxis(total);
        const shown = ticks.filter(({ least }) => least <= width);
        // The ends are always there; under 90px they're all there's room for.
        const gap = shown.length === 2 ? 0 : 8;
        let before: { readonly label: string; readonly right: number } | undefined;
        for (const [i, { at: ms, label }] of shown.entries()) {
          const align = i === 0 ? 0 : i === shown.length - 1 ? 1 : 0.5;
          const left = (ms / end) * width - drawn(label) * align;
          if (before !== undefined && left - before.right < gap)
            touching.push(`${total}ms on ${width}px: ${before.label} and ${label}`);
          before = { label, right: left + drawn(label) };
        }
      }
    expect(touching).toEqual([]);
  });
});
