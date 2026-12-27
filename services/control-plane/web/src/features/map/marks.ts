/**
 * What the map's timeline marks: deploys, open issues as they began, and round times. Pure, by
 * position in px: marks too close to be pointed at apart share one target, and a deploy says its name
 * where there's room for it.
 */
import { axisTimeFormat } from '#domain/time';

export interface Mark {
  readonly key: string;
  readonly t: number;
  /** A firing rule's lasts to the window's end. */
  readonly lasts?: true;
}

export interface MarkGroup<A extends Mark> {
  readonly marks: ReadonlyArray<A>;
  readonly from: number;
  readonly to: number;
}

/** Marks whose targets, `reach` px either side, would lie over each other, together. */
export function groupMarks<A extends Mark>(
  marks: ReadonlyArray<A>,
  xOf: (t: number) => number,
  end: number,
  reach: number,
): ReadonlyArray<MarkGroup<A>> {
  const groups: { marks: A[]; from: number; to: number }[] = [];
  for (const mark of marks.toSorted((a, b) => a.t - b.t)) {
    const from = xOf(mark.t) - reach;
    const to = (mark.lasts ? end : xOf(mark.t)) + reach;
    const last = groups.at(-1);
    if (last !== undefined && from < last.to) {
      last.marks.push(mark);
      last.to = Math.max(last.to, to);
    } else groups.push({ marks: [mark], from, to });
  }
  return groups;
}

export interface Label {
  readonly key: string;
  readonly side: 'left' | 'right';
}

/** Clear of the mark it names, and of the next one or its label. */
const BESIDE = 10;

/**
 * The names there's room for, the last mark's first: right of its mark, else left of it. One that would
 * lie over a line (where an alert began firing) goes left too, where that's free.
 */
export function labelMarks(
  marks: ReadonlyArray<{ readonly key: string; readonly x: number; readonly width: number }>,
  end: number,
  line?: number,
): ReadonlyArray<Label> {
  const taken: (readonly [from: number, to: number, own: string])[] = marks.map(
    (mark) => [mark.x - 4, mark.x + 4, mark.key] as const,
  );
  const free = (from: number, to: number, own: string) =>
    from >= 0 &&
    to <= end &&
    taken.every(([a, b, key]) => key === own || to + BESIDE <= a || from - BESIDE >= b);
  return marks
    .toSorted((a, b) => b.x - a.x)
    .flatMap((mark): ReadonlyArray<Label> => {
      const right = [mark.x + BESIDE, mark.x + BESIDE + mark.width] as const;
      const left = [mark.x - BESIDE - mark.width, mark.x - BESIDE] as const;
      const over = line !== undefined && line > mark.x && line < right[1] + BESIDE;
      const fits = { right: free(...right, mark.key), left: free(...left, mark.key) };
      const side = fits.right && !(over && fits.left) ? 'right' : fits.left ? 'left' : undefined;
      if (side === undefined) return [];
      const [from, to] = side === 'right' ? right : left;
      taken.push([from, to, `${mark.key} label`]);
      return [{ key: mark.key, side }];
    });
}

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const STEPS = [1, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440, 2880, 10_080, 20_160].map((m) => m * MINUTE);

/** px. The least between two times on the axis. */
const APART = 72;
/** px. A character on the axis, at 11px. */
const GLYPH = 6;

/** Round times across a window, apart from each other and clear of its end's, which is as `end` says. */
export function roundTimes(
  from: number,
  to: number,
  width: number,
  utc: boolean,
  end = '00:00',
): ReadonlyArray<{ readonly t: number; readonly text: string }> {
  if (width <= 0 || to <= from) return [];
  const format = axisTimeFormat(to - from, utc);
  // A window named by its days has a time for each at most.
  const least = format(new Date(0)) === format(new Date(MINUTE)) ? DAY : MINUTE;
  const step = STEPS.find((each) => each >= least && (each / (to - from)) * width >= APART) ?? STEPS.at(-1)!;
  // Round on the viewer's own clock: a zone's midnight isn't UTC's.
  const shift = utc ? 0 : new Date(to).getTimezoneOffset() * MINUTE;
  const times: { t: number; text: string }[] = [];
  for (let t = Math.ceil((from - shift) / step) * step + shift; t < to; t += step) {
    const x = ((t - from) / (to - from)) * width;
    if (x >= 14 && x <= width - end.length * GLYPH - APART / 3) times.push({ t, text: format(new Date(t)) });
  }
  return times;
}
