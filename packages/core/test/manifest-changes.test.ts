import { Result } from 'effect';
import { describe, expect, it } from 'vitest';

import { checkManifest, manifestChanges, type ResolvedManifest } from '../src/index.ts';

const manifest = (config: Record<string, unknown> = {}): ResolvedManifest =>
  Result.getOrThrow(checkManifest({ name: 'demo', web: { server: 'src/server.ts' }, ...config }));

describe('manifestChanges', () => {
  it('says nothing for a config that didn’t change, or changed only in ways no stage sees', () => {
    const config = { queues: { refresh: {} }, crons: { digest: '0 7 * * *' }, secrets: ['API_KEY'] };
    expect(manifestChanges(manifest(config), manifest(config))).toEqual([]);
    expect(
      manifestChanges(
        manifest(config),
        manifest({
          ...config,
          description: 'Reads feeds',
          queues: { refresh: { maxAttempts: 5 } },
          secrets: { API_KEY: { description: 'Reads the feed' } },
          schemas: { queues: { refresh: { type: 'object' } } },
        }),
      ),
    ).toEqual([]);
  });

  it('describes what was added by what the config chose for it', () => {
    expect(
      manifestChanges(
        manifest(),
        manifest({
          analytics: true,
          queues: { refresh: {}, parse: { concurrency: 2, memoryMb: 1024 } },
          crons: { digest: { schedule: '0 7 * * *', timezone: 'Europe/Paris' } },
          storage: { covers: { public: true, expireAfterDays: 7 }, feeds: {} },
          flags: { ranking: {}, layout: { variants: ['list', 'cards'] } },
          secrets: ['API_KEY'],
        }),
      ),
    ).toEqual([
      { change: 'added', what: 'queue', name: 'refresh' },
      { change: 'added', what: 'queue', name: 'parse', after: '1024 MB · 2 at once' },
      { change: 'added', what: 'cron', name: 'digest', after: '0 7 * * * Europe/Paris' },
      { change: 'added', what: 'store', name: 'covers', after: 'public · deleted after 7 days' },
      { change: 'added', what: 'store', name: 'feeds', after: 'private' },
      { change: 'added', what: 'flag', name: 'ranking' },
      { change: 'added', what: 'flag', name: 'layout', after: 'list, cards' },
      { change: 'added', what: 'secret', name: 'API_KEY' },
      { change: 'changed', what: 'setting', name: 'analytics', before: 'off', after: 'on' },
    ]);
  });

  it('says only the parts of a thing that changed, one change per thing', () => {
    expect(
      manifestChanges(
        manifest({
          queues: { refresh: { timeoutSeconds: 30 }, old: { maxAttempts: 1 } },
          events: { 'item.saved': {} },
          crons: { digest: '0 7 * * *' },
        }),
        manifest({
          queues: { refresh: { timeoutSeconds: 30, maxAttempts: 2, logPayload: false } },
          events: { 'item.saved': { memoryMb: 256 } },
          crons: { digest: '0 8 * * *' },
        }),
      ),
    ).toEqual([
      {
        change: 'changed',
        what: 'queue',
        name: 'refresh',
        before: '5 attempts · payloads logged',
        after: '2 attempts · payloads not logged',
      },
      { change: 'removed', what: 'queue', name: 'old', before: '1 attempt' },
      { change: 'changed', what: 'event', name: 'item.saved', before: 'default memory', after: '256 MB' },
      { change: 'changed', what: 'cron', name: 'digest', before: '0 7 * * *', after: '0 8 * * *' },
    ]);
  });

  it('says who may open the app, and settings by their path', () => {
    expect(
      manifestChanges(
        manifest({ email: true }),
        manifest({
          web: { server: 'src/server.ts', memoryMb: 2048, headers: { 'X-Frame-Options': 'DENY' } },
          auth: { required: true },
          email: { dailyLimit: 500, keepBodies: true },
        }),
      ),
    ).toEqual([
      { change: 'changed', what: 'setting', name: 'web.memoryMb', before: '1024 MB', after: '2048 MB' },
      { change: 'added', what: 'setting', name: 'web.headers.X-Frame-Options', after: 'DENY' },
      { change: 'changed', what: 'setting', name: 'auth', before: 'off', after: 'on' },
      { change: 'added', what: 'setting', name: 'auth.required', after: 'on' },
      {
        change: 'changed',
        what: 'setting',
        name: 'email.dailyLimit',
        before: '200 a day',
        after: '500 a day',
      },
      { change: 'changed', what: 'setting', name: 'email.keepBodies', before: 'off', after: 'on' },
    ]);
  });

  it('says which handlers stop logging payloads, whether they or the worker decided', () => {
    const queues = { refresh: {}, parse: { logPayload: true } };
    const worker = { entry: 'src/worker.ts' };
    expect(
      manifestChanges(
        manifest({ worker, queues }),
        manifest({ worker: { ...worker, logPayload: false }, queues }),
      ),
    ).toEqual([
      {
        change: 'changed',
        what: 'queue',
        name: 'refresh',
        before: 'payloads logged',
        after: 'payloads not logged',
      },
      { change: 'changed', what: 'setting', name: 'worker.logPayload', before: 'on', after: 'off' },
    ]);
  });

  it('names a variable that changed, and never its value', () => {
    const changes = manifestChanges(
      manifest({ env: { REGION: 'one', MODE: 'fast', GONE: 'x' } }),
      manifest({ env: { REGION: 'one', MODE: 'slow', NEW: 'y' } }),
    );
    expect(changes).toEqual([
      { change: 'changed', what: 'env', name: 'MODE' },
      { change: 'added', what: 'env', name: 'NEW' },
      { change: 'removed', what: 'env', name: 'GONE' },
    ]);
  });
});
