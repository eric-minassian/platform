import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname } from 'node:path';
import {
  appKeyFor,
  beginHandoff,
  completeHandoff,
  HANDOFF_FRAGMENT,
  VAULT_RETURN_PATH,
  handoffUrl,
  openBytes,
  sealBytes,
} from '@ericminassian/platform-core';
import { Effect } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { localRouteRecord, startLocalRouter } from '../src/dev/router.ts';
import { LOCAL_UNLOCK_PATH, type LocalVault, localVault, localVaultFile } from '../src/dev/vault.ts';
import { tempDir } from './helpers.ts';

const record = localRouteRecord({
  app: 'shop',
  stage: 'local',
  deploymentId: 'd1',
  hasServer: true,
  hasStatic: false,
  serverRoutes: ['/api/'],
  spa: false,
});

describe('plat dev’s stand-in vault', () => {
  let router: Server;
  let port: number;
  let root: string;
  let vault: LocalVault;
  const handed: string[] = [];

  beforeAll(async () => {
    root = tempDir();
    router = await startLocalRouter({
      port: 0,
      state: () => ({ record }),
      intercept: [(req, res, url) => vault.handle(req, res, url)],
    });
    port = (router.address() as AddressInfo).port;
    vault = localVault({ root, app: 'shop', port, onHandoff: (user) => handed.push(user) });
  });

  afterAll(() => {
    router?.close();
  });

  /** The vault the bindings name: the stand-in on the app's own origin. */
  const vaultUrl = () => `http://shop.localhost:${port}/__plat_dev/vault`;
  /** `url` from the router on loopback, where `shop.localhost` resolves. */
  const get = (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    return fetch(`http://127.0.0.1:${port}${u.pathname}${u.search}`, { redirect: 'manual', ...init });
  };

  /** A handoff as the browser client makes it: the request, then the key from the answer. */
  const unlock = async (user: string, page = `http://shop.localhost:${port}/notes?id=1`) => {
    const pending = await Effect.runPromise(beginHandoff());
    const res = await get(
      handoffUrl(vaultUrl(), { to: page, key: pending.publicKey, user, state: pending.state }),
    );
    expect(res.status).toBe(302);
    // To the platform's return page on the app's origin, which goes on to the page.
    const location = new URL(res.headers.get('location')!);
    expect(location.origin + location.pathname).toBe(`${new URL(page).origin}${VAULT_RETURN_PATH}`);
    expect(new URL(location.searchParams.get('next')!, page).href).toBe(page);
    const answer = new URLSearchParams(location.hash.slice(1)).get(HANDOFF_FRAGMENT)!;
    return Effect.runPromise(completeHandoff(answer, pending, location.origin));
  };

  it('hands the app its key for the user, made once and kept in .plat for the next run', async () => {
    expect(handoffUrl(vaultUrl(), { to: 'x', key: 'k', user: 'u', state: 's' })).toContain(LOCAL_UNLOCK_PATH);
    const first = await unlock('user-1');
    expect(handed).toEqual(['user-1']);
    const file = localVaultFile(root);
    expect(file).toBe(`${root}/.plat/local/vault.json`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const stored = JSON.parse(readFileSync(file, 'utf8')) as { v: number; roots: Record<string, string> };
    expect(Object.keys(stored.roots)).toEqual(['user-1']);

    // It is the key the user's root derives for this app's local stage: what it sealed opens with it.
    const derived = await Effect.runPromise(
      appKeyFor(new Uint8Array(Buffer.from(stored.roots['user-1']!, 'base64url')), 'shop', 'local'),
    );
    expect(first.kid).toBe(derived.kid);
    const sealed = await Effect.runPromise(
      sealBytes(first.key, first.kid, new TextEncoder().encode('hi'), 'n1'),
    );
    const opened = await Effect.runPromise(openBytes(derived.key, derived.kid, sealed, 'n1'));
    expect(new TextDecoder().decode(opened)).toBe('hi');

    // A later run (another stand-in on the same project) hands the same key; another user gets their own.
    vault = localVault({ root, app: 'shop', port, onHandoff: (user) => handed.push(user) });
    expect((await unlock('user-1')).kid).toBe(first.kid);
    expect((await unlock('user-2')).kid).not.toBe(first.kid);
    // The app's other local origin is its own too.
    expect((await unlock('user-1', `http://localhost:${port}/`)).kid).toBe(first.kid);
  });

  it('answers a bad request with a page, never a redirect', async () => {
    const pending = await Effect.runPromise(beginHandoff());
    const ask = (over: Record<string, string>, init?: RequestInit) => {
      const url = new URL(
        handoffUrl(vaultUrl(), {
          to: `http://shop.localhost:${port}/`,
          key: pending.publicKey,
          user: 'user-1',
          state: pending.state,
        }),
      );
      for (const [k, v] of Object.entries(over)) {
        if (v) url.searchParams.set(k, v);
        else url.searchParams.delete(k);
      }
      return get(url.href, init);
    };
    const refused = async (res: Response, status: number, says: RegExp) => {
      expect(res.status).toBe(status);
      expect(res.headers.get('location')).toBeNull();
      expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
      expect(await res.text()).toMatch(says);
    };
    const before = handed.length;
    await refused(await ask({ to: '' }), 400, /missing to/);
    await refused(await ask({ state: '', user: '' }), 400, /missing user, state/);
    // Only the app's own origins: not another app's, not the platform's, not a page that isn't a URL.
    await refused(await ask({ to: `http://other.localhost:${port}/` }), 400, /only to shop&#39;s own pages/);
    await refused(await ask({ to: 'https://shop.example.com/' }), 400, /only to shop/);
    await refused(await ask({ to: `http://shop.localhost:${port + 1}/` }), 400, /only to shop/);
    await refused(await ask({ to: 'not a url' }), 400, /only to shop/);
    await refused(await ask({ key: 'AAAA' }), 400, /public key is malformed/);
    await refused(await ask({}, { method: 'POST' }), 405, /Use GET/);
    expect(handed.length).toBe(before);
  });

  it('refuses rather than replace a vault file it can’t read', async () => {
    const other = tempDir();
    const file = localVaultFile(other);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '{"roots":');
    vault = localVault({ root: other, app: 'shop', port });
    const pending = await Effect.runPromise(beginHandoff());
    const res = await get(
      handoffUrl(vaultUrl(), {
        to: `http://shop.localhost:${port}/`,
        key: pending.publicKey,
        user: 'u',
        state: pending.state,
      }),
    );
    expect(res.status).toBe(500);
    expect(res.headers.get('location')).toBeNull();
    expect(readFileSync(file, 'utf8')).toBe('{"roots":');
  });

  it('leaves every other path to the router', async () => {
    const fresh = tempDir();
    vault = localVault({ root: fresh, app: 'shop', port });
    const res = await get(`${vaultUrl()}?to=${encodeURIComponent(`http://shop.localhost:${port}/`)}`);
    expect(res.status).toBe(503);
    expect(existsSync(localVaultFile(fresh))).toBe(false);
  });
});
