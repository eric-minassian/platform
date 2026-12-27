import { describe, expect, it } from '@effect/vitest';
import { checkManifest, nodeId, type Use, type UsesResponse } from '@ericminassian/platform-core';
import { Result } from 'effect';
import { nextRun, type Resource, type ResourceReads, resourcesOf } from './resources.ts';

const NOW = Date.parse('2026-12-20T12:00:00.000Z');

const manifest = Result.getOrThrow(
  checkManifest({
    name: 'atlas',
    db: true,
    storage: { covers: { public: true }, feeds: {} },
    queues: { refresh: {} },
    crons: { digest: '0 7 * * *' },
    web: { server: 'src/server.ts' },
    analytics: true,
    flags: { ranking: {}, layout: { variants: ['list', 'cards'] } },
  }),
);

const use = (to: string, mode: Use['mode'], calls: number): Use => ({
  from: 'route:GET /',
  to,
  mode,
  calls,
  errors: 0,
  ms: calls,
});
const uses = (rest: Partial<UsesResponse> = {}): UsesResponse => ({
  app: 'atlas',
  stage: 'prod',
  from: '',
  to: '',
  res: '1h',
  sdk: { live: '0.15.0', min: '0.15.0', counts: true },
  uses: [],
  flags: [],
  edge: { requests: 0, hits: 0, stores: [] },
  ...rest,
});

/** Nothing read yet but what the stage declares. */
const unread: ResourceReads = {
  manifest,
  collections: undefined,
  storage: undefined,
  uses: undefined,
  jobs: undefined,
  letters: undefined,
  flags: undefined,
  limits: undefined,
  visitors: undefined,
  vitals: undefined,
  issues: [],
  now: NOW,
  clock: (at) => new Date(at).toISOString().slice(11, 16),
};
const rowOf = (reads: Partial<ResourceReads>, name: string): Resource =>
  resourcesOf({ ...unread, ...reads })
    .flatMap(({ rows }) => rows)
    .find((row) => row.name === name)!;
const figure = (row: Resource) =>
  row.figure?.map((part) => (typeof part === 'string' ? part : part.id)).join('');

describe('what a stage is made of', () => {
  it('lists what the config declares before any figure is read, by what it is for', () => {
    expect(resourcesOf(unread).map(({ group, rows }) => [group, rows.map((row) => row.name)])).toEqual([
      ['Data', ['covers', 'feeds']],
      ['Jobs', ['refresh', 'digest']],
      ['Product', ['Flags', 'Analytics']],
    ]);
    expect(rowOf({}, 'covers')).toMatchObject({ kind: 'store · public', figure: undefined, use: undefined });
  });

  it('tells a figure that couldn’t be read from one that’s zero', () => {
    expect(rowOf({ jobs: null }, 'refresh')).toMatchObject({ figure: null, use: null });
    const idle = rowOf({ jobs: { jobs: [], crons: [] } }, 'refresh');
    expect(figure(idle)).toBe('0 runs');
    expect(idle.use).toBe('');
  });

  it('counts a store’s reads where they are answered: at the edge for a public one', () => {
    const covers = nodeId('store', 'covers');
    const feeds = nodeId('store', 'feeds');
    const read = uses({
      uses: [use(covers, 'write', 3), use(feeds, 'read', 1), use(feeds, 'write', 20)],
      edge: { requests: 500, hits: 400, stores: [{ store: 'covers', requests: 200, hits: 180 }] },
    });
    expect(rowOf({ uses: read }, 'covers').use).toBe('200 reads · 90% cached');
    expect(rowOf({ uses: read }, 'feeds').use).toBe('1 read · 20 writes');
    expect(rowOf({ uses: uses() }, 'feeds').use).toBe('Not used');
    // An older SDK writes no tallies: how much it was used isn't known.
    expect(
      rowOf({ uses: uses({ sdk: { live: '0.14.1', min: '0.15.0', counts: false } }) }, 'feeds').use,
    ).toBe('Not counted');
  });

  it('says what a job did, and when a schedule next runs', () => {
    const jobs = {
      jobs: [
        { kind: 'queue' as const, name: 'refresh', ok: 90, error: 10, p95: 4600 },
        { kind: 'cron' as const, name: 'digest', ok: 1, error: 0, p95: 340 },
      ],
      crons: [],
    };
    expect(figure(rowOf({ jobs }, 'refresh'))).toBe('100 runs · 10 failed');
    expect(rowOf({ jobs }, 'refresh').use).toBe('p95 4.6s');
    expect(figure(rowOf({ jobs }, 'digest'))).toBe('1 run · next at 07:00');
  });

  it('gives a flag its value on the stage, off until it’s set', () => {
    const flags = {
      stage: 'prod',
      flags: [
        {
          name: 'layout',
          state: {
            enabled: true,
            rollout: 100,
            variants: ['list', 'cards'],
            split: { list: 1, cards: 1 },
            users: {},
            salt: '',
            updatedAt: '',
            updatedBy: '',
          },
        },
      ],
    } as unknown as NonNullable<ResourceReads['flags']>;
    expect(figure(rowOf({ flags }, 'Flags'))).toBe('ranking off · layout 50/50 list and cards');
  });

  it('finds the next run in the schedule’s own zone, and none for a rate', () => {
    expect(nextRun('0 7 * * *', undefined, NOW)).toBe(Date.parse('2026-12-21T07:00:00.000Z'));
    expect(nextRun('0 7 * * *', 'America/Los_Angeles', NOW)).toBe(Date.parse('2026-12-20T15:00:00.000Z'));
    expect(nextRun('rate(5 minutes)', undefined, NOW)).toBeUndefined();
  });
});
