import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { deploymentState, type StorageState } from '../src/e2e.ts';

const pin = 'd1.1764470400.fn.example.sig';
const env = { PLATFORM_DEPLOYMENT_HEADER: pin, BASE_URL: 'https://shop--pr-4.example.com' };
const pinCookie = {
  name: '__plat_deployment',
  value: pin,
  domain: 'shop--pr-4.example.com',
  path: '/',
  expires: 1764470400,
  httpOnly: true,
  secure: true,
  sameSite: 'Lax',
};
const signedIn: StorageState = {
  cookies: [
    {
      name: '__plat_id',
      value: 'jwt',
      domain: 'shop--pr-4.example.com',
      path: '/',
      expires: 1764470000,
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
    },
    // A pin a setup project saved with the state, from an earlier deployment.
    { ...pinCookie, value: 'd0.1764460000.fn.example.sig', expires: 1764460000, sameSite: 'Lax' },
  ],
  origins: [{ origin: 'https://shop--pr-4.example.com', localStorage: [{ name: 'theme', value: 'dark' }] }],
};

describe('deploymentState', () => {
  it('pins the stage’s host alone, with a cookie that lasts as long as the pin', () => {
    expect(deploymentState(undefined, { env })).toEqual({ cookies: [pinCookie], origins: [] });
    const other = deploymentState(undefined, { env, baseURL: 'https://shop.example.com/app' });
    expect(typeof other === 'object' && other.cookies[0]?.domain).toBe('shop.example.com');
  });

  it('adds the pin to a state of the app’s own, replacing one saved with it', () => {
    expect(deploymentState(signedIn, { env })).toEqual({
      cookies: [signedIn.cookies[0], pinCookie],
      origins: signedIn.origins,
    });
  });

  it('sends a protected stage’s access token as its cookie, with or without a pin', () => {
    const token = '1764470500.c2lnbmF0dXJl';
    const accessCookie = {
      ...pinCookie,
      name: '__Host-plat-access',
      value: token,
      expires: 1764470500,
    };
    const base = { BASE_URL: env.BASE_URL, PLATFORM_ACCESS_TOKEN: token };
    expect(deploymentState(undefined, { env: base })).toEqual({ cookies: [accessCookie], origins: [] });
    expect(deploymentState(signedIn, { env: { ...env, PLATFORM_ACCESS_TOKEN: token } })).toEqual({
      cookies: [signedIn.cookies[0], pinCookie, accessCookie],
      origins: signedIn.origins,
    });
  });

  it('reads a state file once it is there, and leaves one not yet written to Playwright', () => {
    const dir = mkdtempSync(join(tmpdir(), 'plat-e2e-'));
    const file = join(dir, 'user.json');
    expect(deploymentState(file, { env })).toBe(file);
    writeFileSync(file, JSON.stringify(signedIn));
    expect(deploymentState(file, { env })).toEqual({
      cookies: [signedIn.cookies[0], pinCookie],
      origins: signedIn.origins,
    });
  });

  it('is the state as given without a pin (locally, or when the deploy waited for the public route)', () => {
    expect(deploymentState(undefined, { env: {} })).toBeUndefined();
    expect(deploymentState('playwright/.auth/user.json', { env: {} })).toBe('playwright/.auth/user.json');
    expect(deploymentState(signedIn, { env: { PLATFORM_DEPLOYMENT_HEADER: '' } })).toBe(signedIn);
    expect(deploymentState(undefined, { env: { PLATFORM_DEPLOYMENT_HEADER: pin } })).toBeUndefined();
  });
});
