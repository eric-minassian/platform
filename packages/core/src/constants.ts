/**
 * Platform-wide constants. These are the only values baked into published
 * packages; everything account-specific (account ID, bucket names, ARNs)
 * comes from the deployed platform at runtime, because this repo is public.
 */
export const PLATFORM_DEFAULTS = {
  /** Apps are served at `<app>.<domain>`; previews at `<app>--<stage>.<domain>`. */
  domain: 'ericminassian.com',
  region: 'us-east-1',
  /** Control plane: console + API. */
  apiUrl: 'https://platform.ericminassian.com',
  /** Audience the API expects in GitHub Actions OIDC tokens. */
  oidcAudience: 'https://platform.ericminassian.com',
  /** Local dev router. Apps are served at `http://<app>.localhost:<port>`. */
  localDomain: 'localhost',
  localPort: 3000,
} as const;

/** Prefix for every platform-owned path (auth, health) on every app host. */
export const PLATFORM_PATH_PREFIX = '/__platform/';
export const HEALTH_PATH = '/__platform/health';

/**
 * Body served at `HEALTH_PATH`: by the SDK when the stage has a server, else
 * by the edge router from its route record. `revision` is the deployment id,
 * so a poller can tell which deployment answered.
 */
export interface HealthResponse {
  ok: true;
  app: string;
  stage: string;
  revision: string;
}

/** Header the router sets so apps (and the cache key) see the public host. */
export const HOST_HEADER = 'x-platform-host';
/**
 * A deployment's pin: the router serves a request carrying it that
 * deployment's files and server, whether or not its route has reached the
 * edge yet (`signDeploymentPin`). The deployer issues one to the deploy's
 * caller, so CI tests the new build without waiting for the route. The router
 * takes it off every request before an origin sees it.
 */
export const DEPLOYMENT_HEADER = 'x-platform-deployment';
/**
 * The pin as a cookie, which the router takes as it does `DEPLOYMENT_HEADER`:
 * how browser tests send it (`deploymentState()` from
 * `@ericminassian/platform/e2e`), since a browser sends a host's cookies to
 * that host alone, where a header would go to every origin a page calls.
 */
export const DEPLOYMENT_COOKIE = '__plat_deployment';
/** Where `plat deploy --pin` leaves the pin for the job's later steps. */
export const DEPLOYMENT_HEADER_ENV = 'PLATFORM_DEPLOYMENT_HEADER';
/** The edge's proof of access to a protected stage, on its host alone (`__Host-`; core access.ts). */
export const ACCESS_COOKIE = '__Host-plat-access';
/**
 * The edge's proof that a browser signed in to an `auth.required` app, on its
 * host alone: its server sets it with the session (`signSessionCookie` in
 * core access.ts). `plat dev`'s plain http can't keep a `__Host-` cookie, so
 * there it's `SESSION_COOKIE_LOCAL`.
 */
export const SESSION_COOKIE = '__Host-plat-session';
export const SESSION_COOKIE_LOCAL = 'plat-session';
/**
 * Where `plat access token --export` leaves a protected stage's access cookie
 * for the job's later steps: the browser tests send it (`deploymentState()`),
 * whether or not the deploy left a pin.
 */
export const ACCESS_TOKEN_ENV = 'PLATFORM_ACCESS_TOKEN';
/**
 * The router distribution's origins a static request's origin group pairs:
 * the sites bucket, then the function that answers a build's missing file
 * with its `404.html` (`NOT_FOUND_FILE`).
 */
export const SITES_ORIGIN_ID = 'sites';
export const NOT_FOUND_ORIGIN_ID = 'not-found';
/** A static build's page for files it doesn't have, served with status 404. */
export const NOT_FOUND_FILE = '404.html';
/**
 * The not-found origin's own behavior on the distribution, which only exists
 * so the distribution holds that origin: the router runs there as everywhere
 * else and never sends a request to it.
 */
export const NOT_FOUND_PATH = '/__platform/not-found';

/** Trace propagation header (W3C traceparent is also honored). */
export const TRACE_HEADER = 'x-platform-trace';

/**
 * The secret the router sends a request-mode server (a function URL anyone
 * can call) with each request: the stage's `originSecret`. The SDK answers
 * 403 to a request without it before any app code runs.
 */
export const ORIGIN_HEADER = 'x-platform-origin';

/**
 * The viewer's `Authorization`, which the router copies here for every
 * server request: OAC signs a Web Function request into `Authorization`,
 * overwriting the viewer's. The router replaces any copy a viewer sends, and
 * the SDK's request adapters restore `Authorization` from it on requests only
 * the edge can make (a Web Function's signed ones, a function URL's with
 * `ORIGIN_HEADER`), so app code sees the viewer's in both compute modes.
 */
export const VIEWER_AUTHORIZATION_HEADER = 'x-platform-authorization';

/**
 * The client's `ip:port` as the edge saw the connection; IPv6 is unbracketed
 * (`2001:db8::7:51234`). CloudFront sets it and replaces any copy a client
 * sends (so does `plat dev`), and servers only take requests from the edge
 * (Web Function endpoints signed ones, request-mode servers those carrying
 * `ORIGIN_HEADER`), so apps can trust it.
 */
export const VIEWER_ADDRESS_HEADER = 'cloudfront-viewer-address';
/** The client's country (ISO 3166-1 alpha-2), from the edge; absent locally. */
export const VIEWER_COUNTRY_HEADER = 'cloudfront-viewer-country';

/**
 * Partition-key prefix of the SDK's rate-limit counters in a stage's table
 * (`_rl#<limit>#<key>`). Collection names start with a letter, so no
 * document shares it; the data browser leaves these items out.
 */
export const RATE_LIMIT_PK_PREFIX = '_rl#';

/** How long the edge's request floor asks a client over it to wait: WAF counts the last minute. */
export const EDGE_RETRY_AFTER_SECONDS = 60;

/**
 * The control plane worker's invoke job that the edge floor's alarm runs when
 * it goes off (an EventBridge rule in the foundation stack): it turns the floor on.
 */
export const EDGE_FLOOR_JOB = 'edge-floor';

/**
 * The body of the edge floor's 429 (`limits.edgeRequestsPerMinute`): the SDK's
 * `RateLimited`, so a generated web client decodes it like an app's own 429.
 */
export const EDGE_RATE_LIMITED_BODY = {
  _tag: 'RateLimited',
  message: `Too many requests. Try again in ${EDGE_RETRY_AFTER_SECONDS} seconds.`,
  retryAfter: EDGE_RETRY_AFTER_SECONDS,
} as const;

/** Tags on every AWS resource the engine creates. */
export const TAGS = {
  managed: 'platform:managed',
  app: 'platform:app',
  stage: 'platform:stage',
} as const;

/** The production stage. Its host has no stage suffix. */
export const PROD_STAGE = 'prod';
/** Stage name used by `plat dev` against the AWS Emulator. */
export const LOCAL_STAGE = 'local';

/** Lambda runtime for Web Functions, request-mode servers and worker (Event) Functions. */
export const NODE_RUNTIME = 'nodejs24.x';
