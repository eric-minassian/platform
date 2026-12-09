/**
 * The control plane calls a deployment live once the CloudFront edge nearest
 * to it serves the new route. Other edge locations read the KeyValueStore
 * change seconds later, so `plat deploy` waits until the edge nearest to this
 * machine serves it too. Whatever runs next (smoke or e2e checks in CI) then
 * tests the new version, not the previous one.
 *
 * The servers of one edge location pick the change up at different times: a
 * browser has opened a page of the previous deployment 14 s after this check
 * saw the new one, while its next request reached the new server. So each
 * check asks on a connection of its own, and passes only once it has seen the
 * new deployment `EDGE_CONFIRMATIONS` times in a row.
 *
 * A protected stage answers its pages with the access gate's 401. Whoever may
 * deploy a stage may mint its access token, so `plat deploy` passes one in
 * (`access`), and the check reads `index.html` as an open stage's.
 *
 * An `auth.required` stage's edge serves its pages to signed-in browsers
 * alone, so its check reads `/__platform/health` only, which its server
 * answers with the deployment it runs.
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
import { Cause, Clock, Effect, Fiber, Option, Schedule, Schema } from 'effect';
import { HttpClient, type HttpClientResponse } from 'effect/http';
import pc from 'picocolors';
import { localRouteRecord } from './dev/router.ts';
import { CliError, EXIT, Output } from './util/output.ts';

export const INDEX_PATH = '/index.html';

/** Route changes have taken 5–55 s to reach a given edge (docs/DESIGN.md, "Risks"). */
export const EDGE_TIMEOUT_MS = 180_000;

/**
 * Answers in a row, each on a new connection, that a check needs from the public route. One
 * answer is enough for a pin, which every edge serves as soon as the deployment is written.
 */
export const EDGE_CONFIRMATIONS = 3;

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
  // A page of an `auth.required` stage is no one's to read without signing in.
  const index =
    opts.hasStatic &&
    manifest.web?.static &&
    !manifest.auth?.required &&
    decide(record, INDEX_PATH).t === 'static'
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
   * (default `EDGE_TIMEOUT_MS`) from now, and fails if it isn't.
   */
  readonly confirm: (timeoutMs?: number) => Effect.Effect<void, CliError, Output>;
  /** Stops checking: the deployment won't be served. */
  readonly stop: Effect.Effect<void>;
}

/** How often the edge is asked again. */
const EDGE_INTERVAL_MS = 1_000;

/**
 * Starts checking, in the current scope, that the edge nearest this machine
 * serves `deploymentId`. `plat deploy` starts it once the deployment's route
 * is written, while the control plane checks the edge nearest it, and
 * confirms it once the platform reports the deployment live: the two waits
 * overlap instead of adding up. Closing the scope stops it.
 */
export const startEdgeCheck = Effect.fn('startEdgeCheck')(function* (
  url: string,
  deploymentId: string,
  checks: EdgeChecks,
  opts: {
    intervalMs?: number;
    /** The deployment's pin: check what requests carrying it are served. */
    pin?: string;
    access?: AccessCookie;
  } = {},
) {
  if (!hasEdgeChecks(checks)) return { confirm: () => Effect.void, stop: Effect.void } satisfies EdgeCheck;
  const { pin } = opts;
  const asked = pin ? `requests with its ${DEPLOYMENT_HEADER} header` : 'this machine';
  yield* (yield* Output).step(`waiting for ${url} to serve ${deploymentId} to ${asked}`);
  const edge = yield* edgePoller(url, deploymentId, checks, {
    ...(opts.intervalMs === undefined ? {} : { intervalMs: opts.intervalMs }),
    ...(pin ? { pin } : {}),
    ...(opts.access ? { access: opts.access } : {}),
  });
  // `confirm` sets the deadline; the scope ends a check nobody confirms.
  const fiber = yield* Effect.forkScoped(edge.served);
  return {
    confirm: (timeoutMs = EDGE_TIMEOUT_MS) =>
      Effect.gen(function* () {
        const served = yield* Fiber.join(fiber).pipe(Effect.timeoutOption(timeoutMs));
        if (Option.isNone(served)) {
          yield* Fiber.interrupt(fiber);
          const { ms, pending } = yield* edge.status;
          return yield* new CliError(
            `the platform reports ${deploymentId} live, but ${url} did not serve it to ${asked} within ${Math.round(ms / 1000)}s`,
            { hint: `last seen: ${pending.join('; ')}`, exitCode: EXIT.deployFailed },
          );
        }
        return yield* (yield* Output).info(
          `  ${pc.dim(`served to this machine after ${(served.value / 1000).toFixed(1)}s`)}`,
        );
      }),
    stop: Fiber.interrupt(fiber).pipe(Effect.asVoid),
  } satisfies EdgeCheck;
});

/**
 * The platform reports a deployment live once the edge nearest the control
 * plane serves it; return only once the edge nearest this machine does too.
 * Fails after `timeoutMs`.
 */
export const confirmServedHere = (
  url: string,
  deploymentId: string,
  checks: EdgeChecks,
  opts: { timeoutMs?: number } = {},
): Effect.Effect<void, CliError, Output | HttpClient.HttpClient> =>
  Effect.scoped(
    Effect.flatMap(startEdgeCheck(url, deploymentId, checks), (check) => check.confirm(opts.timeoutMs)),
  );

/** Polls `url` until every check sees `deploymentId`, or `timeoutMs` passes. */
export const waitForEdge = Effect.fn('waitForEdge')(function* (
  url: string,
  deploymentId: string,
  checks: EdgeChecks,
  opts: {
    timeoutMs?: number;
    intervalMs?: number;
    /** The deployment's pin, sent with every request. */
    pin?: string;
    access?: AccessCookie;
  } = {},
) {
  const timeoutMs = opts.timeoutMs ?? EDGE_TIMEOUT_MS;
  const edge = yield* edgePoller(url, deploymentId, checks, { ...opts, timeoutMs });
  const served = yield* edge.served.pipe(Effect.timeoutOption(timeoutMs));
  if (Option.isSome(served)) return { ok: true, ms: served.value, pending: [] } satisfies EdgeWaitResult;
  return { ok: false, ...(yield* edge.status) } satisfies EdgeWaitResult;
});

/** `/__platform/health`'s answer, as far as the check reads it. */
const HealthBody = Schema.Struct({ revision: Schema.optional(Schema.Unknown) });
const decodeHealth = Schema.decodeUnknownOption(HealthBody);

/**
 * A protected stage's access cookie (`name=value`), for a check that meets its
 * gate. Asked for when the gate first answers, and again each round until it
 * succeeds.
 */
export type AccessCookie = Effect.Effect<string, unknown>;

/**
 * Asks the edge, every `intervalMs`, each path not yet seen serving
 * `deploymentId` enough times in a row (`EDGE_CONFIRMATIONS`): `served`
 * succeeds with the time from the first request once every path has; `status`
 * says what the ones still pending saw last. A request cut short (interrupted)
 * saw nothing new.
 */
const edgePoller = Effect.fnUntraced(function* (
  url: string,
  deploymentId: string,
  checks: EdgeChecks,
  opts: { intervalMs?: number; pin?: string; access?: AccessCookie; timeoutMs?: number },
) {
  const http = yield* HttpClient.HttpClient;
  const start = yield* Clock.currentTimeMillis;
  const confirmations = opts.pin ? 1 : EDGE_CONFIRMATIONS;
  let cookie: string | undefined;
  // Each request gets up to 10 s, less near the deadline (`timeoutMs`; none for a started check).
  const deadline = start + (opts.timeoutMs ?? Number.POSITIVE_INFINITY);
  const get = (path: string) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const headers: Record<string, string> = {
        'cache-control': 'no-cache',
        // A new connection each time, so the answers come from more than one of the edge's servers.
        connection: 'close',
        ...(opts.pin ? { [DEPLOYMENT_HEADER]: opts.pin } : {}),
        ...(cookie ? { cookie } : {}),
      };
      return yield* http
        .get(new URL(path, url), { headers })
        .pipe(Effect.timeout(Math.max(1_000, Math.min(10_000, deadline - now))));
    });

  // Each probe succeeds with undefined once it sees this deployment, else with what it saw instead.
  type Probe = Effect.Effect<string | undefined, unknown>;
  const probes = new Map<string, Probe>();
  if (checks.health) {
    probes.set(
      HEALTH_PATH,
      Effect.gen(function* () {
        const res = yield* get(HEALTH_PATH);
        if (!ok(res)) return `HTTP ${yield* discard(res)}`;
        const body = yield* res.json.pipe(
          Effect.map((json) => Option.getOrUndefined(decodeHealth(json))),
          Effect.orElseSucceed(() => undefined),
        );
        if (body?.revision === deploymentId) return undefined;
        return typeof body?.revision === 'string' ? `revision ${body.revision}` : 'no revision';
      }),
    );
  }
  const expected = checks.indexHtml;
  if (expected) {
    probes.set(
      INDEX_PATH,
      Effect.gen(function* () {
        let res = yield* get(INDEX_PATH);
        // A protected stage's gate answers its pages with 401 to a request without its cookie
        // (core access.ts).
        if (res.status === 401 && cookie === undefined && opts.access) {
          yield* discard(res);
          const access = yield* opts.access.pipe(
            Effect.map((value) => ({ value })),
            Effect.catch((e) => Effect.succeed({ refused: e instanceof Error ? e.message : String(e) })),
          );
          if ('refused' in access) return `HTTP 401, and no access token: ${access.refused}`;
          cookie = access.value;
          res = yield* get(INDEX_PATH);
        }
        if (!ok(res)) return `HTTP ${yield* discard(res)}`;
        return servesBuild(expected, new Uint8Array(yield* res.arrayBuffer), deploymentId);
      }),
    );
  }

  const last = new Map<string, string>();
  // How many times in a row each path still pending has seen this deployment.
  const seen = new Map<string, number>();
  // Each round asks only the paths still pending.
  const round = Effect.suspend(() =>
    Effect.forEach(
      [...probes],
      ([path, probe]) =>
        probe.pipe(
          Effect.catch((e) => Effect.succeed(describeFetchError(e))),
          Effect.tap((saw) =>
            Effect.sync(() => {
              const times = saw === undefined ? (seen.get(path) ?? 0) + 1 : 0;
              seen.set(path, times);
              if (times >= confirmations) probes.delete(path);
              else if (saw === undefined)
                last.set(path, `this deployment, ${times} of ${confirmations} times in a row`);
              else last.set(path, saw);
            }),
          ),
        ),
      { concurrency: 'unbounded', discard: true },
    ),
  ).pipe(Effect.map(() => probes.size));
  const elapsed = Effect.map(Clock.currentTimeMillis, (now) => now - start);
  return {
    served: round.pipe(
      Effect.repeat({
        until: (left) => left === 0,
        schedule: Schedule.spaced(opts.intervalMs ?? EDGE_INTERVAL_MS),
      }),
      Effect.andThen(elapsed),
    ),
    status: Effect.map(elapsed, (ms) => ({
      ms,
      pending: [...probes.keys()].map((p) => `${p} → ${last.get(p) ?? 'no answer yet'}`),
    })),
  };
});

const ok = (res: HttpClientResponse.HttpClientResponse) => res.status >= 200 && res.status < 300;

/** Reads and drops the body, so the connection is free again; the status. */
const discard = (res: HttpClientResponse.HttpClientResponse) =>
  Effect.as(Effect.ignore(res.arrayBuffer), res.status);

// DNS, TLS and connection errors while a new hostname propagates: keep polling until the deadline.
function describeFetchError(err: unknown): string {
  if (Cause.isTimeoutError(err)) return 'The operation was aborted due to timeout';
  // The transport failure's own cause (fetch's TypeError), then that error's (DNS, TLS).
  const fetchError = err instanceof Error && err.cause instanceof Error ? err.cause : err;
  const cause = fetchError instanceof Error ? fetchError.cause : undefined;
  if (cause instanceof Error) return cause.message;
  return fetchError instanceof Error ? fetchError.message : String(fetchError);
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
