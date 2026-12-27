/**
 * Where a stage's deployments go on a line of time: how far back the lanes reach, which marks are
 * too close to tell apart, and which have room for their names. Shares of the line, so it's the
 * same however wide it's drawn.
 */
import type { DeploymentRecord } from '@ericminassian/platform-core';
import { servedOf, type Switched } from './deployments.ts';

const DAY = 86_400_000;

/** How far back lanes can reach, in days: the least that shows a few deployments. */
const REACHES = [3, 7, 14, 30, 90, 365] as const;
const A_FEW = 3;

/** Marks closer than this, in hundredths of the line, are one, with a count. */
const NEAR = 2.6;
/** A mark is named when the next is this far on; on a narrow line, only when it's `ROOMY_NARROW`. */
const ROOMY = 13;
const ROOMY_NARROW = 31;
/** A day is named when "Now" is this far on; on a narrow line, only when it's `DAY_NARROW`. */
const DAY_APART = 7;
const DAY_NARROW = 15;

export interface LaneWindow {
  readonly from: number;
  readonly to: number;
  readonly now: number;
  readonly days: number;
}

export const laneWindow = (times: ReadonlyArray<number>, now: number): LaneWindow => {
  const enough = Math.min(A_FEW, times.length);
  const days =
    REACHES.find((reach) => times.filter((at) => at >= now - reach * DAY).length >= enough) ??
    REACHES.at(-1)!;
  const from = now - (days + 0.25) * DAY;
  // Past now by a little, so the newest mark isn't cut by the line's end.
  return { from, to: now + (now - from) * 0.02, now, days };
};

/** A moment's place on the line, 0 to 100. */
export const placeOf = (window: LaneWindow, at: number): number =>
  Math.max(0, Math.min(100, ((at - window.from) / (window.to - window.from)) * 100));

export interface DayTick {
  readonly at: number;
  /** `wide`: named only where the line is wide. */
  readonly named: 'always' | 'wide';
}

/** The start of each day (or each second, fifth… day) on the line, a handful at most. */
export const dayTicks = (window: LaneWindow, utc: boolean): ReadonlyArray<DayTick> => {
  const step = [1, 2, 5, 10, 15, 30, 60].find((days) => window.days / days <= 5) ?? 90;
  const midnight = new Date(window.now);
  if (utc) midnight.setUTCHours(0, 0, 0, 0);
  else midnight.setHours(0, 0, 0, 0);
  const ticks: DayTick[] = [];
  for (let back = 0; ; back += step) {
    const at = new Date(midnight);
    if (utc) at.setUTCDate(at.getUTCDate() - back);
    else at.setDate(at.getDate() - back);
    if (at.getTime() < window.from) return ticks.toReversed();
    // The one under "Now" would run into it.
    const apart = placeOf(window, window.now) - placeOf(window, at.getTime());
    if (apart > DAY_APART) ticks.push({ at: at.getTime(), named: apart > DAY_NARROW ? 'always' : 'wide' });
  }
};

export interface LaneMarkPlace {
  /** Newest last. */
  readonly deployments: ReadonlyArray<DeploymentRecord>;
  /** The one it opens and is named after: the live one, else its newest. */
  readonly shown: DeploymentRecord;
  readonly live: boolean;
  readonly at: number;
  /** `wide`: named only where the line is wide. */
  readonly named: 'always' | 'wide' | 'never';
}

/** A stage's deployments as marks, oldest first; the live one among them always named. */
export const laneMarks = (
  window: LaneWindow,
  deployments: ReadonlyArray<DeploymentRecord>,
  live: string | undefined,
): ReadonlyArray<LaneMarkPlace> => {
  const placed = deployments
    .map((deployment) => ({ deployment, at: placeOf(window, Date.parse(deployment.createdAt)) }))
    .filter(({ deployment }) => Date.parse(deployment.createdAt) >= window.from)
    .toSorted((a, b) => a.at - b.at);
  const groups: Array<Array<(typeof placed)[number]>> = [];
  for (const mark of placed) {
    const last = groups.at(-1);
    if (last !== undefined && mark.at - last.at(-1)!.at < NEAR) last.push(mark);
    else groups.push([mark]);
  }
  return groups.map((group, i) => {
    const shown = group.find(({ deployment }) => deployment.id === live) ?? group.at(-1)!;
    const isLive = shown.deployment.id === live;
    const next = groups[i + 1];
    const gap = next === undefined ? 100 : next[0]!.at - group.at(-1)!.at;
    return {
      deployments: group.map(({ deployment }) => deployment),
      shown: shown.deployment,
      live: isLive,
      at: shown.at,
      named: isLive || gap > ROOMY_NARROW ? 'always' : gap > ROOMY ? 'wide' : 'never',
    };
  });
};

/** When a stage served its live deployment: the last goes on. `switched`: it started with a rollback. */
export interface LiveSpan {
  readonly from: number;
  readonly to: number;
  readonly switched?: Switched;
}

/**
 * A stage's live deployment served it from its own deploy, and again from each rollback to it, until
 * another went live. A stage's rollbacks from before they were recorded still end in what it serves:
 * the last is drawn from the moment the one it replaced went live, the earliest it can have been.
 */
export const liveSpans = (
  live: DeploymentRecord,
  deployments: ReadonlyArray<DeploymentRecord>,
  now: number,
): ReadonlyArray<LiveSpan> => {
  const served = servedOf(deployments);
  return served.flatMap(({ deployment, at, switched }, i): ReadonlyArray<LiveSpan> => {
    const next = served[i + 1];
    return deployment.id !== live.id && next !== undefined
      ? []
      : [{ from: at, to: next?.at ?? now, ...(switched === undefined ? {} : { switched }) }];
  });
};
