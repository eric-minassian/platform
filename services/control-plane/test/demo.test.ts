import {
  AlertHistoryResponse,
  AlertRule,
  AnalyticsResponse,
  BreakdownResponse,
  EventPropNamesResponse,
  EventPropsResponse,
  EventsResponse,
  ExperimentResults,
  ExperimentsResponse,
  FlagsResponse,
  FlagSummary,
  FunnelResponse,
  JobsResponse,
  OrgRecord,
  ReplayResponse,
  RetentionResponse,
  SessionResponse,
  SessionsResponse,
  TracesResponse,
  VitalElementsResponse,
  VitalsResponse,
} from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { demoFetch, resetDemo } from '../src/demo/fetch.ts';

const call = async (path: string, init?: RequestInit) => {
  const res = await demoFetch(new Request(`http://console.test${path}`, init));
  return {
    status: res.status,
    body: res.headers.get('content-type')?.includes('json') ? await res.json() : await res.arrayBuffer(),
  };
};
const decode = <S extends Schema.Top>(schema: S, body: unknown) =>
  Schema.decodeUnknownSync(schema as never)(body) as S['Type'];
const f = (v: unknown) => encodeURIComponent(JSON.stringify(v));
const json = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

beforeEach(resetDemo);
afterEach(() => vi.useRealTimers());

/** Moves the demo's clock (`Date`, which its telemetry and Effect's clock read) on by `ms`. */
const later = (ms: number) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + ms);
};

describe('the demo API', () => {
  it('refuses what would deploy, destroy or sign in, saying so', async () => {
    const refused = [
      ['POST', '/v1/auth/cli', 'sign in the CLI'],
      ['POST', '/v1/apps', 'create apps'],
      ['DELETE', '/v1/apps/atlas', 'remove apps'],
      ['DELETE', '/v1/apps/atlas/stages/pr-41', 'destroy stages'],
      ['POST', '/v1/apps/atlas/stages/prod/rollback', 'roll back stages'],
      ['POST', '/v1/apps/atlas/deployments', 'deploy'],
      ['POST', '/v1/deployments/d_1/start', 'deploy'],
    ] as const;
    for (const [method, path, what] of refused) {
      const res = await call(path, json(method, {}));
      expect([path, res.status, res.body]).toEqual([
        path,
        409,
        { error: { code: 'demo', message: `The demo API doesn't ${what}.` } },
      ]);
    }
    // The rest of the app's writes are the real API's, in memory.
    const moved = await call('/v1/apps/atlas', json('PATCH', { description: 'Feeds, indexed' }));
    expect(moved.status).toBe(200);
    expect((await call('/v1/apps/atlas')).body).toMatchObject({ app: { description: 'Feeds, indexed' } });
  });

  it('puts every write back when reset', async () => {
    expect((await call('/v1/orgs', json('POST', { name: 'acme' }))).status).toBe(201);
    decode(OrgRecord, (await call('/v1/orgs/acme')).body);
    resetDemo();
    expect((await call('/v1/orgs/acme')).status).toBe(404);
  });

  it('checks its rules each minute as the evaluator does, keeping the states it started with', async () => {
    const rules = async () =>
      decode(Schema.Array(AlertRule), (await call('/v1/apps/atlas/alerts')).body).map((r) => [r.id, r.state]);
    const before = await rules();
    // Throttling keeps the refresh jobs' rule firing.
    expect(before).toContainEqual(['a_jobs', 'alarm']);
    const history = decode(AlertHistoryResponse, (await call('/v1/apps/atlas/alerts/history?range=7d')).body);
    // The incident broke the 5xx rule's quiet, and it recovered.
    expect(history.events.filter((e) => e.rule === 'a_5xx').map((e) => e.to)).toEqual(['ok', 'alarm']);
    later(61_000);
    expect(await rules()).toEqual(before);
    const evaluated = decode(Schema.Array(AlertRule), (await call('/v1/apps/atlas/alerts')).body);
    expect(evaluated.every((r) => Date.parse(r.evaluatedAt!) > Date.now() - 2 * 60_000)).toBe(true);
  });

  it('counts a cron run by hand once it finishes, a few seconds after it started', async () => {
    const lastRun = async () =>
      decode(JobsResponse, (await call('/v1/apps/atlas/jobs?range=24h')).body).jobs.find(
        (j) => j.kind === 'cron' && j.name === 'digest',
      )?.lastRun;
    const before = await lastRun();
    expect((await call('/v1/apps/atlas/crons/digest/run', json('POST'))).status).toBe(202);
    expect(await lastRun()).toBe(before);
    later(6_000);
    expect(Date.parse((await lastRun())!)).toBeGreaterThan(Date.now() - 10_000);
  });
});

describe('the demo’s analytics', () => {
  it('answers every Analytics endpoint in the contract’s shapes', async () => {
    const summary = decode(AnalyticsResponse, (await call('/v1/apps/atlas/analytics?range=24h')).body);
    expect(summary.totals.views).toBeGreaterThan(summary.totals.sessions);
    expect(summary.totals.bounces).toBeLessThan(summary.totals.sessions);
    expect(summary.source).toBe('rollups');
    const filtered = decode(
      AnalyticsResponse,
      (await call(`/v1/apps/atlas/analytics?range=24h&f=${f([{ dim: 'channel', value: 'search' }])}`)).body,
    );
    expect(filtered.source).toBe('insights');
    expect(filtered.totals.views).toBeLessThan(summary.totals.views);
    for (const by of ['page', 'entry', 'channel', 'referrer', 'country', 'device', 'browser', 'os'])
      expect(
        decode(BreakdownResponse, (await call(`/v1/apps/atlas/analytics/breakdown?range=7d&by=${by}`)).body)
          .rows.length,
      ).toBeGreaterThan(0);
    const vitals = decode(VitalsResponse, (await call('/v1/apps/atlas/vitals?range=24h')).body);
    expect(vitals.vitals.map((v) => v.vital)).toEqual(['lcp', 'inp', 'cls', 'fcp', 'ttfb']);
    expect(vitals.devices.map((d) => d.device)).toEqual(['desktop', 'mobile', 'tablet']);
    decode(VitalElementsResponse, (await call('/v1/apps/atlas/vitals/elements?range=24h&vital=inp')).body);
    const events = decode(EventsResponse, (await call('/v1/apps/atlas/events?range=7d')).body);
    expect(events.events.map((e) => e.name)).toContain('$rage_click');
    expect(
      decode(EventPropsResponse, (await call('/v1/apps/atlas/events/search.run/props?prop=results')).body)
        .rows,
    ).toHaveLength(4);
    const funnel = decode(
      FunnelResponse,
      (
        await call('/v1/apps/atlas/funnel', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            steps: [
              { kind: 'page', route: '/' },
              { kind: 'event', name: 'item.saved' },
            ],
            within: '7d',
          }),
        })
      ).body,
    );
    expect(funnel.unit).toBe('user');
    expect(funnel.steps[1]!.count).toBeLessThan(funnel.steps[0]!.count);
    // Asked for no steps, the first funnel: the home page, then the first declared event.
    const first = decode(
      FunnelResponse,
      (
        await call('/v1/apps/atlas/funnel', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ within: 'session' }),
        })
      ).body,
    );
    expect(first.steps.map((s) => s.step)).toEqual([
      { kind: 'page', route: '/' },
      { kind: 'event', name: 'search.run' },
    ]);
    const names = decode(
      EventPropNamesResponse,
      (await call('/v1/apps/atlas/events/search.run/prop-names?range=24h')).body,
    );
    expect(names.props.map((p) => p.prop)).toEqual(['results', 'layout']);
    expect(names.props.every((p) => p.count === names.seen)).toBe(true);
    expect(
      decode(RetentionResponse, (await call('/v1/apps/atlas/retention')).body).cohorts.length,
    ).toBeGreaterThan(7);
  });

  it('lists sessions whose timelines and replays it can rebuild from their ids', async () => {
    const list = decode(
      SessionsResponse,
      (await call(`/v1/apps/atlas/sessions?range=24h&limit=5&f=${f({ replay: true })}`)).body,
    );
    expect(list.sessions).toHaveLength(5);
    const sid = list.sessions[0]!.sid;
    const one = decode(SessionResponse, (await call(`/v1/apps/atlas/sessions/${sid}`)).body);
    expect(one.session).toEqual(list.sessions[0]);
    expect(new Set(one.items.map((i) => i.stream))).toEqual(new Set(['browser', 'web']));
    // The page's calls are in its view's trace, below the view.
    const viewLine = one.items.find((i) => i.event.t === 'view')!.event;
    const trace = decode(TracesResponse, (await call('/v1/apps/atlas/traces?range=6h&limit=1000')).body);
    expect(trace.traces.some((t) => t.kind === 'view')).toBe(true);
    const waterfall = (await call(`/v1/apps/atlas/traces/${viewLine.trace}`)).body as {
      events: Array<{ t: string; parent?: string }>;
    };
    expect(waterfall.events[0]?.t).toBe('view');
    expect(waterfall.events.slice(1).every((e) => e.t === 'req' && e.parent === viewLine.span)).toBe(true);

    const replay = decode(ReplayResponse, (await call(`/v1/apps/atlas/sessions/${sid}/replay`)).body);
    expect(replay.chunks[0]!.seq).toBe(1000);
    const chunk = await call(replay.chunks[0]!.url);
    const events = chunk.body as Array<{ type: number }>;
    expect(events.slice(0, 2).map((e) => e.type)).toEqual([4, 2]);
    // Like a real recording, it spans its session: the player's length is the session's duration.
    const parts = await Promise.all(replay.chunks.map((c) => call(c.url)));
    const times = parts.flatMap((p) => (p.body as Array<{ timestamp: number }>).map((e) => e.timestamp));
    expect([Math.min(...times), Math.max(...times)]).toEqual([
      Date.parse(one.session.start),
      Date.parse(one.session.end),
    ]);
    expect((await call(`/v1/apps/notes/sessions/${sid}/replay`)).status).toBe(404);
  });

  it('keeps flags and experiments in memory, with the real API’s rules', async () => {
    const flags = decode(FlagsResponse, (await call('/v1/apps/atlas/flags')).body);
    expect(flags.flags.map((x) => [x.name, x.declared])).toEqual([
      ['digest-preview', false],
      ['new-ranking', true],
      ['search-layout', true],
      ['source-health', true],
    ]);
    const owned = await call('/v1/apps/atlas/flags/search-layout', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rollout: 10 }),
    });
    expect(owned.status).toBe(409);
    const changed = decode(
      FlagSummary,
      (
        await call('/v1/apps/notes/flags/cursor-trails', {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabled: true, rollout: 50 }),
        })
      ).body,
    );
    expect(changed.state.rollout).toBe(50);
    const experiments = decode(ExperimentsResponse, (await call('/v1/apps/atlas/experiments')).body);
    expect(experiments.experiments.map((x) => x.status)).toEqual(['running', 'stopped']);
    const results = decode(ExperimentResults, (await call('/v1/apps/atlas/experiments/x_layout')).body);
    expect(results.control).toBe('list');
    expect(results.variants[1]!.lift).toBeGreaterThan(0);
    // The running one's results come with the list; a stopped one's are read when it's opened.
    const { experiment: _, ...outcome } = results;
    expect(experiments.experiments.map((x) => x.results)).toEqual([outcome, undefined]);
  });
});
