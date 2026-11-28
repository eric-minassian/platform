import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { gzipSync } from 'node:zlib';
import { agentPath, type Beacon, BEACON_PATH } from '@ericminassian/platform-core';
import { describe, expect, it } from 'vitest';
import { buildAgentBundle } from '../scripts/agent.ts';
import { agentBundle } from '../src/agent-bundle.ts';

/** Gzipped size budgets: the agent loads on every page, the recorder only for recorded sessions. */
const AGENT_BUDGET = 12 * 1024;
const RECORDER_BUDGET = 40 * 1024;

describe('agent bundle', () => {
  it('matches packages/sdk/src/agent (run `pnpm --filter @ericminassian/platform-engine gen:agent`)', async () => {
    const built = await buildAgentBundle();
    expect(built.agent.hash, 'the committed agent is stale').toBe(agentBundle.agent.hash);
    expect(built.recorder.hash, 'the committed recorder is stale').toBe(agentBundle.recorder.hash);
    expect(built).toEqual(agentBundle);
  }, 30_000);

  it('stays within its size budget', () => {
    expect(gzipSync(agentBundle.agent.code).length).toBeLessThanOrEqual(AGENT_BUDGET);
    expect(gzipSync(agentBundle.recorder.code).length).toBeLessThanOrEqual(RECORDER_BUDGET);
  });

  it('names each file by its content hash, and the agent carries the recorder’s path', () => {
    for (const f of [agentBundle.agent, agentBundle.recorder]) {
      expect(f.hash).toBe(createHash('sha256').update(f.code).digest('hex').slice(0, 10));
      expect(f.file).toBe(`page.${f.hash}.js`);
    }
    expect(agentBundle.agent.code).toContain(JSON.stringify(agentPath(agentBundle.recorder.hash)));
  });

  it('runs in a bare page without throwing, and sends its first view', async () => {
    const sent: Array<{ url: string; body: string }> = [];
    const listeners: string[] = [];
    const page: Record<string, unknown> = {
      document: {
        currentScript: { getAttribute: (n: string) => (n === 'data-rev' ? 'd01' : null), nonce: '' },
        visibilityState: 'visible',
        readyState: 'complete',
        referrer: '',
        documentElement: { scrollHeight: 1000 },
        addEventListener: (type: string) => listeners.push(`document:${type}`),
      },
      location: {
        href: 'https://todo.example.com/board',
        origin: 'https://todo.example.com',
        pathname: '/board',
        search: '',
      },
      history: { pushState: () => {}, replaceState: () => {} },
      navigator: { sendBeacon: () => true },
      fetch: (url: string, init: { body: string }) => {
        sent.push({ url, body: init.body });
        return new Promise(() => {});
      },
      crypto: { getRandomValues: (a: Uint8Array) => a.fill(7) },
      addEventListener: (type: string) => listeners.push(type),
      setTimeout,
      clearTimeout,
      scrollY: 0,
      innerHeight: 800,
      TextEncoder,
      URL,
      URLSearchParams,
      WeakMap,
    };
    page.globalThis = page;
    runInNewContext(agentBundle.agent.code, page);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe(BEACON_PATH);
    const beacon = JSON.parse(sent[0]!.body) as Beacon;
    expect(beacon).toMatchObject({ v: 1, rev: 'd01', e: [{ t: 'view', path: '/board' }] });
    expect(typeof (page.__platform as { push?: unknown }).push).toBe('function');
    expect(listeners).toEqual(expect.arrayContaining(['pagehide', 'popstate', 'document:visibilitychange']));

    // The recorder hands the agent its start function, and does nothing else until started.
    runInNewContext(agentBundle.recorder.code, { ...page, CompressionStream });
    runInNewContext(agentBundle.recorder.code, page);
  });
});
