/**
 * What going live did to a stage, in words: 5xx and p95 on either side of a deployment
 * (`DeploymentImpact`), the change between them, and whether it's worse by more than chance.
 */
import type { DeploymentImpact, ImpactWindow } from '@ericminassian/platform-core';
import { fmtMs, fmtNum, fmtPct } from './format.ts';

/** Under this many requests a side, a share or a percentile says nothing. */
const ENOUGH = 20;

/** A figure on both sides of a deployment. `before` is absent for a stage's first, `change` with it. */
export interface ImpactFigure {
  readonly key: '5xx' | 'p95';
  readonly before: string | undefined;
  readonly after: string;
  readonly change: string | undefined;
  /** Worse, by more than an hour's requests vary by themselves: the change is drawn in red. */
  readonly worse: boolean;
}

/** The other thing worth naming about a deployment: errors it brought, or one route's change. */
export interface ImpactNote {
  readonly text: string;
  readonly bad: boolean;
  /** Each error or figure behind it, a line each. */
  readonly detail: ReadonlyArray<string>;
}

type Side = Pick<ImpactWindow, 'requests' | 's5xx' | 'p95'>;

const sign = (n: number) => (n > 0 ? '+' : '−');
const enough = (side: Side | null): side is Side => side !== null && side.requests >= ENOUGH;
const rateOf = (side: Side) => (side.requests === 0 ? 0 : side.s5xx / side.requests);

/**
 * Three more than the earlier rate would have given, and twice the rate: one 5xx in a quiet hour isn't news.
 */
const more5xx = (before: Side, after: Side) =>
  after.s5xx - rateOf(before) * after.requests >= 3 && rateOf(after) >= 2 * rateOf(before);

const slower = (before: number, after: number) => after - before >= 25 && after >= before * 1.1;

/** The points between two rates; a rise worth its red (`more5xx`) is never “No change”, however small. */
const pointsApart = (before: Side, after: Side): string => {
  const points = Number(((rateOf(after) - rateOf(before)) * 100).toFixed(2));
  if (points === 0) return more5xx(before, after) ? '+<0.01 pts' : 'No change';
  return `${sign(points)}${Math.abs(points).toFixed(2)} pts`;
};

const msApart = (before: number, after: number): string => {
  const ms = Math.round(after) - Math.round(before);
  return ms === 0 ? 'No change' : `${sign(ms)}${fmtMs(Math.abs(ms))}`;
};

/** 5xx and p95 after a deployment, against before it; undefined when too few requests came to tell. */
export const impactFigures = (
  impact: DeploymentImpact,
): readonly [rate: ImpactFigure, p95: ImpactFigure] | undefined => {
  const { after } = impact;
  if (!enough(after)) return undefined;
  const before = enough(impact.before) ? impact.before : undefined;
  const slow =
    before === undefined || before.p95 === null || after.p95 === null
      ? undefined
      : { from: before.p95, to: after.p95 };
  return [
    {
      key: '5xx',
      before: before && fmtPct(rateOf(before), 2),
      after: fmtPct(rateOf(after), 2),
      change: before && pointsApart(before, after),
      worse: before !== undefined && more5xx(before, after),
    },
    {
      key: 'p95',
      before: slow && fmtMs(slow.from),
      after: fmtMs(after.p95),
      change: slow && msApart(slow.from, slow.to),
      worse: slow !== undefined && slower(slow.from, slow.to),
    },
  ];
};

/** Why there are no figures: nothing asked it anything, too little did, or it was never live. */
export const noImpactReason = (impact: DeploymentImpact): string => {
  const requests = impact.after?.requests;
  return requests === undefined
    ? 'Its traffic isn’t kept'
    : requests === 0
      ? 'No requests in the hour after'
      : `Too few requests to compare: ${requests} in the hour after`;
};

export interface RouteImpact {
  readonly name: string;
  readonly method: string;
  readonly route: string;
  readonly text: string;
  readonly bad: boolean;
}

/** The routes a deployment changed for sure: 5xx they didn't have, or a p95 a third apart and more. */
export const routeImpacts = (impact: DeploymentImpact): ReadonlyArray<RouteImpact> =>
  impact.routes.flatMap(({ method, route, before, after }) => {
    if (!enough(before) || !enough(after)) return [];
    const failing = more5xx(before, after);
    const apart = before.p95 === null || after.p95 === null ? 0 : after.p95 - before.p95;
    const moved = Math.abs(apart) >= 100 && Math.abs(apart) >= (before.p95 ?? 0) / 3;
    if (!failing && !moved) return [];
    return [
      {
        name: `${method} ${route}`,
        method,
        route,
        text: [
          ...(moved ? [`p95 ${msApart(before.p95!, after.p95!)}`] : []),
          ...(failing ? [`5xx ${pointsApart(before, after)}`] : []),
        ].join(' · '),
        bad: failing || apart > 0,
      },
    ];
  });

/** Errors first seen while it was live, else the route it changed the most. */
export const impactNote = (impact: DeploymentImpact): ImpactNote | undefined => {
  const [first] = impact.newErrors;
  if (first !== undefined)
    return {
      text: impact.newErrors.length === 1 ? `New ${first.name}` : `${impact.newErrors.length} new errors`,
      bad: true,
      detail: impact.newErrors.map(({ name, message, count }) => `${name}: ${message} (${fmtNum(count)})`),
    };
  const [route] = routeImpacts(impact);
  return route === undefined
    ? undefined
    : { text: `${route.name} ${route.text}`, bad: route.bad, detail: [route.name, route.text] };
};
