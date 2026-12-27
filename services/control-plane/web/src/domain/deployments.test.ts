import { describe, expect, it } from '@effect/vitest';
import type {
  AppSummary,
  DeploymentImpact,
  DeploymentRecord,
  FlagState,
  StageRecord,
} from '@ericminassian/platform-core';
import { commitsApart, flagValue, sameFlag } from './compare.ts';
import { changeLines, changeValue } from './config-changes.ts';
import {
  beforeOf,
  destroyOf,
  forwardOf,
  hostsOf,
  isForward,
  pendingOf,
  refName,
  visitOf,
} from './deployments.ts';
import { impactFigures, impactNote, noImpactReason, routeImpacts } from './impact.ts';
import { dayTicks, laneMarks, laneWindow, liveSpans, placeOf } from './lanes.ts';
import { lastTwo, markersOf } from './markers.ts';

const NOW = Date.parse('2026-12-20T12:00:00.000Z');
const HOUR = 3_600_000;

const deployment = (
  id: string,
  hoursAgo: number,
  rest: Partial<Pick<DeploymentRecord, 'stage' | 'status' | 'commit' | 'ref' | 'switchedTo'>> = {},
): DeploymentRecord => ({
  id,
  app: 'atlas',
  stage: 'prod',
  status: 'succeeded',
  actor: 'ci:example/atlas',
  commit: `${id}-commit`,
  events: [],
  createdAt: new Date(NOW - hoursAgo * HOUR).toISOString(),
  ...rest,
});
const switched = (hoursAgo: number, from: string) => ({
  at: new Date(NOW - hoursAgo * HOUR).toISOString(),
  by: 'demo',
  from,
});
const ids = (all: ReadonlyArray<{ readonly deployment: DeploymentRecord }>) =>
  all.map(({ deployment: d }) => d.id);

describe('a stage’s destroy', () => {
  it('is under way, or failed, until the stage is gone or up again', () => {
    expect(destroyOf({ status: 'destroying' })?.tone).toBe('info');
    // Tried again: what the last one failed with is over.
    expect(destroyOf({ status: 'destroying', destroyError: 'access denied' })?.tone).toBe('info');
    expect(destroyOf({ status: 'failed', destroyError: 'access denied' })).toEqual({
      tone: 'bad',
      text: 'Couldn’t be destroyed',
    });
    expect(destroyOf({ status: 'failed' })).toBeUndefined();
    expect(destroyOf({ status: 'destroyed', destroyError: 'access denied' })).toBeUndefined();
  });
});

describe('where a stage answers', () => {
  const record = (stage: string, status: StageRecord['status'] = 'active') =>
    ({
      stage,
      status,
      host: `atlas--${stage}.example.com`,
      url: `https://atlas--${stage}.example.com`,
    }) as StageRecord;
  const summary = (stages: ReadonlyArray<StageRecord>) =>
    ({ stages, hosts: ['go.example.com', 'go.example.org'] }) as unknown as AppSummary;

  it('is the app’s own hosts for prod alone', () => {
    const app = summary([record('prod'), record('pr-41'), record('pr-40', 'destroyed')]);
    expect(hostsOf(app, record('prod'))).toEqual(['go.example.com', 'go.example.org']);
    expect(hostsOf(app, record('pr-41'))).toEqual(['atlas--pr-41.example.com']);
    expect(hostsOf({}, record('prod'))).toEqual(['atlas--prod.example.com']);
    expect(visitOf(app, 'prod')).toBe('https://go.example.com');
    expect(visitOf(app, 'pr-41')).toBe('https://atlas--pr-41.example.com');
    // Nothing answers at one that's gone, or was never there.
    expect(visitOf(app, 'pr-40')).toBeUndefined();
    expect(visitOf(app, 'pr-39')).toBeUndefined();
  });
});

describe('a deployment the live one hides', () => {
  it('is the stage’s newest while it’s going or when it failed', () => {
    const live = deployment('live', 5);
    const all = [
      live,
      deployment('older', 9, { status: 'failed' }),
      deployment('elsewhere', 1, { stage: 'pr-41', status: 'running' }),
    ];
    expect(pendingOf(all, 'prod', live)).toBeUndefined();
    expect(pendingOf([deployment('new', 1, { status: 'running' }), ...all], 'prod', live)?.id).toBe('new');
    expect(pendingOf([deployment('new', 1, { status: 'failed' }), ...all], 'prod', live)?.id).toBe('new');
    // One the stage was rolled back from had its turn.
    expect(
      pendingOf([deployment('new', 1, { status: 'rolled_back' }), ...all], 'prod', live),
    ).toBeUndefined();
  });
});

describe('what a deployment did to its stage', () => {
  const side = (requests: number, s5xx: number, p95: number | null) => ({
    from: '2026-12-20T10:00:00.000Z',
    to: '2026-12-20T11:00:00.000Z',
    requests,
    s5xx,
    p95,
  });
  const impact = (rest: Partial<DeploymentImpact>): DeploymentImpact => ({
    minutes: 60,
    before: side(1000, 1, 200),
    after: side(1000, 1, 200),
    routes: [],
    newErrors: [],
    ...rest,
  });

  it('is worse only by more than an hour’s requests vary by themselves', () => {
    const [rate, p95] = impactFigures(impact({ after: side(1000, 40, 420) }))!;
    expect(rate).toMatchObject({ before: '0.10%', after: '4.00%', change: '+3.90 pts', worse: true });
    expect(p95).toMatchObject({ before: '200ms', after: '420ms', change: '+220ms', worse: true });
    // Two more 5xx, and 15 ms, are an hour like the one before.
    const [little, slight] = impactFigures(impact({ after: side(1000, 3, 215) }))!;
    expect(little.worse).toBe(false);
    expect(slight.worse).toBe(false);
    // Better is never worse.
    const [fewer, faster] = impactFigures(impact({ before: side(1000, 40, 420) }))!;
    expect(fewer).toMatchObject({ change: '−3.90 pts', worse: false });
    expect(faster).toMatchObject({ change: '−220ms', worse: false });
  });

  it('has words for a rise too small for its two decimals', () => {
    const [rate] = impactFigures(
      impact({ before: side(2_000_000, 40, 200), after: side(2_000_000, 120, 200) }),
    )!;
    expect(rate).toMatchObject({ change: '+<0.01 pts', worse: true });
    const [same] = impactFigures(
      impact({ before: side(2_000_000, 40, 200), after: side(2_000_000, 42, 200) }),
    )!;
    expect(same).toMatchObject({ change: 'No change', worse: false });
  });

  it('has nothing to compare for a first deployment, and says why there are no figures', () => {
    const [first] = impactFigures(impact({ before: null }))!;
    expect(first).toMatchObject({ before: undefined, change: undefined, worse: false });
    const quiet = impact({ after: side(3, 0, 90) });
    expect(impactFigures(quiet)).toBeUndefined();
    expect(noImpactReason(quiet)).toBe('Too few requests to compare: 3 in the hour after');
    expect(noImpactReason(impact({ after: side(0, 0, null) }))).toBe('No requests in the hour after');
  });

  it('names the errors it brought, else the route it changed the most', () => {
    const route = {
      method: 'GET',
      route: '/api/search',
      before: side(400, 0, 300),
      after: side(400, 0, 900),
    };
    expect(routeImpacts(impact({ routes: [route] }))).toMatchObject([{ name: 'GET /api/search', bad: true }]);
    expect(impactNote(impact({ routes: [route] }))?.text).toBe('GET /api/search p95 +600ms');
    const error = { fingerprint: 'f', name: 'TypeError', message: 'x is undefined', count: 12 };
    expect(impactNote(impact({ routes: [route], newErrors: [error] }))).toEqual({
      text: 'New TypeError',
      bad: true,
      detail: ['TypeError: x is undefined (12)'],
    });
    expect(impactNote(impact({}))).toBeUndefined();
  });
});

describe('a stage’s lane', () => {
  it('reaches back as far as shows a few deployments', () => {
    const at = (...hoursAgo: number[]) => hoursAgo.map((hours) => NOW - hours * HOUR);
    expect(laneWindow(at(1, 5, 20), NOW).days).toBe(3);
    expect(laneWindow(at(1, 5, 24 * 12), NOW).days).toBe(14);
    // One deployment is all there is to show.
    expect(laneWindow(at(24 * 40), NOW).days).toBe(90);
  });

  it('joins marks too close to tell apart, and always names the live one', () => {
    const all = [deployment('a', 60), deployment('b', 30), deployment('c', 29.5), deployment('d', 29)];
    const window = laneWindow(
      all.map((d) => Date.parse(d.createdAt)),
      NOW,
    );
    const marks = laneMarks(window, all, 'c');
    expect(marks.map((mark) => mark.deployments.map((d) => d.id))).toEqual([['a'], ['b', 'c', 'd']]);
    expect(marks[1]).toMatchObject({ live: true, named: 'always', shown: { id: 'c' } });
    expect(marks[1]!.at).toBeCloseTo(placeOf(window, Date.parse(all[2]!.createdAt)));
  });

  it('names no day so close to now that the two would run together', () => {
    const midnight = new Date(NOW).setUTCHours(0, 0, 0, 0);
    const today = (hours: number) => {
      const now = midnight + hours * HOUR;
      const window = laneWindow([now, now, now], now);
      return dayTicks(window, true).find(({ at }) => at === midnight)?.named;
    };
    expect(today(2)).toBeUndefined();
    // A phone's line is too short for both.
    expect(today(8)).toBe('wide');
    expect(today(20)).toBe('always');
  });

  it('the live one served its stage until a later one did, and again from the rollback on', () => {
    const bad = deployment('d3', 5, { status: 'rolled_back' });
    const from = (live: DeploymentRecord, ...others: ReadonlyArray<DeploymentRecord>) =>
      liveSpans(live, [live, ...others], NOW).map((span) => [
        (NOW - span.from) / HOUR,
        (NOW - span.to) / HOUR,
      ]);
    expect(from(deployment('d2', 20, { switchedTo: [switched(1, 'd3')] }), bad)).toEqual([
      [20, 5],
      [1, 0],
    ]);
    // Rolled back before rollbacks were recorded: since the one it replaced, at the earliest.
    expect(from(deployment('d2', 20), bad)).toEqual([
      [20, 5],
      [5, 0],
    ]);
    expect(from(deployment('d2', 20), deployment('d3', 3, { status: 'failed' }))).toEqual([[20, 0]]);
  });
});

describe('a stage rolled back', () => {
  const [first, good, bad] = [
    deployment('d1', 30),
    deployment('d2', 20, { switchedTo: [switched(1, 'd4')] }),
    deployment('d4', 5, { status: 'rolled_back' }),
  ];
  const between = deployment('d3', 10);
  const all = [bad, between, good, first];

  it('goes forward again to the one it replaced, not to one between them', () => {
    expect(forwardOf(all, good)?.id).toBe('d4');
    expect(isForward(bad, good)).toBe(true);
    expect(isForward(first, good)).toBe(false);
    // Not recorded: the newest rolled back.
    expect(forwardOf(all, deployment('d2', 20))?.id).toBe('d4');
  });

  it('isn’t one whose live deployment is its newest, or not told so yet', () => {
    expect(forwardOf(all, bad)).toBeUndefined();
    // One went live just now: the app still says the last one is.
    expect(forwardOf([deployment('d5', 0), first], first)).toBeUndefined();
    expect(beforeOf(all, bad)?.id).toBe('d3');
  });

  it('is marked on its charts when it happened, both ways', () => {
    const again = { ...bad, status: 'succeeded' as const, switchedTo: [switched(0.5, 'd2')] };
    const marks = markersOf([again, good]);
    expect(marks.map(({ ts, detail }) => [(NOW - ts) / HOUR, detail])).toEqual([
      [20, 'Deployed d2'],
      [5, 'Deployed d4'],
      [1, 'Rolled back to d2'],
      [0.5, 'Rolled forward to d4'],
    ]);
    // What it served before is what the rollback replaced.
    expect(lastTwo([bad, good])).toEqual({
      live: { id: 'd2', ts: NOW - HOUR },
      before: { id: 'd4', ts: NOW - 5 * HOUR },
    });
  });
});

describe('two deployments apart', () => {
  const prod = [deployment('p4', 1), deployment('p3', 10), deployment('p2', 30), deployment('p1', 60)];
  const preview = [
    deployment('b3', 5, { stage: 'pr-41', ref: 'refs/pull/41/merge' }),
    deployment('b2', 6, { stage: 'pr-41', status: 'failed' }),
    deployment('b1', 7, { stage: 'pr-41' }),
  ];
  const all = [...prod, ...preview];

  it('on one stage: the commits deployed between them', () => {
    expect(commitsApart(all, prod[0]!, prod[2]!)).toMatchObject([
      { side: 'ahead', deployment: { id: 'p4' } },
      { side: 'ahead', deployment: { id: 'p3' } },
    ]);
    expect(commitsApart(all, prod[2]!, prod[0]!).map((each) => each.side)).toEqual(['behind', 'behind']);
  });

  it('a preview and prod: what only the preview served, and prod’s since it was made', () => {
    const apart = commitsApart(all, preview[0]!, prod[0]!);
    expect(ids(apart.filter((each) => each.side === 'ahead'))).toEqual(['b3', 'b1']);
    expect(ids(apart.filter((each) => each.side === 'behind'))).toEqual(['p4']);
    // Read the other way round, it's the same commits.
    const turned = commitsApart(all, prod[0]!, preview[0]!);
    expect(ids(turned.filter((each) => each.side === 'ahead'))).toEqual(['p4']);
  });

  it('a commit both served isn’t apart', () => {
    const merged = deployment('b4', 2, { stage: 'pr-41', commit: 'p4-commit' });
    expect(ids(commitsApart([...all, merged], merged, prod[0]!))).toEqual(['b3', 'b1']);
  });

  it('names where each came from', () => {
    expect(refName(preview[0]!)).toBe('#41');
    expect(refName(deployment('m', 1, { ref: 'refs/heads/main' }))).toBe('main');
    expect(refName(prod[0]!)).toBeUndefined();
  });

  it('flags read in a cell as what most people get', () => {
    const flag = (rest: Partial<FlagState>): FlagState => ({
      enabled: true,
      rollout: 100,
      salt: 's',
      ...rest,
    });
    expect(flagValue(undefined)).toBe('Not declared');
    expect(flagValue(flag({ enabled: false }))).toBe('off');
    expect(flagValue(flag({ rollout: 25 }))).toBe('25%');
    const variants = ['list', 'cards'];
    expect(flagValue(flag({ variants, enabled: false }))).toBe('list');
    expect(flagValue(flag({ variants }))).toBe('cards');
    expect(flagValue(flag({ variants, rollout: 50 }))).toBe('50% cards');
    expect(flagValue(flag({ variants, split: { list: 1, cards: 3 } }))).toBe('25/75 list and cards');
    // A new salt is no difference; someone pinned is.
    expect(sameFlag(flag({}), flag({ salt: 'other' }))).toBe(true);
    expect(sameFlag(flag({}), flag({ users: { 'jo-marsh@example.com': 'false' } }))).toBe(false);
  });
});

describe('a config change', () => {
  it('is a line it takes away and a line it adds', () => {
    expect(
      changeLines([
        { what: 'setting', name: 'web.timeoutSeconds', change: 'changed', before: '15s', after: '30s' },
        { what: 'flag', name: 'digest-preview', change: 'removed' },
      ]),
    ).toEqual([
      { kind: 'removed', field: 'web.timeoutSeconds', value: '15s' },
      { kind: 'added', field: 'web.timeoutSeconds', value: '30s' },
      { kind: 'removed', field: 'flag digest-preview', value: 'declared' },
    ]);
  });

  it('an env variable’s value isn’t shown, only that it changed', () => {
    expect(changeValue({ what: 'env', name: 'REGION', change: 'changed' })).toBe('a new value');
  });
});
