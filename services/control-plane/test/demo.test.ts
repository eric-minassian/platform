import {
  type ActivityEvent,
  ActivityResponse,
  AlertHistoryResponse,
  AlertRule,
  AnalyticsResponse,
  AppSummary,
  Board,
  BreakdownResponse,
  breaches,
  CostResponse,
  DataCollections,
  DataQueryResponse,
  DataWriteResponse,
  DeploymentImpact,
  DeploymentRecord,
  DomainsResponse,
  EmailBodyResponse,
  EmailDomainResponse,
  EmailStatsResponse,
  EventPropNamesResponse,
  EventPropsResponse,
  EventSeriesResponse,
  EventsResponse,
  EventUsersResponse,
  ExperimentResults,
  ExperimentsResponse,
  FlagsResponse,
  FlagSummary,
  FunnelResponse,
  InsightsResponse,
  IssueDetail,
  IssuesResponse,
  JobsResponse,
  LogsResponse,
  LogStatsResponse,
  OrgRecord,
  ReplayResponse,
  RetentionResponse,
  RouteStats,
  SecretsResponse,
  SendJobResponse,
  SentEmailsResponse,
  SeriesResponse,
  SessionResponse,
  SessionsResponse,
  StorageResponse,
  StorageUploadResponse,
  StorageUsageResponse,
  StoredObject,
  TracesResponse,
  UrlResponse,
  UsesResponse,
  VitalElementsResponse,
  VitalsResponse,
  VitalVisitsResponse,
} from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { demoFetch, resetDemo } from '../src/demo/fetch.ts';

const call = async (path: string, init?: RequestInit) => {
  const res = await demoFetch(new Request(`http://console.test${path}`, init));
  return {
    status: res.status,
    headers: res.headers,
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
  it('refuses what would deploy or sign in, saying so', async () => {
    const refused = [
      ['POST', '/v1/auth/cli', 'sign in the CLI'],
      ['POST', '/v1/apps', 'create apps'],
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
    // An app with stages goes only when it's said to; one that never deployed goes.
    expect((await call('/v1/apps/atlas', json('DELETE'))).body).toMatchObject({
      error: { code: 'has_stages' },
    });
    expect((await call('/v1/apps/moodboard', json('DELETE'))).status).toBeLessThan(300);
    expect((await call('/v1/apps/moodboard')).status).toBe(404);
  });

  it('rolls prod back and forward again, and says so wherever the API does', async () => {
    const deployments = async () =>
      decode(Schema.Array(DeploymentRecord), (await call('/v1/apps/atlas/deployments?stage=prod')).body);
    const live = async () =>
      decode(AppSummary, (await call('/v1/apps/atlas')).body).stages.find((s) => s.stage === 'prod')!;
    const rollBackTo = (deploymentId: string) =>
      call('/v1/apps/atlas/stages/prod/rollback', json('POST', { deploymentId }));
    const revOf = async () =>
      decode(TracesResponse, (await call('/v1/apps/atlas/traces?range=15m&limit=1')).body).traces[0]!.rev;
    const [newest, before] = await deployments();
    // One the demo began with keeps when and by whom its stage went back to it.
    expect((await deployments()).at(-1)!.switchedTo).toMatchObject([{ by: 'jo-marsh' }]);
    expect((await rollBackTo(newest!.id)).status).toBe(409);
    later(60_000);
    const back = await rollBackTo(before!.id);
    expect([back.status, back.body]).toMatchObject([200, { currentDeployment: before!.id }]);
    expect(await live()).toMatchObject({
      currentDeployment: before!.id,
      previousDeployment: newest!.id,
      status: 'active',
    });
    const [left, served] = await deployments();
    expect(left).toMatchObject({ id: newest!.id, status: 'rolled_back' });
    expect(served!.switchedTo).toMatchObject([{ by: 'demo', from: newest!.id }]);
    const activity = decode(ActivityResponse, (await call('/v1/apps/atlas/activity?group=deploys')).body);
    expect(activity.events[0]).toMatchObject({ kind: 'rollback', actor: 'demo', deployment: before!.id });
    // Its own processes say how its collections are defined, so their documents can still be written.
    const { collections } = decode(DataCollections, (await call('/v1/apps/atlas/data/collections')).body);
    expect(collections.filter((c) => c.definition === undefined || c.outdated)).toEqual([]);
    // What it served stops being measured there.
    const impact = decode(DeploymentImpact, (await call(`/v1/deployments/${newest!.id}/impact`)).body);
    expect(impact.after).not.toBeNull();
    // The requests from now on are answered by the one it went back to.
    later(3 * 60_000);
    expect(await revOf()).toBe(before!.id);
    expect((await rollBackTo(newest!.id)).status).toBe(200);
    expect((await live()).currentDeployment).toBe(newest!.id);
    expect((await deployments()).slice(0, 2).map((d) => d.status)).toEqual(['succeeded', 'succeeded']);
    resetDemo();
    expect(await deployments()).toMatchObject([{ id: newest!.id }, { id: before!.id }, {}, {}, {}, {}, {}]);
    expect((await deployments())[1]!.switchedTo).toBeUndefined();
  });

  it('destroys a preview in a few seconds, and prod only when its app is named', async () => {
    const stage = async (name: string) =>
      decode(AppSummary, (await call('/v1/apps/atlas')).body).stages.find((s) => s.stage === name);
    expect((await call('/v1/apps/atlas/stages/prod', json('DELETE'))).status).toBe(400);
    expect((await call('/v1/apps/atlas/stages/pr-41', json('DELETE'))).body).toEqual({
      status: 'destroying',
    });
    expect((await stage('pr-41'))!.status).toBe('destroying');
    later(10_000);
    expect(await stage('pr-41')).toBeUndefined();
    expect((await stage('prod'))!.status).toBe('active');
  });

  it('deletes an app after its stages, which take a while to be destroyed', async () => {
    const summary = async () => decode(AppSummary, (await call('/v1/apps/atlas')).body);
    const agreed = await call('/v1/apps/atlas?confirm=atlas', json('DELETE'));
    expect([agreed.status, agreed.body]).toEqual([202, { status: 'deleting' }]);
    const under = await summary();
    expect(under.app.deleting).toMatchObject({ by: 'demo' });
    expect(new Set(under.stages.map((s) => s.status))).toEqual(new Set(['destroying']));
    later(10_000);
    expect((await call('/v1/apps/atlas')).status).toBe(404);
    resetDemo();
    expect((await summary()).app.deleting).toBeUndefined();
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

  it('breaks the sources’ list soon after its health is shown, whatever the hour it starts at', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = Date.now();
    for (const hours of [0, 3, 6, 9, 12, 15, 18, 21]) {
      vi.setSystemTime(now + hours * 3_600_000);
      vi.resetModules();
      const { browserErrorTimes, HEALTH_SHOWN } = await import('../src/demo/analytics.ts');
      const { findApp } = await import('../src/demo/data.ts');
      const [first] = browserErrorTimes(findApp('atlas')!);
      expect([hours, first! - HEALTH_SHOWN < 15 * 60_000]).toEqual([hours, true]);
    }
  });

  it('reads a rule’s day back as its checks did: it fires when its history says', async () => {
    const rule = decode(Schema.Array(AlertRule), (await call('/v1/apps/atlas/alerts')).body).find(
      (each) => each.id === 'a_jobs',
    );
    const { query, condition } = rule!;
    const path = `/v1/apps/atlas/series?stage=prod&range=24h&over=${condition.minutes}&q=${f(query)}`;
    const { timestamps, series } = decode(SeriesResponse, (await call(path)).body);
    const past = series[0]!.values.map((value) => value !== null && breaches(value, condition));
    const fired = timestamps.filter((_, i) => past[i] === true && past[i - 1] !== true);
    const history = decode(
      AlertHistoryResponse,
      (await call('/v1/apps/atlas/alerts/history?range=24h')).body,
    );
    const changed = history.events.filter((e) => e.rule === 'a_jobs' && e.to === 'alarm').map((e) => e.ts);
    // This morning's incident and what's failing now, each once or more.
    expect(changed.length).toBeGreaterThan(1);
    expect(fired.map((t) => Date.parse(t))).toEqual(
      changed.map((t) => Date.parse(t)).toSorted((a, b) => a - b),
    );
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

  it('counts an event the same however it is asked: over time, by a prop, in the list and by who', async () => {
    const events = decode(EventsResponse, (await call('/v1/apps/atlas/events?range=24h')).body);
    const listed = events.events.find((e) => e.name === 'search.run')!;
    const series = decode(
      EventSeriesResponse,
      (await call('/v1/apps/atlas/events/search.run/series?range=24h&by=results')).body,
    );
    expect(series.count).toBe(listed.count);
    expect(series.series.reduce((n, b) => n + b.count, 0)).toBe(series.count);
    expect(series.groups?.map((g) => g.value)).toEqual(['11-50', '1-10', '51+']);
    // The rest is the fourth value: what the three leave.
    const apart = series.groups!.reduce((n, g) => n + g.count, 0);
    expect(apart).toBeLessThan(series.count);
    expect(series.series.every((b) => b.groups!.reduce((n, c) => n + c, 0) <= b.count)).toBe(true);
    const where = encodeURIComponent(JSON.stringify({ prop: 'layout', value: 'cards' }));
    const narrowed = decode(
      EventSeriesResponse,
      (await call(`/v1/apps/atlas/events/search.run/series?range=24h&where=${where}`)).body,
    );
    expect(narrowed.count).toBeLessThan(series.count);
    const users = decode(EventUsersResponse, (await call('/v1/apps/atlas/event-users?range=24h')).body);
    expect(users.rows.find((u) => u.name === 'search.run')?.users).toBe(series.users);
    const names = decode(
      EventPropNamesResponse,
      (await call('/v1/apps/atlas/events/search.run/prop-names?range=24h')).body,
    );
    expect(names.latest).toHaveLength(30);
    expect(names.latest?.[0]?.props).toHaveProperty('results');
  });

  it('finds the slowest visits to a page among its sessions, with the values their lines say', async () => {
    const slowest = decode(
      VitalVisitsResponse,
      (await call('/v1/apps/atlas/vitals/visits?range=7d&vital=lcp&route=/sources')).body,
    );
    expect(slowest.rows).toHaveLength(5);
    expect(slowest.rows.map((v) => v.value)).toEqual(
      slowest.rows.map((v) => v.value).toSorted((a, b) => b - a),
    );
    const [worst] = slowest.rows;
    const session = decode(
      SessionResponse,
      (await call(`/v1/apps/atlas/sessions/${worst!.sid}?range=7d`)).body,
    );
    expect(session.session.path).toContain('/sources');
    expect(
      session.items.some((i) => i.ts === worst!.ts && i.event.t === 'leave' && i.event.lcp === worst!.value),
    ).toBe(true);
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

describe('the demo’s apps, for every state a page has', () => {
  const read = async <S extends Schema.Top>(schema: S, path: string) =>
    decode(schema, (await call(`/v1/apps/${path}`)).body);

  it('has something that needs attention on atlas, and little elsewhere', async () => {
    const { issues } = await read(IssuesResponse, 'atlas/issues');
    expect(new Set(issues.map((i) => i.kind))).toEqual(new Set(['alert', 'dead', 'error', 'secret']));
    expect(issues[0]?.status).toBe('firing');
    const suspected = new Set<string>();
    for (const i of issues) {
      const { issue, suspects } = await read(
        IssueDetail,
        `atlas/issues/${encodeURIComponent(i.id)}?stage=${i.stage}`,
      );
      expect(issue.id).toBe(i.id);
      if (suspects.length) suspected.add(i.kind);
    }
    expect(suspected).toContain('error');
    const apps = decode(Schema.Array(AppSummary), (await call('/v1/apps')).body);
    const open = issues.filter((i) => i.status !== 'muted');
    const firing = open.filter((i) => i.status === 'firing');
    const on = (stage: string) => ({
      open: open.filter((i) => i.stage === stage).length,
      firing: firing.filter((i) => i.stage === stage).length,
    });
    expect(apps.find((a) => a.app.name === 'atlas')?.issues).toEqual({
      open: open.length,
      firing: firing.length,
      secrets: open.filter((i) => i.kind === 'secret').length,
      stages: { prod: on('prod'), 'pr-41': on('pr-41') },
    });
    // The secret is the preview's: prod has everything it declares.
    expect((await read(SecretsResponse, 'atlas/secrets')).missing).toEqual([]);
    expect((await read(SecretsResponse, 'atlas/secrets?stage=pr-41')).missing).toEqual(['RANKING_KEY']);
  });

  it('says what each deployment changed and did', async () => {
    const deployments = decode(
      Schema.Array(DeploymentRecord),
      (await call('/v1/apps/atlas/deployments?stage=prod')).body,
    );
    const { id, changes, build } = deployments.find((d) => d.message === 'Bump SDK to 0.15.0')!;
    expect(build?.map((b) => b.name)).toEqual(['server', 'worker', 'static']);
    // The CLI that came with the SDK before it didn't time its builds.
    expect(deployments.find((d) => d.sdk === '0.14.1')?.build).toBeUndefined();
    expect(changes).toMatchObject([{ change: 'added', what: 'secret', name: 'RANKING_KEY' }]);
    expect(JSON.stringify(deployments)).not.toContain('manifest');
    const impact = decode(DeploymentImpact, (await call(`/v1/deployments/${id}/impact`)).body);
    expect([impact.before, impact.after]).not.toContain(null);
  });

  it('keeps documents that can be queried, changed and put back', async () => {
    const { collections } = await read(DataCollections, 'atlas/data/collections');
    expect(collections.map((c) => [c.name, c.definition?.schema !== undefined])).toEqual([
      ['items', true],
      ['sources', true],
      ['users', false],
    ]);
    expect(collections.find((c) => c.name === 'sources')?.incomplete).toEqual({
      documents: 1,
      name: 'src_19',
      fields: ['feedUrl'],
    });
    const query = async () =>
      decode(
        DataQueryResponse,
        (
          await call(
            '/v1/apps/atlas/data/query',
            json('POST', { collection: 'items', partition: { sourceId: 'src_hn' }, reverse: true, limit: 1 }),
          )
        ).body,
      ).documents[0]!;
    const before = await query();
    const write = (expected: unknown) =>
      call(
        '/v1/apps/atlas/data/write',
        json('POST', {
          collection: 'items',
          writes: [{ op: 'update', key: before.key, set: { score: 1 }, expect: { score: expected } }],
        }),
      );
    expect(await write(-1)).toMatchObject({
      status: 409,
      body: { error: { code: 'changed', current: [{ key: before.key }], gone: [] } },
    });
    const key = { pk: 'items#src_nowhere', sk: before.key.sk };
    expect(
      await call(
        '/v1/apps/atlas/data/write',
        json('POST', { collection: 'items', writes: [{ op: 'update', key, set: { score: 1 }, expect: {} }] }),
      ),
    ).toMatchObject({ status: 409, body: { error: { code: 'changed', current: [], gone: [key] } } });
    const { activity } = decode(DataWriteResponse, (await write(before.document.score)).body);
    expect((await query()).document.score).toBe(1);
    const reverted = await call(`/v1/apps/atlas/activity/${activity}/revert`, json('POST', {}));
    expect(decode(ActivityResponse, reverted.body).events[0]?.revertOf).toBe(activity);
    expect(await query()).toEqual(before);

    // Notes are sealed by their readers' browsers, and shortlinks' SDK doesn't say how it keys links.
    for (const [app, collection] of [
      ['notes', 'notes'],
      ['shortlinks', 'links'],
    ])
      expect(
        (
          await call(
            `/v1/apps/${app}/data/write`,
            json('POST', { collection, writes: [{ op: 'insert', document: { id: 'x' } }] }),
          )
        ).status,
      ).toBeGreaterThanOrEqual(400);
    expect(await read(DataCollections, 'moodboard/data/collections')).toEqual({
      database: false,
      collections: [],
    });
  });

  it('takes an upload where the console would send it, and serves it back', async () => {
    const usage = await read(StorageUsageResponse, 'atlas/storage/usage');
    expect(usage.stores.length).toBe(2);
    const store = usage.stores.find((s) => s.public)!.store;
    const file = { key: 'items/new.txt', size: 5, type: 'text/plain' };
    const ask = () => call('/v1/apps/atlas/storage/upload', json('POST', { store, files: [file] }));
    const [upload] = decode(StorageUploadResponse, (await ask()).body).uploads;
    const put = await call(upload!.url, { method: 'PUT', headers: upload!.headers, body: 'hello' });
    expect(put.status).toBe(200);
    const uploaded = await call('/v1/apps/atlas/storage/uploaded', json('POST', { store, keys: [file.key] }));
    expect(uploaded.status).toBe(204);
    expect((await ask()).status).toBe(409);
    const object = await read(
      StoredObject,
      `atlas/storage/object?store=${store}&key=${encodeURIComponent(file.key)}`,
    );
    expect([object.size, object.type]).toEqual([5, 'text/plain']);
    const body = (await call(object.url)).body as ArrayBuffer;
    expect(new TextDecoder().decode(body)).toBe('hello');
    const listed = async (query: string) => {
      const page = await read(
        StorageResponse,
        `atlas/storage?store=${store}&prefix=items/&folders=1&${query}`,
      );
      return 'objects' in page ? page : { objects: [] };
    };
    const newest = await listed('sort=newest');
    expect([newest.objects[0]?.key, newest.found?.exact]).toEqual([file.key, true]);
    const next = await listed(`sort=newest&cursor=${newest.cursor}`);
    expect(next.objects.length).toBeGreaterThan(0);
    expect(next.objects.some((o) => newest.objects.some(({ key }) => key === o.key))).toBe(false);
    expect((await listed('find=NEW.T')).objects.map((o) => o.key)).toEqual([file.key]);
    const image = (await listed('links=1')).objects.find((o) => o.url)!;
    expect((await call(image.url!)).status).toBe(200);
    const { url } = await read(
      UrlResponse,
      `atlas/storage/url?store=${store}&key=${encodeURIComponent(file.key)}&download=1`,
    );
    expect((await call(url)).headers.get('content-disposition')).toContain('filename="new.txt"');
    // One store is larger than a count goes.
    const stores = (await read(StorageUsageResponse, 'inbox/storage/usage')).stores;
    expect(stores.some((s) => !s.total.exact)).toBe(true);
  });

  it('runs what is sent by hand, and lists it with who sent it', async () => {
    const sent = await call(
      '/v1/apps/atlas/queues/refresh/messages',
      json('POST', { payload: { source: 'src_hn', reason: 'manual' } }),
    );
    const { trace } = decode(SendJobResponse, sent.body);
    const { events } = await read(ActivityResponse, 'atlas/activity?group=jobs&limit=1');
    expect(events[0]).toMatchObject({ kind: 'job.send', target: 'refresh', actor: 'demo', trace });
    later(60_000);
    const runs = await read(TracesResponse, `atlas/traces?range=1h&f=${f({ kind: 'job' })}`);
    expect(runs.traces.map((t) => t.trace)).toContain(trace);
  });

  it('has weeks of changes to page through, each kind of them', async () => {
    const seen: ActivityEvent[] = [];
    let cursor: string | undefined;
    do {
      const page = await read(
        ActivityResponse,
        `atlas/activity?limit=20${cursor ? `&cursor=${cursor}` : ''}`,
      );
      seen.push(...page.events);
      cursor = page.cursor;
    } while (cursor);
    expect(seen.length).toBeGreaterThan(20);
    expect(new Set(seen.map((e) => e.id)).size).toBe(seen.length);
    expect(seen.map((e) => e.ts)).toEqual(
      seen
        .map((e) => e.ts)
        .toSorted()
        .toReversed(),
    );
    expect(seen.map((e) => e.kind)).toEqual(
      expect.arrayContaining(['deploy', 'flag.update', 'data.update', 'secret.set']),
    );
    expect(seen.some((e) => e.revert === 'available')).toBe(true);
  });

  it('has mail that bounced, with the bodies its app keeps', async () => {
    const { messages, cursor } = await read(SentEmailsResponse, 'inbox/email/messages');
    expect(cursor).toBeDefined();
    const kept = messages.find((m) => m.body)!;
    const body = await read(EmailBodyResponse, `inbox/email/messages/${encodeURIComponent(kept.id)}/body`);
    expect(body.html ?? body.text).toBeTruthy();
    for (const status of ['bounced', 'complained'])
      expect(
        (await read(SentEmailsResponse, `inbox/email/messages?status=${status}`)).messages.length,
      ).toBeGreaterThan(0);
  });

  it('suppresses an address, pauses sending and checks the domain, and Activity has it', async () => {
    const { domain, records } = await read(EmailDomainResponse, 'inbox/email/domain');
    expect(records.every((r) => r.name.endsWith(domain))).toBe(true);
    expect(records.some((r) => !r.ok)).toBe(true);
    const address = 'lee@example.org';
    const suppressed = await call('/v1/apps/inbox/email/suppressed?stage=prod', json('POST', { address }));
    expect(suppressed.status).toBe(200);
    expect(JSON.stringify((await call('/v1/apps/inbox/email/suppressed')).body)).toContain(address);
    expect((await call('/v1/apps/inbox/email/pause?stage=prod', { method: 'POST' })).status).toBe(200);
    expect((await read(EmailStatsResponse, 'inbox/email?range=24h')).sending).toMatchObject({
      status: 'paused',
      pausedBy: 'manual',
    });
    const { events } = await read(ActivityResponse, 'inbox/activity?limit=2');
    expect(events.map((e) => e.kind)).toEqual(['email.pause', 'email.suppress']);
  });

  it('counts a short range’s calls over those minutes alone, as its requests are', async () => {
    const now = Date.now();
    const quarter = `from=${now - 20 * 60_000}&to=${now - 5 * 60_000}`;
    const routes = await read(Schema.Array(RouteStats), `notes/routes?${quarter}`);
    const { res, uses } = await read(UsesResponse, `notes/uses?${quarter}`);
    const calls = (from: string) => uses.find((use) => use.from === from)?.calls;
    expect(res).toBe('1m');
    const notes = routes.filter((r) => r.route === '/api/notes/:id');
    expect(notes.length).toBeGreaterThan(0);
    expect(notes.map((r) => calls(`route:${r.method} ${r.route}`))).toEqual(notes.map((r) => r.req));
  });

  it('counts a short range of days ago the same wherever it’s read', async () => {
    const hour = 3_600_000;
    const from = Math.floor(Date.now() / hour) * hour - 5 * 24 * hour;
    const range = `from=${from}&to=${from + 3 * hour}`;
    const routes = await read(Schema.Array(RouteStats), `atlas/routes?${range}`);
    const { jobs } = await read(JobsResponse, `atlas/jobs?${range}`);
    const counted = async (q: object) =>
      (
        await read(SeriesResponse, `atlas/series?${range}&q=${encodeURIComponent(JSON.stringify(q))}`)
      ).series.reduce((n, line) => n + line.values.reduce<number>((sum, v) => sum + (v ?? 0), 0), 0);
    const requests = routes.reduce((n, route) => n + route.req, 0);
    expect(requests).toBeGreaterThan(0);
    expect(await counted({ metric: 'requests', stat: 'count' })).toBe(requests);
    const runs = jobs.reduce((n, job) => n + job.ok + job.error, 0);
    expect(runs).toBeGreaterThan(0);
    expect(await counted({ metric: 'jobs', stat: 'count' })).toBe(runs);
  });

  it('maps what atlas calls, and says when an SDK is too old to', async () => {
    const atlas = await read(UsesResponse, 'atlas/uses?range=24h');
    expect(atlas.sdk.counts).toBe(true);
    expect(atlas.uses.length).toBeGreaterThan(5);
    const old = await read(UsesResponse, 'shortlinks/uses?range=24h');
    expect([old.sdk.counts, old.uses, old.flags]).toEqual([false, [], []]);
    // Where its code evaluates each flag; the page's own evaluations aren't there. The digest's was taken
    // out 14 hours ago, so its last run before that is in the day or not by the hour.
    const evaluated = atlas.flags.map((use) => `${use.flag} ${use.from}`);
    expect(new Set(evaluated.filter((use) => use !== 'digest-preview cron:digest'))).toEqual(
      new Set([
        'new-ranking route:GET /api/search',
        'source-health route:GET /api/sources',
        'source-health queue:refresh',
      ]),
    );
  });

  it('narrows requests by text, status, deployment and trace, as the real API does', async () => {
    const find = async (filters: object, q?: string) => {
      const query = new URLSearchParams({
        stage: 'prod',
        range: '24h',
        limit: '50',
        f: JSON.stringify(filters),
      });
      if (q !== undefined) query.set('q', q);
      return (await read(TracesResponse, `atlas/traces?${query.toString()}`)).traces;
    };
    const slow = await find({ status: ['5xx'] });
    expect(slow.length).toBeGreaterThan(0);
    expect(slow.every((t) => t.kind === 'req' && (t.status ?? 0) >= 500)).toBe(true);
    const { rev, trace } = slow[0]!;
    expect((await find({ status: ['5xx'], revs: [rev!] })).every((t) => t.rev === rev)).toBe(true);
    expect((await find({ revs: ['dep_nowhere'] })).length).toBe(0);
    expect(new Set((await find({ trace })).map((t) => t.trace))).toEqual(new Set([trace]));
    // A route by any method, and text anywhere in a row.
    const routes = async (...args: Parameters<typeof find>) =>
      new Set((await find(...args)).map((t) => t.name));
    expect(await routes({ routes: ['/api/search'] })).toEqual(new Set(['GET /api/search']));
    expect(await routes({}, 'api/search')).toEqual(new Set(['GET /api/search']));
    expect((await find({}, trace.slice(0, 20))).map((t) => t.trace)).toContain(trace);
    // Runs by what became of them: one gave up on, or one to be tried again.
    for (const next of ['dead', 'retry']) {
      const runs = await find({ kind: 'job', next });
      expect(runs.length).toBeGreaterThan(0);
      expect(runs.every((t) => t.next === next)).toBe(true);
    }
  });

  it('has a line for each event of an open error, and a trace it was thrown in', async () => {
    const { issues } = await read(IssuesResponse, 'atlas/issues');
    const errors = issues.filter((issue) => issue.kind === 'error');
    expect(errors.length).toBeGreaterThan(1);
    for (const { id, stage } of errors) {
      const { error } = await read(IssueDetail, `atlas/issues/${encodeURIComponent(id)}?stage=${stage}`);
      const { fingerprint, name, message, count, firstSeen, sample } = error!;
      const thrown = `stage=${stage}&from=${firstSeen}&to=${new Date().toISOString()}&f=${f({ error: fingerprint })}`;
      const { lines } = await read(LogsResponse, `atlas/logs?${thrown}&limit=1000`);
      expect(lines.length).toBeGreaterThan(1);
      for (const line of lines) {
        expect(line.event).toMatchObject({ t: 'err', fingerprint });
        expect(line.message).toContain(`${name}: ${message}`);
      }
      expect((await read(LogStatsResponse, `atlas/logs/stats?${thrown}`)).total).toBe(count);
      expect(lines.map((line) => line.trace)).toContain(sample.trace);
    }
    // A day of lines for each error: a few seconds, and more on a busy machine.
  }, 20_000);

  it('answers a Logs Insights query by the columns it groups by', async () => {
    const run = async (query: string) => {
      const res = await call('/v1/apps/atlas/insights', json('POST', { stage: 'prod', range: '24h', query }));
      return decode(InsightsResponse, res.body);
    };
    const byStatus = await run('stats count(*) by bin(1h), status');
    expect(byStatus.columns).toEqual(['bin(1h)', 'status', 'count(*)']);
    expect(new Set(byStatus.rows.map((row) => row[1]))).toEqual(new Set(['200', '304', '404', '500']));
    const total = (rows: typeof byStatus.rows) => rows.reduce((sum, row) => sum + Number(row.at(-1)), 0);
    const byLevel = await run('stats count(*) by bin(1h), level');
    expect(new Set(byLevel.rows.map((row) => row[1]))).toEqual(new Set(['info', 'error']));
    expect(total(byLevel.rows)).toBe(total(byStatus.rows));
    const byRoute = await run('stats count(*) as n by method, route');
    expect(byRoute.columns).toEqual(['method', 'route', 'n']);
    expect(byRoute.rows.map((row) => row[0])).toContain('POST');
    expect(total(byRoute.rows)).toBe(total(byStatus.rows));
    const byMethod = (await run('stats count(*) by method')).rows.map((row) => row[0]);
    expect(new Set(byMethod).size).toBe(byMethod.length);
  });

  it('has a board someone saved, and one nobody did', async () => {
    const saved = await read(Board, 'atlas/board');
    expect([saved.saved, saved.charts.length]).toEqual([true, 6]);
    const board = await read(Board, 'inbox/board');
    expect([board.saved, board.charts.length > 0]).toEqual([false, true]);
    // Saving what someone else has changed since says so, and keeps theirs.
    const put = (base: string | undefined, charts: ReadonlyArray<unknown>) =>
      call('/v1/apps/atlas/board', json('PUT', { charts, ...(base === undefined ? {} : { base }) }));
    const first = await put(saved.updatedAt, saved.charts.slice(0, 2));
    expect(decode(Board, first.body).charts).toHaveLength(2);
    expect(await put('2020-01-01T00:00:00.000Z', [])).toMatchObject({
      status: 409,
      body: { error: { code: 'changed' } },
    });
    expect((await read(Board, 'atlas/board')).charts).toHaveLength(2);
  });

  it('has a name that doesn’t point at the platform', async () => {
    const { domains } = await read(DomainsResponse, 'shortlinks/domains');
    expect(domains.filter((d) => !d.reachable).map((d) => d.host)).toEqual(['go.example.org']);
  });

  it('splits its cost by service, each day’s parts adding up', async () => {
    const { days, services } = await read(CostResponse, 'atlas/cost');
    expect(services!.length).toBeGreaterThan(3);
    days.forEach((day, i) =>
      expect(services!.reduce((sum, s) => sum + s.usd[i]!, 0)).toBeCloseTo(day.usd, 2),
    );
  });
});
