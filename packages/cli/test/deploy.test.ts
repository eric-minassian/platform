import { DEPLOYMENT_HEADER, type DeploymentRecord } from '@ericminassian/platform-core';
import { describe, expect, it } from 'vitest';
import { ApiClient, ApiError } from '../src/api.ts';
import { followDeployment, presignedPostForm, waitForDeployment } from '../src/deploy.ts';
import { createProgram } from '../src/main.ts';
import { EXIT } from '../src/util/output.ts';

describe('presigned uploads', () => {
  it('puts policy fields first and the file last', async () => {
    const form = presignedPostForm(
      {
        url: 'https://bucket.s3.amazonaws.com',
        fields: { key: 'a/b/server.zip', Policy: 'p', 'X-Amz-Signature': 's' },
      },
      new Uint8Array([1, 2, 3]),
      'server.zip',
    );
    const entries = [...form.entries()];
    expect(entries.map(([k]) => k)).toEqual(['key', 'Policy', 'X-Amz-Signature', 'file']);
    const file = entries.at(-1)![1] as File;
    expect(file.name).toBe('server.zip');
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  });
});

function fakeApi(responses: Array<Partial<DeploymentRecord>>, calls: string[] = []) {
  let i = 0;
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${url} ${new Headers(init?.headers).get('authorization')}`);
    const body = responses[Math.min(i++, responses.length - 1)];
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return new ApiClient({ baseUrl: 'https://api.test', token: 'tok', fetch: fetchImpl });
}

describe('waitForDeployment', () => {
  it('streams new events and stops at a terminal status', async () => {
    const e = (msg: string) => ({ ts: 1, level: 'info' as const, msg });
    const calls: string[] = [];
    const api = fakeApi(
      [
        { id: 'd1', status: 'running', events: [e('a')] },
        { id: 'd1', status: 'running', events: [e('a'), e('b')] },
        { id: 'd1', status: 'succeeded', events: [e('a'), e('b'), e('c')], url: 'https://shop.example.com' },
      ],
      calls,
    );
    const seen: string[] = [];
    const d = await waitForDeployment(api, 'd1', {
      timeoutMs: 5_000,
      pollMs: 1,
      onEvent: (ev) => seen.push(ev.msg),
    });
    expect(d.status).toBe('succeeded');
    expect(seen).toEqual(['a', 'b', 'c']);
    expect(calls[0]).toBe('GET https://api.test/v1/deployments/d1 Bearer tok');
  });

  it('reports the URL once, as soon as the deployer records it (its route is written)', async () => {
    const calls: string[] = [];
    const url = 'https://shop.example.com';
    const api = fakeApi(
      [
        { id: 'd1', status: 'running', events: [] },
        { id: 'd1', status: 'running', events: [], url },
        { id: 'd1', status: 'running', events: [], url },
        { id: 'd1', status: 'succeeded', events: [], url },
      ],
      calls,
    );
    const seen: Array<[string, number, string | undefined]> = [];
    const d = await waitForDeployment(api, 'd1', {
      timeoutMs: 5_000,
      pollMs: 1,
      onUrl: (u, rec) => seen.push([u, calls.length, rec.status]),
    });
    expect(d.status).toBe('succeeded');
    // On the poll that first saw it, while the deployment still ran.
    expect(seen).toEqual([[url, 2, 'running']]);
  });

  it('hands over the record with the URL, which says when its host is answered elsewhere', async () => {
    const url = 'https://orbit.example.com';
    const servedElsewhere = 'orbit.example.com is delegated to other name servers';
    const api = fakeApi([
      { id: 'd1', status: 'running', events: [], url, servedElsewhere },
      { id: 'd1', status: 'succeeded', events: [], url, servedElsewhere },
    ]);
    const seen: Array<string | undefined> = [];
    await waitForDeployment(api, 'd1', {
      timeoutMs: 5_000,
      pollMs: 1,
      onUrl: (_url, d) => seen.push(d.servedElsewhere),
    });
    // So `plat deploy` never starts checking an edge that isn't the one answering it.
    expect(seen).toEqual([servedElsewhere]);
  });

  it('times out', async () => {
    const api = fakeApi([{ id: 'd1', status: 'running', events: [] }]);
    await expect(waitForDeployment(api, 'd1', { timeoutMs: 5, pollMs: 2 })).rejects.toThrow(/timed out/);
  });
});

describe('followDeployment', () => {
  const url = 'https://shop.example.com';
  const pin = 'd-new.1700003600.fn-b.example.sig';
  const records = (withPin: boolean): Array<Partial<DeploymentRecord>> => [
    { id: 'd-new', status: 'running', events: [] },
    { id: 'd-new', status: 'running', events: [], url, ...(withPin ? { pin } : {}) },
    { id: 'd-new', status: 'succeeded', events: [], url, ...(withPin ? { pin } : {}) },
  ];
  /**
   * An edge where requests with the pin get the new deployment at once, and the public route
   * switches on the `switchAfter`th request without it.
   */
  const edge = (switchAfter: number) => {
    const asked: Array<string | null> = [];
    let publicAsks = 0;
    const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const sent = new Headers(init?.headers).get(DEPLOYMENT_HEADER);
      asked.push(sent);
      const revision = sent === pin || ++publicAsks >= switchAfter ? 'd-new' : 'd-old';
      return Response.json({ ok: true, app: 'shop', stage: 'prod', revision });
    }) as typeof globalThis.fetch;
    return { fetch, asked };
  };
  const follow = (withPin: boolean, sendsPin: boolean, e: ReturnType<typeof edge>) =>
    followDeployment(fakeApi(records(withPin)), 'd-new', {
      stage: 'prod',
      checks: { health: true },
      sendsPin,
      timeoutMs: 5_000,
      pollMs: 1,
      edgeTimeoutMs: 2_000,
      fetch: e.fetch,
      edgeIntervalMs: 1,
    });

  it('returns once requests with the pin are served the deployment, not waiting for the public route', async () => {
    const e = edge(Number.POSITIVE_INFINITY);
    const r = await follow(true, true, e);
    expect(r).toMatchObject({ url, pin, deployment: { status: 'succeeded' } });
    expect(e.asked.length).toBeGreaterThan(0);
    expect(new Set(e.asked)).toEqual(new Set([pin]));
  });

  it('waits for the public route when what runs next does not send the pin', async () => {
    const e = edge(3);
    const r = await follow(true, false, e);
    expect(r.pin).toBeUndefined();
    expect(e.asked).toEqual([null, null, null]);
  });

  it('waits for the public route for a deployment without a pin', async () => {
    const e = edge(2);
    const r = await follow(false, true, e);
    expect(r.pin).toBeUndefined();
    expect(e.asked).toEqual([null, null]);
  });

  it('checks no edge while its host is answered elsewhere, and hands back no pin to send', async () => {
    const servedElsewhere = 'shop.example.com is delegated to other name servers';
    const e = edge(Number.POSITIVE_INFINITY);
    const r = await followDeployment(
      fakeApi(records(true).map((d) => (d.url ? { ...d, servedElsewhere } : d))),
      'd-new',
      {
        stage: 'prod',
        checks: { health: true },
        sendsPin: true,
        timeoutMs: 5_000,
        pollMs: 1,
        edgeTimeoutMs: 2_000,
        fetch: e.fetch,
        edgeIntervalMs: 1,
      },
    );
    // That edge is the old distribution's: neither the public route nor a pin reaches the platform.
    expect(r).toMatchObject({ url, deployment: { status: 'succeeded', servedElsewhere } });
    expect(r.pin).toBeUndefined();
    expect(e.asked).toEqual([]);
  });
});

describe('plat deploy --pin', () => {
  it('can come from PLAT_DEPLOY_PIN, which a CLI from before it ignores', () => {
    const deploy = createProgram().commands.find((c) => c.name() === 'deploy');
    const pin = deploy?.options.find((o) => o.long === '--pin');
    expect(pin?.envVar).toBe('PLAT_DEPLOY_PIN');
    expect(pin?.isBoolean()).toBe(true);
  });
});

describe('ApiClient', () => {
  it('maps API errors to exit codes and hints', async () => {
    const api = new ApiClient({
      baseUrl: 'https://api.test',
      token: 't',
      fetch: async () =>
        new Response(JSON.stringify({ error: { code: 'forbidden', message: 'not your app' } }), {
          status: 403,
        }),
    });
    const err = (await api.getApp('x').catch((e: unknown) => e)) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect(err.message).toBe('not your app');
    expect(err.exitCode).toBe(EXIT.auth);
  });

  it('unwraps list responses and builds query strings', async () => {
    const urls: string[] = [];
    const api = new ApiClient({
      baseUrl: 'https://api.test/',
      token: 't',
      fetch: (async (url: string) => {
        urls.push(url);
        return new Response(JSON.stringify({ stages: [{ stage: 'prod' }] }));
      }) as unknown as typeof fetch,
    });
    expect(await api.listStages('shop')).toEqual([{ stage: 'prod' }]);
    await api.logs('shop', { stage: 'prod', from: 10, filter: 'err or' });
    expect(urls).toEqual([
      'https://api.test/v1/apps/shop/stages',
      'https://api.test/v1/apps/shop/logs?stage=prod&from=10&q=err+or',
    ]);
  });

  it('parses server-sent events', async () => {
    const sse = 'data: {"message":"one"}\n\n: keepalive\n\ndata: {"message":"two"}\n\n';
    const api = new ApiClient({
      baseUrl: 'https://api.test',
      token: 't',
      fetch: async () => new Response(sse, { headers: { 'content-type': 'text/event-stream' } }),
    });
    const got: unknown[] = [];
    for await (const line of api.tailLogs('shop', { stage: 'prod' })) got.push(line);
    expect(got).toEqual([{ message: 'one' }, { message: 'two' }]);
  });
});
