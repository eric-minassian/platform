import * as nodeCrypto from 'node:crypto';
import { runInNewContext } from 'node:vm';
import {
  ACCESS_COOKIE,
  DEPLOYMENT_HEADER,
  edgeSessionKey,
  type RouteRecord,
  SESSION_COOKIE,
  signAccessCookie,
  signDeploymentPin,
  signSessionCookie,
} from '@ericminassian/platform-core';
import { buildRouterFunctionCode } from '@ericminassian/platform-core/cloudfront-function';
import { describe, expect, it } from 'vitest';
import { ROUTER_CODE_BUDGET, routerFunctionCode } from '../src/router-code.ts';

const opts = { kvsId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d', consoleHost: 'platform.ericminassian.com' };

/** Runs router code as the CloudFront runtime would, with stand-ins for its modules, recording what it asks of CloudFront. */
function run(code: string, routes: Record<string, unknown>) {
  const calls: unknown[] = [];
  const cf = {
    kvs: () => ({
      get: async (key: string) => {
        if (!(key in routes)) throw new Error('key not found');
        return JSON.stringify(routes[key]);
      },
    }),
    updateRequestOrigin: (o: unknown) => calls.push(['origin', o]),
    createRequestOriginGroup: (g: unknown) => calls.push(['group', g]),
  };
  const body = code
    .replace(/^import cf from\s*["']cloudfront["'];/, '')
    .replace(/import crypto from\s*["']crypto["'];/, '');
  const handler = runInNewContext(`${body}\nhandler`, { cf, crypto: nodeCrypto }) as (
    e: unknown,
  ) => Promise<unknown>;
  return async (request: Record<string, unknown>) => ({
    answer: await handler({ request }),
    calls: calls.splice(0),
  });
}

describe('the deployed router', () => {
  it('fits under the budget, below CloudFront Functions’ 10 KB', () => {
    const code = routerFunctionCode(opts);
    expect(new TextEncoder().encode(code).byteLength).toBeLessThan(ROUTER_CODE_BUDGET);
    expect(ROUTER_CODE_BUDGET).toBeLessThan(10 * 1024);
  });

  it('keeps what the runtime needs: its imports, `handler`, and no `await` among arguments', () => {
    const code = routerFunctionCode(opts);
    expect(code.startsWith('import cf from"cloudfront";import crypto from"crypto";')).toBe(true);
    expect(code).toContain('async function handler(event)');
    expect(code).not.toContain('export ');
    // Runtime 2.0 rejects `await` inside call arguments ("await in arguments not supported").
    expect(code).not.toMatch(/[(,]\s*await\b/);
  });

  it('leaves a CDK token for the store’s id as it was, so it still resolves', () => {
    expect(routerFunctionCode({ ...opts, kvsId: '${Token[TOKEN.180]}' })).toContain(
      'cf.kvs("${Token[TOKEN.180]}")',
    );
  });

  it('answers every request as core’s code does', async () => {
    const stageKey = 'c3RhZ2Uta2V5LWZvci10ZXN0cy1vbmx5LTAxMjM0NTY3';
    const u = await edgeSessionKey(stageKey);
    const site: RouteRecord = {
      v: 1,
      app: 'shop',
      stage: 'prod',
      d: 'd01',
      o: 'fn.example',
      s: 'shop/prod/d01',
      r: ['/api/'],
      spa: 1,
      pk: 'pin-key',
    };
    const routes = {
      'shop.example.com': site,
      'private.example.com': { ...site, app: 'private', g: 'access-key' },
      'members.example.com': { ...site, app: 'members', u },
      'www.example.com': { v: 1, a: 'shop.example.com' },
      'old.example.com': { v: 1, x: 'shop.example.com' },
    };
    const exp = Math.floor(Date.now() / 1000) + 600;
    const page = { accept: { value: 'text/html' }, 'sec-fetch-mode': { value: 'navigate' } };
    const requests: Array<[string, string, Record<string, unknown>?, Record<string, unknown>?]> = [
      ['shop.example.com', '/', page],
      ['shop.example.com', '/assets/app.js'],
      ['shop.example.com', '/api/items', { authorization: { value: 'Bearer t' } }],
      ['shop.example.com', '/__platform/health'],
      ['www.example.com', '/api/items'],
      ['old.example.com', '/a', {}, { querystring: { q: { value: '1' } } }],
      ['nowhere.example.com', '/'],
      [
        'shop.example.com',
        '/',
        {
          [DEPLOYMENT_HEADER]: {
            value: await signDeploymentPin('pin-key', { deployment: 'd02', expires: exp }),
          },
        },
      ],
      ['private.example.com', '/', page],
      ['private.example.com', '/api/x'],
      [
        'private.example.com',
        '/',
        page,
        { cookies: { [ACCESS_COOKIE]: { value: await signAccessCookie('access-key', exp) } } },
      ],
      ['members.example.com', '/search', page, { querystring: { q: { value: 'a b' } } }],
      ['members.example.com', '/api/me'],
      ['members.example.com', '/api/me', { authorization: { value: 'Bearer t' } }],
      ['members.example.com', '/assets/app.js'],
      ['members.example.com', '/__platform/auth/login'],
      [
        'members.example.com',
        '/',
        page,
        { cookies: { [SESSION_COOKIE]: { value: await signSessionCookie(u, exp) } } },
      ],
    ];
    const minified = run(routerFunctionCode(opts), routes);
    const original = run(buildRouterFunctionCode(opts), routes);
    for (const [host, uri, headers = {}, extra = {}] of requests) {
      const request = () => ({
        method: 'GET',
        uri,
        querystring: {},
        cookies: {},
        ...structuredClone(extra),
        headers: { host: { value: host }, ...structuredClone(headers) },
      });
      expect(await minified(request()), `${host}${uri}`).toEqual(await original(request()));
    }
  });
});
