import * as nodeCrypto from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { Result, Schema } from 'effect';
import { describe, expect, it } from 'vitest';
import { buildRouterFunctionCode, ORIGIN_KEEPALIVE_SECONDS } from '../src/cloudfront-function.ts';
import {
  checkManifest,
  ACCESS_COOKIE,
  ACCESS_COOKIE_SECONDS,
  ACCESS_TOKEN_MAX_SECONDS,
  ACCESS_EMAIL_PATTERN,
  ACCESS_PATH,
  ACCESS_SIGNOUT_PATH,
  type AccessProtect,
  CONSOLE_ACCESS_PATH,
  emailAllowed,
  signAccessCookie,
  signAccessGrant,
  stageProtected,
  ACCOUNT_SCOPE,
  addPasskeyPath,
  authScopes,
  nativeCallbackIssue,
  nativeCallbackUrl,
  otpauthUri,
  reauthPath,
  reauthRequiredBody,
  AGENT_CACHE_HOST,
  AGENT_PATH_PREFIX,
  AGENT_SITES_PREFIX,
  ANALYTICS_APP_HEADER,
  ANALYTICS_KVS_KEY,
  ANALYTICS_ORIGIN_HEADER,
  ANALYTICS_REPLAY_HEADER,
  ANALYTICS_STAGE_HEADER,
  type AnalyticsKvsEntry,
  agentPath,
  agentSitesKey,
  appHost,
  BEACON_PATH,
  bucketPercentile,
  DEPLOYMENT_COOKIE,
  DEPLOYMENT_HEADER,
  DEPLOYMENT_PIN_SECONDS,
  decide,
  definePlatformConfig,
  errorFingerprint,
  HEALTH_PATH,
  HOST_HEADER,
  handlerFunctionName,
  handlerSettings,
  type HostRecord,
  hostLabels,
  hostRecords,
  hostsOf,
  isHostRecord,
  latencyBucket,
  names,
  newDeploymentId,
  normalizeErrorMessage,
  ORIGIN_HEADER,
  ownFunctionHandlers,
  parseStageHost,
  pinnedRoute,
  pinnable,
  durationPercentile,
  percentile,
  percentileMinRequests,
  type PlatformConfig,
  publicStores,
  REALTIME_KVS_KEY,
  REALTIME_PATH,
  REALTIME_TOKEN_PATH,
  REPLAY_PATH,
  type RealtimeEdgeEntry,
  ResolvedManifest,
  resolveHost,
  type RouteRecord,
  signDeploymentPin,
  AUTH_ROUTES,
  EDGE_SESSION_MIN_SDK,
  edgeSessionKey,
  originSecret,
  SESSION_COOKIE,
  signSessionCookie,
  supportsEdgeSession,
  UNAUTHORIZED_BODY,
  STORAGE_CACHE_HOST,
  STORAGE_PATH,
  stageHost,
  toSchedulerExpression,
  validateAppName,
  validateStageName,
  VIEWER_AUTHORIZATION_HEADER,
} from '../src/index.ts';
import { parseManifestSync } from '../src/parse-manifest.ts';

describe('naming', () => {
  it('validates app and stage names', () => {
    expect(validateAppName('todo')).toBeNull();
    expect(validateAppName('my-app2')).toBeNull();
    expect(validateAppName('ab')).toMatch(/3-30/);
    expect(validateAppName('a--b')).toMatch(/single hyphens/);
    expect(validateAppName('platform')).toMatch(/reserved/);
    expect(validateAppName('orbit', ['orbit'])).toMatch(/reserved/);
    expect(validateStageName('prod')).toBeNull();
    expect(validateStageName('pr-12')).toBeNull();
    expect(validateStageName('PR')).not.toBeNull();
  });

  it('round-trips hosts', () => {
    expect(stageHost('foo', 'prod', 'example.com')).toBe('foo.example.com');
    expect(stageHost('foo', 'pr-12', 'example.com')).toBe('foo--pr-12.example.com');
    expect(parseStageHost('foo--pr-12.example.com', 'example.com')).toEqual({ app: 'foo', stage: 'pr-12' });
    expect(parseStageHost('foo.example.com:443', 'example.com')).toEqual({ app: 'foo', stage: 'prod' });
    expect(parseStageHost('a.b.example.com', 'example.com')).toBeNull();
    expect(parseStageHost('foo.other.com', 'example.com')).toBeNull();
  });

  it('keeps resource names within AWS limits', () => {
    const app = 'a'.repeat(30);
    const stage = 'b'.repeat(20);
    expect(names.workerFunction(app, stage).length).toBeLessThanOrEqual(64);
    expect(names.deadLetters(app, stage).length).toBeLessThanOrEqual(80);
    expect(names.legacyDeadLetterQueue(app, stage, 'c'.repeat(20)).length).toBeLessThanOrEqual(80);
    expect(names.eventRule(app, stage, 'x'.repeat(60)).length).toBeLessThanOrEqual(64);
  });

  it('names handler functions within Lambda’s limits, one name per handler', () => {
    expect(names.handlerFunction('atlas', 'prod', 'queue', 'ais')).toBe('atlas--prod--worker--queue-ais');
    expect(names.handlerFunction('atlas', 'prod', 'cron', 'ais')).toBe('atlas--prod--worker--cron-ais');
    expect(names.handlerFunction('todo', 'prod', 'event', 'todo.created')).toBe(
      'todo--prod--worker--event-todo_created',
    );
    // `.` and `:` both become `_`, so a type with `:` carries a hash of itself.
    const colon = names.handlerFunction('todo', 'prod', 'event', 'todo:created');
    expect(colon).toMatch(/^todo--prod--worker--event-todo_created-[0-9a-f]{8}$/);
    expect(names.handlerFunction('todo', 'prod', 'event', 'todo:created')).toBe(colon);

    const app = 'a'.repeat(30);
    const stage = 'b'.repeat(20);
    const all = [
      names.handlerFunction(app, stage, 'queue', 'c'.repeat(20)),
      names.handlerFunction(app, stage, 'queue', `${'c'.repeat(19)}d`),
      names.handlerFunction(app, stage, 'event', `Order.${'x'.repeat(58)}`),
      names.handlerFunction(app, stage, 'event', `Order:${'x'.repeat(58)}`),
    ];
    expect(new Set(all).size).toBe(all.length);
    for (const name of all) {
      expect(name.length).toBeLessThanOrEqual(64);
      expect(name).toMatch(/^[A-Za-z0-9_-]+$/);
      // What the engine finds a stage's functions by, and what the role boundary allows to be invoked.
      expect(name.startsWith(`${app}--${stage}--`)).toBe(true);
    }
  });
});

describe('cron', () => {
  it('converts unix cron to EventBridge Scheduler syntax', () => {
    expect(toSchedulerExpression('0 8 * * *')).toBe('cron(0 8 * * ? *)');
    expect(toSchedulerExpression('*/5 * * * *')).toBe('cron(*/5 * * * ? *)');
    expect(toSchedulerExpression('0 9 * * 1-5')).toBe('cron(0 9 ? * 2-6 *)');
    expect(toSchedulerExpression('0 9 * * 0')).toBe('cron(0 9 ? * 1 *)');
    expect(toSchedulerExpression('rate(5 minutes)')).toBe('rate(5 minutes)');
    expect(() => toSchedulerExpression('bad')).toThrow(/must have 5 fields/);
  });
});

describe('auth contract', () => {
  it('builds the account paths and an otpauth URI for the shared account', () => {
    expect(reauthPath('/settings?tab=security')).toBe(
      '/__platform/auth/reauth?redirect=%2Fsettings%3Ftab%3Dsecurity',
    );
    expect(addPasskeyPath('https://evil.example')).toBe('/__platform/auth/account/add-passkey?redirect=%2F');
    expect(reauthRequiredBody('/settings').loginUrl).toBe('/__platform/auth/reauth?redirect=%2Fsettings');
    expect(otpauthUri({ secret: 'ABC234', issuer: 'ericminassian.com', account: 'eric+1@example.com' })).toBe(
      'otpauth://totp/ericminassian.com:eric%2B1%40example.com?secret=ABC234&issuer=ericminassian.com',
    );
    expect(authScopes(false)).toEqual(['openid', 'email', 'profile']);
    expect(authScopes(true)).toEqual(['openid', 'email', 'profile', ACCOUNT_SCOPE]);
  });

  it('makes path callbacks https on the stage’s own host', () => {
    expect(nativeCallbackUrl('https://orbit.example.com', '/native/callback')).toBe(
      'https://orbit.example.com/native/callback',
    );
    expect(nativeCallbackUrl('https://orbit.example.com', 'com.example.orbit:/cb')).toBe(
      'com.example.orbit:/cb',
    );
    expect(nativeCallbackIssue('com.example.orbit://callback')).toBeUndefined();
  });
});

describe('manifest', () => {
  it('applies defaults and derives the worker', () => {
    const m = parseManifestSync({
      name: 'todo',
      db: true,
      queues: { emails: {} },
      web: { server: 'src/server.ts' },
    });
    expect(m.worker?.entry).toBe('src/worker.ts');
    expect(m.queues.emails).toEqual({ maxAttempts: 5 });
    expect(m.auth).toEqual({ enabled: false, required: false, account: false, native: [] });
    expect(m.web?.serverRoutes).toEqual(['/api/']);
    expect(m.web).toMatchObject({ compute: 'auto', memoryMb: 1024 });
    expect(m.web?.maxEnvironments).toBeUndefined();
  });

  it('takes auth with account routes and native callbacks, which need a server', () => {
    const server = { server: 'src/server.ts' };
    expect(parseManifestSync({ name: 'todo', web: server, auth: true }).auth).toEqual({
      enabled: true,
      required: false,
      account: false,
      native: [],
    });
    const callbacks = ['com.example.orbit:/callback', '/native/callback'];
    expect(
      parseManifestSync({ name: 'orbit', web: server, auth: { account: true, native: { callbacks } } }).auth,
    ).toEqual({ enabled: true, required: false, account: true, native: callbacks });

    const issues = (auth: unknown, web: unknown = server) => {
      const result = checkManifest({ name: 'orbit', web, auth });
      return Result.isFailure(result) ? result.failure : [];
    };
    expect(issues({ account: true }, { static: 'dist' })).toEqual([
      "auth.account: needs web.server: the platform serves it from the app's server",
    ]);
    expect(issues({ native: { callbacks: ['com.example.orbit:/cb'] } }, { static: 'dist' })).toHaveLength(1);
    for (const bad of [
      'https://orbit.example.com/callback',
      'http://localhost/callback',
      'javascript:alert(1)',
      'data:text/html,x',
      'file:///etc/passwd',
      'orbit://callback',
      'com.example.*:/callback',
      'com.example.orbit:/callback#x',
      'com.example.orbit:',
      '//evil.example/callback',
      '/callback with space',
      'com..orbit:/x',
      `com.example.orbit:/${'x'.repeat(200)}`,
    ])
      expect(issues({ native: { callbacks: [bad] } }), bad).toHaveLength(1);
    expect(issues({ native: { callbacks: [] } })).toEqual(['auth.native.callbacks: must list 1-5 callbacks']);
    expect(issues({ native: { callbacks: ['/a', '/a'] } })).toEqual([
      'auth.native.callbacks: must not repeat a callback',
    ]);
    expect(issues({ native: { callbacks: ['/a', '/b', '/c', '/d', '/e', '/f'] } })).toHaveLength(1);
  });

  it('decodes stored manifests from before account routes and native callbacks', () => {
    const stored = Schema.decodeUnknownSync(ResolvedManifest)({
      ...parseManifestSync({ name: 'todo', auth: { required: true } }),
      auth: { enabled: true, required: true },
    });
    expect(stored.auth).toEqual({ enabled: true, required: true, account: false, native: [] });
  });

  it('takes how the server runs', () => {
    const m = parseManifestSync({
      name: 'todo',
      web: { server: 'src/server.ts', compute: 'instance', memoryMb: 512, maxEnvironments: 40 },
    });
    expect(m.web).toMatchObject({ compute: 'instance', memoryMb: 512, maxEnvironments: 40 });
    expect(() => parseManifestSync({ name: 'todo', web: { server: 's.ts', compute: 'lambda' } })).toThrow(
      /web\.compute/,
    );
    expect(() => parseManifestSync({ name: 'todo', web: { server: 's.ts', maxEnvironments: 1 } })).toThrow(
      /web\.maxEnvironments/,
    );
    // Deployments recorded before the setting existed decode as `auto`.
    const stored = Schema.decodeUnknownSync(ResolvedManifest)({
      ...parseManifestSync({ name: 'todo', web: { server: 's.ts' } }),
      web: { server: 's.ts', spa: true, serverRoutes: ['/api/'], timeoutSeconds: 30, concurrency: 64 },
    });
    expect(stored.web).toMatchObject({ compute: 'auto', memoryMb: 1024 });
  });

  it('lists apps in the public directory unless they say otherwise', () => {
    expect(parseManifestSync({ name: 'todo' }).listed).toBe(true);
    expect(parseManifestSync({ name: 'todo', listed: false }).listed).toBe(false);
    expect(() => parseManifestSync({ name: 'todo', listed: 'no' })).toThrow(/listed/);
    // Deployments recorded before the setting existed were listed.
    const { listed: _, ...stored } = parseManifestSync({ name: 'todo' });
    expect(Schema.decodeUnknownSync(ResolvedManifest)(stored).listed).toBe(true);
  });

  it('reports readable errors', () => {
    expect(() => parseManifestSync({ name: 'x', crons: { nightly: 'nope' } })).toThrow(
      /name.*crons\.nightly/s,
    );
  });

  it('takes stores as a list or with options', () => {
    const listed = parseManifestSync({ name: 'todo', storage: ['uploads', 'uploads', 'avatars'] });
    expect(listed.storage).toEqual(['uploads', 'avatars']);
    expect(listed.storageOptions).toEqual({ uploads: { public: false }, avatars: { public: false } });
    expect(publicStores(listed)).toEqual([]);

    const m = parseManifestSync({
      name: 'atlas',
      storage: { uploads: {}, snapshots: { public: true, expireAfterDays: 7 } },
    });
    expect(m.storage).toEqual(['uploads', 'snapshots']);
    expect(m.storageOptions).toEqual({
      uploads: { public: false },
      snapshots: { public: true, expireAfterDays: 7 },
    });
    expect(publicStores(m)).toEqual(['snapshots']);

    expect(() => parseManifestSync({ name: 'atlas', storage: { Snap: {} } })).toThrow(/storage.*Snap/s);
    expect(() =>
      parseManifestSync({ name: 'atlas', storage: { snapshots: { expireAfterDays: 0 } } }),
    ).toThrow(/storage.*snapshots.*expireAfterDays/s);
  });

  it('takes a handler’s own memory, timeout and attempts', () => {
    const m = parseManifestSync({
      name: 'atlas',
      worker: { timeoutSeconds: 300, memoryMb: 1024 },
      queues: { refresh: { maxAttempts: 2 }, ais: { memoryMb: 256, timeoutSeconds: 90 } },
      events: { 'fire.detected': {}, 'ship.seen': { memoryMb: 256 } },
      crons: { tick: 'rate(1 minute)', listen: { schedule: 'rate(1 minute)', timeoutSeconds: 90 } },
    });
    expect(m.queues.refresh).toEqual({ maxAttempts: 2 });
    expect(m.queues.ais).toEqual({ maxAttempts: 5, memoryMb: 256, timeoutSeconds: 90 });
    expect(m.events).toEqual(['fire.detected', 'ship.seen']);
    expect(m.eventOptions).toEqual({ 'fire.detected': {}, 'ship.seen': { memoryMb: 256 } });
    expect(m.crons.listen).toEqual({ schedule: 'rate(1 minute)', timeoutSeconds: 90 });

    // A handler that sets one setting gets the worker's other one.
    expect(handlerSettings(m, 'event', 'ship.seen')).toEqual({
      kind: 'event',
      name: 'ship.seen',
      memoryMb: 256,
      timeoutSeconds: 300,
      maxAttempts: 3,
      own: true,
    });
    expect(handlerSettings(m, 'queue', 'refresh')).toMatchObject({
      memoryMb: 1024,
      timeoutSeconds: 300,
      maxAttempts: 2,
      own: false,
    });
    expect(ownFunctionHandlers(m).map((h) => `${h.kind}:${h.name}`)).toEqual([
      'queue:ais',
      'event:ship.seen',
      'cron:listen',
    ]);
    expect(handlerFunctionName('atlas', 'prod', m, 'cron', 'listen')).toBe(
      'atlas--prod--worker--cron-listen',
    );
    expect(handlerFunctionName('atlas', 'prod', m, 'cron', 'tick')).toBe('atlas--prod--worker');

    // Without a worker block, the defaults stand in for the worker's settings.
    const bare = parseManifestSync({
      name: 'atlas',
      crons: { ais: { schedule: 'rate(1 minute)', memoryMb: 256 } },
    });
    expect(handlerSettings(bare, 'cron', 'ais')).toMatchObject({ memoryMb: 256, timeoutSeconds: 60 });

    expect(() => parseManifestSync({ name: 'atlas', queues: { ais: { memoryMb: 64 } } })).toThrow(
      /queues\.ais\.memoryMb/,
    );
    expect(() =>
      parseManifestSync({ name: 'atlas', events: { 'ship.seen': { timeoutSeconds: 901 } } }),
    ).toThrow(/events\.ship\.seen\.timeoutSeconds/);
    expect(() =>
      parseManifestSync({ name: 'atlas', crons: { ais: { schedule: 'rate(1 minute)', memoryMb: 100.5 } } }),
    ).toThrow(/crons\.ais/);
  });

  it('runs a queue with a concurrency cap in a function of its own', () => {
    const m = parseManifestSync({ name: 'atlas', queues: { ais: { concurrency: 2 } } });
    expect(handlerSettings(m, 'queue', 'ais')).toMatchObject({ concurrency: 2, own: true, maxAttempts: 5 });
    expect(handlerFunctionName('atlas', 'prod', m, 'queue', 'ais')).toBe('atlas--prod--worker--queue-ais');
  });

  it('refuses the queue settings that went away with SQS', () => {
    expect(() => parseManifestSync({ name: 'atlas', queues: { refresh: { batchSize: 1 } } })).toThrow(
      /queues\.refresh\.batchSize: removed in 0\.4\.0/,
    );
    expect(() => parseManifestSync({ name: 'atlas', queues: { refresh: { maxReceiveCount: 2 } } })).toThrow(
      /queues\.refresh\.maxReceiveCount: renamed to maxAttempts/,
    );
    expect(() =>
      parseManifestSync({ name: 'atlas', queues: { refresh: { visibilityTimeoutSeconds: 60 } } }),
    ).toThrow(/visibilityTimeoutSeconds/);
  });

  it('refuses long-running services, which went away with Fargate', () => {
    expect(() =>
      parseManifestSync({ name: 'atlas', services: { ships: { entry: 'src/ships.ts' } } }),
    ).toThrow(/services: removed in 0\.5\.0/);
  });

  it('decodes deployments recorded with long-running services', () => {
    const stored = {
      ...parseManifestSync({ name: 'atlas' }),
      services: {
        ships: { entry: 'src/ships.ts', cpu: 0.25, memoryMb: 512, spot: true, previewMinutes: 30 },
      },
    };
    expect(Schema.decodeUnknownSync(ResolvedManifest)(stored)).not.toHaveProperty('services');
  });

  it('decodes deployments recorded when queues were SQS queues', () => {
    const stored = {
      ...parseManifestSync({ name: 'atlas', queues: { refresh: {} } }),
      queues: { refresh: { batchSize: 1, maxReceiveCount: 2, visibilityTimeoutSeconds: 360 } },
    };
    const m = Schema.decodeUnknownSync(ResolvedManifest)(JSON.parse(JSON.stringify(stored)));
    expect(m.queues.refresh).toEqual({ maxAttempts: 5 });
  });

  it('decodes deployments recorded before handlers had settings', () => {
    const stored = {
      ...parseManifestSync({ name: 'todo', events: ['a.b'], crons: { nightly: '0 3 * * *' } }),
      eventOptions: undefined,
    };
    const m = Schema.decodeUnknownSync(ResolvedManifest)(JSON.parse(JSON.stringify(stored)));
    expect(m.events).toEqual(['a.b']);
    expect(m.eventOptions).toEqual({});
    expect(handlerFunctionName('todo', 'prod', m, 'event', 'a.b')).toBe('todo--prod--worker');
  });

  it('decodes deployments recorded before stores had options', () => {
    const stored = {
      ...parseManifestSync({ name: 'todo', storage: ['uploads'] }),
      storageOptions: undefined,
    };
    const m = Schema.decodeUnknownSync(ResolvedManifest)(JSON.parse(JSON.stringify(stored)));
    expect(m.storage).toEqual(['uploads']);
    expect(m.storageOptions).toEqual({});
    expect(publicStores(m)).toEqual([]);
  });
});

describe('router decide', () => {
  const both: RouteRecord = {
    v: 1,
    app: 'a',
    stage: 'prod',
    d: 'd1',
    o: 'fn.example',
    s: 'a/prod/d1',
    r: ['/api/'],
    spa: 1,
  };
  it('routes api, files and spa fallbacks', () => {
    expect(decide(both, '/api/todos')).toEqual({ t: 'server' });
    expect(decide(both, '/api')).toEqual({ t: 'server' });
    expect(decide(both, '/__platform/health')).toEqual({ t: 'server' });
    expect(decide(both, '/assets/app.js')).toEqual({ t: 'static', key: '/a/prod/d1/assets/app.js' });
    expect(decide(both, '/settings')).toEqual({ t: 'static', key: '/a/prod/d1/index.html' });
  });
  it('handles server-only, static-only and ssr', () => {
    expect(decide({ v: 1, app: 'a', stage: 'p', d: 'd', o: 'fn' }, '/x')).toEqual({ t: 'server' });
    // No server to answer health: the router reports the route's deployment itself.
    expect(decide({ v: 1, app: 'a', stage: 'p', d: 'd', s: 'p' }, HEALTH_PATH)).toEqual({ t: 'health' });
    expect(decide({ v: 1, app: 'a', stage: 'p', d: 'd', s: 'p' }, '/__platform/auth/me')).toEqual({
      t: 'notfound',
    });
    expect(decide({ v: 1, app: 'a', stage: 'p', d: 'd', s: 'p' }, '/docs/')).toEqual({
      t: 'static',
      key: '/p/docs/index.html',
    });
    expect(decide({ v: 1, app: 'a', stage: 'p', d: 'd', o: 'fn', s: 'p', r: [], spa: 0 }, '/page')).toEqual({
      t: 'server',
    });
    expect(decide(null, '/')).toEqual({ t: 'notfound' });
  });
  it('keeps the realtime path for the router when the stage has realtime', () => {
    const rt = { ...both, rt: { n: 'a--prod', m: 'p' as const } };
    expect(decide(rt, REALTIME_PATH)).toEqual({ t: 'realtime' });
    expect(decide({ v: 1, app: 'a', stage: 'p', d: 'd', s: 'p', rt: rt.rt }, REALTIME_PATH)).toEqual({
      t: 'realtime',
    });
    // The token is the server's; a stage without realtime treats the path like any platform path.
    expect(decide(rt, REALTIME_TOKEN_PATH)).toEqual({ t: 'server' });
    expect(decide(both, REALTIME_PATH)).toEqual({ t: 'server' });
    expect(decide({ v: 1, app: 'a', stage: 'p', d: 'd', s: 'p' }, REALTIME_PATH)).toEqual({ t: 'notfound' });
  });
  it('serves public stores and keeps the rest of the storage path from the server', () => {
    const pub: RouteRecord = { ...both, app: 'atlas', p: ['snapshots', 'tiles'] };
    expect(decide(pub, `${STORAGE_PATH}snapshots/fires/today.json`)).toEqual({
      t: 'storage',
      key: '/atlas/prod/snapshots/fires/today.json',
    });
    // Encoded as S3 decodes it.
    expect(decide(pub, `${STORAGE_PATH}tiles/a%20b/c.png`)).toEqual({
      t: 'storage',
      key: '/atlas/prod/tiles/a%20b/c.png',
    });
    for (const uri of [
      `${STORAGE_PATH}uploads/a.json`, // not public
      `${STORAGE_PATH}snapshots/`,
      `${STORAGE_PATH}snapshots`,
      `${STORAGE_PATH}/snapshots/a.json`,
      `${STORAGE_PATH}snapshots/../uploads/a.json`,
      `${STORAGE_PATH}snapshots/a/./b.json`,
      `${STORAGE_PATH}snapshots/%2e%2e/uploads/a.json`,
      `${STORAGE_PATH}snapshots/x%2F..%2F..%2Fother/a.json`,
      `${STORAGE_PATH}snapshots/.%2E/uploads/a.json`,
    ]) {
      expect(decide(pub, uri), uri).toEqual({ t: 'notfound' });
    }
    // A stage without public stores doesn't pass the path to its server either.
    expect(decide(both, `${STORAGE_PATH}snapshots/a.json`)).toEqual({ t: 'notfound' });
  });

  it('routes a stage that has only public stores', () => {
    const files: RouteRecord = { v: 1, app: 'feeds', stage: 'prod', d: 'd2', p: ['out'] };
    expect(decide(files, `${STORAGE_PATH}out/a.json`)).toEqual({
      t: 'storage',
      key: '/feeds/prod/out/a.json',
    });
    expect(decide(files, HEALTH_PATH)).toEqual({ t: 'health' });
    expect(decide(files, '/')).toEqual({ t: 'notfound' });
    expect(decide(files, '/api/x')).toEqual({ t: 'notfound' });
    expect(decide(files, '/__platform/auth/me')).toEqual({ t: 'notfound' });
  });

  it('serves the analytics agent and takes beacons only for stages with analytics', () => {
    const site: RouteRecord = { v: 1, app: 'docs', stage: 'prod', d: 'd7', s: 'docs/prod/d7', spa: 1 };
    const measured: RouteRecord = { ...both, an: {} };
    const agent = agentPath('3f9a0c1d');
    // The file names decide.js spells out are core's.
    expect(agent.startsWith(AGENT_PATH_PREFIX)).toBe(true);
    expect(decide(measured, agent, 'GET')).toEqual({ t: 'agent', key: `/${agentSitesKey('3f9a0c1d')}` });
    expect(agentSitesKey('3f9a0c1d').startsWith(AGENT_SITES_PREFIX)).toBe(true);
    expect(decide(measured, agent, 'HEAD')).toEqual({ t: 'agent', key: '/_platform/page.3f9a0c1d.js' });
    expect(decide(measured, agent)).toEqual({ t: 'agent', key: '/_platform/page.3f9a0c1d.js' });
    expect(decide(measured, BEACON_PATH, 'POST')).toEqual({ t: 'beacon' });
    expect(decide(measured, REPLAY_PATH, 'POST')).toEqual({ t: 'beacon' });
    expect(decide({ ...site, an: { r: 0.5 } }, BEACON_PATH, 'POST')).toEqual({ t: 'beacon' });
    for (const [uri, method] of [
      [agent, 'POST'],
      [BEACON_PATH, 'GET'],
      [REPLAY_PATH, 'PUT'],
      [`${AGENT_PATH_PREFIX}../x.js`, 'GET'],
      [`${AGENT_PATH_PREFIX}a/b.js`, 'GET'],
      [`${AGENT_PATH_PREFIX}abc.css`, 'GET'],
      [`${AGENT_PATH_PREFIX}.js`, 'GET'],
    ] as const) {
      expect(decide(measured, uri, method), `${method} ${uri}`).toEqual({ t: 'notfound' });
    }
    // Without analytics the paths stay the router's: they never reach the server.
    expect(decide(both, agent, 'GET')).toEqual({ t: 'notfound' });
    expect(decide(both, BEACON_PATH, 'POST')).toEqual({ t: 'notfound' });
    expect(decide(both, REPLAY_PATH, 'POST')).toEqual({ t: 'notfound' });
    expect(decide(site, BEACON_PATH, 'POST')).toEqual({ t: 'notfound' });
    // Neighbouring platform paths are the server's as before.
    expect(decide(measured, '/__platform/pages', 'GET')).toEqual({ t: 'server' });
    expect(decide(measured, '/__platform/page/other', 'POST')).toEqual({ t: 'server' });
  });

  it('builds a CloudFront Function with the decision inlined', () => {
    const code = buildRouterFunctionCode({ kvsId: 'kvs-123', consoleHost: 'platform.example.com' });
    expect(code).toContain('cf.kvs("kvs-123")');
    expect(code).toContain('function decide(rec, uri, method)');
    expect(code).toContain(
      "if (d.t === 'health') return json({ ok: true, app: rec.app, stage: rec.stage, revision: rec.d });",
    );
    expect(code).not.toContain('export ');
    // Runtime 2.0 rejects `await` inside call arguments ("await in arguments not supported").
    // (The deployed code, minified, is held to CloudFront's size in foundation's router-code test.)
    expect(code).not.toMatch(/[(,]\s*await\b/);
  });

  /** Runs the generated function with a stub `cloudfront` module serving `routes`. */
  function edge(routes: Record<string, RouteRecord | RealtimeEdgeEntry | HostRecord | AnalyticsKvsEntry>) {
    const origins: string[] = [];
    const originConfigs: Array<Record<string, unknown>> = [];
    const originGroups: Array<Record<string, unknown>> = [];
    const cf = {
      kvs: () => ({
        get: async (host: string) => {
          if (!routes[host]) throw new Error('key not found');
          return JSON.stringify(routes[host]);
        },
      }),
      updateRequestOrigin: (o: { domainName: string }) => {
        origins.push(o.domainName);
        originConfigs.push(o);
      },
      createRequestOriginGroup: (g: Record<string, unknown>) => {
        originGroups.push(g);
      },
    };
    const code = buildRouterFunctionCode({ kvsId: 'kvs-123', consoleHost: 'platform.example.com' })
      .replace("import cf from 'cloudfront';", '')
      .replace("import crypto from 'crypto';", '');
    // Its own global scope like the CloudFront runtime, with `cf` and `crypto` standing in for the
    // imports (the runtime's crypto module is a subset of Node's).
    const handler = runInNewContext(`${code}\nhandler`, { cf, crypto: nodeCrypto }) as (
      event: unknown,
    ) => Promise<{
      statusCode?: number;
      headers: Record<string, { value: string }>;
      body?: string;
      uri?: string;
    }>;
    const request = (
      host: string,
      uri: string,
      headers: Record<string, { value: string }> = {},
      extra: {
        method?: string;
        querystring?: Record<string, { value: string; multiValue?: Array<{ value: string }> }>;
        cookies?: Record<string, { value: string }>;
      } = {},
    ) =>
      handler({
        request: {
          ...(extra.method ? { method: extra.method } : {}),
          uri,
          querystring: extra.querystring ?? {},
          headers: { host: { value: host }, ...headers },
          cookies: extra.cookies ?? {},
        },
      }).then((answer) => {
        // CloudFront answers 503 for a response it can't take: a `body` that's there but undefined.
        if ('statusCode' in answer && 'body' in answer && answer.body === undefined)
          throw new Error(`CloudFront rejects a ${answer.statusCode} with an undefined body`);
        return answer;
      }) as Promise<{
        statusCode?: number;
        headers: Record<string, { value: string }>;
        body?: string;
        uri?: string;
        querystring?: Record<string, unknown>;
        cookies?: Record<string, unknown>;
      }>;
    return { request, origins, originConfigs, originGroups };
  }

  it('answers the realtime config and passes WebSockets to AppSync', async () => {
    const entry: RealtimeEdgeEntry = {
      v: 1,
      o: 'rt.appsync.example',
      h: 'http.appsync.example',
      k: 'da2-key',
    };
    const pub: RouteRecord = { ...both, app: 'draw', rt: { n: 'draw--prod', m: 'p' } };
    const signed: RouteRecord = { ...both, app: 'notes', rt: { n: 'notes--prod', m: 's' } };
    const { request, origins, originConfigs } = edge({
      'draw.example.com': pub,
      'notes.example.com': signed,
      'shop.example.com': both,
      [REALTIME_KVS_KEY]: entry,
    });

    const config = await request('draw.example.com', REALTIME_PATH);
    expect(config.statusCode).toBe(200);
    expect(config.headers['cache-control']?.value).toBe('no-store');
    expect(JSON.parse(config.body!)).toEqual({
      v: 1,
      host: 'http.appsync.example',
      namespace: 'draw--prod',
      subscribe: 'public',
      apiKey: 'da2-key',
    });
    // Signed-in stages never hand out the key.
    expect(JSON.parse((await request('notes.example.com', REALTIME_PATH)).body!)).toEqual({
      v: 1,
      host: 'http.appsync.example',
      namespace: 'notes--prod',
      subscribe: 'signed-in',
    });

    // CloudFront strips `Upgrade` before functions run, so the handshake is recognized by its key.
    const ws = await request('draw.example.com', REALTIME_PATH, {
      'sec-websocket-key': { value: 'abc==' },
      authorization: { value: 'x' },
    });
    expect(ws.uri).toBe('/event/realtime');
    expect(ws.headers.authorization).toBeUndefined();
    expect(origins).toEqual(['rt.appsync.example']);
    expect(originConfigs[0]).toMatchObject({ originAccessControlConfig: { enabled: false } });

    // No realtime on the stage: the path is the server's like any other platform path.
    await request('shop.example.com', REALTIME_PATH);
    expect(origins).toEqual(['rt.appsync.example', 'fn.example']);
  });

  it('rewrites public store files into the storage origin without query, cookies or credentials', async () => {
    const atlas: RouteRecord = { ...both, app: 'atlas', p: ['snapshots'] };
    const { request, origins } = edge({ 'atlas.example.com': atlas });
    const res = await request(
      'atlas.example.com',
      `${STORAGE_PATH}snapshots/fires.json`,
      { authorization: { value: 'Bearer x' } },
      {
        querystring: { 'response-content-type': { value: 'text/html' } },
        cookies: { session: { value: 's' } },
      },
    );
    expect(res.statusCode).toBeUndefined();
    expect(res.uri).toBe('/atlas/prod/snapshots/fires.json');
    expect(res.querystring).toEqual({});
    expect(res.cookies).toEqual({});
    expect(res.headers.authorization).toBeUndefined();
    // The behavior's own origin: no switch.
    expect(origins).toEqual([]);
    // Its own cache key: the server of a server-only app gets the same path unchanged.
    expect(res.headers['x-platform-host']?.value).toBe(STORAGE_CACHE_HOST);
    expect((await request('atlas.example.com', `${STORAGE_PATH}uploads/a.json`)).statusCode).toBe(404);
    expect((await request('atlas.example.com', `${STORAGE_PATH}snapshots/../x`)).statusCode).toBe(404);
  });

  it('keeps a public file and a server response for the same path apart in the cache', async () => {
    const feeds: RouteRecord = { v: 1, app: 'feeds', stage: 'prod', d: 'd1', o: 'fn.example', p: ['out'] };
    const { request } = edge({ 'feeds.example.com': feeds });
    const file = await request('feeds.example.com', `${STORAGE_PATH}out/a.json`);
    const server = await request('feeds.example.com', '/feeds/prod/out/a.json');
    // CloudFront keys its cache on the URI and x-platform-host, not the behavior or origin.
    expect(file.uri).toBe(server.uri);
    expect(file.headers['x-platform-host']?.value).toBe(STORAGE_CACHE_HOST);
    expect(server.headers['x-platform-host']?.value).toBe('feeds.example.com');
    // A client can't pick the storage key for the server: the router sets the header.
    const forged = await request('feeds.example.com', '/feeds/prod/out/a.json', {
      'x-platform-host': { value: STORAGE_CACHE_HOST },
    });
    expect(forged.headers['x-platform-host']?.value).toBe('feeds.example.com');
  });

  it('calls a request-mode server with the stage’s secret instead of OAC', async () => {
    const quiet: RouteRecord = { ...both, app: 'quiet', o: 'abc.lambda-url.example', c: 'r', k: 'secret-1' };
    const { request, origins, originConfigs } = edge({
      'quiet.example.com': quiet,
      'shop.example.com': both,
    });

    const res = await request('quiet.example.com', '/api/todos', {
      [ORIGIN_HEADER]: { value: 'forged' },
    });
    expect(origins).toEqual(['abc.lambda-url.example']);
    expect(originConfigs[0]).toMatchObject({
      originAccessControlConfig: { enabled: false },
      customHeaders: { [ORIGIN_HEADER]: 'secret-1' },
      // CloudFront's default (5 s) would make a call after a short pause open a new connection.
      timeouts: { readTimeout: 60, keepAliveTimeout: ORIGIN_KEEPALIVE_SECONDS },
    });
    // A viewer's copy never reaches the server; the origin's custom header carries the secret.
    expect(res.headers[ORIGIN_HEADER]).toBeUndefined();
    expect(res.headers['x-platform-host']?.value).toBe('quiet.example.com');

    // A Web Function endpoint keeps OAC, and gets no secret either.
    const instance = await request('shop.example.com', '/api/todos', { [ORIGIN_HEADER]: { value: 'x' } });
    expect(instance.headers[ORIGIN_HEADER]).toBeUndefined();
    expect(originConfigs[1]).toMatchObject({
      originAccessControlConfig: { enabled: true, originType: 'lambda' },
      timeouts: { readTimeout: 60, keepAliveTimeout: ORIGIN_KEEPALIVE_SECONDS },
    });
    expect(originConfigs[1]).not.toHaveProperty('customHeaders');
  });

  it('hands every server request the viewer’s Authorization in its own header, in both modes', async () => {
    const quiet: RouteRecord = { ...both, app: 'quiet', o: 'abc.lambda-url.example', c: 'r', k: 'secret-1' };
    const { request, originConfigs } = edge({ 'quiet.example.com': quiet, 'shop.example.com': both });
    const bearer = { authorization: { value: 'Bearer orbit_at_123' } };
    for (const host of ['quiet.example.com', 'shop.example.com']) {
      const res = await request(host, '/api/todos', {
        ...bearer,
        [VIEWER_AUTHORIZATION_HEADER]: { value: 'Bearer forged' },
      });
      // OAC signs into Authorization; the copy is what the server reads. It stays in
      // Authorization too, for servers on an SDK from before the copy, and for the cache key.
      expect(res.headers[VIEWER_AUTHORIZATION_HEADER]?.value).toBe('Bearer orbit_at_123');
      expect(res.headers.authorization?.value).toBe('Bearer orbit_at_123');
      // A viewer's own copy without an Authorization never reaches a server.
      const forged = await request(host, '/__platform/realtime/token', {
        [VIEWER_AUTHORIZATION_HEADER]: { value: 'Bearer forged' },
      });
      expect(forged.headers[VIEWER_AUTHORIZATION_HEADER]).toBeUndefined();
      expect(forged.headers.authorization).toBeUndefined();
    }
    expect(originConfigs.map((c) => (c.originAccessControlConfig as { enabled: boolean }).enabled)).toEqual([
      false,
      false,
      true,
      true,
    ]);
    // Files never get it.
    const file = await request('shop.example.com', '/index.html', bearer);
    expect(file.headers.authorization).toBeUndefined();
    expect(file.headers[VIEWER_AUTHORIZATION_HEADER]).toBeUndefined();
  });

  it('answers 404 for realtime until the platform entry exists', async () => {
    const { request } = edge({ 'draw.example.com': { ...both, rt: { n: 'draw--prod', m: 'p' } } });
    expect((await request('draw.example.com', REALTIME_PATH)).statusCode).toBe(404);
  });

  it('answers health from the route when the stage has no server', async () => {
    const site: RouteRecord = { v: 1, app: 'docs', stage: 'prod', d: 'd7', s: 'docs/prod/d7', spa: 1 };
    const { request, origins } = edge({ 'docs.example.com': site, 'shop.example.com': both });

    const res = await request('docs.example.com', HEALTH_PATH);
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']?.value).toBe('no-store');
    expect(JSON.parse(res.body!)).toEqual({ ok: true, app: 'docs', stage: 'prod', revision: 'd7' });

    expect((await request('docs.example.com', '/about')).uri).toBe('/docs/prod/d7/index.html');
    expect((await request('docs.example.com', '/__platform/auth/me')).statusCode).toBe(404);
    expect((await request('nothing.example.com', HEALTH_PATH)).statusCode).toBe(404);
    // A stage with a server answers health from the server.
    expect((await request('shop.example.com', HEALTH_PATH)).statusCode).toBeUndefined();
    expect(origins).toEqual(['fn.example']);
  });

  it('serves an alias from the app’s own route: files share its cache entries, servers see the alias', async () => {
    const { request, origins } = edge({
      'shop.example.com': both,
      'www.example.com': { v: 1, a: 'shop.example.com' },
      'old.example.com': { v: 1, a: 'gone.example.com' },
    });
    const file = await request('www.example.com', '/assets/app.js');
    expect(file.uri).toBe('/a/prod/d1/assets/app.js');
    expect(file.headers['x-platform-host']?.value).toBe('shop.example.com');
    const api = await request('www.example.com', '/api/todos');
    expect(api.headers['x-platform-host']?.value).toBe('www.example.com');
    expect(origins).toEqual(['fn.example']);
    // An alias of a host nothing serves.
    expect((await request('old.example.com', '/')).statusCode).toBe(404);
  });

  it('redirects a host, keeping the path and the query as the viewer sent it', async () => {
    const { request } = edge({ 'example.com': { v: 1, x: 'www.example.com' } });
    const res = await request(
      'example.com',
      '/projects/',
      {},
      {
        querystring: {
          q: { value: 'a%20b' },
          tag: { value: 'x', multiValue: [{ value: 'x' }, { value: 'y' }] },
          flag: { value: '' },
        },
      },
    );
    expect(res.statusCode).toBe(301);
    expect(res.headers.location?.value).toBe('https://www.example.com/projects/?q=a%20b&tag=x&tag=y&flag');
    expect((await request('example.com', HEALTH_PATH)).headers.location?.value).toBe(
      `https://www.example.com${HEALTH_PATH}`,
    );
  });

  it('serves the agent from the sites bucket under one cache entry for every host', async () => {
    const measured: RouteRecord = { ...both, an: {} };
    const { request, origins, originGroups } = edge({
      'shop.example.com': measured,
      'docs.example.com': { v: 1, app: 'docs', stage: 'prod', d: 'd7', s: 'docs/prod/d7', spa: 1, an: {} },
      'plain.example.com': both,
    });
    const res = await request(
      'shop.example.com',
      agentPath('3f9a0c1d'),
      { authorization: { value: 'Bearer x' }, [HOST_HEADER]: { value: 'forged' } },
      { method: 'GET', querystring: { v: { value: '2' } }, cookies: { __plat_id: { value: 'jwt' } } },
    );
    expect(res.statusCode).toBeUndefined();
    expect(res.uri).toBe('/_platform/page.3f9a0c1d.js');
    expect(res.headers[HOST_HEADER]?.value).toBe(AGENT_CACHE_HOST);
    expect(res.headers.authorization).toBeUndefined();
    expect(res.querystring).toEqual({});
    expect(res.cookies).toEqual({});
    const other = await request('docs.example.com', agentPath('3f9a0c1d'), {}, { method: 'GET' });
    expect(other.uri).toBe(res.uri);
    expect(other.headers[HOST_HEADER]?.value).toBe(AGENT_CACHE_HOST);
    // The sites bucket is the default behavior's origin; the file always exists, so no failover.
    expect(origins).toEqual([]);
    expect(originGroups).toEqual([]);
    expect(
      (await request('plain.example.com', agentPath('3f9a0c1d'), {}, { method: 'GET' })).statusCode,
    ).toBe(404);
  });

  it('passes beacons to the ingest with its secret and the route’s stage, never the viewer’s', async () => {
    const entry: AnalyticsKvsEntry = { o: 'ingest.lambda-url.example', k: 'ingest-secret' };
    const { request, origins, originConfigs } = edge({
      'shop.example.com': { ...both, an: { r: 0.25 } },
      'docs.example.com': { v: 1, app: 'docs', stage: 'pr-4', d: 'd7', s: 'docs/pr-4/d7', spa: 1, an: {} },
      'www.example.com': { v: 1, a: 'shop.example.com' },
      [ANALYTICS_KVS_KEY]: entry,
    });
    const forged = {
      [ANALYTICS_ORIGIN_HEADER]: { value: 'guess' },
      [ANALYTICS_APP_HEADER]: { value: 'other' },
      [ANALYTICS_STAGE_HEADER]: { value: 'prod' },
      [ANALYTICS_REPLAY_HEADER]: { value: '1' },
    };
    const res = await request('shop.example.com', BEACON_PATH, forged, {
      method: 'POST',
      cookies: { __plat_id: { value: 'jwt' } },
    });
    expect(res.statusCode).toBeUndefined();
    expect(res.uri).toBe(BEACON_PATH);
    // CloudFront answers 502 when a viewer header has the name of a custom origin header.
    for (const name of Object.keys(forged)) expect(res.headers[name], name).toBeUndefined();
    // The ingest reads the session cookie.
    expect(res.cookies).toEqual({ __plat_id: { value: 'jwt' } });
    expect(origins).toEqual(['ingest.lambda-url.example']);
    expect(originConfigs[0]).toMatchObject({
      originAccessControlConfig: { enabled: false },
      customHeaders: {
        [ANALYTICS_ORIGIN_HEADER]: 'ingest-secret',
        [ANALYTICS_APP_HEADER]: 'a',
        [ANALYTICS_STAGE_HEADER]: 'prod',
        [ANALYTICS_REPLAY_HEADER]: '0.25',
      },
    });

    // Replay chunks keep their query; a stage that records nothing sends no share.
    const frames = await request(
      'docs.example.com',
      REPLAY_PATH,
      {},
      {
        method: 'POST',
        querystring: { sid: { value: '0123456789abcdef' }, seq: { value: '3' } },
      },
    );
    expect(frames.querystring).toEqual({ sid: { value: '0123456789abcdef' }, seq: { value: '3' } });
    expect(originConfigs[1]).toMatchObject({
      customHeaders: { [ANALYTICS_APP_HEADER]: 'docs', [ANALYTICS_STAGE_HEADER]: 'pr-4' },
    });
    expect(originConfigs[1]?.customHeaders).not.toHaveProperty(ANALYTICS_REPLAY_HEADER);
    expect(originConfigs[1]).toMatchObject({ timeouts: { keepAliveTimeout: ORIGIN_KEEPALIVE_SECONDS } });

    // An alias's beacons belong to the app it serves.
    await request('www.example.com', BEACON_PATH, {}, { method: 'POST' });
    expect(originConfigs[2]).toMatchObject({ customHeaders: { [ANALYTICS_APP_HEADER]: 'a' } });
    expect((await request('shop.example.com', BEACON_PATH, {}, { method: 'GET' })).statusCode).toBe(404);
  });

  it('answers 404 for beacons until the platform entry exists', async () => {
    const { request, origins } = edge({ 'shop.example.com': { ...both, an: {} } });
    expect((await request('shop.example.com', BEACON_PATH, {}, { method: 'POST' })).statusCode).toBe(404);
    expect(origins).toEqual([]);
  });

  it('keys a file’s cache entry on its path alone, whatever the query', async () => {
    const { request } = edge({ 'shop.example.com': both });
    const page = await request(
      'shop.example.com',
      '/apps/shop',
      {},
      { method: 'GET', querystring: { range: { value: '24h' }, 'response-content-type': { value: 'x' } } },
    );
    expect(page.uri).toBe('/a/prod/d1/index.html');
    expect(page.querystring).toEqual({});
    // A server still gets the query the viewer sent.
    const api = await request('shop.example.com', '/api/todos', {}, { querystring: { q: { value: '1' } } });
    expect(api.querystring).toEqual({ q: { value: '1' } });
  });

  it('pairs a file with the not-found origin, for the requests CloudFront fails over', async () => {
    const site: RouteRecord = { v: 1, app: 'docs', stage: 'prod', d: 'd7', s: 'docs/prod/d7', spa: 0 };
    const pub: RouteRecord = { ...both, p: ['public'] };
    const { request, originGroups } = edge({ 'docs.example.com': site, 'shop.example.com': pub });
    await request('docs.example.com', '/missing', {}, { method: 'GET' });
    await request('docs.example.com', '/missing.png', {}, { method: 'HEAD' });
    expect(originGroups).toEqual([
      { originIds: ['sites', 'not-found'], failoverCriteria: { statusCodes: [403, 404] } },
      { originIds: ['sites', 'not-found'], failoverCriteria: { statusCodes: [403, 404] } },
    ]);
    await request('docs.example.com', '/form', {}, { method: 'POST' });
    await request('shop.example.com', '/api/todos', {}, { method: 'GET' });
    await request('shop.example.com', `${STORAGE_PATH}public/a.png`, {}, { method: 'GET' });
    expect(originGroups).toHaveLength(2);
  });

  describe('access', () => {
    const key = 'access-key-for-tests';
    const gated: RouteRecord = { ...both, app: 'shop', stage: 'pr-3', d: 'd1', pk: 'pin-key', g: key };
    const routes = {
      'shop--pr-3.example.com': gated,
      'open.example.com': { ...both, app: 'open' },
      'alias.example.com': { v: 1 as const, a: 'shop--pr-3.example.com' },
    };
    const now = () => Math.floor(Date.now() / 1000);
    const page = {
      accept: { value: 'text/html,application/xhtml+xml' },
      'sec-fetch-mode': { value: 'navigate' },
    };
    const cookie = async (expires = now() + 3600, k = key) => ({
      [ACCESS_COOKIE]: { value: await signAccessCookie(k, expires) },
    });
    type Answer = {
      statusCode?: number;
      headers: Record<string, { value: string }>;
      body?: string;
      uri?: string;
    };
    type WithCookies = Answer & { cookies?: Record<string, { value: string; attributes: string }> };

    it('sends a page load without access to the console, and refuses anything else', async () => {
      const { request, origins } = edge(routes);
      const load = await request('shop--pr-3.example.com', '/notes', page, {
        querystring: { q: { value: 'a%20b' } },
      });
      expect(load.statusCode).toBe(302);
      expect(load.headers.location?.value).toBe(
        `https://platform.example.com${CONSOLE_ACCESS_PATH}?to=${encodeURIComponent('https://shop--pr-3.example.com/notes?q=a%20b')}`,
      );
      expect(load.headers['cache-control']?.value).toBe('no-store');
      const api = await request('shop--pr-3.example.com', '/api/notes');
      expect([api.statusCode, api.body]).toEqual([401, 'Sign in to open shop--pr-3.example.com.']);
      // A file, the server's routes and public stores alike.
      expect((await request('shop--pr-3.example.com', '/assets/app.js')).statusCode).toBe(401);
      expect((await request('shop--pr-3.example.com', `${STORAGE_PATH}public/a.png`)).statusCode).toBe(401);
      expect(origins).toEqual([]);
      // Health stays open, and a stage without a key is everyone's.
      expect((await request('shop--pr-3.example.com', HEALTH_PATH)).uri).toBe(HEALTH_PATH);
      expect((await request('open.example.com', '/api/notes')).statusCode).toBeUndefined();
    });

    it('serves requests with a cookie signed with the stage’s key, which no origin sees', async () => {
      const { request, origins } = edge(routes);
      const api = (await request(
        'shop--pr-3.example.com',
        '/api/notes',
        {},
        { cookies: await cookie() },
      )) as Answer & {
        cookies: Record<string, unknown>;
      };
      expect(api.statusCode).toBeUndefined();
      expect(api.cookies[ACCESS_COOKIE]).toBeUndefined();
      expect(origins).toEqual(['fn.example']);
      // Through an alias of its host too.
      expect(
        (await request('alias.example.com', '/api/notes', {}, { cookies: await cookie() })).statusCode,
      ).toBeUndefined();
      // An access token for a script, which outlasts the cookie a sign-in sets.
      const token = await cookie(now() + ACCESS_TOKEN_MAX_SECONDS);
      expect(
        (await request('shop--pr-3.example.com', '/api/notes', {}, { cookies: token })).statusCode,
      ).toBeUndefined();
      // Expired, signed with another key, or forged.
      for (const cookies of [
        await cookie(now() - 1),
        await cookie(now() + 3600, 'old-key'),
        { [ACCESS_COOKIE]: { value: `${now() + 3600}.forged` } },
      ])
        expect((await request('shop--pr-3.example.com', '/api/notes', {}, { cookies })).statusCode).toBe(401);
    });

    it('lets a valid deployment pin through, as the deploy’s own tests need', async () => {
      const { request } = edge(routes);
      const value = await signDeploymentPin('pin-key', { deployment: 'd2', expires: now() + 600 });
      const pinned = await request('shop--pr-3.example.com', '/api/notes', {
        [DEPLOYMENT_HEADER]: { value },
      });
      expect(pinned.statusCode).toBeUndefined();
      const forged = await request('shop--pr-3.example.com', '/api/notes', {
        [DEPLOYMENT_HEADER]: { value: `${value}x` },
      });
      expect(forged.statusCode).toBe(401);
    });

    it('turns a grant for this host into the cookie, going on to a path here', async () => {
      const { request } = edge(routes);
      const grant = await signAccessGrant(key, 'shop--pr-3.example.com', now() + 60);
      const admitted = (await request(
        'shop--pr-3.example.com',
        ACCESS_PATH,
        {},
        {
          querystring: { g: { value: grant }, to: { value: encodeURIComponent('/notes?q=a b') } },
        },
      )) as WithCookies;
      expect(admitted.statusCode).toBe(302);
      expect(admitted.headers.location?.value).toBe('/notes?q=a%20b');
      const set = admitted.cookies?.[ACCESS_COOKIE];
      expect(set?.attributes).toBe(
        `Path=/; Max-Age=${ACCESS_COOKIE_SECONDS}; Secure; HttpOnly; SameSite=Lax`,
      );
      // The cookie it set opens the stage.
      const api = await request(
        'shop--pr-3.example.com',
        '/api/notes',
        {},
        { cookies: { [ACCESS_COOKIE]: { value: set!.value } } },
      );
      expect(api.statusCode).toBeUndefined();

      // Never off this host, whatever `to` says.
      for (const to of ['https://evil.example/', '//evil.example/', '/\\evil.example', 'notes'])
        expect(
          (
            await request(
              'shop--pr-3.example.com',
              ACCESS_PATH,
              {},
              {
                querystring: { g: { value: grant }, to: { value: encodeURIComponent(to) } },
              },
            )
          ).headers.location?.value,
        ).toMatch(/^\/(?!\/)/);
      // A grant for another host, an old one, one good for too long, or another key's: refused.
      for (const g of [
        await signAccessGrant(key, 'other.example.com', now() + 60),
        await signAccessGrant(key, 'shop--pr-3.example.com', now() - 1),
        await signAccessGrant(key, 'shop--pr-3.example.com', now() + 3600),
        await signAccessGrant('old-key', 'shop--pr-3.example.com', now() + 60),
      ]) {
        const refused = (await request(
          'shop--pr-3.example.com',
          ACCESS_PATH,
          {},
          {
            querystring: { g: { value: g }, to: { value: '/' } },
          },
        )) as WithCookies;
        expect([refused.statusCode, refused.cookies]).toEqual([403, undefined]);
      }
      // A stage no longer protected just goes on.
      const open = (await request(
        'open.example.com',
        ACCESS_PATH,
        {},
        {
          querystring: { g: { value: grant }, to: { value: '/x' } },
        },
      )) as WithCookies;
      expect([open.statusCode, open.headers.location?.value, open.cookies]).toEqual([302, '/x', undefined]);
    });

    it('clears the cookie and signs out at the console', async () => {
      const { request } = edge(routes);
      const out = (await request('shop--pr-3.example.com', ACCESS_SIGNOUT_PATH)) as WithCookies;
      expect(out.headers.location?.value).toBe(
        `https://platform.example.com${CONSOLE_ACCESS_PATH}/signout?to=${encodeURIComponent('https://shop--pr-3.example.com/')}`,
      );
      expect(out.cookies?.[ACCESS_COOKIE]).toEqual({
        value: '',
        attributes: 'Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax',
      });
    });

    it('protects the stages a policy names, and admits addresses and domains', () => {
      expect(
        ['none', 'previews', 'all'].map((p) => [
          stageProtected(p as AccessProtect, 'prod'),
          stageProtected(p as AccessProtect, 'pr-1'),
        ]),
      ).toEqual([
        [false, false],
        [false, true],
        [true, true],
      ]);
      expect(stageProtected(undefined, 'pr-1')).toBe(false);
      const list = ['ana@example.com', '@team.example'];
      expect(
        ['Ana@Example.com', 'bo@team.example', 'bo@sub.team.example', 'bo@example.com'].map((e) =>
          emailAllowed(list, e),
        ),
      ).toEqual([true, true, false, false]);
      expect(
        ['a@b.co', '@b.co', 'a@b', 'A@b.co', 'a b@c.co'].map((e) => ACCESS_EMAIL_PATTERN.test(e)),
      ).toEqual([true, true, false, false, false]);
    });
  });

  describe('sign-in at the edge (auth.required)', () => {
    const stageKey = 'c3RhZ2Uta2V5LWZvci10ZXN0cy1vbmx5LTAxMjM0NTY3';
    const now = () => Math.floor(Date.now() / 1000);
    const page = {
      accept: { value: 'text/html,application/xhtml+xml' },
      'sec-fetch-mode': { value: 'navigate' },
    };
    type Answer = {
      statusCode?: number;
      headers: Record<string, { value: string }>;
      body?: string;
      uri?: string;
      cookies?: Record<string, unknown>;
    };
    const setup = async () => {
      const key = await edgeSessionKey(stageKey);
      const signedIn: RouteRecord = { ...both, app: 'shop', d: 'd1', pk: 'pin-key', u: key };
      const routes = {
        'shop.example.com': signedIn,
        'www.shop.example': { v: 1 as const, a: 'shop.example.com' },
        'team.example.com': { ...signedIn, app: 'team', g: 'access-key' },
      };
      const cookie = async (expires = now() + 3600, k = key) => ({
        [SESSION_COOKIE]: { value: await signSessionCookie(k, expires) },
      });
      return { key, routes, cookie, ...edge(routes) };
    };

    it('sends a signed-out page load to the app’s sign-in, and answers the server’s requests with the platform’s 401', async () => {
      const { request, origins } = await setup();
      const load = await request('shop.example.com', '/search', page, {
        querystring: { q: { value: 'a%20b' } },
      });
      expect(load.statusCode).toBe(302);
      expect(load.headers.location?.value).toBe(
        `${AUTH_ROUTES.login}?redirect=${encodeURIComponent('/search?q=a%20b')}`,
      );
      expect(load.headers['cache-control']?.value).toBe('no-store');
      const api = await request('shop.example.com', '/api/notes');
      expect(api.statusCode).toBe(401);
      expect(api.headers['content-type']?.value).toBe('application/json');
      expect(JSON.parse(api.body!)).toEqual(UNAUTHORIZED_BODY);
      // A POST is never sent to sign in.
      expect((await request('shop.example.com', '/api/notes', page, { method: 'POST' })).statusCode).toBe(
        401,
      );
      // The SPA's page, and `index.html` asked for by name.
      expect((await request('shop.example.com', '/index.html')).statusCode).toBe(401);
      expect(origins).toEqual([]);
    });

    it('serves files other than pages, and the platform’s own paths, to anyone', async () => {
      const { request, origins } = await setup();
      // Browsers fetch a manifest without cookies, and anyone may make an account to get the rest.
      for (const file of ['/assets/app.js', '/manifest.webmanifest', '/icon-192.png'])
        expect((await request('shop.example.com', file)).uri).toBe(`/a/prod/d1${file}`);
      // Sign-in itself, health and the rest of /__platform/ are the server's (or the router's) to answer.
      for (const path of [AUTH_ROUTES.login, AUTH_ROUTES.callback, HEALTH_PATH])
        expect((await request('shop.example.com', path, page)).statusCode).toBeUndefined();
      expect(origins).toEqual(['fn.example', 'fn.example', 'fn.example']);
    });

    it('passes a server request with credentials of its own to the server, but never a page', async () => {
      const { request, origins } = await setup();
      const bearer = { authorization: { value: 'Bearer native-token' } };
      const api = await request('shop.example.com', '/api/notes', bearer);
      expect(api.statusCode).toBeUndefined();
      expect(api.headers[VIEWER_AUTHORIZATION_HEADER]?.value).toBe('Bearer native-token');
      expect(origins).toEqual(['fn.example']);
      expect((await request('shop.example.com', '/settings', { ...page, ...bearer })).statusCode).toBe(302);
    });

    it('serves requests with a cookie signed with the stage’s key, which no origin sees', async () => {
      const { request, cookie, key } = await setup();
      const api = (await request(
        'shop.example.com',
        '/api/notes',
        {},
        { cookies: await cookie() },
      )) as Answer;
      expect(api.statusCode).toBeUndefined();
      expect(api.cookies?.[SESSION_COOKIE]).toBeUndefined();
      const home = await request('shop.example.com', '/', page, { cookies: await cookie() });
      expect(home.uri).toBe('/a/prod/d1/index.html');
      // Through an alias of its host too, whose sign-in is its own path.
      expect((await request('www.shop.example', '/', page, { cookies: await cookie() })).uri).toBe(
        '/a/prod/d1/index.html',
      );
      expect((await request('www.shop.example', '/', page)).headers.location?.value).toBe(
        `${AUTH_ROUTES.login}?redirect=%2F`,
      );
      // Expired, signed with another key, forged, or an access cookie made with this key.
      for (const cookies of [
        await cookie(now() - 1),
        await cookie(now() + 3600, await edgeSessionKey('b3RoZXItc3RhZ2Uta2V5LTAxMjM0NTY3ODlhYmNkZWY')),
        { [SESSION_COOKIE]: { value: `${now() + 3600}.forged` } },
        { [SESSION_COOKIE]: { value: await signAccessCookie(key, now() + 3600) } },
      ])
        expect((await request('shop.example.com', '/api/notes', {}, { cookies })).statusCode).toBe(401);
    });

    it('isn’t opened by a pin, which names a build and not who’s signed in', async () => {
      const { request, cookie } = await setup();
      const value = await signDeploymentPin('pin-key', { deployment: 'd2', expires: now() + 600 });
      const pinned = await request('shop.example.com', '/', { ...page, [DEPLOYMENT_HEADER]: { value } });
      expect(pinned.statusCode).toBe(302);
      const signedIn = await request(
        'shop.example.com',
        '/',
        { ...page, [DEPLOYMENT_HEADER]: { value } },
        { cookies: await cookie() },
      );
      expect(signedIn.uri).toBe('/shop/prod/d2/index.html');
    });

    it('checks access first on a protected stage, then the sign-in', async () => {
      const { request, cookie } = await setup();
      // The router takes its cookies off the request it's given, so each request gets its own.
      const access = async () => ({
        [ACCESS_COOKIE]: { value: await signAccessCookie('access-key', now() + 3600) },
      });
      const noAccess = await request('team.example.com', '/', page, { cookies: await cookie() });
      expect(noAccess.headers.location?.value).toMatch(/^https:\/\/platform\.example\.com\/access\?to=/);
      const noSession = await request('team.example.com', '/', page, { cookies: await access() });
      expect(noSession.headers.location?.value).toBe(`${AUTH_ROUTES.login}?redirect=%2F`);
      const signedInWithAccess = await request('team.example.com', '/', page, {
        cookies: { ...(await access()), ...(await cookie()) },
      });
      expect(signedInWithAccess.uri).toBe('/a/prod/d1/index.html');
    });

    it('derives the key from the stage key, apart from its other secrets', async () => {
      const key = await edgeSessionKey(stageKey);
      expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(await edgeSessionKey(stageKey)).toBe(key);
      expect(key).not.toBe(await originSecret(stageKey));
      const value = await signSessionCookie(key, 1_900_000_000.7);
      expect(value).toMatch(/^1900000000\.[A-Za-z0-9_-]{43}$/);
    });

    it('is written only for builds whose server sets the cookie', () => {
      expect(EDGE_SESSION_MIN_SDK).toBe('0.13.0');
      expect(
        [undefined, '0.12.9', '0.13.0-rc.1', '0.13.0', '0.13.2', '1.0.0', 'workspace'].map(
          supportsEdgeSession,
        ),
      ).toEqual([false, false, false, true, true, true, false]);
    });
  });

  describe('deployment pins', () => {
    const key = 'pin-key-for-tests';
    const live: RouteRecord = {
      v: 1,
      app: 'shop',
      stage: 'prod',
      d: 'd1',
      o: 'live.lambda-url.example',
      c: 'r',
      k: 'secret-1',
      s: 'shop/prod/d1',
      r: ['/api/'],
      spa: 1,
      rt: { n: 'shop--prod', m: 'p' },
      p: ['public'],
      an: {},
      pk: key,
    };
    const later = Math.floor(Date.now() / 1000) + DEPLOYMENT_PIN_SECONDS;
    const signed = (over: { deployment?: string; server?: string; expires?: number; key?: string } = {}) =>
      signDeploymentPin(over.key ?? key, {
        deployment: over.deployment ?? 'd2',
        server: 'server' in over ? over.server : 'next.lambda-url.example',
        expires: over.expires ?? later,
      });
    const header = (value: string) => ({ [DEPLOYMENT_HEADER]: { value } });
    const routes = {
      'shop.example.com': live,
      'www.example.com': { v: 1 as const, a: 'shop.example.com' },
      [REALTIME_KVS_KEY]: { v: 1 as const, o: 'rt.appsync.example', h: 'http.appsync.example', k: 'da2-key' },
      [ANALYTICS_KVS_KEY]: { o: 'ingest.lambda-url.example', k: 'ingest-secret' },
    };

    it('signs `<deployment>.<expires>.<server>.<signature>`', async () => {
      const value = await signed();
      expect(value).toMatch(/^d2\.\d{10}\.next\.lambda-url\.example\.[A-Za-z0-9_-]{43}$/);
      const body = value.slice(0, value.lastIndexOf('.'));
      expect(value.slice(value.lastIndexOf('.') + 1)).toBe(
        nodeCrypto.createHmac('sha256', key).update(body).digest('base64url'),
      );
      expect(await signed({ server: undefined })).toMatch(/^d2\.\d{10}\.\.[A-Za-z0-9_-]{43}$/);
    });

    it('serves a pinned request the deployment’s files and server, the rest as the live route has it', async () => {
      const pinValue = await signed();
      const { request, origins, originConfigs } = edge(routes);
      const file = await request('shop.example.com', '/assets/app.js', header(pinValue));
      expect(file.uri).toBe('/shop/prod/d2/assets/app.js');
      // The same cache key the public route will use once it switches.
      expect(file.headers[HOST_HEADER]?.value).toBe('shop.example.com');
      expect(file.headers[DEPLOYMENT_HEADER]).toBeUndefined();
      expect((await request('shop.example.com', '/settings', header(pinValue))).uri).toBe(
        '/shop/prod/d2/index.html',
      );

      const api = await request('shop.example.com', '/api/todos', header(pinValue));
      expect(api.headers[DEPLOYMENT_HEADER]).toBeUndefined();
      expect(origins).toEqual(['next.lambda-url.example']);
      // The live route's mode and origin secret.
      expect(originConfigs[0]).toMatchObject({
        originAccessControlConfig: { enabled: false },
        customHeaders: { [ORIGIN_HEADER]: 'secret-1' },
      });
      await request('shop.example.com', HEALTH_PATH, header(pinValue));
      expect(origins).toEqual(['next.lambda-url.example', 'next.lambda-url.example']);

      // Stores, realtime and analytics are the router's own, from the live route.
      const file2 = await request('shop.example.com', `${STORAGE_PATH}public/a.png`, header(pinValue));
      expect(file2.uri).toBe('/shop/prod/public/a.png');
      expect(file2.headers[DEPLOYMENT_HEADER]).toBeUndefined();
      const rt = await request('shop.example.com', REALTIME_PATH, header(pinValue));
      expect(JSON.parse(rt.body!)).toMatchObject({ namespace: 'shop--prod', subscribe: 'public' });
      const ws = await request('shop.example.com', REALTIME_PATH, {
        ...header(pinValue),
        'sec-websocket-key': { value: 'abc==' },
      });
      expect(ws.headers[DEPLOYMENT_HEADER]).toBeUndefined();
      const agent = await request('shop.example.com', agentPath('3f9a0c1d'), header(pinValue), {
        method: 'GET',
      });
      expect(agent.uri).toBe('/_platform/page.3f9a0c1d.js');
      expect(agent.headers[DEPLOYMENT_HEADER]).toBeUndefined();
      const beacon = await request('shop.example.com', BEACON_PATH, header(pinValue), { method: 'POST' });
      expect(beacon.headers[DEPLOYMENT_HEADER]).toBeUndefined();
      expect(originConfigs.at(-1)).toMatchObject({
        customHeaders: { [ANALYTICS_APP_HEADER]: 'shop', [ANALYTICS_STAGE_HEADER]: 'prod' },
      });

      // Without the header: the live deployment.
      expect((await request('shop.example.com', '/assets/app.js')).uri).toBe('/shop/prod/d1/assets/app.js');
      await request('shop.example.com', '/api/todos');
      expect(origins.at(-1)).toBe('live.lambda-url.example');
    });

    it('pins through an alias, and a stage without a server answers health with the pinned deployment', async () => {
      const site: RouteRecord = {
        v: 1,
        app: 'docs',
        stage: 'prod',
        d: 'd7',
        s: 'docs/prod/d7',
        spa: 1,
        pk: key,
      };
      const { request, origins } = edge({ ...routes, 'docs.example.com': site });
      const pinValue = await signed();
      const www = await request('www.example.com', '/assets/app.js', header(pinValue));
      expect(www.uri).toBe('/shop/prod/d2/assets/app.js');
      await request('www.example.com', '/api/todos', header(pinValue));
      expect(origins).toEqual(['next.lambda-url.example']);

      const docs = header(await signed({ deployment: 'd8', server: undefined }));
      const health = await request('docs.example.com', HEALTH_PATH, docs);
      expect(JSON.parse(health.body!)).toEqual({ ok: true, app: 'docs', stage: 'prod', revision: 'd8' });
      expect((await request('docs.example.com', '/about', docs)).uri).toBe('/docs/prod/d8/index.html');
      const unpinned = JSON.parse((await request('docs.example.com', HEALTH_PATH)).body!) as {
        revision: string;
      };
      expect(unpinned.revision).toBe('d7');
    });

    it('keeps a pinned build’s server responses and the public route’s apart in the cache', async () => {
      const pinValue = await signed();
      const { request } = edge(routes);
      // CloudFront keys on the URI, the query and x-platform-host.
      const pinned = await request('shop.example.com', '/api/todos', header(pinValue));
      const publicApi = await request('shop.example.com', '/api/todos');
      expect(pinned.uri).toBe(publicApi.uri);
      expect(publicApi.headers[HOST_HEADER]?.value).toBe('shop.example.com');
      expect(pinned.headers[HOST_HEADER]?.value).toBe(`shop.example.com:${later}`);
      // The SDK reads the host without a port (`publicRequest`), so the server sees the same one.
      expect(pinned.headers[HOST_HEADER]?.value.replace(/:\d+$/, '')).toBe('shop.example.com');
      const alias = await request('www.example.com', '/api/todos', header(pinValue));
      expect(alias.headers[HOST_HEADER]?.value).toBe(`www.example.com:${later}`);
      // A pin of another build has entries of its own too.
      const other = await signed({ deployment: 'd3', expires: later + 60 });
      const third = await request('shop.example.com', '/api/todos', header(other));
      expect(third.headers[HOST_HEADER]?.value).toBe(`shop.example.com:${later + 60}`);
      // Files keep the key the public route will use: it names the deployment already.
      const file = await request('shop.example.com', '/assets/app.js', header(pinValue));
      expect([file.uri, file.headers[HOST_HEADER]?.value]).toEqual([
        '/shop/prod/d2/assets/app.js',
        'shop.example.com',
      ]);
      // An invalid pin is the public route's request, cache entry and all.
      const forged = await request('shop.example.com', '/api/todos', header(`${pinValue}x`));
      expect(forged.headers[HOST_HEADER]?.value).toBe('shop.example.com');
    });

    it('takes a browser’s pin from its cookie, which no origin sees', async () => {
      const pinValue = await signed();
      const { request, origins } = edge(routes);
      // A fresh object each time: the router deletes the pin from what it's given.
      const cookies = () => ({ [DEPLOYMENT_COOKIE]: { value: pinValue }, __plat_id: { value: 'jwt' } });
      const api = await request('shop.example.com', '/api/todos', {}, { cookies: cookies() });
      expect(origins).toEqual(['next.lambda-url.example']);
      expect(api.headers[HOST_HEADER]?.value).toBe(`shop.example.com:${later}`);
      // The app's own cookies go on as they came.
      expect(api.cookies).toEqual({ __plat_id: { value: 'jwt' } });
      expect((await request('shop.example.com', '/settings', {}, { cookies: cookies() })).uri).toBe(
        '/shop/prod/d2/index.html',
      );
      const beacon = await request(
        'shop.example.com',
        BEACON_PATH,
        {},
        { method: 'POST', cookies: cookies() },
      );
      expect(beacon.cookies).toEqual({ __plat_id: { value: 'jwt' } });

      const stale = { [DEPLOYMENT_COOKIE]: { value: await signed({ expires: 1 }) } };
      const ignored = await request('shop.example.com', '/api/todos', {}, { cookies: stale });
      expect(origins.at(-1)).toBe('live.lambda-url.example');
      expect(ignored.cookies).toEqual({});
    });

    it('calls a pinned instance-mode server with OAC, as the live route does', async () => {
      const instance: RouteRecord = { ...live, o: 'live.web.example', c: undefined, k: undefined };
      const { request, origins, originConfigs } = edge({ 'shop.example.com': instance });
      await request('shop.example.com', '/api/todos', header(await signed({ server: 'next.web.example' })));
      expect(origins).toEqual(['next.web.example']);
      expect(originConfigs[0]).toMatchObject({
        originAccessControlConfig: { enabled: true, originType: 'lambda' },
      });
      expect(originConfigs[0]).not.toHaveProperty('customHeaders');
    });

    it('ignores an expired, forged or malformed pin, and passes none on', async () => {
      const valid = await signed();
      const [d, exp, ...rest] = valid.split('.');
      const sig = rest.at(-1)!;
      const invalid = [
        await signed({ expires: Math.floor(Date.now() / 1000) - 1 }),
        await signed({ key: 'another-stage' }),
        // Tampered with: another deployment, server or expiry under the same signature.
        `d3.${exp}.${rest.slice(0, -1).join('.')}.${sig}`,
        `${d}.${exp}.evil.example.${sig}`,
        `${d}.${Number(exp) + 60}.${rest.join('.')}`,
        `${valid.slice(0, -1)}${valid.endsWith('A') ? 'B' : 'A'}`,
        `${valid}x`,
        '',
        'd2',
        `d2.${exp}`,
        `d2.${exp}.${sig}`,
        `.${exp}.next.lambda-url.example.${sig}`,
        `d2.soon.next.lambda-url.example.${sig}`,
      ];
      const { request, origins } = edge(routes);
      for (const value of invalid) {
        const file = await request('shop.example.com', '/assets/app.js', header(value));
        expect(file.uri, value).toBe('/shop/prod/d1/assets/app.js');
        expect(file.headers[DEPLOYMENT_HEADER], value).toBeUndefined();
        const api = await request('shop.example.com', '/api/todos', header(value));
        expect(api.headers[DEPLOYMENT_HEADER], value).toBeUndefined();
      }
      expect(new Set(origins)).toEqual(new Set(['live.lambda-url.example']));

      // A route without a key takes no pins at all.
      const { request: keyless } = edge({ 'shop.example.com': { ...live, pk: undefined } });
      const file = await keyless('shop.example.com', '/assets/app.js', header(valid));
      expect(file.uri).toBe('/shop/prod/d1/assets/app.js');
      expect(file.headers[DEPLOYMENT_HEADER]).toBeUndefined();
    });

    describe('pinnable', () => {
      const next = pinnedRoute(live, 'd2', 'next.lambda-url.example');

      it('pins a deployment whose route differs from what edges hold only in its build', () => {
        expect(next).toMatchObject({
          d: 'd2',
          s: 'shop/prod/d2',
          o: 'next.lambda-url.example',
          k: 'secret-1',
        });
        expect(pinnable([live], next)).toBe(true);
        // The route before it too, which edges may still hold.
        expect(pinnable([live, { ...live, d: 'd0', s: 'shop/prod/d0' }], next)).toBe(true);
        // A server on the live route's own place (the same build again).
        expect(pinnable([live], { ...next, o: live.o })).toBe(true);
        // Records read back from DynamoDB keep no key order.
        const reordered = Object.fromEntries(Object.entries(live).toReversed()) as RouteRecord;
        expect(pinnable([reordered], next)).toBe(true);
        const site: RouteRecord = {
          v: 1,
          app: 'docs',
          stage: 'prod',
          d: 'd7',
          s: 'docs/prod/d7',
          spa: 1,
          pk: key,
        };
        expect(pinnable([site], { ...site, d: 'd8', s: 'docs/prod/d8' })).toBe(true);
        // The same response headers: the edge reads them by host, so the live route's are the same set.
        const headed = { h: 2, hs: 'set1' };
        expect(pinnable([{ ...live, ...headed }], { ...next, ...headed })).toBe(true);
      });

      it('waits for the route otherwise', () => {
        const cases: Array<[string, ReadonlyArray<RouteRecord>, RouteRecord]> = [
          ['first deploy', [], next],
          ['no key', [live], { ...next, pk: undefined }],
          ['the live route has no key', [{ ...live, pk: undefined }], next],
          ['new key (a rollback)', [{ ...live, pk: 'other' }], next],
          ['server routes', [live], { ...next, r: ['/api/', '/rpc/'] }],
          ['spa', [live], { ...next, spa: 0 }],
          ['public stores', [live], { ...next, p: ['public', 'media'] }],
          ['realtime', [live], { ...next, rt: { n: 'shop--prod', m: 's' } }],
          ['analytics', [live], { ...next, an: { r: 0.1 } }],
          ['compute mode', [live], { ...next, c: undefined, k: undefined }],
          ['server added', [{ ...live, o: undefined, c: undefined, k: undefined }], next],
          ['server dropped', [live], { ...next, o: undefined, c: undefined, k: undefined, r: undefined }],
          ['files dropped', [live], { ...next, s: undefined, spa: undefined }],
          ['files elsewhere', [live], { ...next, s: 'shop/prod/other' }],
          ['the route before it differs', [live, { ...live, d: 'd0', s: 'shop/prod/d0', spa: 0 }], next],
          // A pinned request gets the header set of the route its edge holds.
          ['response headers added', [live], { ...next, h: 1, hs: 'set1' }],
          ['response headers changed', [{ ...live, h: 1, hs: 'set1' }], { ...next, h: 1, hs: 'set2' }],
        ];
        for (const [what, served, record] of cases) expect(pinnable(served, record), what).toBe(false);
      });
    });
  });
});

describe('hosts', () => {
  const hosts = {
    'www.example.com': { app: 'site' },
    'example.com': { redirect: 'www.example.com' },
    'old.example.com': { redirect: 'shop.example.com' },
    'home.example.com': { app: 'site' },
  } as const;

  it('makes a route-store entry of each, which no route record looks like', () => {
    expect(hostRecords(hosts, 'example.com')).toEqual({
      'www.example.com': { v: 1, a: 'site.example.com' },
      'example.com': { v: 1, x: 'www.example.com' },
      'old.example.com': { v: 1, x: 'shop.example.com' },
      'home.example.com': { v: 1, a: 'site.example.com' },
    });
    expect(isHostRecord({ v: 1, a: 'site.example.com' })).toBe(true);
    expect(isHostRecord({ v: 1, x: 'www.example.com' })).toBe(true);
    expect(isHostRecord({ v: 1, app: 'a', stage: 'prod', d: 'd1', s: 'a/prod/d1' })).toBe(false);
    expect(isHostRecord({ v: 1, o: 'rt', h: 'http', k: 'key' })).toBe(false);
    expect(hostRecords(undefined, 'example.com')).toEqual({});
  });

  it('gives an app its hosts in order, the first as what it calls itself on prod', () => {
    expect(hostsOf(hosts, 'site')).toEqual(['www.example.com', 'home.example.com']);
    expect(hostsOf(hosts, 'shop')).toEqual([]);
    expect(appHost({ hosts }, 'site', 'prod', 'site.example.com')).toBe('www.example.com');
    expect(appHost({ hosts }, 'site', 'pr-3', 'site--pr-3.example.com')).toBe('site--pr-3.example.com');
    expect(appHost({}, 'site', 'prod', 'site.example.com')).toBe('site.example.com');
  });

  it('finds the stage a host’s traffic belongs to', () => {
    expect(resolveHost('WWW.example.com:443', 'example.com', hosts)).toEqual({ app: 'site', stage: 'prod' });
    expect(resolveHost('example.com', 'example.com', hosts)).toEqual({ app: 'site', stage: 'prod' });
    expect(resolveHost('old.example.com', 'example.com', hosts)).toEqual({ app: 'shop', stage: 'prod' });
    expect(resolveHost('shop--pr-2.example.com', 'example.com', hosts)).toEqual({
      app: 'shop',
      stage: 'pr-2',
    });
    expect(resolveHost('example.com', 'example.com', undefined)).toBeNull();
    expect(hostLabels(hosts, 'example.com')).toEqual(['www', 'old', 'home']);
  });
});

describe('telemetry', () => {
  it('computes percentiles from fixed buckets, linear inside the bucket that holds them', () => {
    const hist = Array.from({ length: 13 }, () => 0);
    for (const ms of [3, 8, 40, 40, 90, 200, 400, 900, 2000, 20000]) hist[latencyBucket(ms)]!++;
    // Rank 2.5 of 10 is a quarter into the 25–50ms bucket's two requests.
    expect(percentile(hist, 25)).toBe(31);
    expect(percentile(hist, 50)).toBe(100);
    expect(percentile(hist, 95)).toBe(20000);
    // The first bucket starts at 0.
    expect(percentile([4], 50)).toBe(3);
    // Requests spread over a bucket read in between its bounds, not at its top.
    const spread = Array.from({ length: 13 }, () => 0);
    spread[latencyBucket(300)] = 100;
    expect(percentile(spread, 50)).toBe(375);
    expect(percentile(spread, 95)).toBe(488);
    expect(percentile(spread, 99)).toBe(498);
    // The open-ended last bucket has no upper bound, so its lower one stands.
    const overflow = Array.from({ length: 13 }, () => 0);
    overflow[latencyBucket(40_000)] = 2;
    expect(percentile(overflow, 99)).toBe(30000);
    expect(percentile([], 50)).toBeNull();
    expect(percentile([0, 0], 50)).toBeNull();
    // A lone run whose duration was kept is that duration; more runs, or none kept, interpolate.
    const one = Array.from({ length: 13 }, () => 0);
    one[latencyBucket(520)] = 1;
    expect(durationPercentile(one, 95, 520)).toBe(520);
    expect(durationPercentile(one, 95, undefined)).toBe(975);
    one[latencyBucket(610)]! += 1;
    expect(durationPercentile(one, 95, 1130)).toBe(975);
    expect(durationPercentile([], 95, 0)).toBeNull();
    // A chart's bucket of a handful of requests plots no percentile; twenty are enough.
    expect(bucketPercentile(hist, 50)).toBeNull();
    const twenty = spread.map((c) => c / 5);
    expect(bucketPercentile(twenty, 50)).toBe(375);
    // A p99 needs a request above it: of twenty it is the slowest one, so it waits for a hundred.
    expect(percentileMinRequests(95)).toBe(20);
    expect(percentileMinRequests(99)).toBe(100);
    expect(bucketPercentile(twenty, 99)).toBeNull();
    expect(bucketPercentile(spread, 99)).toBe(498);
  });
  it('groups similar errors', () => {
    const a = errorFingerprint('Error', 'user 123 not found', 'Error\n    at handler (/app/src/x.ts:1:2)');
    const b = errorFingerprint('Error', 'user 456 not found', 'Error\n    at handler (/app/src/x.ts:9:9)');
    expect(a).toBe(b);
  });
  it('groups errors that differ only in the ARNs they name', () => {
    const denied = (action: string, param: string) =>
      `User: arn:aws:sts::111122223333:assumed-role/platform-control-plane/platform--prod is not authorized to perform: ${action} on resource: arn:aws:ssm:us-east-1:111122223333:parameter/platform/apps/atlas/${param} because no identity-based policy allows the ${action} action`;
    const stack = 'AwsError\n    at AppSecrets.put (file:///var/task/index.mjs:131:71414)';
    const fp = (action: string, param: string) => errorFingerprint('AwsError', denied(action, param), stack);
    const tagging = fp('ssm:AddTagsToResource', '_shared/secrets/ARCGIS_API_KEY');
    expect(fp('ssm:AddTagsToResource', 'pr-1/secrets/CESIUM_ION_TOKEN')).toBe(tagging);
    expect(fp('ssm:AddTagsToResource', 'prod/secrets/ATLAS_PROBE')).toBe(tagging);
    expect(fp('ssm:PutParameter', 'prod/secrets/ATLAS_PROBE')).not.toBe(tagging);
    expect(
      normalizeErrorMessage('Requested resource not found: arn:aws-us-gov:dynamodb:x:1:table/a (retry)'),
    ).toBe('Requested resource not found: <arn> (retry)');
  });
  it('makes sortable deployment ids', () => {
    const a = newDeploymentId();
    expect(a).toMatch(/^d[0-9a-z]{26}$/);
  });
});

describe('platform config', () => {
  const base: PlatformConfig = {
    domain: 'example.com',
    region: 'us-east-1',
    zone: 'platform.example.com',
    consoleHost: 'platform.example.com',
    edgeHost: 'edge.platform.example.com',
    loginHost: 'login.platform.example.com',
    github: { owner: 'o', repo: 'r', ownerId: 1, repoId: 2 },
    members: [{ github: 'ada', role: 'admin' }],
    reservedAppNames: [],
    previewTtlDays: 7,
    limits: { appsPerMember: 1, stagesPerApp: 1, emailsPerDay: 1 },
    telemetry: { logRetentionDays: { prod: 1, other: 1 } },
  };
  const floor = (edgeRequestsPerMinute?: number, edgeFloorAt?: number) =>
    definePlatformConfig({
      ...base,
      limits: {
        ...base.limits,
        ...(edgeRequestsPerMinute !== undefined ? { edgeRequestsPerMinute } : {}),
        ...(edgeFloorAt !== undefined ? { edgeFloorAt } : {}),
      },
    });

  it('takes an edge floor WAF can enforce, or none', () => {
    expect(definePlatformConfig(base).limits.edgeRequestsPerMinute).toBeUndefined();
    expect(floor(1000, 1000).limits).toMatchObject({ edgeRequestsPerMinute: 1000, edgeFloorAt: 1000 });
    expect(() => floor(9, 1000)).toThrow(/at least 10/);
    expect(() => floor(10.5, 1000)).toThrow(/at least 10/);
    expect(() => floor(1000, 0)).toThrow(/edgeFloorAt must be a positive integer/);
  });

  it('turns the floor on only with both its limit and its threshold', () => {
    expect(() => floor(1000)).toThrow(/set together/);
    expect(() => floor(undefined, 1000)).toThrow(/set together/);
  });

  it('takes hosts the edge certificate covers and the root zone leaves to the edge', () => {
    const withHosts = (hosts: PlatformConfig['hosts'], reservedAppNames: string[] = []) =>
      definePlatformConfig({ ...base, hosts, reservedAppNames });
    expect(
      withHosts({ 'www.example.com': { app: 'site' }, 'example.com': { redirect: 'www.example.com' } }).hosts,
    ).toBeDefined();
    expect(() => withHosts({ 'www.other.com': { app: 'site' } })).toThrow(/one lowercase label under it/);
    expect(() => withHosts({ 'a.b.example.com': { app: 'site' } })).toThrow(/one lowercase label/);
    expect(() => withHosts({ 'WWW.example.com': { app: 'site' } })).toThrow(/one lowercase label/);
    expect(() => withHosts({ 'x--y.example.com': { app: 'site' } })).toThrow(/without "--"/);
    expect(() => withHosts({ 'orbit.example.com': { app: 'site' } }, ['orbit'])).toThrow(/reservedAppNames/);
    expect(() => withHosts({ 'www.example.com': { app: 'Site' } })).toThrow(/isn't an app name/);
    expect(() => withHosts({ 'example.com': { redirect: 'example.com' } })).toThrow(/to itself/);
    expect(() => withHosts({ 'example.com': { redirect: 'www.other.com' } })).toThrow(/must be example.com/);
    expect(() =>
      withHosts({
        'example.com': { redirect: 'www.example.com' },
        'www.example.com': { redirect: 'a.example.com' },
      }),
    ).toThrow(/redirects again/);
  });
});
