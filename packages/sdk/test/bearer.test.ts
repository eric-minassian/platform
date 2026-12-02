import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import {
  BINDINGS_ENV,
  ORIGIN_HEADER,
  originSecret,
  VIEWER_AUTHORIZATION_HEADER,
} from '@ericminassian/platform-core';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createNodeServer } from '../src/runtime/http.ts';
import type { FunctionUrlEvent, LambdaStreaming } from '../src/runtime/lambda-http.ts';
import { createPlatformFetch, requestModeHandler } from '../src/runtime/server.ts';
import { testBindings } from '../src/testing.ts';

// The router copies the viewer's Authorization into VIEWER_AUTHORIZATION_HEADER for every server
// request, because OAC signs a Web Function request into Authorization. These run each compute
// mode's adapter as Lambda would call it and check what app code and the platform routes see.

const ISSUER = 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_bearer';
const JWKS = `${ISSUER}/.well-known/jwks.json`;
const OAC_SIGNATURE = 'AWS4-HMAC-SHA256 Credential=ASIA/20261129/us-east-1/lambda/aws4_request, Signature=0';

let privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
let idToken: string;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'b1', alg: 'RS256', use: 'sig' };
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) =>
    String(input instanceof Request ? input.url : input) === JWKS
      ? Response.json({ keys: [jwk] })
      : realFetch(input, init);
  idToken = await new SignJWT({ token_use: 'id', email: 'eric@example.com' })
    .setProtectedHeader({ alg: 'RS256', kid: 'b1' })
    .setIssuer(ISSUER)
    .setAudience('client-b')
    .setSubject('user-b')
    .setExpirationTime('1h')
    .sign(privateKey);
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

// These run the server's entries as deployed, so the stage's bindings come from the environment.
let secret: string;
beforeEach(async () => {
  const b = testBindings({
    url: 'https://orbit.example.com',
    host: 'orbit.example.com',
    auth: {
      mode: 'cognito',
      userPoolId: 'us-east-1_bearer',
      clientId: 'client-b',
      issuer: ISSUER,
      jwksUri: JWKS,
      loginUrl: 'https://login.example.com',
      required: false,
    },
    realtime: {
      namespace: 'orbit--prod',
      publishUrl: 'https://x/event',
      subscribe: 'signed-in',
      channels: [],
    },
  });
  process.env[BINDINGS_ENV] = JSON.stringify(b);
  secret = await originSecret(b.stageKey!);
});
afterEach(() => {
  delete process.env[BINDINGS_ENV];
});

/** What the app's own handler saw of the request. */
const app = (req: Request) =>
  Response.json({
    authorization: req.headers.get('authorization'),
    copy: req.headers.get(VIEWER_AUTHORIZATION_HEADER),
  });

/** A request-mode server, called as Lambda calls it, answering JSON. */
async function requestMode() {
  const handler = await requestModeHandler(app, {
    streamifyResponse: (h) => h,
    HttpResponseStream: {
      from: (_stream, prelude) => {
        statuses.push(prelude.statusCode);
        return new Writable({
          write(chunk: Buffer, _e, done) {
            bodies.push(Buffer.from(chunk).toString());
            done();
          },
        });
      },
    },
  } satisfies LambdaStreaming);
  const statuses: number[] = [];
  const bodies: string[] = [];
  return async (path: string, headers: Record<string, string>) => {
    statuses.length = 0;
    bodies.length = 0;
    const event: FunctionUrlEvent = {
      rawPath: path,
      headers: {
        host: 'abc.lambda-url.us-east-1.on.aws',
        'x-platform-host': 'orbit.example.com',
        ...headers,
      },
      requestContext: { http: { method: 'GET' } },
    };
    await handler(event, new Writable(), {});
    const text = bodies.join('');
    // The origin check's 403 is plain text.
    const body = (text.startsWith('{') ? JSON.parse(text) : { text }) as Record<string, unknown>;
    return { status: statuses[0]!, body };
  };
}

/** A Web Function's server: every request reaches it signed by OAC. */
async function webFunction() {
  const server = createNodeServer(createPlatformFetch(app), { signedByEdge: true });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return {
    call: async (path: string, headers: Record<string, string>) => {
      const res = await realFetch(`http://127.0.0.1:${port}${path}`, {
        headers: { 'x-platform-host': 'orbit.example.com', authorization: OAC_SIGNATURE, ...headers },
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    },
    close: () => server.close(),
  };
}

describe('the viewer’s Authorization', () => {
  it('reaches a request-mode server’s app from the router’s copy, only from the edge', async () => {
    const call = await requestMode();
    const copied = {
      [ORIGIN_HEADER]: secret,
      authorization: 'Bearer orbit_at_1',
      [VIEWER_AUTHORIZATION_HEADER]: 'Bearer orbit_at_1',
    };
    expect((await call('/mcp', copied)).body).toEqual({ authorization: 'Bearer orbit_at_1', copy: null });
    // A router from before the copy sends only Authorization, as the viewer sent it.
    expect(
      (await call('/mcp', { [ORIGIN_HEADER]: secret, authorization: 'Bearer orbit_ext_2' })).body,
    ).toEqual({ authorization: 'Bearer orbit_ext_2', copy: null });
    // Without the stage's secret nothing runs.
    expect((await call('/mcp', { [VIEWER_AUTHORIZATION_HEADER]: 'Bearer orbit_at_1' })).status).toBe(403);
  });

  it('reaches a Web Function’s app in place of OAC’s signature, and is absent when the viewer sent none', async () => {
    const fn = await webFunction();
    try {
      expect((await fn.call('/mcp', { [VIEWER_AUTHORIZATION_HEADER]: 'Bearer orbit_at_1' })).body).toEqual({
        authorization: 'Bearer orbit_at_1',
        copy: null,
      });
      expect((await fn.call('/mcp', {})).body).toEqual({ authorization: null, copy: null });
    } finally {
      fn.close();
    }
  });

  it('signs a Cognito bearer token in, and gets it a realtime token, in both modes', async () => {
    const call = await requestMode();
    const fn = await webFunction();
    try {
      const bearer = `Bearer ${idToken}`;
      for (const send of [
        (path: string) =>
          call(path, {
            [ORIGIN_HEADER]: secret,
            authorization: bearer,
            [VIEWER_AUTHORIZATION_HEADER]: bearer,
          }),
        (path: string) => fn.call(path, { [VIEWER_AUTHORIZATION_HEADER]: bearer }),
      ]) {
        const me = await send('/__platform/auth/me');
        expect(me.status).toBe(200);
        expect(me.body).toMatchObject({ id: 'user-b', email: 'eric@example.com', mfa: false });
        const realtime = await send('/__platform/realtime/token');
        expect(realtime.status).toBe(200);
        expect(realtime.body.token).toEqual(expect.any(String));
      }
      // OAC's own signature is never taken for the viewer's.
      expect((await fn.call('/__platform/auth/me', {})).status).toBe(401);
    } finally {
      fn.close();
    }
  });
});
