import { stripVTControlCharacters } from 'node:util';
import { beforeEach, describe, expect, it } from '@effect/vitest';
import type {
  AnalyticsResponse,
  ErrorGroup,
  Experiment,
  ExperimentResults,
  FlagSummary,
  SessionResponse,
  VitalsResponse,
} from '@ericminassian/platform-core';
import { Effect } from 'effect';
import {
  change,
  compact,
  formatAnalytics,
  formatBreakdown,
  formatFunnel,
  formatRetention,
  formatSession,
  formatVital,
  formatVitals,
  parseAnalyticsFilter,
  parseStep,
} from '../src/commands/analytics.ts';
import {
  describeFlag,
  flagChange,
  formatExperimentResults,
  formatFlags,
  mergeUsers,
  parseSplit,
  percent,
  variantOf,
} from '../src/commands/flags.ts';
import { formatErrorGroup, logStream } from '../src/commands/observe.ts';
import { fakePlat, type Sent } from './helpers.ts';

const plain = stripVTControlCharacters;
const at = '2026-11-16T10:00:00.000Z';
const base = { _p: 1 as const, app: 'shop', stage: 'prod', rev: 'd1' };

const summary: AnalyticsResponse = {
  stage: 'prod',
  from: at,
  to: at,
  res: '1h',
  totals: { visitors: 120, views: 300, sessions: 150, bounces: 60, visMs: 9_000_000, errors: 4 },
  previous: { visitors: 100, views: 300, sessions: 100, bounces: 50, visMs: 6_000_000, errors: 0 },
  series: [
    { t: at, visitors: 20, views: 50, sessions: 25 },
    { t: at, visitors: 100, views: 250, sessions: 125 },
  ],
  live: 1,
  source: 'rollups',
};

const pricing: FlagSummary = {
  name: 'pricing',
  variants: ['control', 'cheap'],
  declared: true,
  state: {
    variants: ['control', 'cheap'],
    enabled: true,
    rollout: 50,
    salt: 's',
    users: { 'ada@x.com': 'cheap' },
  },
  exposures: { control: 10, cheap: 12 },
};
const legacy: FlagSummary = {
  name: 'old-nav',
  declared: false,
  state: { enabled: false, rollout: 0, salt: 's' },
  exposures: {},
};

describe('parsing', () => {
  it('reads steps as page:/route or event:name', () => {
    expect(Effect.runSync(parseStep('page:/board/:id'))).toEqual({ kind: 'page', route: '/board/:id' });
    expect(Effect.runSync(parseStep('event:list.shared'))).toEqual({ kind: 'event', name: 'list.shared' });
    expect(() => Effect.runSync(parseStep('view:/'))).toThrow(
      'a step is page:/route or event:name, not "view:/"',
    );
    expect(() => Effect.runSync(parseStep('page:board', '--goal'))).toThrow(/^--goal is page:/);
  });

  it('reads filters as a dimension and its value', () => {
    expect(Effect.runSync(parseAnalyticsFilter('country=DE'))).toEqual({ dim: 'country', value: 'DE' });
    expect(Effect.runSync(parseAnalyticsFilter('page=/a=b'))).toEqual({ dim: 'page', value: '/a=b' });
    expect(() => Effect.runSync(parseAnalyticsFilter('city=Paris'))).toThrow(
      /--filter dimension is one of page, entry, channel/,
    );
    expect(() => Effect.runSync(parseAnalyticsFilter('country='))).toThrow(
      '--filter expects dimension=value, got "country="',
    );
  });

  it('reads percentages and splits', () => {
    expect(Effect.runSync(percent('12.5', '--rollout'))).toBe(12.5);
    expect(() => Effect.runSync(percent('101', '--rollout'))).toThrow(
      '--rollout takes a percentage from 0 to 100',
    );
    expect(() => Effect.runSync(percent('', '--rollout'))).toThrow(
      '--rollout takes a percentage from 0 to 100',
    );
    expect(Effect.runSync(parseSplit('control=50, cheap=50'))).toEqual({ control: 50, cheap: 50 });
    expect(() => Effect.runSync(parseSplit('control=50'))).toThrow('--split names at least two variants');
    expect(() => Effect.runSync(parseSplit('a=50,b'))).toThrow(/variant=weight/);
  });

  it('merges user overrides: an empty variant unpins, on and off name an on/off flag’s variants', () => {
    expect(
      Effect.runSync(mergeUsers(pricing, pricing.state.users, ['Bob@X.com=control', 'ada@x.com='])),
    ).toEqual({
      'bob@x.com': 'control',
    });
    expect(Effect.runSync(mergeUsers(legacy, undefined, ['0a1b2c3d=on', 'e@x.com=off']))).toEqual({
      '0a1b2c3d': 'true',
      'e@x.com': 'false',
    });
    expect(() => Effect.runSync(mergeUsers(legacy, undefined, ['=on']))).toThrow(/--user expects/);
    expect(variantOf(pricing, 'on')).toBe('on');
    expect(variantOf(legacy, 'on')).toBe('true');
  });

  it('builds a flag change, refusing contradictions and no change at all', () => {
    expect(Effect.runSync(flagChange({ stage: 'prod', on: true, rollout: '25' }, undefined))).toEqual({
      enabled: true,
      rollout: 25,
    });
    expect(Effect.runSync(flagChange({ stage: 'prod', serve: 'on' }, legacy))).toEqual({ serve: 'true' });
    expect(() => Effect.runSync(flagChange({ stage: 'prod', on: true, off: true }, undefined))).toThrow(
      /contradict/,
    );
    expect(() => Effect.runSync(flagChange({ stage: 'prod' }, undefined))).toThrow(/^nothing to change/);
  });

  it('takes browser as a log stream', () => {
    expect(Effect.runSync(logStream('browser'))).toBe('browser');
    expect(() => Effect.runSync(logStream('edge'))).toThrow(
      '--stream takes web, worker or browser, got "edge"',
    );
  });
});

describe('analytics output', () => {
  it('shows each figure against the previous period, and the live count', () => {
    const out = plain(formatAnalytics(summary)).split('\n');
    expect(out[1]).toMatch(/^visitors\s+120\s+100\s+\+20\.0%\s+▁█/);
    expect(out[2]).toMatch(/^page views\s+300\s+300\s+0%/);
    expect(out[4]).toMatch(/^bounce rate\s+40\.0%\s+50\.0%\s+-20\.0%/);
    expect(out[5]).toMatch(/^time per session\s+1m 00s\s+1m 00s\s+0%/);
    expect(out[6]).toMatch(/^errors\s+4\s+0\s+-/);
    expect(out.at(-1)).toBe('● 1 visitor in the last 5 minutes');
    expect(change(null, 3)).toBe('-');
  });

  it('breaks down by a dimension with only the columns its rows carry', () => {
    const out = plain(
      formatBreakdown({
        by: 'channel',
        rows: [
          { value: 'search', visitors: 10, sessions: 20, bounces: 5 },
          { value: '', visitors: 1, sessions: 0 },
        ],
        source: 'insights',
        sampled: 0.5,
      }),
    ).split('\n');
    expect(out[0]?.trimEnd()).toBe('channel  visitors  sessions  bounce');
    expect(out[1]?.trimEnd()).toBe('search   10        20        25.0%');
    expect(out[2]?.trimEnd()).toBe('(none)   1         0         -');
  });

  it('averages long series into a terminal’s width', () => {
    expect(compact([1, 3, null, null, 5], 2)).toEqual([2, 5]);
    expect(compact([1, 2], 4)).toEqual([1, 2]);
  });

  it('rates vitals at p75, in their units, with pages and devices', () => {
    const empty = { lcp: null, inp: null, cls: null, fcp: null, ttfb: null };
    const r: VitalsResponse = {
      stage: 'prod',
      from: at,
      to: at,
      res: '1h',
      vitals: [
        { vital: 'lcp', count: 40, p75: 4_600, good: 0.5, needsImprovement: 0.2, poor: 0.3 },
        { vital: 'cls', count: 40, p75: 0.05, good: 0.9, needsImprovement: 0.1, poor: 0 },
      ],
      series: [{ t: at, ...empty, lcp: 4_600 }],
      pages: [{ route: '/board', views: 30, ...empty, lcp: 2_000, inp: 300 }],
      devices: [],
      source: 'rollups',
    };
    const out = plain(formatVitals(r)).split('\n');
    expect(out[1]).toMatch(/^LCP\s+4\.6s\s+poor\s+50%\s+20%\s+30%\s+40/);
    expect(out[2]).toMatch(/^CLS\s+0\.05\s+good\s+90%/);
    expect(out).toContain('pages');
    expect(out.find((l) => l.startsWith('/board'))).toMatch(/^\/board\s+30\s+2\.0s\s+300ms\s+-/);
    expect(out).not.toContain('devices');
    expect(out.at(-1)).toMatch(/^good \/ poor: LCP ≤ 2\.5s \/ > 4\.0s, INP ≤ 200ms/);
    expect(formatVital('inp', 600)).toContain('600ms');
  });

  it('shows a funnel’s conversion from the first step and the previous one', () => {
    const out = plain(
      formatFunnel({
        unit: 'user',
        steps: [
          { step: { kind: 'page', route: '/' }, count: 200, conversion: 1, medianMs: null },
          { step: { kind: 'event', name: 'signup' }, count: 50, conversion: 0.25, medianMs: 90_000 },
          { step: { kind: 'event', name: 'paid' }, count: 10, conversion: 0.05, medianMs: 3_000 },
        ],
      }),
    ).split('\n');
    expect(out[0]?.trimEnd()).toBe('step          users  conversion  from previous  median time');
    expect(out[2]?.trimEnd()).toBe('event:signup  50     25.0%       25.0%          1m 30s');
    expect(out[3]?.trimEnd()).toBe('event:paid    10     5.0%        20.0%          3.0s');
  });

  it('lays out retention as a cohort per row', () => {
    const out = plain(
      formatRetention({
        period: 'week',
        cohorts: [
          { start: '2026-11-02', size: 10, returned: [10, 5, 2] },
          { start: '2026-11-09', size: 4, returned: [4, 1] },
        ],
      }),
    ).split('\n');
    expect(out[0]?.trimEnd()).toBe('cohort      users  week 0  week 1  week 2');
    expect(out[1]?.trimEnd()).toBe('2026-11-02  10     100%    50%     20%');
    expect(out[2]?.trimEnd()).toBe('2026-11-09  4      100%    25%');
    expect(plain(formatRetention({ period: 'day', cohorts: [] }))).toBe('(no signed-in users in this range)');
  });

  it('prints a session’s facts and its timeline, server requests with their trace', () => {
    const r: SessionResponse = {
      session: {
        sid: '0123456789abcdef',
        start: at,
        end: at,
        durationMs: 65_000,
        pages: 2,
        entry: '/',
        ch: 'search',
        ref: 'google.com',
        dev: 'mobile',
        br: 'Safari',
        os: 'iOS',
        errors: 1,
        events: 1,
        replay: false,
      },
      items: [
        {
          ts: at,
          stream: 'browser',
          event: {
            ...base,
            ts: 0,
            t: 'view',
            path: '/',
            route: '/',
            ch: 'search',
            ref: 'google.com',
            vis: 'v',
            n: 1,
            entry: '/',
            sb: 1,
            ttfb: 300,
          },
        },
        {
          ts: '2026-11-16T10:00:01.200Z',
          stream: 'web',
          event: {
            ...base,
            ts: 0,
            t: 'req',
            trace: 'abc123',
            method: 'GET',
            route: '/api/items',
            status: 503,
            dur: 40,
          },
        },
        {
          ts: '2026-11-16T10:00:02.000Z',
          stream: 'browser',
          event: {
            ...base,
            ts: 0,
            t: 'call',
            method: 'POST',
            route: '/api/save',
            status: 0,
            ms: 3_000,
            reason: 'network',
          },
        },
        {
          ts: '2026-11-16T10:00:05.000Z',
          stream: 'browser',
          event: {
            ...base,
            ts: 0,
            t: 'leave',
            path: '/',
            route: '/',
            ms: 5_000,
            scroll: 60,
            lcp: 4_800,
            lcpEl: 'img.hero',
            rage: 2,
          },
        },
        {
          ts: '2026-11-16T10:00:06.000Z',
          stream: 'browser',
          event: { ...base, ts: 0, t: 'track', name: 'signup', props: { plan: 'pro' }, src: 'browser' },
        },
        {
          ts: '2026-11-16T10:00:07.000Z',
          stream: 'browser',
          event: { ...base, ts: 0, t: 'exposure', flag: 'pricing', variant: 'cheap', src: 'browser' },
        },
      ],
    };
    const out = plain(formatSession(r)).split('\n');
    expect(out.slice(0, 4)).toEqual([
      'session 0123456789abcdef',
      '  started  2026-11-16 10:00:00Z',
      '  took     1m 05s',
      '  pages    2, entered on /',
    ]);
    expect(out).toContain('  channel  search (google.com)');
    expect(out).toContain('  device   mobile · Safari · iOS');
    expect(out).not.toContain('  user     ');
    const timeline = out.slice(out.indexOf('') + 1);
    expect(timeline).toEqual([
      '+    0ms browser view / from google.com TTFB 300ms',
      '+   1.2s web     GET /api/items 503 40ms trace abc123',
      '+   2.0s browser ✗ POST /api/save network 3.0s',
      '+   5.0s browser leave / 5.0s visible, scrolled 60% LCP 4.8s (img.hero) 2 rage clicks',
      '+   6.0s browser event signup {"plan":"pro"}',
      '+   7.0s browser flag pricing = cheap',
    ]);
  });

  it('shows a browser error’s page, browser and session', () => {
    const group: ErrorGroup = {
      fingerprint: 'f1',
      stage: 'prod',
      name: 'TypeError',
      message: 'x is undefined',
      source: 'browser',
      count: 3,
      firstSeen: at,
      lastSeen: at,
      status: 'open',
      sample: { path: '/board/7', br: 'Chrome', os: 'macOS', dev: 'desktop', sid: '0123456789abcdef' },
    };
    const out = plain(formatErrorGroup(group)).split('\n');
    expect(out).toContain('  source   browser');
    expect(out).toContain('  page     /board/7');
    expect(out).toContain('  browser  Chrome on macOS, desktop');
    expect(out).toContain('  session  0123456789abcdef');
  });
});

describe('flags output', () => {
  it('lists flags with their rules, exposures and running experiment', () => {
    const running: FlagSummary = {
      ...pricing,
      name: 'layout',
      state: {
        ...pricing.state,
        rollout: 100,
        users: {},
        split: { control: 50, cheap: 50 },
        experiment: { id: 'x_1', goal: { kind: 'event', name: 'signup' }, startedAt: 0 },
      },
    };
    const out = plain(formatFlags([pricing, running, legacy], 'prod')).split('\n');
    expect(out[0]?.trimEnd()).toBe(
      'flag                  state  rollout  serves                 overrides  exposures, 24h         experiment',
    );
    expect(out[1]?.trimEnd()).toBe(
      'pricing               on     50%      cheap                  1          control 10 · cheap 12',
    );
    expect(out[2]?.trimEnd()).toMatch(
      /^layout\s+on\s+100%\s+control 50 · cheap 50\s+control 10 · cheap 12\s+x_1$/,
    );
    expect(out[3]?.trimEnd()).toBe('old-nav (undeclared)  off    0%       false');
    expect(plain(formatFlags([], 'pr-3'))).toMatch(/^\(no flags on pr-3/);
  });

  it('says what a flag does after a change', () => {
    expect(describeFlag(pricing, 'prod')).toBe(
      'pricing on prod is on: 50% get cheap, the rest control; 1 user pinned',
    );
    expect(describeFlag(legacy, 'pr-3')).toBe('old-nav on pr-3 is off: everyone gets false');
  });

  it('shows results per variant and whether the experiment is decided', () => {
    const r: ExperimentResults = {
      experiment: {
        id: 'x_1',
        flag: 'pricing',
        stage: 'prod',
        goal: { kind: 'event', name: 'signup' },
        variants: ['control', 'cheap'],
        split: { control: 50, cheap: 50 },
        rollout: 100,
        startedAt: at,
        startedBy: 'bob',
        status: 'running',
      },
      control: 'control',
      variants: [
        {
          variant: 'control',
          exposed: 1000,
          converted: 100,
          rate: 0.1,
          lift: null,
          interval: null,
          chanceToBeatControl: null,
        },
        {
          variant: 'cheap',
          exposed: 1000,
          converted: 130,
          rate: 0.13,
          lift: 0.3,
          interval: { low: 0.002, high: 0.058 },
          chanceToBeatControl: 0.98,
        },
      ],
      decided: true,
      sampled: 0.5,
    };
    const out = plain(formatExperimentResults(r)).split('\n');
    expect(out[0]).toBe('x_1 on pricing');
    expect(out[1]).toBe('running since 2026-11-16 10:00:00Z · goal event:signup · 100% of units');
    expect(out[4]?.trimEnd()).toMatch(/^control \(control\)\s+1000\s+100\s+10\.0%\s+-\s+-\s+-$/);
    expect(out[5]?.trimEnd()).toMatch(
      /^cheap\s+1000\s+130\s+13\.0%\s+\+30\.0%\s+\+0\.2 to \+5\.8 pts\s+98\.0%$/,
    );
    expect(out).toContain('decided: cheap beats control');
    expect(out.at(-1)).toBe('sampled: 50% of sessions');
    const open = plain(formatExperimentResults({ ...r, decided: false, sampled: undefined }));
    expect(open).toMatch(/not decided: no variant is above 95% or below 5%/);
  });
});

const experiment: Experiment = {
  id: 'x_1',
  flag: 'pricing',
  stage: 'prod',
  goal: { kind: 'page', route: '/paid' },
  variants: ['control', 'cheap'],
  split: { control: 50, cheap: 50 },
  rollout: 100,
  startedAt: at,
  startedBy: 'bob',
  status: 'running',
};
const sessionSummary = {
  sid: '0123456789abcdef',
  start: at,
  end: at,
  durationMs: 0,
  pages: 1,
  entry: '/',
  errors: 0,
  events: 0,
  replay: true,
};
const window = { stage: 'prod', from: at, to: at, res: '1h' };

/** A DELETE's answer: the flag endpoint declares an empty 200 (`Schema.Void`), the others a 204. */
const deleted = ({ url }: Sent) =>
  new Response(null, { status: url.pathname.includes('/flags/') ? 200 : 204 });

/** Each endpoint's answer when a test sets none: empty, but as the contract has it. */
function emptyAnswer({ method, url }: Sent): unknown {
  const route = `${method} ${url.pathname.replace(/^\/v1\/apps\/[^/]+/, '')}`;
  if (route === 'GET /analytics') return summary;
  if (route === 'GET /analytics/breakdown')
    return { by: url.searchParams.get('by'), rows: [], source: 'rollups' };
  if (route === 'GET /vitals')
    return { ...window, vitals: [], series: [], pages: [], devices: [], source: 'rollups' };
  if (route === 'GET /vitals/elements') return { vital: url.searchParams.get('vital'), rows: [] };
  if (route === 'GET /events') return { ...window, events: [], series: [] };
  if (/^GET \/events\/[^/]+\/props$/.test(route)) return { name: 'list.shared', prop: 'size', rows: [] };
  if (route === 'POST /funnel') return { unit: 'session', steps: [] };
  if (route === 'GET /retention') return { period: 'day', cohorts: [] };
  if (route === 'GET /sessions') return { sessions: [] };
  if (/^GET \/sessions\/[^/]+\/replay$/.test(route)) return { sid: sessionSummary.sid, chunks: [] };
  if (/^GET \/sessions\/[^/]+$/.test(route)) return { session: sessionSummary, items: [] };
  if (route === 'GET /flags') return { stage: url.searchParams.get('stage'), flags: [pricing, legacy] };
  if (route.startsWith('PATCH /flags/')) return pricing;
  if (route === 'GET /experiments') return { experiments: [] };
  if (/^GET \/experiments\/[^/]+$/.test(route))
    return { experiment, control: 'control', variants: [], decided: false };
  if (/^POST \/(flags\/[^/]+\/experiment|experiments\/[^/]+\/stop)$/.test(route)) return experiment;
  if (route === 'GET /errors') return [];
  return {};
}

describe('requests', () => {
  it('calls the analytics and flags endpoints', async () => {
    const plat = fakePlat((request) =>
      request.method === 'DELETE' ? deleted(request) : Response.json(emptyAnswer(request)),
    );
    const calls: string[] = [];
    const run = async (...args: string[]) => {
      await plat.run(...args, '--app', 'shop', '--api-url', 'https://api.test');
      expect(plat.exitCode, args.join(' ')).toBeUndefined();
      calls.push(
        ...plat.sent.map((c) =>
          `${c.method} ${decodeURIComponent(c.url.href)}${c.body === null ? '' : ` ${JSON.stringify(c.body)}`}`
            .replace(/from=\d+&to=\d+/, 'from=…&to=…')
            .replace(/"from":"\d+","to":"\d+"/, '"from":"…","to":"…"'),
        ),
      );
    };
    await run('analytics', '--filter', 'country=DE', '--by', 'referrer', '--limit', '5');
    await run('vitals', '--page', '/a');
    await run('vitals', '--elements', 'inp');
    await run('events');
    await run('events', 'list.shared', '--by', 'size');
    await run('funnel', 'page:/', 'event:a', '--within', '1d');
    await run('retention', '--period', 'day', '--start', 'event:a');
    await run('sessions', '--errors', '--limit', '10');
    await run('sessions', 'abc');
    await run('sessions', 'abc', '--replay');
    await run('flags');
    await run('flags', 'set', 'pricing', '--on', '--rollout', '10', '--stage', 'pr-3');
    await run('flags', 'rm', 'old-nav', '--yes');
    await run('experiments');
    await run('experiments', 'start', 'pricing', '--goal', 'page:/paid');
    await run('experiments', 'stop', 'x_1', '--ship', 'cheap');
    await run('experiments', 'x_1');
    expect(calls).toEqual([
      'GET https://api.test/v1/apps/shop/analytics?stage=prod&from=…&to=…&f=[{"dim":"country","value":"DE"}]',
      'GET https://api.test/v1/apps/shop/analytics/breakdown?stage=prod&from=…&to=…&by=referrer&f=[{"dim":"country","value":"DE"}]&limit=5',
      'GET https://api.test/v1/apps/shop/vitals?stage=prod&from=…&to=…&f=[{"dim":"page","value":"/a"}]',
      'GET https://api.test/v1/apps/shop/vitals/elements?stage=prod&from=…&to=…&vital=inp&limit=20',
      'GET https://api.test/v1/apps/shop/events?stage=prod&from=…&to=…',
      'GET https://api.test/v1/apps/shop/events/list.shared/props?stage=prod&from=…&to=…&prop=size&limit=20',
      'POST https://api.test/v1/apps/shop/funnel {"stage":"prod","from":"…","to":"…","steps":[{"kind":"page","route":"/"},{"kind":"event","name":"a"}],"within":"1d"}',
      'GET https://api.test/v1/apps/shop/retention?stage=prod&period=day&start={"kind":"event","name":"a"}',
      'GET https://api.test/v1/apps/shop/sessions?stage=prod&from=…&to=…&f={"errors":true}&limit=10',
      'GET https://api.test/v1/apps/shop/sessions/abc?stage=prod&from=…&to=…',
      'GET https://api.test/v1/apps/shop/sessions/abc/replay?stage=prod&from=…&to=…',
      'GET https://api.test/v1/apps/shop/flags?stage=prod',
      'PATCH https://api.test/v1/apps/shop/flags/pricing?stage=pr-3 {"enabled":true,"rollout":10}',
      'DELETE https://api.test/v1/apps/shop/flags/old-nav?stage=prod',
      'GET https://api.test/v1/apps/shop/experiments?stage=prod',
      'POST https://api.test/v1/apps/shop/flags/pricing/experiment?stage=prod {"goal":{"kind":"page","route":"/paid"}}',
      'POST https://api.test/v1/apps/shop/experiments/x_1/stop?stage=prod {"ship":"cheap"}',
      'GET https://api.test/v1/apps/shop/experiments/x_1?stage=prod',
    ]);
  });
});

describe('commands', () => {
  const answers: Record<string, unknown> = {};
  const plat = fakePlat((request) => {
    const key = `${request.method} ${request.url.pathname}`;
    return request.method === 'DELETE'
      ? deleted(request)
      : Response.json(answers[key] ?? emptyAnswer(request));
  });
  beforeEach(() => {
    for (const key of Object.keys(answers)) delete answers[key];
  });
  const calls = () => plat.sent;
  const out = () => plat.io.out;
  const run = (...args: string[]) => plat.run(...args, '--app', 'shop', '--api-url', 'https://api.test');

  it('reads the totals and a breakdown together, filtered', async () => {
    answers['GET /v1/apps/shop/analytics'] = summary;
    answers['GET /v1/apps/shop/analytics/breakdown'] = { by: 'channel', rows: [], source: 'insights' };
    await run('analytics', '--by', 'channel', '--filter', 'country=DE', '--since', '30d', '--json');
    const [a, b] = calls();
    expect(a?.url.pathname).toBe('/v1/apps/shop/analytics');
    expect(JSON.parse(a?.url.searchParams.get('f') ?? '')).toEqual([{ dim: 'country', value: 'DE' }]);
    expect(Number(a?.url.searchParams.get('to')) - Number(a?.url.searchParams.get('from'))).toBe(
      30 * 86_400_000,
    );
    expect(b?.url.searchParams.get('by')).toBe('channel');
    expect(b?.url.searchParams.get('limit')).toBe('20');
    expect(JSON.parse(out())).toEqual({
      summary,
      breakdown: answers['GET /v1/apps/shop/analytics/breakdown'],
    });
  });

  it('refuses an unknown dimension before calling the API', async () => {
    await run('analytics', '--by', 'city');
    expect(calls()).toEqual([]);
    expect(plat.exitCode).toBe(2);
  });

  it('posts a funnel’s steps and window', async () => {
    answers['POST /v1/apps/shop/funnel'] = { unit: 'user', steps: [] };
    await run('funnel', 'page:/pricing', 'event:signup', '--within', '7d', '--stage', 'pr-3');
    const body = calls()[0]?.body as Record<string, unknown>;
    expect(body).toMatchObject({
      stage: 'pr-3',
      within: '7d',
      steps: [
        { kind: 'page', route: '/pricing' },
        { kind: 'event', name: 'signup' },
      ],
    });
    expect(typeof body.from).toBe('string');
  });

  it('lists sessions with filters, and shows one session’s replay chunks', async () => {
    answers['GET /v1/apps/shop/sessions'] = { sessions: [] };
    answers['GET /v1/apps/shop/sessions/0123456789abcdef/replay'] = { sid: '0123456789abcdef', chunks: [] };
    await run('sessions', '--errors', '--device', 'mobile', '--page', '/board');
    const list = calls()[0];
    await run('sessions', '0123456789abcdef', '--replay');
    expect(JSON.parse(list?.url.searchParams.get('f') ?? '')).toEqual({
      errors: true,
      page: '/board',
      device: 'mobile',
    });
    expect(calls()[0]?.url.pathname).toBe('/v1/apps/shop/sessions/0123456789abcdef/replay');
    expect(plain(out())).toContain('(session 0123456789abcdef has no replay in this range)');
  });

  it('lists flags by default, and sets one keeping the other overrides', async () => {
    answers['GET /v1/apps/shop/flags'] = { stage: 'prod', flags: [pricing] };
    answers['PATCH /v1/apps/shop/flags/pricing'] = pricing;
    await run('flags', '--stage', 'prod');
    const listed = calls().map((c) => `${c.method} ${c.url.pathname}`);
    await run(
      'flags',
      'set',
      'pricing',
      '--serve',
      'cheap',
      '--user',
      'bob@x.com=control',
      '--rollout',
      '30',
    );
    expect([...listed, ...calls().map((c) => `${c.method} ${c.url.pathname}`)]).toEqual([
      'GET /v1/apps/shop/flags',
      'GET /v1/apps/shop/flags',
      'PATCH /v1/apps/shop/flags/pricing',
    ]);
    expect(calls()[1]?.body).toEqual({
      rollout: 30,
      serve: 'cheap',
      users: { 'ada@x.com': 'cheap', 'bob@x.com': 'control' },
    });
    expect(plain(out())).toContain('✓ pricing on prod is on: 50% get cheap');
  });

  it('turns a flag on without reading it first, and deletes one after --yes', async () => {
    answers['PATCH /v1/apps/shop/flags/old-nav'] = { ...legacy, state: { ...legacy.state, enabled: true } };
    await run('flags', 'set', 'old-nav', '--on');
    const set = calls().map((c) => [`${c.method} ${c.url.pathname}`, c.body]);
    await run('flags', 'rm', 'old-nav', '--yes', '--json');
    expect([...set, ...calls().map((c) => [`${c.method} ${c.url.pathname}`, c.body])]).toEqual([
      ['PATCH /v1/apps/shop/flags/old-nav', { enabled: true }],
      ['DELETE /v1/apps/shop/flags/old-nav', null],
    ]);
    expect(JSON.parse(out())).toEqual({
      flag: 'old-nav',
      stage: 'prod',
      deleted: true,
    });
  });

  it('shows an experiment’s results from `plat experiments <id>`', async () => {
    await run('experiments', 'x_1', '--stage', 'pr-3', '--json');
    const results = calls().map((c) => `${c.url.pathname}${c.url.search}`);
    await run('experiments');
    expect([...results, ...calls().map((c) => `${c.url.pathname}${c.url.search}`)]).toEqual([
      '/v1/apps/shop/experiments/x_1?stage=pr-3',
      '/v1/apps/shop/experiments?stage=prod',
    ]);
  });

  it('starts and stops experiments', async () => {
    answers['POST /v1/apps/shop/flags/pricing/experiment'] = {
      ...experiment,
      id: 'x_2',
      goal: { kind: 'event', name: 'signup' },
      split: { control: 70, cheap: 30 },
    };
    answers['POST /v1/apps/shop/experiments/x_2/stop'] = { ...experiment, id: 'x_2', status: 'stopped' };
    await run('experiments', 'start', 'pricing', '--goal', 'event:signup', '--split', 'control=70,cheap=30');
    const started = calls()[0]?.body;
    const startOut = out();
    await run('experiments', 'stop', 'x_2');
    expect(started).toEqual({
      goal: { kind: 'event', name: 'signup' },
      split: { control: 70, cheap: 30 },
    });
    expect(calls()[0]?.body).toEqual({});
    expect(plain(startOut)).toContain('✓ started x_2 on pricing: control 70 · cheap 30, goal event:signup');
    expect(plain(out())).toContain('✓ stopped x_2: pricing is off');
  });

  it('filters error groups by source', async () => {
    const group = (fingerprint: string, source: string) => ({
      fingerprint,
      stage: 'prod',
      name: 'E',
      message: 'm',
      source,
      count: 1,
      firstSeen: at,
      lastSeen: at,
      status: 'open',
      sample: {},
    });
    answers['GET /v1/apps/shop/errors'] = [group('b1', 'browser'), group('s1', 'http'), group('s2', 'job')];
    await run('errors', '--source', 'server', '--json');
    expect((JSON.parse(out()) as Array<{ fingerprint: string }>).map((g) => g.fingerprint)).toEqual([
      's1',
      's2',
    ]);
  });
});
