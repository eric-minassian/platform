import type {
  ActivityEvent,
  DeploymentRecord,
  FlagSummary,
  Issue,
  IssueDetail,
  IssueSuspect,
  TelemetryEvent,
  Use,
} from '@ericminassian/platform-core';
import type { AppName } from '@ericminassian/platform-core/platform-api';
import { describe, expect, it } from 'vitest';
import { spanWords } from '#domain/issues';
import { fixesOf, openingOf, primaryOf, undoneOf } from './fixes.ts';
import { pathOf, viewCallOf } from './path.ts';
import { framesOf, placeOf } from './stack.ts';

const AT = '2026-12-02T12:00:00.000Z';

const issue = (more: Partial<Issue>): Issue => ({
  id: 'err:a',
  kind: 'error',
  stage: 'prod',
  status: 'open',
  title: 'TypeError: nope',
  ...more,
});
const detail = (more: Partial<Issue>, rest: Partial<IssueDetail> = {}): IssueDetail => ({
  issue: issue(more),
  uses: [],
  suspects: [],
  ...rest,
});
const use = (from: string, to: string, more: Partial<Use> = {}): Use => ({
  from,
  to,
  mode: 'read',
  calls: 1440,
  errors: 0,
  ms: 14_400,
  ...more,
});
/** What a path says, node by node, with the hop before each. */
const said = (steps: ReturnType<typeof pathOf>) =>
  steps.map(
    ({ hop, node }) =>
      `${hop === undefined ? '' : `—${hop.label ?? ''}${hop.bad ? '!' : ''}→ `}${node.name}${node.alert === undefined ? '' : ` (${node.alert})`}`,
  );

describe('where an issue is', () => {
  it("a job's alert: what sends to it, the job, and the call that fails", () => {
    const steps = pathOf({
      detail: detail(
        {
          kind: 'alert',
          status: 'firing',
          title: 'Refresh jobs failing',
          where: 'queue:refresh',
          count: 57,
          noun: 'failed runs',
        },
        {
          uses: [
            use('route:POST /refresh', 'queue:refresh', { mode: 'send' }),
            use('queue:refresh', 'collection:sources', { calls: 9000 }),
            use('queue:refresh', 'host:news.example.org', {
              mode: 'call',
              errors: 31,
              status: { 429: 26, 503: 5 },
            }),
          ],
        },
      ),
      host: 'atlas.example.com',
    });
    expect(said(steps)).toEqual([
      'POST /refresh',
      '—send→ refresh (57 failed runs)',
      '—fetch · 429 × 26!→ news.example.org',
    ]);
  });

  it('an error on a route: from the edge, to what it names, not what the file it was thrown in is called', () => {
    const uses = [
      use('route:GET /api/search', 'collection:items', { calls: 10 }),
      use('route:GET /api/search', 'collection:rank', { calls: 5 }),
    ];
    const where = 'route:GET /api/search';
    const named = detail(
      { where, title: 'Error: items is gone', message: 'In rank (src/rank.ts:1:2)' },
      { uses },
    );
    expect(said(pathOf({ detail: named, host: 'a.example.com' }))).toEqual([
      'Edge',
      '—GET→ GET /api/search',
      '—read→ items',
    ]);
  });

  it("a page's error follows the call its view made last; without one it's the visitors alone", () => {
    const on = detail({ where: 'page:/sources' });
    expect(said(pathOf({ detail: on, host: undefined }))).toEqual(['Visitors']);
    const steps = pathOf({
      detail: on,
      host: undefined,
      viewCall: { route: '/api/sources', method: 'GET', failed: true, said: '502' },
      viewUses: [use('route:GET /api/sources', 'collection:sources')],
    });
    expect(said(steps)).toEqual(['Visitors', '—GET→ Edge', '—502!→ GET /api/sources', '—read→ sources']);
  });

  it('a secret nothing sets is missing from its server; a rule over every request is about the server', () => {
    const steps = pathOf({
      detail: detail({ kind: 'secret', title: 'KEY', stage: 'pr-41' }),
      host: undefined,
    });
    expect(said(steps)).toEqual(['Server', '—secret!→ KEY (not set on pr-41)']);
    expect(steps[1]?.node.missing).toBe(true);
    const all = pathOf({ detail: detail({ kind: 'alert', where: 'route' }), host: undefined });
    expect(said(all)).toEqual(['Edge', '—→ Server']);
  });

  it("the view's last failed call wins over a later one that answered", () => {
    const call = (route: string, ts: number, status: number) =>
      ({ t: 'call', ts, route, method: 'GET', status, view: 'v1' }) as unknown as TelemetryEvent;
    const events = [call('/a', 10, 0), call('/b', 20, 500), call('/c', 90, 500)];
    expect(viewCallOf(events, 'v1', 50)).toEqual({ route: '/b', method: 'GET', failed: true, said: '500' });
    expect(viewCallOf(events, 'v1', 15)?.said).toBe('no answer');
    expect(viewCallOf(events, 'v2', 50)).toBeUndefined();
  });
});

const deployment = (id: string, createdAt: string) =>
  ({ id, createdAt, status: 'succeeded', stage: 'prod' }) as unknown as DeploymentRecord;
const flag = (state: Partial<FlagSummary['state']>) =>
  ({ name: 'ranking', state: { enabled: true, rollout: 50, ...state } }) as unknown as FlagSummary;
const raised = (minutes: number): IssueSuspect => ({
  kind: 'change',
  minutes,
  event: {
    id: 'e1',
    ts: AT,
    kind: 'flag.update',
    actor: 'demo',
    stage: 'prod',
    target: 'ranking',
    changes: [{ path: 'rollout', before: 25, after: 50 }],
  } as unknown as ActivityEvent,
});

describe('what can be done about it', () => {
  const before = deployment('one', '2026-12-01T12:00:00.000Z');
  const live = deployment('two', '2026-12-02T11:30:00.000Z');
  const deployed: IssueSuspect = { kind: 'deploy', minutes: 30, deployment: live };
  const known = { deployments: [live, before], live, flags: [flag({})] };

  it('the flag raised closest to it is the main action; the deployment is one of the rows', () => {
    const on = detail({}, { suspects: [raised(8), deployed] });
    const fixes = fixesOf({ detail: on, ...known });
    expect(fixes.map((fix) => fix.kind)).toEqual(['flag', 'rollback']);
    expect(primaryOf(on, fixes)?.kind).toBe('flag');
    expect(fixes[1]).toMatchObject({ kind: 'rollback', to: { id: 'one' } });
  });

  it('a change hours before is no fix, nor one that was put back since', () => {
    const far = detail({}, { suspects: [raised(200)] });
    expect(fixesOf({ detail: far, ...known })).toEqual([]);
    const back = detail({}, { suspects: [raised(8), deployed] });
    const since = { live: before, flags: [flag({ enabled: false })] };
    expect(fixesOf({ detail: back, deployments: [live, before], ...since })).toEqual([]);
    expect(undoneOf({ detail: back, ...since }).map((each) => each.kind)).toEqual(['flag', 'rollback']);
  });

  it('a dead letter is redriven or discarded; one the platform didn’t write is only discarded', () => {
    const letter = {
      id: 'm1',
      name: 'refresh',
      attempts: 2,
      error: { name: 'TypeError', message: 'nope' },
      failedAt: AT,
      source: 'sdk' as const,
      preview: '{}',
    };
    const letters = (kind: 'queue' | 'unknown') =>
      detail({ kind: 'dead' }, { deadLetters: [{ ...letter, kind }] });
    const kinds = (of: IssueDetail) => fixesOf({ detail: of, ...known }).map((fix) => fix.kind);
    expect(kinds(letters('queue'))).toEqual(['redrive', 'discard']);
    expect(kinds(letters('unknown'))).toEqual(['discard']);
    expect(primaryOf(letters('unknown'), [{ kind: 'discard' }])).toBeUndefined();
  });

  it('one the platform can’t put right opens what its rule or its check is about', () => {
    const opened = (
      where: string | undefined,
      filter: NonNullable<IssueDetail['rule']>['query']['filter'],
      kind: Issue['kind'] = 'alert',
    ) =>
      openingOf(
        'atlas' as AppName,
        { time: {} },
        detail(
          { kind, ...(where === undefined ? {} : { where }) },
          { rule: { query: { metric: 'requests', stat: 'sum', filter } } as unknown as IssueDetail['rule'] },
        ),
      );
    expect(opened('queue:refresh', { outcome: 'error' })).toMatchObject({
      text: 'Open runs',
      href: '/apps/atlas/jobs/queue/refresh?outcome=failed',
    });
    expect(opened('route:GET /api/search', {})).toMatchObject({ text: 'Open requests' });
    expect(opened(undefined, {}, 'down')).toMatchObject({ text: 'Open logs' });
    // A collection has no runs or requests of its own to open.
    expect(opened('collection:items', {})).toBeUndefined();
    expect(
      openingOf('atlas' as AppName, { time: {} }, detail({ where: 'route:GET /api/search' })),
    ).toBeUndefined();
  });

  it('nothing is offered on a resolved one', () => {
    const done = detail({ status: 'resolved' }, { suspects: [raised(8), deployed] });
    expect(fixesOf({ detail: done, ...known })).toEqual([]);
    expect(undoneOf({ detail: done, live: before, flags: [flag({ enabled: false })] })).toEqual([]);
  });
});

describe('a stack', () => {
  it("V8's: the message, then the frames, the app's own told from the runtime's", () => {
    const { thrown, frames } = framesOf(
      'TypeError: a\n  in two lines\n    at refresh (src/jobs/refresh.ts:42:31)\n    at next (node:internal/task:95:5)\n    at x (/app/node_modules/y/z.js:1:2)',
    );
    expect(thrown).toBe('TypeError: a\n  in two lines');
    expect(frames.map((frame) => frame.own)).toEqual([true, false, false]);
    expect(placeOf(frames[0]!.text)).toBe('src/jobs/refresh.ts:42:31');
  });

  it("Safari's has no message, and its frames still say where", () => {
    const { thrown, frames } = framesOf('row@src/row.tsx:4:2\nlist@src/list.tsx:18:9');
    expect(thrown).toBeUndefined();
    expect(placeOf(frames[1]!.text)).toBe('src/list.tsx:18:9');
  });
});

describe('a span', () => {
  it('is in minutes up to an hour and a half, then in hours, then in days', () => {
    expect(spanWords(20_000)).toBe('less than a minute');
    expect(spanWords(60_000)).toBe('1 minute');
    expect(spanWords(89 * 60_000)).toBe('89 minutes');
    expect(spanWords(100 * 60_000)).toBe('2 hours');
    expect(spanWords(72 * 3_600_000)).toBe('3 days');
  });
});
