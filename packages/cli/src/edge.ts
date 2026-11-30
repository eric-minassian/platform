/**
 * The control plane calls a deployment live once the CloudFront edge nearest
 * to it serves the new route. Other edge locations read the KeyValueStore
 * change seconds later, so `plat deploy` waits until the edge nearest to this
 * machine serves it too. Whatever runs next (smoke or e2e checks in CI) then
 * tests the new version, not the previous one.
 *
 * A deployment whose route changed nothing but its build has a pin instead
 * (`DEPLOYMENT_HEADER`): the platform calls it live at once, and requests
 * carrying the pin are served it at every edge. When the caller says the
 * steps after it send the pin (`plat deploy --pin`), and the browser tests do
 * (`browserTestsIgnorePin`), `plat deploy` checks the pinned deployment is
 * served here and returns without waiting for the route.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  AGENT_PATH_PREFIX,
  DEPLOYMENT_HEADER,
  decide,
  HEALTH_PATH,
  type ResolvedManifest,
} from '@ericminassian/platform-core';
import pc from 'picocolors';
import { localRouteRecord } from './dev/router.ts';
import { CliError, EXIT, info, step } from './util/output.ts';

export const INDEX_PATH = '/index.html';

/** Route changes have taken 5–55 s to reach a given edge (docs/DESIGN.md, "Risks"). */
export const EDGE_TIMEOUT_MS = 180_000;

/** What this machine can request to tell the new deployment from the previous one. */
export interface EdgeChecks {
  /** The server reports the deployment id as `revision` at `/__platform/health`. */
  health: boolean;
  /**
   * The built `index.html`; the edge must serve exactly these bytes at `/index.html`, or (with
   * `analytics`, whose deploy adds the agent's tag to every page) these plus a tag naming this
   * deployment.
   */
  indexHtml?: Buffer;
}

/** Picks the checks the new route record supports, from the manifest and what was built. */
export function edgeChecksFor(opts: {
  root: string;
  manifest: ResolvedManifest;
  stage: string;
  deploymentId: string;
  /** `static.zip` is part of this deployment. */
  hasStatic: boolean;
}): EdgeChecks {
  const { manifest } = opts;
  const record = localRouteRecord({
    app: manifest.name,
    stage: opts.stage,
    deploymentId: opts.deploymentId,
    hasServer: !!manifest.web?.server,
    hasStatic: opts.hasStatic,
    serverRoutes: [...(manifest.web?.serverRoutes ?? ['/api/'])],
    spa: manifest.web?.spa ?? true,
  });
  // The server answers health; for a stage without one, the edge router does.
  const health = decide(record, HEALTH_PATH).t !== 'notfound';
  // `serverRoutes` can claim `/index.html` for the server; only a static answer is the built file.
  const index =
    opts.hasStatic && manifest.web?.static && decide(record, INDEX_PATH).t === 'static'
      ? join(resolve(opts.root, manifest.web.static), 'index.html')
      : undefined;
  return { health, ...(index && existsSync(index) ? { indexHtml: readFileSync(index) } : {}) };
}

export function hasEdgeChecks(checks: EdgeChecks): boolean {
  return checks.health || checks.indexHtml !== undefined;
}

/** Where Playwright looks for its config when `test:e2e` names none. */
const PLAYWRIGHT_CONFIGS = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'].map((ext) => `playwright.config.${ext}`);

/**
 * Whether the app's browser tests (its `test:e2e` script) would test the
 * public route rather than the deployment's pin: their Playwright config
 * doesn't set every `storageState` through `deploymentState()` from
 * `@ericminassian/platform/e2e` (a project with a state of its own, unpinned,
 * would). False for an app without browser tests.
 */
export function browserTestsIgnorePin(root: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      scripts?: Record<string, unknown>;
    };
    const script = pkg.scripts?.['test:e2e'];
    if (typeof script !== 'string') return false;
    const named = /(?:^|\s)(?:-c|--config)(?:=|\s+)(['"]?)([^\s'"]+)\1/.exec(script)?.[2];
    const config = (named ? [resolve(root, named)] : PLAYWRIGHT_CONFIGS.map((f) => join(root, f))).find((f) =>
      existsSync(f),
    );
    if (!config) return true;
    const code = readFileSync(config, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    const states = code.match(/\bstorageState\s*:/g)?.length ?? 0;
    const pinned = code.match(/\bstorageState\s*:\s*deploymentState\s*\(/g)?.length ?? 0;
    return !(/from\s+['"]@ericminassian\/platform\/e2e['"]/.test(code) && pinned > 0 && pinned === states);
  } catch {
    return true;
  }
}

export interface EdgeWaitResult {
  ok: boolean;
  /** Time from the first request until every check passed (or the deadline). */
  ms: number;
  /** What each check that never passed saw last, e.g. `/__platform/health → revision d01…`. */
  pending: string[];
}

/** A check, started early, that the edge nearest this machine serves a deployment. */
export interface EdgeCheck {
  /**
   * Waits until this machine is served the deployment, at most `timeoutMs`
   * (default `EDGE_TIMEOUT_MS`) from now, and throws if it isn't.
   */
  confirm(timeoutMs?: number): Promise<void>;
  /** Stops checking: the deployment won't be served. */
  stop(): void;
}

/**
 * Starts checking that the edge nearest this machine serves `deploymentId`.
 * `plat deploy` starts it once the deployment's route is written, while the
 * control plane checks the edge nearest it, and confirms it once the
 * platform reports the deployment live: the two waits overlap instead of
 * adding up.
 */
export function startEdgeCheck(
  url: string,
  deploymentId: string,
  checks: EdgeChecks,
  opts: {
    fetch?: typeof fetch;
    intervalMs?: number;
    /** The deployment's pin: check what requests carrying it are served. */
    pin?: string;
  } = {},
): EdgeCheck {
  if (!hasEdgeChecks(checks)) return { confirm: async () => {}, stop: () => {} };
  const { pin, ...rest } = opts;
  const asked = pin ? `requests with its ${DEPLOYMENT_HEADER} header` : 'this machine';
  step(`waiting for ${url} to serve ${deploymentId} to ${asked}`);
  const stop = new AbortController();
  // `confirm` sets the deadline; this one only bounds a check nobody confirms or stops.
  const result = waitForEdge(url, deploymentId, checks, {
    ...rest,
    ...(pin ? { headers: { [DEPLOYMENT_HEADER]: pin } } : {}),
    timeoutMs: 60 * 60_000,
    signal: stop.signal,
  });
  return {
    async confirm(timeoutMs = EDGE_TIMEOUT_MS) {
      const timer = setTimeout(() => stop.abort(), timeoutMs);
      const r = await result.finally(() => clearTimeout(timer));
      if (!r.ok) {
        throw new CliError(
          `the platform reports ${deploymentId} live, but ${url} did not serve it to ${asked} within ${Math.round(r.ms / 1000)}s`,
          { hint: `last seen: ${r.pending.join('; ')}`, exitCode: EXIT.deployFailed },
        );
      }
      info(`  ${pc.dim(`served to this machine after ${(r.ms / 1000).toFixed(1)}s`)}`);
    },
    stop: () => stop.abort(),
  };
}

/**
 * The platform reports a deployment live once the edge nearest the control
 * plane serves it; return only once the edge nearest this machine does too.
 * Throws after `timeoutMs`.
 */
export async function confirmServedHere(
  url: string,
  deploymentId: string,
  checks: EdgeChecks,
  opts: { timeoutMs?: number; fetch?: typeof fetch } = {},
): Promise<void> {
  await startEdgeCheck(url, deploymentId, checks, opts.fetch ? { fetch: opts.fetch } : {}).confirm(
    opts.timeoutMs,
  );
}

/** Polls `url` until every check sees `deploymentId`, or `timeoutMs` passes, or `signal` aborts. */
export async function waitForEdge(
  url: string,
  deploymentId: string,
  checks: EdgeChecks,
  opts: {
    timeoutMs?: number;
    intervalMs?: number;
    fetch?: typeof fetch;
    signal?: AbortSignal;
    /** Sent with every request, e.g. the deployment's pin. */
    headers?: Record<string, string>;
  } = {},
): Promise<EdgeWaitResult> {
  const doFetch = opts.fetch ?? fetch;
  const start = performance.now();
  const deadline = start + (opts.timeoutMs ?? EDGE_TIMEOUT_MS);
  const signal = opts.signal;
  const get = (path: string) =>
    doFetch(new URL(path, url), {
      headers: { ...opts.headers, 'cache-control': 'no-cache' },
      signal: AbortSignal.any([
        AbortSignal.timeout(Math.max(1_000, Math.min(10_000, deadline - performance.now()))),
        ...(signal ? [signal] : []),
      ]),
    });

  // Each probe returns undefined once it sees this deployment, else what it saw instead.
  type Probe = () => Promise<string | undefined>;
  const probes = new Map<string, Probe>();
  if (checks.health) {
    probes.set(HEALTH_PATH, async () => {
      const res = await get(HEALTH_PATH);
      if (!res.ok) return `HTTP ${await discard(res)}`;
      const body = (await res.json().catch(() => undefined)) as { revision?: unknown } | undefined;
      if (body?.revision === deploymentId) return undefined;
      return typeof body?.revision === 'string' ? `revision ${body.revision}` : 'no revision';
    });
  }
  const expected = checks.indexHtml;
  if (expected) {
    probes.set(INDEX_PATH, async () => {
      const res = await get(INDEX_PATH);
      if (!res.ok) return `HTTP ${await discard(res)}`;
      return servesBuild(expected, new Uint8Array(await res.arrayBuffer()), deploymentId);
    });
  }

  const last = new Map<string, string>();
  for (;;) {
    const seen = await Promise.all(
      [...probes].map(async ([path, probe]) => {
        // A request cut short by `signal` saw nothing new.
        const saw = await probe().catch((e: unknown) =>
          signal?.aborted ? (last.get(path) ?? 'no answer yet') : describeFetchError(e),
        );
        return [path, saw] as const;
      }),
    );
    for (const [path, saw] of seen) {
      if (saw === undefined) probes.delete(path);
      else last.set(path, saw);
    }
    const now = performance.now();
    if (probes.size === 0) return { ok: true, ms: now - start, pending: [] };
    if (now >= deadline || signal?.aborted) {
      return { ok: false, ms: now - start, pending: [...probes.keys()].map((p) => `${p} → ${last.get(p)}`) };
    }
    await new Promise<void>((r) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        r();
      };
      const timer = setTimeout(done, Math.min(opts.intervalMs ?? 1_000, deadline - now));
      signal?.addEventListener('abort', done, { once: true });
    });
  }
}

async function discard(res: Response): Promise<number> {
  await res.body?.cancel();
  return res.status;
}

// DNS, TLS and connection errors while a new hostname propagates: keep polling until the deadline.
function describeFetchError(err: unknown): string {
  const cause = err instanceof Error ? err.cause : undefined;
  if (cause instanceof Error) return cause.message;
  return err instanceof Error ? err.message : String(err);
}

/**
 * Whether `served` is the built page: the same bytes, or the same page with
 * the analytics agent's tag the deploy added, naming `deploymentId`.
 */
export function servesBuild(built: Buffer, served: Uint8Array, deploymentId: string): string | undefined {
  if (built.equals(served)) return undefined;
  const tagged = findAgentTag(new TextDecoder().decode(served));
  if (!tagged) return 'not this build';
  if (tagged.rev !== deploymentId) return `agent tag of ${tagged.rev}`;
  return tagged.page === new TextDecoder().decode(built) ? undefined : 'not this build';
}

/**
 * The agent tag a deploy put in a page (core's `agentScriptTag`), with the
 * deployment it names and the page as it was built: what's left when the tag
 * is taken out. Here rather than in core, whose analytics module the agent
 * itself bundles.
 */
export function findAgentTag(html: string): { rev: string; page: string } | undefined {
  const prefix = AGENT_PATH_PREFIX.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const tag = new RegExp(
    `<script async src="${prefix}[A-Za-z0-9_-]+\\.js" data-rev="([^"]*)"[^>]*></script>`,
  ).exec(html);
  if (!tag) return undefined;
  const rev = tag[1]!
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
  return { rev, page: html.slice(0, tag.index) + html.slice(tag.index + tag[0].length) };
}
