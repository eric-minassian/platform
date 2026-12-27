/**
 * The scale over a trace's bars, wherever they're drawn: on its own page, and in place in Logs and a
 * job's run. The same trace is measured on a track 100px wide or 900, so each label knows the
 * narrowest one it has room on, and the stylesheet drops it on a narrower one (`.trace-tick`): no
 * label touches the next, and nothing waits for a width to be measured.
 */
import type { Html } from 'effect/ui/html';
import { fmtMs } from '#domain/format';
import { tickLabel } from '../../charts/axis.ts';

/** Round steps a trace's axis takes: 1, 2 or 5 × 10ⁿ ms, and 25, 250… (never under a millisecond). */
const STEPS = Array.from({ length: 8 }, (_, e) =>
  [1, 2, 2.5, 5].filter((m) => m !== 2.5 || e >= 1).map((m) => m * 10 ** e),
).flat();

/** How close to the end a round step is still labelled, as a share of the axis, on the widest track. */
const END_ROOM = 0.25;

/** px. A character of a label, in the 11px it's drawn at: the most one takes on average, in "5ms". */
const CHAR_PX = 7.5;
/** px. What two labels keep between them. */
const CLEAR_PX = 8;
/** Which steps keep their labels as the track narrows: every one, every other, every fourth. */
const EVERY = [1, 2, 4];

export interface Tick {
  readonly at: number;
  readonly label: string;
  /** px: the narrowest track it has room on, beside the labels still there. */
  readonly least: number;
}

/**
 * The trace's time axis, from its start to its end (`total`), as the span panel's bar reads it: an
 * 11ms trace is 0–11ms, its bars filling the track. Round ticks inside it, about three, short of the
 * end by enough for its own label (`end`); `step` is theirs, for the gridlines, which go on to the end.
 */
export const traceAxis = (total: number) => {
  const end = total > 0 ? total : 1;
  const room = end * (1 - END_ROOM);
  // The step that labels closest to three ticks inside, the wider on a tie (two or four).
  let step: number | undefined;
  for (const s of STEPS) {
    const n = Math.floor(room / s + 1e-9);
    if (n < 1) break;
    const best = step === undefined ? undefined : Math.floor(room / step + 1e-9);
    if (best === undefined || Math.abs(n - 3) <= Math.abs(best - 3)) step = s;
  }
  const inside =
    step === undefined
      ? []
      : Array.from({ length: Math.floor(room / step + 1e-9) }, (_, i) => (i + 1) * step);
  const label = tickLabel(fmtMs, step ?? end);
  const start: Tick = { at: 0, label: label(0), least: 0 };
  // The end as the span panel's bar ends, not on a step's digits.
  const last: Tick = { at: end, label: fmtMs(end), least: 0 };
  const width = (text: string) => text.length * CHAR_PX;
  const widest = Math.max(0, ...inside.map((at) => width(label(at))));
  const ticks = inside.map((at, i): Tick => {
    const spaced = EVERY.filter((every) => (i + 1) % every === 0).map((every) => {
      const share = (every * inside[0]!) / end;
      return Math.max(
        (width(start.label) + widest / 2 + CLEAR_PX) / share,
        inside.length < 2 * every ? 0 : (widest + CLEAR_PX) / share,
      );
    });
    const beforeEnd = (widest / 2 + width(last.label) + CLEAR_PX) / (1 - at / end);
    return { at, label: label(at), least: Math.ceil(Math.max(Math.min(...spaced), beforeEnd)) };
  });
  return { end, step: step ?? end, ticks: [start, ...ticks, last] };
};

/** The axis's labels, over tracks of the same width. */
export const Ruler = <M>(h: Html.H<M>, axis: ReturnType<typeof traceAxis> | undefined) =>
  h.span.class('trace-ruler').children(
    axis?.ticks.map(({ at, label, least }, i) =>
      h.span
        .key(String(at))
        .class('trace-tick')
        .attr('data-edge', i === 0 ? 'start' : i === axis.ticks.length - 1 ? 'end' : undefined)
        .style({ left: `${(at / axis.end) * 100}%`, '--least': `${least}px` })
        .children(label),
    ),
  );
