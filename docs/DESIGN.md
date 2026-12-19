# Platform design

A personal, AI-first PaaS on a single AWS account. An agent (or a person) can
take an idea to `https://<app>.ericminassian.com` with auth, a database,
queues, events, cron, file storage, live updates to browsers, email, CI/CD,
preview environments, built-in observability, browser analytics and feature
flags, with no setup per app. Idle apps cost about nothing.

Status: scaffold (November 2026). Decisions below were made with Eric; the
"Decision log" at the end records why.

## Goals and constraints

- **Zero setup per app.** Creating an app needs no DNS change, no
  certificate, no AWS credentials, no infrastructure code.
- **Apps never own infrastructure.** An app repo contains code plus a small,
  cloud-neutral `plat.config.ts`. No CloudFormation, CDK or AWS SDK calls in
  apps; the platform's control plane provisions everything with direct AWS API
  calls. Apps stay portable.
- **Cheap at rest.** Everything scales to zero. No NAT gateways, load
  balancers, customer-managed KMS keys or Secrets Manager.
- **Single AWS account** (`platform-prod` in Eric's existing organization; no
  per-app accounts). DynamoDB only for now.
- **Observability built in.** Every request, job and error is instrumented by
  the platform; `platform.ericminassian.com` shows it.
- **Invite-only.** Members are GitHub accounts listed in `platform.config.ts`.
  Apps belong to orgs of members, who work on them together.
- **CLI-first for AI.** `plat` is the interface for agents (everything has
  `--json`). No MCP server.
- **Graduation stays possible.** A successful app can move to its own account
  without code changes.

## Architecture

```
                        *.ericminassian.com  (root zone, eric-minassian/aws: `*` CNAME → edge.platform…)
                                   │
                  ┌────────────────▼─────────────────┐
                  │ CloudFront distribution (router) │  one for all apps, wildcard cert
                  │  viewer-request CloudFront Fn ───┼──► KeyValueStore: host → route record
                  └───────┬─────────────────┬──────┬─┘
              static      │                 │      │  /__platform/realtime: WebSocket (no OAC)
                          │                 │      └─────────────────────────────────┐
                          │                 │  server (OAC, or the origin secret)    ▼
                          ▼                 ▼                              AppSync Event API (one;
         S3 sites bucket (per deploy)   Web Function or request Lambda       a namespace per stage)
                                            │  (fetch handler, SDK wrapper)          ▲ publish (IAM)
     ┌──────────────────────────────────────┼─────────────────────────────────────┐  │
     │ per stage:  DynamoDB table · SQS dead-letter queue · EventBridge bus ·      ├─┘
     │             Scheduler group · worker Lambda (queues/events/crons) · Cognito │
     │             channel namespace · SES tenant · IAM role (scoped, boundary) ·  ├──► SES (mail.platform…,
     │             log groups                                                      │     a tenant per stage)
     └──────────────────────────────────────┬─────────────────────────────────────┘
                                            │ stdout JSON telemetry
                              CloudWatch Logs ──(account subscription)──► Firehose ──(~60 s buffers, S3)──► telemetry processor
                                                                                   │ rollups, error groups
     platform.ericminassian.com  (the control plane, itself a platform app)       ▼
       API /v1 + console · deployer · pinger · cost · reaper ◄────────── telemetry + state tables
```

### Components

| Component                                  | What it is                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/core`                            | Contracts shared by everything: naming, app config schema, bindings, telemetry schema, router decision, and the control plane API (`PlatformApi`), all as Effect schemas. Isomorphic.                                                                                                                                                                |
| `packages/sdk` (`@ericminassian/platform`) | What app code imports: every resource as an Effect service, `toFetchHandler`/`defineWorker`, and an in-memory platform for tests. Also the server wrapper (a Web Function's HTTP server, or a request-mode Lambda handler) and the worker dispatcher, all auto-instrumented; `Analytics` and `Flags`; and the browser analytics agent (`src/agent`). |
| `packages/engine`                          | Idempotent "ensure" drivers over the AWS SDK. Deploys, rolls back and destroys stages. Also wraps the AWS Emulator, and holds the analytics ingest's logic (`src/analytics`) and the generated agent bundle.                                                                                                                                         |
| `packages/cli` (`@ericminassian/plat`)     | `init`, `dev`, `test`, `build`, `deploy`, `apps`, `orgs`, `members`, `logs`, `metrics`, `errors`, `traces`, `data`, `secrets`, `rollback`, `destroy`, `analytics`, `vitals`, `events`, `funnel`, `retention`, `sessions`, `flags`, `experiments`.                                                                                                    |
| `services/control-plane`                   | The `platform` app: API, console, deployer, telemetry processor, uptime pinger, cost collector, compute chooser, preview reaper, storage expiry, analytics and flags API, experiments, salt job.                                                                                                                                                     |
| `foundation/`                              | The platform's shared resources (DNS, certificates, router, buckets, tables, Cognito, the realtime Event API and its authorizer, the SES mail domain, the analytics ingest and replay bucket, the telemetry Firehose stream and bucket, the compile cache builder, IAM) as one CDK stack, and the deploy that brings up the control plane on them.   |
| `templates/app`                            | What `plat init` copies: an Effect app (HttpApi server, worker, React SPA on a generated client) with auth, a todo collection, a queue, an event, a cron, a file store, and agent docs.                                                                                                                                                              |

## The app contract

### `plat.config.ts`

```ts
import { channel, defineApp, event, flag, queue, tracked } from '@ericminassian/platform/config';
import { EmailJob, TodoChanged, TodoCreated } from './src/domain.ts'; // Effect Schemas

const app = defineApp({
  name: 'todo',
  description: 'Shared todo lists', // the public directory shows it; `listed: false` keeps the app out
  web: {
    server: 'src/server.ts',
    static: 'web/dist',
    build: 'pnpm --dir web build',
    dev: { command: 'pnpm --dir web dev' }, // listens on $PLATFORM_DEV_WEB_PORT
    spa: true,
    serverRoutes: ['/api/'],
    compute: 'auto', // or 'request' / 'instance': how the server runs (see Compute)
  },
  auth: true, // or { required, account, native: { callbacks } } (see Identity)
  db: true, // one document DB per stage; collections are declared in code
  worker: { timeoutSeconds: 120, memoryMb: 1024 }, // every handler's, unless it sets its own
  queues: { emails: queue(EmailJob, { maxAttempts: 3 }) },
  events: { 'todo.created': event(TodoCreated) }, // event types the worker subscribes to
  crons: {
    cleanup: '0 3 * * *', // 5-field UTC cron or rate(...)
    listen: { schedule: 'rate(1 minute)', memoryMb: 256, timeoutSeconds: 90 }, // its own function
  },
  storage: { uploads: {}, exports: { public: true, expireAfterDays: 7 } }, // or ['uploads']
  secrets: ['STRIPE_KEY'],
  env: { FEATURE_X: 'on' },
  realtime: {
    subscribe: 'signed-in', // or 'public' (the default)
    channels: { 'user/*': channel(TodoChanged) }, // browsers subscribe; server and worker publish
  },
  email: { name: 'Todo', dailyLimit: 500 }, // or `true`; sends from todo@mail.platform.ericminassian.com
  analytics: { events: { 'todo.completed': tracked<{ list: string }>() }, replay: 0.25 }, // or `true`
  flags: { 'new-board': flag(), pricing: flag({ variants: ['control', 'cheap'] }) }, // set per stage, no deploy
});
export default app;

declare module '@ericminassian/platform/config' {
  interface Register {
    app: typeof app;
  }
}
```

- **Schema.** `AppConfig` (what authors write) and `ManifestSchema` (what the
  CLI and API validate) live in `packages/core/src/manifest.ts`. Keep them
  small: every field is a promise the platform keeps on any cloud.
- **Evaluation.** `plat` finds the nearest `plat.config.ts`, bundles it with
  esbuild (packages stay external), imports the result and validates the
  default export's JSON form. That JSON is what `plat build` writes to
  `manifest.json` and `plat deploy` sends, so the control plane never runs app
  code.
- **Typed code.** `Register` hands the literal config to the SDK
  (`packages/sdk/src/register.ts`). `plat.config.ts` augments it in
  `@ericminassian/platform/config`, the one SDK module every app imports.
  - Queue, event, store and secret names must be declared ones, and only a
    `public` store has a public URL.
  - Bodies and details must be the types of the schemas `queue(Schema)` /
    `event(Schema)` declare.
  - Realtime channels must match a declared pattern (`board`, or `boards/*`
    for every channel below it), and their events the type of `channel(Schema)`,
    both where the server publishes and where the browser subscribes.
  - `defineWorker` must handle exactly the declared queues, events and crons.
- **Payload schemas.** A queue's, event's or channel's schema stays in the
  evaluated config, which the SDK reads through `app` (the default export,
  given to `toFetchHandler` and `defineWorker`; their types require it once
  the config declares a schema). Sends encode with it (a value it refuses is a
  defect at the send), the worker decodes before a handler runs, and the
  browser's `RealtimeClient.subscribe(channel, Schema)` decodes each event.
  The JSON form drops the schemas: the wire and the manifest stay JSON, and a
  queue or event declared as `{}` carries untyped JSON as before.

### Code

- **Server**: the default export of `web.server` is
  `toFetchHandler(layer, { app })`, which serves an `HttpApi` and passes route
  patterns, logs and the error behind a 500 to the platform's telemetry. `plat build` bundles it with the
  SDK's `serve`, which adds the platform routes and request telemetry around
  it and runs either way the platform runs a server (see
  [Compute](#compute)): it listens on `AWS_LAMBDA_HTTP_ENDPOINT` (a Web
  Function, and `plat dev`), and otherwise exports the streaming handler a
  request-mode function calls per request. App code is the same in both.
- **Worker**: `export default defineWorker({ app, layer, queues, events, crons })`.
  One bundle per stage handles all of them; the wrapper dispatches on event
  shape, and retries or dead-letters a failed run (see [Jobs](#jobs)).
  Handlers get payloads decoded with the schemas declared in `plat.config.ts`
  and run on `layer`.
  - The worker's Lambda runs every handler with `worker.memoryMb` and
    `worker.timeoutSeconds`.
  - A queue, event or cron that sets its own `memoryMb` or `timeoutSeconds`
    (`queue(Job, { memoryMb })`, `event(Detail, { timeoutSeconds })`, a cron's
    object form), or a queue that sets `concurrency`, runs in a Lambda of
    its own: the same bundle, environment and log group, with its triggers
    pointed there. A setting it leaves out is the worker's.
- **Resources**: only through `@ericminassian/platform`, as Effect services.
  `Db.collection()` maps collections onto the stage's single table
  (partition/sort keys, up to three pinned index slots, TTL), so adding a
  collection needs no deploy-time provisioning; documents are encoded and
  decoded with a schema. `db.transact` writes across collections all or none
  (TransactWriteItems); `putMany`/`deleteMany` batch writes that needn't be.
  `@ericminassian/platform/api` holds the browser-safe pieces an `HttpApi`
  definition shares with its web client.
- **Realtime**: the server and worker publish with the `Realtime` service; the
  browser subscribes with `RealtimeClient` from `@ericminassian/platform/client`.
  See [Realtime](#realtime).
- **Email**: the server and worker send with the `Email` service. See
  [Email](#email).
- **Analytics and flags**: browsers `track()` declared events and read
  `flag()`s from `@ericminassian/platform/client`; the server and worker
  have `Analytics.track` and `Flags.get`. See [Browser analytics](#browser-analytics)
  and [Feature flags and experiments](#feature-flags-and-experiments).
- **Rate limits**: `RateLimits` checks limits in the server and worker, and
  `RateLimits.middleware` puts one in front of `HttpApi` endpoints. See
  [Rate limits](#rate-limits).
- **Storage**: the `Storage` service's stores; browsers fetch a public store's
  files with `storageUrl` from `@ericminassian/platform/client`. See
  [Storage](#storage).
- **Unit tests**: `Platform.layerMemory()` runs every resource in memory: the
  merge of each service's own `layerMemory`, which record to one log that
  `Platform.Memory` reads. Its
  `Db` stores items exactly as DynamoDB holds them, and one test scenario runs
  against both it and DynamoDB in the emulator. From the testing module,
  `PlatformTest.client(Api, HttpLive, { app, users })` serves the app behind
  the server wrapper on it with a typed client per user, and
  `runJob(worker, job)` runs a job through the worker as deployed.
- **Infrastructure as services.** The SDK reads the stage's bindings and
  environment through Effect's `Config` into services (`Bindings`, the AWS
  clients, telemetry), built once per server or worker instance and shared by
  the wrapper and the app; nothing is a process-wide global, so tests run
  side by side on bindings of their own.

### Bindings

The engine passes resource names to the runtime in one environment variable,
`PLATFORM_BINDINGS` (JSON, decoded with the `Bindings` schema in
`packages/core/src/bindings.ts`, so a stage whose bindings are missing or
broken fails while it starts, not on first use): account, table,
jobs (declared queues, handlers' own functions and attempts, the dead-letter
queue, the schedule group and role), bus, storage prefix, secrets paths, auth
settings, realtime namespace and
publish endpoint, email sender and tenant, worker name, public URL, and the
stage key. The stage key is
a random secret the engine creates once per stage in SSM. The SDK seals `db`
query cursors and signs realtime subscribe tokens with keys derived from it, so
cursors are opaque and neither can be forged.

## Naming: names are the state

Everything for a stage shares the base `<app>--<stage>` (`--` cannot appear in
app or stage names), so the engine can always rediscover what it owns from
names plus `platform:app` / `platform:stage` tags. There is no state file to
lose. App names are 3–30 chars; stages 2–20 (`prod`, `pr-12`, `local`).

| Resource     | Name                                                                                                                                                                  |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host         | `todo.ericminassian.com`, previews `todo--pr-12.ericminassian.com`; prod also at its hosts in platform.config.ts `hosts`                                              |
| Server       | Web Function `todo--prod` (endpoints `live`, `live-b`); request-mode function `todo--prod--web` (aliases `live`, `live-b`, a function URL each)                       |
| Worker       | `todo--prod--worker`; a handler's own `…--worker--<queue\|event\|cron>-<name>` (`.` and `:` in event types become `_`; hashed past 64)                                |
| Table        | `todo--prod`                                                                                                                                                          |
| Dead letters | SQS `todo--prod--jobs--dead` (queues from before 0.4.0 were `todo--prod--emails` / `…--dlq`)                                                                          |
| Bus / rules  | `todo--prod` / `todo--prod--<event>`                                                                                                                                  |
| Schedules    | group `todo--prod` (crons; jobs' retries and delayed sends `_q-<queue>-<id>`, `_c-…`, `_e-<hash>-…`)                                                                  |
| Channels     | namespace `todo--prod` in `platform-realtime` (hashed past 50)                                                                                                        |
| Email        | `todo@mail.platform.ericminassian.com` (previews `todo--pr-12@…`); SES tenant and configuration set `todo--prod`; usage rows `mail#todo#prod` in `platform-telemetry` |
| Role         | `/platform/apps/todo--prod`                                                                                                                                           |
| Logs         | `/platform/apps/todo/prod/{web,web.local,worker,browser}`                                                                                                             |
| Source maps  | `s3://platform-<acct>-<region>-artifacts/todo/prod/<deploymentId>/maps/<path>.map`                                                                                    |
| Replays      | `s3://platform-<acct>-<region>-replays/todo/prod/<day>/<sid>/<seq>`                                                                                                   |
| Flags        | rules in the state table; the stage's document at `flags#todo#prod` in `platform-telemetry`                                                                           |
| Secrets      | `/platform/apps/todo/{prod,_shared}/secrets/NAME`                                                                                                                     |
| Stage key    | `/platform/apps/todo/prod/stage-key`                                                                                                                                  |
| Static files | `s3://platform-<acct>-<region>-sites/todo/prod/<deploymentId>/`                                                                                                       |
| Storage      | `s3://platform-<acct>-<region>-storage/todo/prod/<store>/`; public stores `…-storage/_public/todo/prod/<store>/`                                                      |

## Routing

One CloudFront distribution serves `*.ericminassian.com` with one wildcard
certificate. A viewer-request CloudFront Function (JS runtime 2.0) looks up the
`Host` in a CloudFront KeyValueStore and applies `decide()`
(`packages/core/src/router/decide.js`; the same file is inlined at the edge and
used by `plat dev`):

- `/__platform/*` and server routes (`/api/` by default) go to the stage's
  server, in whichever compute mode the route record names (see
  [Compute](#compute)). The function calls `cf.updateRequestOrigin()`:
  - a Web Function endpoint (instance mode) with OAC (origin type `lambda`,
    signing `always-amz-auth`). That signing mode sends bodies as
    `UNSIGNED-PAYLOAD`, so browsers can POST without hashing;
  - a function URL (request mode, the record's `c: 'r'`) without OAC, which
    would make every client send `x-amz-content-sha256` with a body. It adds
    the stage's origin secret (the record's `k`) as the custom origin header
    `x-platform-origin`, after deleting any copy the viewer sent: CloudFront
    answers 502 when a viewer header has the name of one the function adds.

  Either way it copies the viewer's `Authorization` into
  `x-platform-authorization`, replacing any copy the viewer sent, for the
  SDK to put back (see [Identity](#identity)): OAC signs into
  `Authorization`.

- Files go to the sites bucket under the live deployment's prefix. SPA paths
  get `index.html`.
- `/__platform/realtime` belongs to the router when the stage has realtime
  (the route record's `rt`). A WebSocket handshake goes to the AppSync
  realtime endpoint (no OAC); a plain GET is answered with the browser's
  connection settings. See [Realtime](#realtime).
- `/__platform/storage/<store>/<key>` belongs to the router: a store in the
  route record's `p` is served from the storage bucket, anything else is a 404. See [Storage](#storage).
- `/__platform/page.<hash>.js` (the analytics agent, from the sites bucket
  under `_platform/`) and POSTs to `/__platform/page` and
  `/__platform/page/frames` (to the analytics ingest) belong to the router
  when the route record has `an`, and are a 404 otherwise. See
  [Browser analytics](#browser-analytics).
- A stage without a server has nothing to answer `/__platform/health`, so the
  function answers it from the route record (`revision` is the record's
  deployment id). Every routed stage reports which deployment it serves, for
  the deployer, `plat deploy`/`plat rollback` and the uptime pinger.
- Unknown hosts get a 404.
- A host in platform.config.ts `hosts` has an entry of its own, which the
  platform's deploy writes from the config (`hostRecords`) and deletes once
  the host is gone; it refuses to replace an app's route. An alias (`a`)
  names an app's own prod host: the function reads that record and goes on
  with it, so the app's deploys, rollbacks and destroys never touch the
  alias. Its files keep the app's own host in `x-platform-host`, sharing
  cache entries; its server requests see the alias. A redirect (`x`) is a
  301 to the same path and query on its target. An app's prod knows itself
  by its first alias (bindings `host` and `url`, its Cognito client's
  callback and sign-out URLs); its route, the deploy's edge checks and the
  uptime pinger stay on `<app>.<domain>`. See [DNS](#dns).
- A file a static build doesn't have: for GET and HEAD the function makes an
  origin group (`createRequestOriginGroup`) of the sites bucket and the
  not-found origin, a function URL (`platform-not-found`, OAC) that
  CloudFront asks when S3 answers 403 (a missing key: the distribution can't
  list the bucket) or 404. It reads that deployment's `404.html` from the
  rewritten path and answers with it, status 404, or a plain 404, which the
  edge keeps a day: a deployment's files never change. CloudFront fails over
  only GET, HEAD and OPTIONS, so a POST to a file path still gets S3's 403.
  The distribution holds the origin through a behavior on
  `/__platform/not-found`, where the router runs as everywhere else.
- An `auth.required` stage's pages and server are signed-in browsers' alone
  (see `auth.required` at the edge under [Identity](#identity)).
- The function is `platform-router-<hash of its code>`. A function updated in
  place reaches the edges before a distribution change does, so code that
  needs a new origin would run without it for minutes; a new function is
  switched to in the same distribution update that adds the origin.
- CloudFront Functions are capped at 10 KB, which isn't adjustable. The
  foundation deploys core's code with esbuild's whitespace minification
  (`foundation/src/router-code.ts`): 8.7 KB of a 9.8 KB budget, from 10 KB as
  written. Names and expressions stay as written. Minifying syntax could
  move an `await` into a call's arguments, which the runtime refuses.
  A test there holds the minified code to the budget and to core's answers.
  Run against the real runtime (TestFunction, December 2026), it answered
  as the unminified code did.

While the whole edge is busy, an AWS WAF web ACL runs before the function:
the edge floor, which answers a client sending one host more than
`limits.edgeRequestsPerMinute` requests a minute with a 429. See
[Rate limits](#rate-limits).

The cache key includes the rewritten URI (static keys contain the deployment
id) plus `x-platform-host`, so apps never share cache entries. Static
requests drop the query string, so a page's `?range=…` links share one entry.
The origin request policy is `AllViewerExceptHostHeader` (Web Functions 404 on
a foreign Host, and function URLs need their own). Hashed assets are
immutable. `index.html` and the other unhashed files revalidate in browsers
(`max-age=0`) but stay a year at the edge (`s-maxage`): a deploy writes a new
prefix and never changes one, so an edge copy can't go stale, and a page load
is answered at the edge instead of from S3 in us-east-1 (100–250 ms from the
West Coast, measured November 2026). Server and beacon origins keep their
connections 60 s (`keepAliveTimeout`) instead of CloudFront's 5 s, so a
request after a pause doesn't pay a new TLS handshake to the origin.

A new app or preview is a single KVS entry: no DNS, certificate or
distribution change. Rollback is pointing the entry back (with a new `pk`,
so pins issued before it stop working).

## Response headers

Every response on an app's hosts carries the platform's defaults, and the
headers the app declares in `web.headers` (core `headers.ts`):

```
defaults   Strict-Transport-Security: max-age=63072000 · X-Content-Type-Options: nosniff ·
           Referrer-Policy: strict-origin-when-cross-origin · Content-Security-Policy: frame-ancestors 'self'
response   origin (S3, a server, the not-found function) → cache → response headers policy
           `platform-apps` adds the defaults a response lacks (override: false: a server's own win)
           → viewer-response function `platform-headers-<hash>`: route record (an alias's own) →
             `h` pieces `<host>#h<i>` → JSON → each header missing or still the default gets the app's
4xx, 5xx   CloudFront runs no viewer-response function on them: the not-found function reads the
           deployment's `__platform/headers.json` for its 404 page, the SDK's server wrapper adds the
           set to its own responses (`plat build` passes `web.headers` to `serve`)
deploy     engine: edgeResponseHeaders(web.headers, headerNeeds(bindings)) → the route and its pieces
           in one UpdateKeys call · the 404 page's file · the set on the deployment, for rollbacks
```

- **Defaults.** They cost no function work: the response headers policy
  covers every response, the router's own answers, errors and public stores
  included (which keep their stricter policy, HSTS added). `frame-ancestors
  'self'` because nothing frames an app's pages but the app itself: the
  console's session replays rebuild a page from its recording in a frame of
  the console's own, previews and the public directory link rather than
  frame, and no app frames another. `X-Frame-Options` would say less and be
  ignored next to any CSP's `frame-ancestors`.
- **An app's headers** replace defaults or add to them. Names that describe
  one response or the connection (`Set-Cookie`, `Content-Type`,
  `Content-Length`, `Cache-Control`, hop-by-hop ones) and the ones CloudFront
  keeps from functions (a 502 otherwise) are refused, as are `x-platform-*`;
  values are one line of printable ASCII, at most 6,000 characters in all.
  The function only replaces a header that is missing or still holds the
  default, so a server's own header wins at the edge too (a server that sends
  exactly the default value gets the app's).
- **CSP merge rule.** A `Content-Security-Policy` (or `-Report-Only`) needs
  nothing for the platform's own parts. For each kind of request they make,
  the directive that governs it (its own, else the one it falls back to, as
  CSP Level 3 says) gets the platform's exact URL unless one of its sources
  already matches it (`'self'`, the origin, a path above it, its scheme, a
  wildcard host, `*`); when only `default-src` governs, the URL goes in a new
  directive of the kind's own with `default-src`'s sources, so nothing else
  opens; `'none'` goes where a URL is added; an unrestricted kind is left
  alone. The URLs name every origin the stage's pages are served at (its
  host, and for prod its `hosts` aliases), so one set serves them all and is
  cached once:
  - `script-src`: the analytics agent's and its replay recorder's files,
    `https://<host>/__platform/page.<hash>.js`, never `'self'`. A hash-only
    policy then still keeps every other same-origin script out, a file
    uploaded to a public store among them (a presigned PUT without
    `contentType` leaves the type to the uploader, so it can pass `nosniff`
    as JavaScript).
  - `connect-src`: `https://<host>/__platform/` (beacons and replay frames,
    realtime's config and token, the session, public stores' files) and, with
    realtime, `wss://<host>/__platform/realtime`, named even though CSP
    Level 3 lets the https one match it.
  - `img-src` and `media-src`: `https://<host>/__platform/storage/` with
    public stores.
  - `connect-src`, `img-src` and `media-src`: the storage bucket's origin with
    any store, for presigned URLs, which apps can't name (the bucket's name
    holds the account id). Framing stored files is the app's to ask for:
    `platform-storage:` (`STORAGE_CSP_SOURCE`) in any directive becomes that
    origin, e.g. `frame-src 'self' platform-storage:`.
  - `form-action`: the login origin with `auth` (sign-in and sign-out leave
    through it, and Chrome holds a form's redirects to `form-action`).

  An enforced policy without `frame-ancestors` gets `frame-ancestors 'self'`.
  Each of a header's comma-separated policies is merged on its own. The SDK
  works out the set for the origin a request came to.

- **What's refused in a CSP.** A nonce (a fixed header repeats it, which
  protects nothing; a server sets its own CSP, whose nonce the SDK gives the
  agent's tag); with `analytics`, `'strict-dynamic'` where it governs
  scripts: it ignores the agent's URL, and a static page's tag has no nonce;
  `platform-storage:` in an app without storage.
- **In the route store.** Values are at most 1 KB and a real CSP can be
  longer, so a stage's set is JSON in pieces of 1,000 bytes next to its route
  (`<host>#h<i>`, `HEADERS_KEY_INFIX`), counted by the route's `h`, with the
  set's fingerprint in `hs`: the function reads the set by host whatever a
  request's pin, so a deploy that changes it isn't pinnable (`pinnable`
  compares records) and waits for the public route. A deploy or rollback
  writes the route and its pieces in one `UpdateKeys` call (one billed write,
  as a route alone was), so an edge sees a route and the pieces it names
  change together; cleanup deletes pieces a smaller set no longer names, and a
  destroy deletes them with the route. An app without `web.headers` has no
  pieces and its routes no `h`: the function's one read of the route record is
  all it costs. A deployment keeps its set (`responseHeaders`), which a
  rollback writes back.
- **Derived from bindings.** The engine works a deployment's set out from the
  bindings it gives the stage, and the SDK from the same bindings at run time
  (`headerNeeds`, which `analytics.recorder` gives the recorder's path), so
  the server and the edge agree.
- **`plat dev`** sends the same set from its router on every answer but
  public stores' (each answer's own headers win, like a server's), without
  `upgrade-insecure-requests` (the local origin is http), and without the
  CSP on the frontend dev server's pages, whose inline HMR scripts a build
  doesn't have; built files and server responses get it.
- **Limits.** CloudFront Functions get 10 KB of code (this one is under 2 KB)
  and a 1 KB KVS value; viewer-response functions see headers, never bodies.

## Compute

A stage's server runs in one of two modes, from one bundle. Which one costs
less depends on how busy the stage is, so the platform picks
(`packages/core/src/web-compute.ts`):

| Mode       | What runs                                                              | Billed                                                                                                                     |
| ---------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `request`  | a Lambda function (arm64, `web.memoryMb`, default 1024 MB) per request | each invocation's duration and INIT by the GB-second, and requests; from the account's free tier first; nothing while idle |
| `instance` | a Lambda Web Function; one environment serves up to `web.concurrency`  | the memory an environment uses for its whole life (until ~290 s after its last request), vCPU while it works, and requests |

Overlapping requests are what a Web Function bills once and request mode
bills each, so request mode is cheaper until a stage keeps requests in flight
most of the time. A visit to an otherwise idle app costs ~$0.00027 on a Web
Function (an environment kept ~290 s) and ~$0.000008 in request mode (a cold
start's ~0.5 s INIT at 1 GB, and the request); each further request while
the environment is warm, ~$0.0000003.

```
plat.config.ts  web.compute: 'auto' (default) | 'request' | 'instance'
deployer        webComputeFor: previews → request; prod → the stage's mode, request at first;
                a build before SDK 0.4.0 → instance (and 'request' refuses it)
engine          request: publish a version → the alias the live route doesn't use → its function URL
                instance: create a revision → the endpoint the live route doesn't use
daily chooser   prod servers: simulateWebCompute(last days of minute rollups) → estimate on the stage
                auto, other mode ≥ 25% cheaper 3 days running → a platform deployment in that mode
```

- **Request mode.** The function is `<app>--<stage>--web` (`index.handler`),
  logging JSON at system level WARN. Like a Web Function's two endpoints, it
  has two aliases (`live`, `live-b`), each with a function URL (auth `NONE`,
  invoke mode `RESPONSE_STREAM`) and the two grants such URLs need: invoking
  the URL, and invoking the function only through a URL. A deploy publishes a
  version with its code update and points the alias the live route doesn't
  use at it, so the route flip switches files and server together; the newest
  three versions and the aliases' are kept. `web.reservedConcurrency`
  reserves (and so caps) the function's concurrency.
- **The origin secret.** A function URL takes requests from anyone, so the
  SDK answers 403 to a request without `x-platform-origin`, compared in
  constant time, before any app code runs, and strips the header from what
  the app sees. The secret is HKDF of the stage key (`originSecret`): the
  engine writes it into the route, the SDK derives it from its bindings, and
  nothing else stores it. Requests that get through are the router's, so
  `cloudfront-viewer-address` can be trusted in both modes.
- **The SDK in request mode** turns a function URL event into a `Request`
  (cookies rejoined, base64 bodies decoded), runs the same platform fetch as
  a Web Function (platform routes, auth, telemetry), and streams the
  `Response` back: status, headers (repeated ones comma-joined), each
  Set-Cookie, and the body as the app produces it, compressed when it is
  text-like (`src/runtime/compress.ts`): CloudFront only compresses responses
  with a `Content-Length`, which a streamed one lacks. Lambda sends the status
  and headers only with the first write, so a bodiless response writes an
  empty chunk. A request's event is at most 6 MiB, so a request body is at
  most ~6 MB, or ~4.7 MB of binary (sent base64-encoded); a response streams
  up to 200 MB. `env` lines say which mode a server runs in.
- **Instance mode.** Endpoints run at most `web.maxEnvironments` environments
  (prod, default 10; previews 2): Lambda keeps spare, billed environments next
  to busy ones (CI bursts ran 9–25 at once), and the cap bounds them.
  Revisions log at system level WARN, which drops the runtime's per-minute
  `platform.invokeSummary` and its init, invoke and spin-down records; the
  SDK's `env` and `req` lines carry the same facts.
- **The account's concurrency.** Request-mode servers share the account's
  Lambda concurrency with every worker, and a throttled function URL answers
  errors; Web Functions scale on their own vCPU quota. So `auto` runs request
  mode only on an account whose "Concurrent executions" limit is at least
  100 (`REQUEST_MODE_MIN_ACCOUNT_CONCURRENCY`; a new account has 10, which one
  burst of browser tests on a preview exceeds): below it, deploys run
  instance mode with a warning saying why, and the chooser estimates but
  doesn't switch to request mode. `web.compute: 'request'` still runs, with
  the warning. The control plane reads the limit (`GetAccountSettings`) on
  each deploy and chooser run, so raising the quota needs no deploy of the
  platform.
- **Both modes stay.** A deploy builds only the active mode and leaves the
  other mode's server as it is (both cost nothing idle), so a switch back or a
  rollback across modes finds it. Dropping `web.server`, or destroying the
  stage, deletes both.
- **The chooser** (`compute`, daily) prices each prod server's traffic in
  both modes from the whole-stage minute rollups (what they keep: 3 days),
  which sum each minute's handling time (`dur`) and the INIT its starts
  reported. A minute's concurrency is its handling time over 60 s:
  - request: handling time and cold starts' INIT, by memory, and requests;
    a minute needs as many environments as its concurrency, and ones idle
    longer than 5 minutes are gone;
  - instance: environments alive from each busy minute until ~290 s after
    it, as many as its concurrency over `web.concurrency`, by the peak memory
    CloudWatch reports (`AWS/Lambda/Web` `EnvironmentMaxMemoryUsage`, else
    256 MB); vCPU for the share of the minute a request is in flight
    (1 − e^−concurrency); and requests.

  The estimate stays on the stage (the console's Cost tab, `plat apps show`).
  On `auto`, once the other mode has been at least 25% cheaper three days
  running (the streak is kept on the stage), the chooser creates a deployment
  of the live deployment's build in that mode, actor `platform`, with the
  reason as its message and `computeSwitchOf` naming the build; the deployer
  runs it like any other, so it shows in the deployment history and can be
  rolled back. Like any deployment it also redeploys the worker. A stage that
  is deploying waits for the next day, and a build whose artifacts expired (90
  days) stays due until the next deployment.

- **Rollback** restores the target deployment's mode, pointing that mode's
  alias or endpoint at its version or revision first if neither has it, and
  refuses one whose build was cleaned up.
- **The control plane** runs its own server in request mode with 50 reserved
  (`web.reservedConcurrency`). The reservation keeps the console answering
  when apps' request-mode servers and workers use up the account's Lambda
  concurrency, which is why it ran in instance mode until the account's limit
  reached 1,000, and it covers a console page's ~15 parallel API calls, each
  its own environment in this mode. Idle, it costs nothing.

## Storage

Named file stores in one shared bucket. A private store is reached through
presigned URLs; a **public** store (`{ public: true }`) is served from the edge
on the app's own host, with no Web Function in the path, for large read-mostly
files such as feed snapshots.

```
worker   storage.store('exports').put('fires/1105.json', body, { cacheControl: 'public, max-age=31536000, immutable' })
           → s3://…-storage/_public/todo/prod/exports/fires/1105.json   (Content-Type, Cache-Control on the object)
browser  GET /__platform/storage/exports/fires/1105.json              (storageUrl('exports', key), same origin)
           → behavior /__platform/storage/* → router: 'exports' is in the route's `p`
           → /todo/prod/exports/fires/1105.json; query string, cookies, Authorization dropped
           → edge cache, else S3 through OAC with origin path /_public
```

- **Isolation.** Public stores live under `_public/` (no app name starts with
  `_`), and the bucket policy lets the router distribution read and list
  `_public/` and nothing else, so a routing mistake can't expose a private
  store or its key names. Listing makes a missing file a 404 rather than S3's 403.
- **The router.** The same function runs on a second cache behavior,
  `/__platform/storage/*`, whose origin is the storage bucket. It refuses keys
  with `.` or `..` segments (also percent-encoded) and drops the query string:
  CloudFront signs OAC requests, so S3 would honor `response-content-type` and
  the other `response-*` overrides. The key stays percent-encoded; S3 decodes
  it.
- **Its own cache entries.** CloudFront's cache key is the rewritten URI plus
  `x-platform-host`, not the behavior or origin, and a server-only app's
  server gets `/<app>/<stage>/<store>/<key>` unchanged. So the router sets
  `x-platform-host` to a value no host has (`STORAGE_CACHE_HOST`) for a public
  store's file: otherwise a request to that path could put the server's
  response in the file's place. The router sets the header on every request
  it forwards, so a client can't choose it.
- **Headers.** A response headers policy on that behavior adds
  `X-Content-Type-Options: nosniff` and `Content-Security-Policy: script-src
  'none'`, so a file a user uploaded can't run script on the app's origin,
  where its session cookie lives (`sandbox` would also keep PDFs from opening
  in Chrome), and HSTS; an app's `web.headers` don't apply (see [Response
  headers](#response-headers)). A file without its own `Cache-Control` gets
  `no-cache`.
- **Caching.** Objects carry their own `Content-Type` (from the key's extension
  unless given) and `Cache-Control` (`put`/`uploadUrl` take both), and the
  edge caches by it, so a versioned key can be immutable for a year. With the
  cache policy's default TTL of 0, a file without one is revalidated against
  S3 on each request. CloudFront compresses JSON and text up to 10 MB. A
  missing file's 404 is cached for about 10 s (the distribution's error
  caching), so a key asked for before it's written can stay missing that
  long.
- **Upload size and type.** `uploadUrl(key, { contentLength })` signs the
  length into the URL (SigV4 signs `content-length` when the command has
  one), and a browser always sends a body's real length, so S3 answers a
  file of any other size with 403 `SignatureDoesNotMatch`. The app checks the
  size the browser states against its maximum before it asks; S3 can't bound
  a presigned PUT by a range (only a POST policy can). With `contentType`,
  `content-type` is signed too (the presigner leaves it out unless told), so
  a file can't arrive as another type: a public store's file can't become
  `text/javascript` that `nosniff` lets run as a script on the app's origin.
  The browser must send exactly that value; without `contentType` it sends
  what it likes, as before. Presigned PUTs carry no checksum
  (`requestChecksumCalculation: 'WHEN_REQUIRED'`): by default the AWS SDK
  put the empty body's CRC32 into the URL, which isn't the file's. The
  emulator checks the signed length and type too, `plat dev`'s relay passes
  both through, and the memory store's `Platform.Memory.upload` holds a PUT
  to them as S3 does.
- **Lifecycle.** The route's `p` changes at the flip, like the rest of the
  route: a store is served once the deployment that makes it public is live,
  and stops being served when one that doesn't is, even for files cached for a
  year, because the router runs before the cache. Rollback restores the
  earlier route's `p`. A stage with public stores is routed even without
  `web`; a stage left with nothing to serve loses its route.
- **Changing visibility.** A store's files are where its kind is read, so a
  store with files can't switch between public and private: deploy refuses
  it, before changing anything, and asks for a new store. Moving the files
  during the deploy would race the live deployment, which keeps writing to the
  old place until the edges switch. The live route's `p` says what each store
  was.
- **Expiry.** `expireAfterDays` (any store) is a daily control-plane job,
  `storage-expiry`, that deletes files not written for that many days in the
  stores of every live stage: a LIST per 1,000 files a day, and deletes are
  free. Not S3 lifecycle rules: a bucket has one lifecycle document, shared by
  every app, which concurrent deploys would rewrite with no conditional write
  (a dropped rule keeps data, a resurrected one deletes it), and the
  foundation's drift-reverting deploys own that bucket's configuration.
- **Abuse.** Reads never reach the app, so rate limits don't cover them,
  as with static files. A cached file costs only CloudFront; since query
  strings are dropped, only a key that isn't cached costs an S3 GET, and a
  missing one's 404 is cached for about 10 s. Writes always go through the
  app: an endpoint that hands out `uploadUrl` for a public store should be
  rate-limited, since whatever is uploaded is served to anyone.
- **`plat dev`** serves public stores from the emulator's bucket with the same
  headers, `Range` and `If-None-Match`, and relays presigned requests: the
  emulator refuses one that carries an `Origin` header, which every browser
  upload and every script's download (`Vault.openFile` fetches the sealed
  bytes) sends, and browsers don't trust its certificate. So under `plat dev`
  (only) `uploadUrl` and `downloadUrl` point at the router's
  `/__plat_dev/storage?to=<presigned URL>`, which forwards the PUT, GET or
  HEAD without it. Only presigned URLs on the emulator's endpoint are relayed.

## Jobs

Queue messages, events and cron runs are pushed, never polled, so a stage
with ten queues costs nothing until a message arrives. (An SQS queue with a
Lambda event source mapping costs ~$0.26 a month in empty receives: about
890 an hour, measured on a production queue in November 2026.)

```
queues.send(body)          → lambda:Invoke (Event) on the function the queue's handler runs in
queues.send(body, {delay}) → one-shot Scheduler schedule `_q-<queue>-<id>` → that function, at the time
EventBridge rule / Scheduler cron → the event's or cron's function (async)
jobs.invoke(name, payload) / plat jobs invoke → lambda:Invoke (Event) on the worker (`invokePayload`)
worker wrapper  run the handler ─ ok ─────────────────────────────► done
                                └ failed, attempts left ─► schedule attempt n+1 (1, 2, 4 … min, ≤ 1 h)
                                └ failed, last attempt ──► SQS `<app>--<stage>--jobs--dead`
worker wrapper  payload doesn't decode, or PermanentFailure ─► SQS `…--jobs--dead` at once
                timeout nearing ─► interrupt the run, finalizers run ─► counts as a failed run
Lambda          crash ─► 2 retries ─► on-failure destination ─► the same queue
Scheduler, EventBridge  couldn't deliver ─► their dead-letter config ─► the same queue
console, plat jobs      list · redrive (from attempt 1, to the handler's function now) · discard
```

- **One payload** (core `jobs.ts`): `{ __platform: 'job', kind, name, id,
  attempt, sentAt, body | detail, trace }`. The wrapper turns EventBridge
  events and cron firings into it on arrival, so retries, dead letters and
  redrive treat all three alike. Delivery is at least once, in no set order,
  as with SQS.
- **Retries are the SDK's.** A failed run schedules the next attempt and the
  invocation succeeds, so Lambda doesn't retry it as well; `maxAttempts`
  (queues 5, events and crons 3, which is what Lambda's two retries gave them
  before) decides. Lambda's own retries are left for crashes, where the
  wrapper never got to decide. If scheduling the next attempt fails, the
  invocation fails, and Lambda retries it.
- **Deadline.** A run still going 1.5 s before its function's timeout (Lambda's
  remaining time) is interrupted, so its finalizers run and the wrapper
  retries or dead-letters it like any failed run. Before, Lambda's timeout
  killed the run, Lambda retried it twice and its on-failure destination
  dead-lettered it.
- **Runs that can't succeed** go to the dead letters at once: a body or detail
  the declared schema can't decode (sent before a schema change), and a run
  that fails with `PermanentFailure`.
- **Dead letters** live in one SQS queue per stage that nothing polls ($0 at
  rest, 14 days). Four writers share it and `readDeadLetter` reads them all:
  the SDK (its own record, with the error), Lambda's on-failure destination
  (crashes, timeouts, and events throttled for over six hours), Scheduler's
  dead-letter config (a retry, delayed send or cron firing it couldn't
  deliver) and EventBridge's (an event it couldn't deliver after a day). The
  queue's policy lets only this stage's rules send to it; the rest send as
  the stage role. Events and crons had no dead-letter destination before:
  failed ones were dropped after Lambda's two retries.
- **Delays and retries are one-shot schedules** in the stage's group
  (`ActionAfterCompletion: DELETE`), invoking the function as the stage role.
  Scheduler fires within about a minute and refuses past times, so a delay
  shorter than a minute waits about a minute. Their names lead with `_` and
  the queue or cron, so the console counts what's waiting per queue by
  prefix, and cron schedules (a cron key starts with a letter) never collide
  with them.
- **Limits.** A payload is at most 240 KB of JSON: Scheduler caps a
  schedule's input at 256 KB, and a dead letter wraps the payload with its
  error. `queue({ concurrency })` is the queue's function's reserved
  concurrency (which needs the account's quota to spare it); messages past it
  wait in Lambda's async queue for up to six hours, then dead-letter. There's
  no batching: each message is one invocation, which costs less than SQS's
  send, receive and delete did ($0.20 a million against $1.20).
- **Invoke handlers** (`invoke` in `defineWorker`) take one payload,
  `{ __platform: 'invoke', name, payload, trace }` (core's `invokePayload`),
  whoever sends it: `Jobs.invoke` from app code, or the control plane for
  `plat jobs invoke` (`POST /v1/apps/:app/jobs/:name/invoke`; members who own
  the app, and admins; no CI tokens), with a trace of its own that it answers
  and logs with the actor and size (operator actions have no store; that log
  line is the record). Handler names are code, not config, so the control
  plane can't check one: the worker fails a run for a name it lacks, like any
  failed run, which Lambda retries twice and then dead-letters. The payload is
  at most the 240 KB a job takes.
- **Queues from before 0.4.0** drain: the engine keeps a queue's event source
  mapping while it holds messages (the wrapper still reads SQS batches),
  deletes it once empty, and moves its old dead-letter queue's messages into
  the stage's. Deployments built with an older SDK are refused
  (`MIN_SDK_VERSION`): their workers can't read pushed jobs.
- **The control plane** runs deploys and destroys on a `stages` queue with a
  1 GB function of its own and one attempt (the watchdog fails a deploy whose
  run died; a deploy is retried by deploying again), so its worker, which
  also runs the telemetry processor, needs 512 MB instead of 1 GB.
- **Local.** The emulator's Lambda can't run the worker and its Scheduler
  never fires, so the SDK hands jobs to a dispatcher in the CLI process
  (`PLATFORM_LOCAL_WORKER_URL`), which runs them in the local worker now or
  when they come due. Waiting jobs survive the worker's restarts on edits. A
  crash lands in the emulator's dead-letter queue as Lambda's record would.

## Realtime

Live updates to browsers (shared boards, presence, notifications) on AWS
AppSync Events: managed WebSocket pub/sub, $0 at rest. Lambda Web Functions
don't take WebSocket upgrades, and holding server-sent event streams open
bills memory and can't reach streams held by another environment.

```
browser  GET /__platform/realtime        → router answers RealtimeClientConfig from the route store
         GET /__platform/realtime/token  → Web Function (SDK): a subscribe token   [signed-in stages]
         WSS /__platform/realtime        → router → AppSync realtime endpoint (subscribe only)
server, worker  Realtime.publish()       → SigV4 POST to AppSync /event with the stage role
AppSync ──AWS_LAMBDA──► platform-realtime-authorizer (verifies tokens with the stage key)
```

- **One Event API** (`platform-realtime`, foundation stack) with API key, IAM
  and Lambda auth. Each stage that declares `realtime` gets a channel
  namespace; app channels `board` or `boards/b1` are `/<namespace>/<channel>`
  in AppSync. Events aren't stored: a browser re-reads what it shows each time
  it (re)connects.
- **Browsers only subscribe.** Every namespace takes publishes from IAM alone,
  and a stage's role may publish only to its own namespace. AppSync can't
  rate-limit a client and each publish fans out to every subscriber, so a
  client able to publish could run up the bill; anything a browser sends goes
  through the app's server, throttled and batched there.
- **`subscribe: 'public'`** namespaces accept the platform's subscribe-only API
  key, served to browsers by the router. The control plane owns the key, not
  the foundation stack, whose drift-reverting deploys would undo extensions.
  Its daily `realtime-key` job (and any realtime deploy) extends the key to a
  year out once it has less than 11 months left. The key and AppSync's domains
  sit in one route-store entry (`REALTIME_KVS_KEY`), so a replaced key reaches
  every app at once.
- **`subscribe: 'signed-in'`** namespaces accept tokens from the Lambda
  authorizer only. The session is an HttpOnly cookie that AppSync never sees,
  and handing the Cognito token to page JavaScript would let any XSS steal the
  session, so the SDK issues its own: `pt1.<claims>.<HMAC>` with app, stage,
  user and a 15-minute expiry, keyed by HKDF of the stage key. The authorizer
  reads the stage key from SSM, checks the namespace, and keeps `user/<id>/…`
  channels to that user (a wildcard that could reach another user's channels
  is refused); every other channel is open to any signed-in user of the app.
  Subscriptions already open outlive the token.
- **The endpoint is the app's own host.** AppSync requires the auth header's
  `host` to be its HTTP domain, which the browser learns from the router's
  config answer; the WebSocket itself is same-origin, so there's no extra DNS,
  certificate or CORS. CloudFront drops `Upgrade` and `Connection` before
  functions run, so the router recognizes a handshake by `Sec-WebSocket-Key`.
- **The browser client** keeps one shared socket, resubscribes after
  reconnecting with backoff (AppSync closes healthy connections now and then),
  refreshes tokens before they expire, and closes the socket after five
  minutes in a hidden tab.
- **Lifecycle.** Deploy creates or updates the namespace before the route
  flip; removing `realtime` deletes it after the flip; destroy deletes it.
  Rolling back to a deployment without realtime only drops the route's `rt`.

## Email

Transactional mail (sign-up confirmations, notifications, digests) on Amazon
SES: about $0.10 per 1,000 emails, $0 at rest.

```
server, worker  Email.send({ to, subject, text, html?, replyTo? })
  deployed      1. reserved test domains (example.com, *.test, *.invalid…) are logged, never sent
                2. daily limit: conditional ADD on mail#<app>#<stage> / <UTC day> in platform-telemetry
                3. SESv2 SendEmail from "Todo" <todo@mail.platform…>, tenant + configuration set <app>--<stage>
  plat dev/test 1–2 as above, then POST to the CLI's inbox → http://<app>.localhost:3000/__platform/mail
SES             per-tenant suppression list, reputation pause, metrics
control plane   reads them on demand: console Email page, `plat email`; the pinger alerts on a pause
```

- **One mail domain** (`mail.<zone>`, foundation stack): Easy DKIM, a custom
  MAIL FROM (`bounce.mail.<zone>`, SPF) and DMARC (`p=quarantine`), all in
  the delegated zone, so the root zone needs no change. Every app sends from
  it: `todo@…` in prod, `todo--pr-12@…` in previews, with an optional display
  name (`email.name`). Replies need `replyTo`: the domain takes no mail.
- **A tenant per stage.** SES tenants keep a suppression list each (scope
  `TENANT`: hard bounces and complaints), report per-tenant `Send`,
  `Delivery`, `Bounce` and `Complaint` metrics, and carry the standard
  reputation policy, which pauses only that tenant when its bounce or
  complaint findings turn high-severity. One app's bad list can't stop the
  others' mail, and a preview's test sends can't pause prod. The tenant's
  configuration set has the same name.
- **The stage role sends only as itself.** `ses:SendEmail` on the domain and
  the stage's configuration set, with `ses:FromAddress`, `ses:TenantName` and
  `ses:ApiVersion` pinned, so code that bypasses the SDK still sends from its
  own address through its own tenant, and the tenant's pause still applies.
- **Daily limit.** The SDK counts recipients per UTC day with one conditional
  `UpdateItem` on a row in the platform's telemetry table, which the role may
  update only under its own partition key (`dynamodb:LeadingKeys`). Apps
  declare `email.dailyLimit` (default 200) up to the platform's
  `limits.emailsPerDay`, checked when a deployment is created; previews and
  local stages get at most 50. A send past it fails with `EmailNotSent`
  (`daily-limit`), so a queue handler retries and then dead-letters. A failed
  send gives its count back. The limit catches runaway code, not hostile
  code; the tenant's reputation pause is the backstop that code can't
  bypass.
- **Failures** are typed: `EmailNotSent` with `daily-limit`, `paused` (the
  tenant is paused: SES answers `MessageRejected: Sending disabled for
  <tenant>`) or `rejected` (an invalid message, or one SES refuses). Anything
  else is a defect.
- **Reserved test domains** are skipped on deployed stages: they always
  bounce, and bounces from test data count against the app's reputation.
- **Local.** Under `plat dev` and `plat test` the engine creates the same
  tenant in the emulator, but bindings say `mode: 'local'`: the SDK counts the
  send against the emulator's telemetry table, then posts it to the CLI, whose
  inbox page lists messages live and shows their HTML in a sandboxed frame.
  The emulator can't send as a tenant or show what it sent.
- **Control plane.** The Email page and `plat email` show the stage's sender,
  whether SES lets it send (paused by the policy, by hand, or by AWS), today's
  recipients against the limit, the tenant's CloudWatch metrics, and its
  suppression list. An owner can remove an address from the list and resume a
  pause that isn't AWS's (`REINSTATED`, which the policy honors while its
  findings are still open). The 5-minute pinger alerts when a prod stage's
  sending is paused or resumes.
- **The user pool** sends its own mail (sign-up and reset codes) through SES
  from `login@mail.<zone>`, not Cognito's own sender (50 emails a day for the
  whole pool). It has no tenant: it counts against the account.
- **Lifecycle.** Deploy creates the configuration set and tenant and
  associates both with the domain before any code that sends. Removing
  `email` keeps them (the suppression list and any pause live there), as
  removing `db` keeps the table; the role loses its grant. Destroy deletes
  them. Rollback needs nothing.

## Rate limits

Abuse limits for public and no-auth endpoints (signups per network, writes
per client per minute, sends per user per day), counted in the stage's own
table: one conditional write per check, $0 at rest.

```
server, worker  RateLimits.check(name, { max, per, cost?, key? })    key: the client's network by default
                1. what this instance last saw is already over the limit → refused, no call
                2. the previous window's count: one consistent read per key and window, then cached
                3. UpdateItem ADD n :cost IF n <= max − cost − previous × overlap → fits, or the count that refused it
HttpApi         RateLimits.middleware(WriteLimit, policy) → RateLimited: 429 + Retry-After, before the handler
telemetry       a `limit` line per check (name, ok) → l#<app>#<stage>#<res> rollups → console Overview, plat metrics
```

- **A sliding window.** A limit allows `max` uses in any span of `per`
  (1 second to 30 days). The count is the current window's plus the previous
  window's, weighted by the share of it still within `per`, as if its uses
  were spread evenly (Cloudflare's approximation). Fixed windows let 2×
  through around each boundary, which hurts most for small limits such as 5
  signups an hour; this costs the same writes.
- **One item per limit, key and window**: `pk` `_rl#<name>#<key>`, `sk`
  `<per in ms>#<window number>`, `n`, and `_ttl` when the next window ends
  (until then it is the previous window). The app pays for its own checks,
  and needs `db: true`. Collection names start with a letter, so no document
  shares the prefix; the data browser leaves these items out.
- **Exact under concurrency.** The write adds only while the count leaves
  room, so racing checks never let more than `max` through (an emulator test
  races 64 checks against `max: 10`). A use that doesn't fit isn't counted, so
  a client that waits `retryAfter` gets back in instead of staying locked out
  while it retries.
- **Floods add no writes.** Each instance remembers the counts it last saw,
  for up to 10,000 counters. Counts only grow within a window, so when those
  alone are over the limit the check is refused without a call: a client
  hammering one Web Function environment costs one write, not one per
  request. This replaces the in-memory block lists apps wrote themselves.
- **Keys.** The default is `clientInfo`'s network (the IPv4 address or the
  IPv6 /64), from the edge's address header, which clients can't forge.
  `key` counts by anything else, such as a user id. The worker has no request,
  so it must pass one; the types say so. Telemetry carries the limit's name,
  never its key: keys are often client addresses.
- **Errors.** `enforce` and the middleware fail with `RateLimited` (in
  `@ericminassian/platform/api`): a 429 with `Retry-After` in whole seconds and
  `retryAfter` in the body, decoded by the generated web client. The header
  rides on the error class itself, as `HttpApiSchema.encodeToWithHeaders`
  would attach it, so apps declare and fail with one class. A `cost` above
  `max`, a bad name or `per`, and a missing `db` are defects naming the fix.
- **The edge floor** sits under every app's own limits while the whole edge
  is busy: an AWS WAF web ACL (`platform-edge-floor`) on the router
  distribution with one rate-based rule. A client (IP address) sending one
  host more than `limits.edgeRequestsPerMinute` requests a minute (1,000) is
  answered at the edge, static files and public stores' files included,
  before any function runs:
  - a 429 with `Retry-After: 60` and the `RateLimited` body, so a generated web
    client decodes it like an app's own;
  - counted per client and host (lowercased, so spelling it differently
    doesn't buy a second budget): a busy client of one app, or a CI runner
    testing several, isn't blocked from the others;
  - WAF checks the last minute's rate every few seconds and stops blocking
    once it falls back under the limit, usually within 30 seconds.

  ```
  router distribution ── Requests (AWS/CloudFront, 1 min) ──► alarm platform-edge-floor ≥ limits.edgeFloorAt
  alarm → ALARM ── EventBridge rule (default bus) ──► control plane worker, invoke job `edge-floor`
  job, and the 5-minute watchdog: EdgeFloor.reconcile (services/control-plane/src/edge-floor.ts)
     ALARM                      → create the web ACL, set it as the distribution's WebACLId
     OK (or no data) for 60 min → clear WebACLId, delete the web ACL
     the floor's state          → PLATFORM / EDGE_FLOOR in the state table: on, since, why
  ```

  - **On demand.** A web ACL bills by the hour whether or not anything is
    flooding, so it exists only while the floor is on. The alarm watches the
    distribution's requests per minute across every app
    (`limits.edgeFloorAt`, 1,000: equal to the per-client limit, so the floor
    is on whenever one client could be over it; the busiest minute before it
    existed was 748). Below that, a client can send one host up to
    `edgeFloorAt` a minute unblocked; apps' own `RateLimits` still apply.
  - **The foundation** owns only the alarm and the EventBridge rule (its
    target input is the worker's `invoke` payload). The worker exists only
    after the stack, so the platform deploy grants the rule its invoke
    permission afterwards (`foundation/src/deploy.ts`). The control plane
    owns the web ACL: its definition is code there, and its IAM covers that
    web ACL's name, the router distribution's config and the alarm, with or
    without the setting, so a floor on when the setting goes can be taken
    down.
  - **Repair.** The watchdog reconciles every 5 minutes, so a lost alarm event
    costs at most 5 minutes. A foundation deploy writes the whole
    distribution config, and its drift-reverting change sets undo changes
    made outside the stack, so a deploy during a flood drops the web ACL; the
    watchdog puts it back. A web ACL that isn't the floor's is never replaced
    or cleared.
  - **Hold.** The floor stays on until the alarm has been OK for an hour, so a
    flood that pauses doesn't flap it (each change is a distribution deploy).
    WAF refuses to delete a web ACL still attached; a refused delete is
    retried on the next run.

  The Admin page shows whether the floor is on, since when and why, blocked
  and allowed requests over the last day (WAF's CloudWatch metrics, which
  keep the web ACL's name each time it's created), and while it's on a sample
  of recently blocked requests with their host and client (WAF's free
  three-hour sample, which goes with the web ACL), so a flood can be traced
  to an app. Without the settings there is no alarm and no floor.

## Deploy flow

```
app CI ── plat build ──► server.zip, worker.zip, static.zip, manifest.json  (bundled at once, code-split)
       ── plat deploy ─► POST /v1/apps/:app/deployments   (GitHub Actions OIDC token)
                         ◄─ presigned POSTs → uploads in parallel → POST /v1/deployments/:id/start
control plane ─ `stages` queue job "deploy" ─ after any earlier deploy of the stage ─ engine.deployStage():
   static files ──────────────────────────────────────────────────────┐
   table (until ACTIVE), schedule group ─────────── triggers ─────────┤
   role (first), log groups, queue, bus,  ─┬─ worker Lambdas ─┘       ├─ KVS route ─ cleanup
   auth, stage key, realtime, email        └─ server build in its     │
                                              compute mode ───────────┘
(server.zip and worker.zip get a V8 compile cache from the builder on the way)
pinnable deploy: the deployer signs a pin for the new build at the route write
   and marks it succeeded; CI's e2e and smoke checks run on the pin at once;
   the deployer and a separate job wait for the public route, then CI
   comments the URL on the PR
otherwise: the deployer polls its nearest edge every 1 s from the route
   write; `plat deploy` probes its own edge from the same moment and returns
   when both serve the deployment
```

- Each step starts as soon as what it needs exists, so a deploy takes as long
  as its longest chain. The first step before the route write to fail
  interrupts the others, aborting their AWS calls in flight (the drivers are
  idempotent, so the next deploy finishes what an interrupted one started),
  and the live route stays as it was; cleanup (old versions, revisions and
  static builds, dropped handlers, servers and namespaces) runs after it and
  only warns, leaving the rest to the next deploy.
- One deployment of a stage runs at a time: a deploy waits (up to 5 minutes)
  for an earlier running one and gives way to a newer one, since cancelling a
  CI run doesn't stop its deployment on the platform. A deploy also waits
  (up to 180 s) until the public route of a pinned one before it has reached
  the deployer's edge: otherwise it could rebuild the server slot that edges
  still on the older route serve.
- The route write is one billed KeyValueStore call ($1 per 1,000): the
  control plane passes the route it recorded instead of the engine reading the
  store, and the store's last ETag is kept in SSM (a stale one costs a
  describe and a retry, so concurrent writers still all land). The platform's
  own entries (realtime, analytics, hosts) are hashed and the store read only
  when they change, or weekly.
- Route changes take ~20–60 s to reach an edge (median 33 s, measured
  November 2026), most of a redeploy; switching outside the edge would give
  up switching static files and server together. So CI doesn't wait for it
  when it can test the new build directly: the deployer signs a **pin** for
  it (`<deploymentId>.<expiry>.<server domain>.<HMAC-SHA256>`, an hour,
  keyed by the route record's random `pk`, shown only to the deploy's
  caller), and the router serves a request carrying it (the
  `x-platform-deployment` header, or the `__plat_deployment` cookie on the
  stage's own host that Playwright's `deploymentState()` sets) that
  deployment's files and server, with everything else from the live route.
  The router strips the pin before any origin, ignores an invalid or expired
  one, and gives pinned server requests a cache key of their own. A deploy is
  pinnable when every route an edge may still hold (the live one and the one
  before it) equals the new one apart from the deployment, files and server,
  and has the same response headers:
  first deploys, routing changes, mode switches and the first deploy after a
  rollback (which rotates `pk`) wait for the public route as before, and so
  does an app whose browser tests don't send the pin.

- The API accepts a deploy from CI only if the token's `repository` matches
  the registered app's repo and its owner is a member or the GitHub account
  the app's org links (see Orgs), and only of bundles
  built with `@ericminassian/platform` ≥ `MIN_SDK_VERSION` (`plat deploy`
  sends the app's version).
- `prod` deploys only from `refs/heads/main`; `pr-N` only from that PR. A
  merged PR's `closed` run carries the base branch as its ref, so it may
  destroy previews but never deploy one.
- A failure before the route flip leaves the live version untouched.
- The deployer decides the server's compute mode (see [Compute](#compute))
  and records it on the deployment, with the server build (revision or
  version) a rollback needs.
- Either mode has two places to serve from: a Web Function's two endpoints,
  each pinned to one revision, or a request-mode function's two aliases, each
  on one version with its own function URL. A deploy puts the new build on
  the one the live route doesn't use, and the route names it, so one route
  write switches static files and server together at each edge. Edges still
  on the old route keep getting the old version of both until they pick up
  the new one. A deploy that changes mode switches the same way.
- Rollback writes the earlier deployment's route, in its mode. Its build is
  usually still on an endpoint or alias (always for the previous deployment
  in that mode); if not, the one the live route doesn't use is pointed at it
  first.
- A deploy never deletes the static files the previous route points at:
  edges that haven't picked up the new route still serve them. Rollback
  refuses a deployment whose files, revision or version were cleaned up since.
- The platform deploys too: a compute switch is a deployment (actor
  `platform`) of the live deployment's build in the other mode.
- Stages: `main` → `prod`. Each PR → `pr-<n>`, destroyed when the PR closes.
  A nightly reaper removes previews idle for `previewTtlDays`.
- App repos hold no AWS credentials. They call a reusable workflow in this
  repo (`.github/workflows/app.yml`), so pipeline changes reach every app.
  A preview deploys while the checks run (a failing PR still gets one); its
  browser check, and prod's deploy, wait for them. A new push cancels a PR's
  run in progress, never main's.
- An app with a `test:e2e` script (Playwright) gets a browser check against
  each preview, and the same suite runs as a smoke check after each prod
  deploy, with the stage's URL in `BASE_URL` and, when the deploy is
  pinnable, the pin in `PLATFORM_DEPLOYMENT_HEADER` (its config's
  `storageState: deploymentState(…)` turns it into the cookie). Unit and emulator tests can't
  see what only a browser shows. A failing smoke check marks the commit red
  but doesn't roll back, since the change already passed the suite on its
  preview.

## Local development: the AWS Emulator

`plat dev` wraps the [AWS Emulator](https://docs.aws.amazon.com/emulator/)
(one local HTTPS endpoint for many AWS APIs, in-memory state):

1. Start the emulator on a free port (telemetry off), read its endpoint, CA
   and generated credentials.
2. Run `ensureLocalPlatform` and `engine.deployStage({ stage: 'local',
   webMode: 'external' })`. The same engine that provisions AWS provisions the
   emulator, so every local run exercises it.
3. Run the server like a Web Function would (`AWS_LAMBDA_HTTP_ENDPOINT`, same
   bindings) with hot reload, whatever its compute mode deployed (the SDK's
   wrapper and the app's code are the same in both), plus the frontend dev
   server on a free port it
   gets in `PLATFORM_DEV_WEB_PORT` (`web.dev.port` if that is free), so
   several apps run side by side.
4. A local router applies the same `decide()` at `http://<app>.localhost:3000`.
   Realtime runs on the emulator's Event API: the router answers the config
   and tunnels `/__platform/realtime` WebSockets to the emulator's realtime
   port. Email goes to the CLI's inbox at `/__platform/mail`. Public stores'
   files come from the emulator's storage bucket.
5. The worker runs as a local Node process with hot reload.
   - The engine still creates the real worker Lambdas, their async-invoke
     configs, the dead-letter queue, rules and schedules in the emulator, so
     provisioning is exercised.
   - The emulator's `nodejs24.x` Lambda is a restricted JS sandbox (no
     `node:http`, `https`, `net`, `tls`, `async_hooks` or `fetch`), so a
     worker that calls AWS can't run inside it.
   - `plat dev` therefore runs jobs itself: the SDK hands queue sends,
     retries, delayed sends and `invokeJob` to a dispatcher in the CLI
     (`PLATFORM_LOCAL_WORKER_URL`), which waits out their time, and event
     rules are redirected to a queue it polls. See [Jobs](#jobs).
   - Crons run from a local scheduler.

`plat test` does the same with a throwaway stage and runs vitest, locally and
in CI.

Everything either starts (the emulator and its temporary HOME, the worker and
server processes, the dispatcher, crons, inbox and router) lives in one scope:
Ctrl+C, a piece that fails to start, or vitest's exit stops the rest in
reverse order, the emulator last, so nothing outlives the command.

Emulator coverage, tested against v1.0.385 on 2026-11-14 (AppSync Events on
2026-11-15, one-shot schedules and function URLs on 2026-11-16):

| Works                                                                               | Missing, so the wrapper fills in                                                                                 |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| DynamoDB (GSIs, TTL, transactions)                                                  | Web Function endpoints (`CreateWebFunctionEndpoint` = NotImplemented): `plat dev` runs the server                |
| SQS; SQS → Lambda ESM (checks role permissions); async invoke configs, destinations | Lambda `nodejs24.x` is a JS sandbox without networking modules: `plat dev` runs the worker locally               |
| EventBridge → SQS/Lambda (checks resource policies), rule targets' DLQs             | Scheduler never fires: local cron runner, and the CLI's dispatcher waits out jobs' delays                        |
| Lambda control plane (create/update, ESMs, permissions); logs reach CloudWatch Logs | Cognito hosted UI (404): local sign-in page in the SDK, real emulator tokens                                     |
| S3 (presigned URLs, CORS), SSM SecureString, IAM/STS                                | CloudFront edge: local router                                                                                    |
| Cognito tokens (RS256) + JWKS on the emulator endpoint                              | lambda-web timestamps break the JS SDK: engine compat middleware                                                 |
| Cognito authenticator apps: associate, verify, MFA preference, the sign-in's code   | No pool triggers: the local server reads MFA settings (AdminGetUser); no passkeys (managed login only)           |
| AppSync Events: Event APIs, namespaces, API keys, IAM publish, handlers, wildcards  | Lambda authorizer never invoked (any token passes): signed-in subscribe tokens go unchecked locally              |
| Scheduler one-shot schedules                                                        | `SendEmail` as a tenant is NotImplemented and sent mail can't be read back: the CLI's inbox                      |
| SESv2: identities, configuration sets, tenants and their associations               | Function URLs answer 502 for a streaming handler: `plat dev` runs the server                                     |
| Lambda versions, aliases, function URLs and their permissions                       | A presigned request with an `Origin` header is refused (`InvalidAccessKeyId`): the router relays browser uploads |
|                                                                                     | In-memory only: re-provisioned on each start (seconds)                                                           |

As the emulator fills gaps (it releases several times a day), the wrapper
drops each stand-in.

## Observability (built in, ~$0 per app)

The SDK owns the process entry points, so every app gets telemetry without
writing any instrumentation:

- **Lines.** JSON lines on stdout (`packages/core/src/telemetry.ts`):
  - `req`: every request, with route pattern, status, latency, country and cold start
  - `err`: errors, with a fingerprint
  - `job`: every queue, event, cron or invoke run
  - `span`: SDK calls (including `realtime.publish` and `email.send`) and
    outgoing `fetch`, for the requests and jobs that keep them
  - `log`, `metric` (from `metrics.count/value`) and `env` (cold start)
  - `limit`: every `RateLimits` check, with the limit's name and whether it fit
  - All carry `trace`. Traces propagate through job payloads (queue
    messages, retries) and event detail.
  - **Spans are Effect's.** The SDK's tracer writes the spans Effect makes:
    its own calls, `fetch` and `HttpClient` requests, and `Effect.withSpan`
    in app code, each under the span it ran in (the request, the job, or an
    enclosing `withSpan`). The HTTP server's own span is off: the request
    is the `req` line.
  - **Spans when they matter.** A request, job or `Effect.withSpan` unit holds its
    spans until it ends, then writes them if it failed (a 5xx, a failed job,
    or an `err` line while it ran), took 1 s or longer, or its trace is one of
    1 in 20 (`TRACE_SAMPLE_RATE`, a hash of the trace id, so every hop of a
    trace agrees). Otherwise its line counts them (`calls`, `callMs`), and the
    trace views show "12 calls, 34ms, not recorded". It holds at most 500 and
    counts the rest. An error writes the held spans at once; spans that end
    after their request follow its choice. Code that no request or job ends
    (the logs processor) writes spans as they end, and `plat dev` prints all.
  - **Compact.** A line leaves out what a reader can tell without it: `path`
    when it is the `route`, a first `attempt`, and a request's own `span` id
    when no span points to it. A typical request (three calls, a 200) writes
    one line of 251 bytes instead of four of 1,060 (pinned in
    `packages/sdk/test/telemetry.test.ts`).
- **Pipeline.** One account-level CloudWatch Logs subscription filter (one per
  account and region) forwards `req|err|job|metric|limit|env` lines to an
  Amazon Data Firehose stream, which writes ~60 s buffers (or 4 MiB) to the
  telemetry bucket; each object's EventBridge event runs the worker's
  `telemetry-batch` job once, merging every log group's lines in it before
  writing. Before Firehose the processor ran once per log batch and merged
  only within it, so at light traffic each request wrote ~6 rows and each
  page view ~22–25; now a row is written once per buffer, so writes stop
  growing with traffic (a replayed day: ~130k → ~87k write units, busiest
  minute 1,802 → 412; ~7× fewer at 10× the traffic). A ledger row per object
  (`tb#`, leased while it runs, progress saved per chunk) makes a redelivered
  or retried object add nothing twice. Nothing bills at rest: Firehose by the
  GB, S3 requests, EventBridge events (~$0.35 a month in November 2026).
  `span` and `log` lines stay in CloudWatch Logs for log search and traces
  (Logs Insights) to read on demand.
- **Edge traffic.** Apps' own lines only see what reaches their servers, so a
  static site would look idle. The router's access log (CloudFront standard
  logging, `EDGE_LOG_FIELDS`: time, host, method, path, status, content type,
  never the client's address) is delivered to `/platform/edge` as JSON, kept
  a day, and a subscription filter of its own (the account-level one takes a
  single pattern) feeds the same Firehose stream. It counts each stage's
  requests by status class and its page views (`isPageView`: a GET answered
  with HTML, or a 304 for a path that names no file), health checks left out,
  and only for stages the platform serves, so a scan of made-up names writes
  nothing.
  CloudFront delivers it up to an hour late, so its series serve charts and
  the public directory, not alert rules.
- **Rollups.** The processor writes:
  - per-minute, per-hour and per-day rollups to `platform-telemetry`, with
    TTL (minutes 3 days): request counts by status class, a fixed-bucket
    latency histogram (so DynamoDB `ADD` works) and cold starts, stage-wide
    and per route; per-job, custom-metric (count, sum and a max raised by a
    conditional write), rate-limit and edge (`v#`) series, one write per row
    per buffer. Writes happen only when there is traffic;
  - Sentry-style error groups. A new group sends an alert and can open a
    GitHub issue in the app repo.
- **No CloudWatch custom metrics, alarms or dashboards per app.** These are
  the costs that scale with app count. Infrastructure metrics (Web Function
  environments and throttles, queue age) are read from CloudWatch on demand.
- **Reading it back** (`src/telemetry/query.ts`, `src/logs.ts`,
  `src/insights.ts`):
  - _Series_ (the Metrics explorer, alert rules, `plat metrics --metric`): a
    query's statistic per bucket from the rollups. 5 to 30 minute buckets are
    sums of minute rows, 3 and 6 hour ones of hourly rows, and histograms
    add, so percentiles stay exact; a job bucket of one run reads its own
    duration (job rows also sum `dur`). A window older than minute rows falls
    back to hours with a note. An estimate from requests (a latency
    percentile, a 5xx or cold start rate) needs 20 requests behind a bucket,
    a p99 100: a quiet app's are answered in wider buckets (up to an hour,
    with a note), a bucket with fewer has none, and each line says its
    buckets' requests, so the console draws one on too few as a dot rather
    than a trend (every one, when most buckets are that quiet). Grouped queries keep the top 10 groups. Realtime series come from AppSync's
    CloudWatch metrics.
  - _Log search:_ text or a filter pattern runs on FilterLogEvents. Any
    structured filter but streams (level, route, status class, deployment,
    trace) runs on Logs Insights over the stage's log groups, newest first,
    paged by the oldest millisecond returned and the lines already returned
    at it. A line's level follows its kind: a `log` line's own; `err` lines
    and 5xx requests are errors; the Lambda runtime's records are `system`.
    Facets and the volume chart are five Insights queries run together; a
    line's context reads its stream over widening windows.
  - _Members' Logs Insights queries_ run only on the stage's own log groups:
    the language is pinned and a query that names log groups (`SOURCE`,
    `logGroups(`) is refused. The control plane can read every log group, so
    this check is what keeps members to their apps.
  - _Trace lists_ are the root lines (`req`, `job` and page `view` lines with
    a trace). The processor also writes each one as a `tr#` row (by app,
    stage and day, kept as long as its log group), and lists read those:
    ~50 ms where a Logs Insights query took 1.1–1.3 s (November 2026).
    Insights still answers a range from before the rows began, a day where
    a row write failed, a stream the subscription leaves out (the control
    plane's own worker), and a filter so narrow that a scan would read too
    much. A trace's spans were kept when its root line names its own span
    id; a trace's detail still comes from Insights.
- **Alert rules** (`src/alerts/`): a rule watches one series query on one
  stage (requests, latency, cold starts, jobs, job duration, custom metrics
  or rate limits) and fires when it is above or below a threshold over 1 to
  60 minutes. The worker's `alerts` cron evaluates every enabled rule each
  minute over the window that ends 3 minutes before the current minute, so
  its telemetry is in (a line takes ~80 s through Firehose's buffer to its
  rollup). States are OK, Alarm and No data (the rule says
  whether missing data is OK, Alarm or keeps the state). A state change is
  written only if the state read is unchanged, so overlapping runs can't
  both notify; it gets a history row (`a#<app>#<stage>`, 90 days), and
  `notify` rules email the alerts topic on entering and leaving Alarm with a
  link to the rule. Unchanged rules are written at most every 10 minutes.
  Up to 25 rules per app. A platform with no rules does one read a minute.
- **Console** (`platform.ericminassian.com`, `services/control-plane/web`):
  Effect UI (`effect/ui`) on the platform's own typed API client, in Eric's
  own design language after Vercel and Cloudflare: quiet zinc neutrals with
  hairline borders, true black in the dark, one blue for the next action,
  focus and selection, glass on what floats, Geist and Geist Mono, Lucide
  icons; light, dark or the device's setting (saved per browser, applied
  before the first paint). Reads are cached queries that refresh at the
  viewer's pace while someone is looking; writes are commands that say which
  reads they change. Charts are TanStack Charts' DOM entry.
  - **Layout:** a workspace. The sidebar sits on the canvas: one scope
    switcher for the app and its stage (apps by org beside the stages of the
    app under the pointer, previews among them), search (⌘K jumps to an app,
    a page, a time range, a trace or a session), then eight destinations over
    the same routes: Overview, Deployments, Logs, Observability (Traces,
    Metrics, Errors, Alerts), Analytics (Traffic, Speed, Events, Sessions),
    Flags, Resources (Database, Storage, Jobs, Email, Realtime: only those
    the stage declares) and Settings (General, Access, Secrets, Cost); at its
    foot, every app, Orgs, Platform (admins) and the account. It resizes by
    its edge, folds to a rail of icons whose sections open beside it (⌘B, and
    by itself below 1200px wide unless someone chose), and is a sheet on
    phones, where a bar at the bottom holds the main destinations. The page
    sits on a panel inset beside it, under a top bar with where you are in
    the app, the time range with auto-refresh only on pages that read one,
    and the alerts and help drawers. A selected row's details open in an
    inspector on the right, so the list stays in view: a log line, a span, a
    deployment, an error group, a database item.
  - **Agents:** every control has an accessible name, so a browser agent can
    find and use it; anything destructive asks first, and its confirm button
    is marked (`data-agent-confirm`) so it needs a person. The console
    registers no WebMCP tools: the `plat` CLI is the agent's interface.
  - **Everything is in the URL:** the time window, stage, filters, queries and
    chart choices are typed search params, so any view is a link and the
    window follows you between pages. Dragging across a chart zooms every
    chart on the page; charts on a page share a cursor and mark deployments.
  - **Home:** every app by org with status, its prod traffic over 24 hours,
    error rate, p95, firing alerts, cost and last deploy, trouble first.
  - **Overview:** a cockpit read top to bottom: the stage's live deployment
    (where it runs, its source, who deployed it, compute mode; its logs and a
    rollback to the one before), health figures against the previous period
    with their trend, one chart with a switch between requests, latency, 5xx,
    page views and job runs, what needs attention (firing alerts, a failed
    deploy, dead letters, failing jobs, open error groups, poor vitals), the
    busiest routes, custom metrics and rate limits, the stage's previews, its
    speed, its resources (and, for parts it hasn't declared, the
    `plat.config.ts` change that adds them) and recent deployments.
  - **Metrics:** the explorer. Up to 8 queries (metric, statistic, filters,
    group by) over the rollups, expressions over them (`100 * b / a`), as a
    line, area, bar or heatmap. Each unit gets its own chart,
    never a second axis. The bucket size follows the window (about 150
    points; minute rollups for the last 3 days, hourly after). Expressions
    run in the browser on the series the API returns.
  - **Logs:** search (text or a filter pattern) with facets for level,
    stream, route, status class and deployment, a volume chart by level, and
    a line's details in the inspector with its neighbours in its stream
    (↑ and ↓ move through the lines); Live tail with pause; Logs Insights over
    the stage's own log groups, charting `stats … by bin()` results.
  - **Traces:** recent traces with filters and a duration scatter; a trace
    as a waterfall with its logs. **Errors:** groups with occurrences by
    deployment and the stack.
  - Any chart's menu can open it in the explorer or start an alert rule from
    it.
  - **Run, Data, Ship, Configure:** jobs (each queue's scheduled retries and
    delayed sends, the stage's dead letters with redrive and discard, cron
    run-now); realtime (publishes, subscribes and errors from AppSync's
    per-namespace metrics; deliveries and connections are only reported for
    the whole API, so they aren't shown per app); email (sending status,
    today's recipients against the limit, SES's per-tenant sends, deliveries,
    bounces and complaints, and the suppression list); collections (an item
    opens in the inspector with its JSON) and files; deployments, each in
    the inspector and on its own page (event log, manifest) with a
    rollback; secrets; cost; settings.
  - **Platform:** members, platform cost, and the edge floor's state and
    blocked requests.
  - **Settings** also say whether the public directory lists the app.
  - **Demo:** `pnpm web:demo` in `services/control-plane` serves the API
    from generated data (`src/demo`), for working on the console without AWS.
- **Uptime.** Every 5 minutes the pinger
  (`services/control-plane/src/jobs/pinger.ts`) gives each prod stage a
  result without waking servers that have nothing to do:
  - _From traffic:_ a stage that served requests in the last 10 complete
    minutes (its minute rollups) is up unless it served at least 3 and half or
    more were 5xx. No request is sent.
  - _Health checks_ (`GET /__platform/health`) only for a stage that served
    nothing: every run for one without a server (the router answers at the
    edge); for one with a server when its newest uptime row is a 6-hour-old
    check, or is traffic (it just went quiet, which is also how a server that
    can no longer start looks), and every run while its last result failed.
    Otherwise nothing is recorded and its state stays. The control plane's
    own app is never checked.
  - Two failed results in a row are DOWN and alert, by email through the
    alerts topic; a success after that alerts back up. So a server that can't
    start any more alerts about 20 minutes after its last request: the window
    ages out, then two checks fail.
  - The platform's own health probes (the pinger's, deploys waiting for the
    edge) are left out of the rollups, so they never read as traffic.
  - Rows (`u#<app>#<stage>`, 35 days) say which kind they are; the console's
    Overview shows uptime with how many came from traffic and how many were
    checks. Rows from before have no source and were all checks.
- **Cost.** A daily Cost Explorer pull grouped by the `platform:app` tag. The
  Cost tab and `plat apps show` also show each prod server's monthly estimate
  in both compute modes (see [Compute](#compute)).
- **Browser analytics** (`analytics`) adds the agent's lines, rollups and
  pages; see [Browser analytics](#browser-analytics).
- **CLI.** `plat logs|metrics|errors|traces|data|analytics|vitals|sessions --json` gives agents the same views.

## Browser analytics

Real-user monitoring and product analytics for the pages an app serves,
built in like server telemetry: `analytics: true` in `plat.config.ts`,
nothing to instrument, $0 at rest, every view in the console and `plat`.

```
deploy    engine: every .html gets <script async src="/__platform/page.<hash>.js" data-rev data-flags>;
          the agent (and its replay recorder) in the sites bucket at _platform/page.<hash>.js;
          *.map files → the artifacts bucket (never served); log group …/<stage>/browser; route an
page      agent → POST /__platform/page      beacons (text/plain JSON ≤ 60 KB): view, leave, track, err, call, exposure
                → POST /__platform/page/frames  a gzipped replay chunk
router    route has a → platform-analytics' function URL + secret, app, stage (from the record); else 404
ingest    bots dropped · visitor hash · session row · user from the id cookie · flags · stacks source-mapped
          → PutLogEvents into the stage's browser log group → 200 { sid, n, flags, replay } for a view, else 204
processor b#, bp#, bd#, be#, bx# rollups; browser errors join the e# groups
console   Analytics, Vitals, Events, Sessions, Flags; Errors, Logs, Traces, Metrics and Alerts take browser data
```

- **Opt in.** `analytics: true`, or `{ events, replay }`: `events` declares
  product events and their props (`tracked<P>()`), so `track()` is
  type-checked like queues are; `replay` records sessions (below). It needs
  `web`. App code calls only `track()` (`@ericminassian/platform/client`),
  `Analytics.track` on the server and worker, and `captureError()` from an
  error boundary.
- **The agent** (`packages/sdk/src/agent`, bundled into
  `packages/engine/src/agent-bundle.ts` by `gen:agent`) reports page views
  (SPA route changes too), Core Web Vitals with the element or interaction
  behind each (`web-vitals`' attribution build), JavaScript errors, failed
  same-origin calls, visible time, scroll depth, rage and dead clicks, and
  flag exposures. It never throws into the page and loads `async`. Ordinary
  clicks aren't recorded: typed events cost agents nothing to write.
- **Injection.** The engine puts the tag in static pages as it publishes a
  deployment, so a deployment's pages and its agent roll back together and an
  agent fix reaches an app on its next deploy, as login styles do. The SDK's
  wrapper inserts the same tag into server-rendered HTML (streamed byte for
  byte, with the page's CSP nonce), and `plat dev`'s router into the dev
  server's. The tag goes before `</head>`, else after `<body>`, as a browser
  reads the page: one in a comment, a script, a style or an attribute's value
  doesn't count. A fragment with neither, or a page whose first 64 KB has
  neither, is left alone. Only
  static pages carry the flags' defaults (`data-flags`): Lambda caps a
  function's environment at 4 KB, too small for 100 flags' defaults in the
  bindings.
- **Paths avoid ad-block words.** EasyPrivacy (on by default in uBlock
  Origin) blocks paths on any domain: PostHog's `/i/v0/e/`, `/api/collect`,
  `/web-vitals.iife.js`, `/rrweb.js` and more. Same-origin alone isn't enough,
  so the agent is `page.<hash>.js` and posts to `/__platform/page`, with
  web-vitals and rrweb bundled inside.
- **The router** answers the agent path from the sites bucket under one cache
  key for every host, and passes beacons to the ingest's function URL the way
  request-mode servers are reached: no OAC (browsers can't hash
  `sendBeacon` bodies), the secret from the `__platform/analytics` route-store
  entry in `x-platform-origin`, and the app and stage from the route record,
  replacing any a viewer sent. A stage without `an` gets a 404 at the edge;
  those paths never reach an app's server.
- **The ingest** (`platform-analytics`, foundation stack; its logic is
  `packages/engine/src/analytics`, which `plat dev` runs against the
  emulator) is one request-mode function for every app, so static sites need
  no server and servers aren't woken by beacons (512 MB: decoding source maps is CPU-bound, and decoded maps stay cached). Reserved concurrency (50)
  bounds what a flood can cost. It validates and caps everything (browser
  data is untrusted): 20 errors a beacon, 30 mapped frames an error, and 8
  source maps it hasn't cached per beacon, read in parallel with a 2 s
  timeout. It keeps two budgets, 120 beacons a minute per visitor (network
  and user agent) and 1,200 per network, so rotating user agents doesn't
  bypass the first and an office behind one address fits. It writes lines with
  PutLogEvents into the stage's own `browser` log group, so the account
  subscription, the processor, Logs Insights' per-stage isolation and destroy
  work as for `web` and `worker`, and never answers 5xx for bad input.

### Visitors, sessions and users

- **No cookies or device storage.** A visitor is HMAC-SHA256 of the app, the
  client's network (IPv4 address or IPv6 /64) and user agent, keyed by 32
  random bytes per UTC day (`salt#analytics` rows). The `analytics-salt` job
  deletes each salt the day after, so nobody can recompute a hash later
  (Plausible's scheme; PostHog's cookieless mode is the same idea). A person
  counts once a day; people behind one NAT with identical browsers count
  once. Neither the address nor the full user agent is ever written.
- **Sessions are kept by the ingest**, in `bs#` rows (TTL a day): a view
  within 30 minutes of the last continues the session, at most 24 hours;
  otherwise a new one starts. Multi-page sites (each page a new document)
  stitch the same way. A session in progress at midnight keeps the previous
  day's hash for its idle window. Each session is also an `ss#` row (by its
  start day, kept as long as browser lines) that every beacon updates:
  pages, events, errors, replay and the routes viewed. Session lists read
  those (~50 ms where Logs Insights took 1.4–1.8 s), and fall back to
  Insights as trace lists do.
- **Users** come from the platform's own session: beacons are same-origin, so
  the HttpOnly id cookie rides along. The ingest verifies it against the
  pool's keys (an expired one up to 30 days old still attributes the lines,
  but flags are then evaluated for the session, so an old token can't pull
  a user's overrides) and writes `user = fingerprint([sub])`, the hash `req`
  lines carry. Users are stable across days and devices, so funnels and
  retention by user are exact; anonymous ones are per session.
- **Bounce**: one page view, no `track()` event and under 10 s visible
  (PostHog's definition with declared events for autocapture). A session is
  counted a bounce when it starts and taken back once, with a conditional
  write on its row, at its second view, first event, or first page passing
  10 s; the line that does it names the entry page and channel (`unb`).
- **Bots** are dropped by user agent, and browsers with
  `navigator.webdriver`, so CI's Playwright runs never count.

### Errors and traces

- **Browser errors join the server's groups** (`source: 'browser'`). The
  engine keeps a deployment's `*.map` files in the artifacts bucket
  (`names.sourceMapKey`); the ingest maps each stack with them (cached)
  before fingerprinting, so groups are stable across deploys and the console
  shows source lines. Unmapped frames lose their content hash and position
  first, so they group too. A new group alerts and can open a GitHub issue,
  as server ones do.
- **One trace from the page to the database.** The agent gives each
  same-origin call a W3C `traceparent` and `x-platform-session`; the SDK
  takes the trace (it already accepted `traceparent`) and writes `sid` on the
  call's `req` line. Calls made while a page loads share the page view's
  trace, so the view is the root of its waterfall and sampling keeps or drops
  the whole page load. Successful calls aren't reported twice: a session's
  timeline reads them from the `web` log group. A call that never reached the
  server (offline, blocked, aborted) is a `call` line from the browser.

### Session replay

- `analytics.replay`: `true` (every session) or a share. The ingest decides
  at session start (a hash of the sid, and `limits.replaySessionsPerDay` per
  stage, counted in `br#` rows) and answers `replay: true`; the agent then
  loads the recorder (`@rrweb/record`, its own content-hashed file). Every
  input is masked, `[data-plat-mask]` masks text, `[data-plat-block]` leaves
  an element out; no canvas, video or cross-origin frames; browsers sending
  Global Privacy Control aren't recorded.
- Every 10 s the recorder gzips its events (`CompressionStream`) and posts
  them to `/__platform/page/frames`; the ingest stores each chunk in the
  replay bucket at `<app>/<stage>/<day>/<sid>/<seq>` (`seq` is the page's
  place in the session × 1,000 + the chunk's, so pages never share a key)
  and writes a `replay` line. Each key is written once (`If-None-Match: *`),
  and a session's chunks are counted on its row: at most 20 MB, 720 chunks
  and 30 a minute. Recording stops after an hour. A lifecycle rule deletes
  chunks after 30 days; destroy deletes the stage's prefix.
- The console's player fetches the chunks through presigned GETs, with the
  session's pages, events, errors and calls on its timeline.

### Reading it back

- **Rollups** (`telemetryKeys`: `b#` stage-wide at 1m/1h/1d, `bp#` per page,
  `bd#` per dimension value, `be#` per event, `bx#` per flag variant) answer
  the headline numbers, charts, breakdown tables, vitals and event trends,
  and the explorer's and alert rules' browser series. Vitals are fixed-bucket
  histograms whose bounds include Google's thresholds, so good,
  needs-improvement and poor shares are exact and p75 is interpolated.
  Visitors are counted when first seen in a day: a day's are distinct, a
  week's are visitor-days (as in Plausible).
- **Logs Insights** over the stage's log groups answers what needs raw lines:
  any filter (clicking a row filters the page), the elements behind poor
  vitals, event props, funnels (within a session, or within a window per
  signed-in user), retention (cohorts of signed-in users), session
  timelines, and experiment results. Insights returns at most 10,000 rows:
  a funnel or retention query past that counts its units first and re-runs
  on a sample (sessions by their `sb` bucket, users by their hash's leading
  digit), and says so. Every query is built by the control plane from
  validated values; members never send query text for these.
- **What the numbers mean.** Live visitors are the sessions started in the
  last 5 minutes (a slight undercount of longer ones). Breakdown rows carry
  bounces only where the take-back names the value (channel, country,
  device, browser, OS); referrer and UTM rows don't. A session view reads
  its own lines plus the server's `req` lines that carry its `sid`.
- **Retention.** Browser log groups keep 90 days in prod and 7 elsewhere
  (`telemetry.analyticsRetentionDays`); rollups keep their usual times.
- **Console:** Vitals (after Speed Insights) under Observe, and a Product
  group: Analytics (after Vercel Web Analytics), Events (trends, funnels,
  retention), Sessions (timeline and replay, on rrweb's replayer) and Flags
  (with experiments), shown for stages with `analytics` (Flags with
  `flags`). Errors (a source filter; a browser error links its session and
  replay), Logs (a `browser` stream), Traces (page views as roots), Metrics
  and Alerts take browser data.
  **CLI:** `plat analytics|vitals|events|funnel|retention|sessions|flags|experiments --json`.
- **Local:** `plat dev` serves the agent, injects it, and answers beacons
  with the same ingest code against the emulator; browser errors and poor
  vitals print in the terminal.

## Feature flags and experiments

```
plat.config.ts   flags: { 'new-board': flag(), pricing: flag({ variants: ['control', 'cheap'] }) }   (needs analytics)
console / plat   rules per stage: on/off, rollout %, the variant served, users by email or hash; experiments
control plane    rules in its state table (who, when) → the stage's FlagsDocument in the telemetry table
                 (flags#<app>#<stage>), on every change; before a deploy or rollback flips the
                 route, for the live and the new deployment's flags together, and after it,
                 for the new one's
server, worker   Flags.get('pricing') → reads the document (30 s cache), evaluates, writes an exposure line
browser          flag('new-board') → the value the ingest answered the view with; exposures from the agent
```

- **Declared in code, set at runtime.** Names and variants are typed like
  queues; who gets what changes without a deploy, within 30 s. A new flag is
  off. Rules of a flag a deployment drops are kept until deleted, so putting
  it back restores them. The document covers both deployments while a route
  flips, so neither the old code nor the new ever reads a flag that's
  missing. Writing it is the one flags step that can fail a deploy, before
  anything changes, and only for apps that declare flags; a rollback warns
  and goes ahead, since it's how a bad deploy is undone.
- **Deterministic.** A unit (the signed-in user's hash, else the browser
  session, else a key a worker passes) hashes with the flag's salt into a
  bucket: inside the rollout it gets the served variant (or a split
  variant), outside it the default. The server and the ingest evaluate the
  same document the same way, so a page and its API agree. Anonymous visitors
  are bucketed per session, since nothing is stored on their device;
  overrides pin users by email or hash.
- **Browsers** get every flag's value in the ingest's answer to their first
  view, about one round trip after the agent loads. `flag()` resolves with it,
  or after 3 s with the declared default the tag carries.
- **Experiments** run on a flag: a new salt reshuffles units, the flag turns
  on with an equal split (or the weights given), and a goal is a declared
  event or a page view. Results count units exposed per variant and converted
  after their first exposure, from exposure and goal lines (Logs Insights),
  with each variant's rate, lift over the control, a 95% interval of the
  difference and its chance to beat the control (normal approximation).
  A unit exposed to more than one variant (a rollout change mid-run) is left
  out. It's decided once every variant has 100 units and one is above 95%
  or below 5%.
  Stopping ships a variant to everyone or turns the flag off; past
  experiments are kept.

## Public directory

`GET /v1/public/apps` answers anyone, without signing in: every app whose
live prod deployment is `listed` (the default; `listed: false` in
`plat.config.ts` keeps it out), so following deploys and rollbacks. Each has
its description (the live manifest's, else the record's), URL (its first
host in `hosts`, if it has one), when prod was
first deployed and when what it serves went live (a compute switch keeps its
build's time), the uptime pinger's last result, and page views and edge
requests for each of the 30 UTC days ending today (today's so far).
`countingSince` is the day the router's access log began (its log group's
creation), so a reader can tell days before it from quiet ones. Its
repository is linked when public: the platform records
`repository_visibility` from the GitHub OIDC token of each CI deploy (the
control plane's own deploy, from its Actions event), and forgets it when
`repo` changes. Nothing else is there: no owners, routes, deployments'
contents or cost.

Eric's personal site (eric-minassian/website) fetches it from visitors'
browsers, so it answers any origin (`Access-Control-Allow-Origin: *`; it
carries no credentials) with `Cache-Control: public, max-age=60,
s-maxage=300, stale-while-revalidate=86400, stale-if-error=86400`: a page is
a few minutes behind at most, and the router answers repeat readers, waking
the control plane at most every five minutes per edge location. Past that
the edge answers with its copy while it fetches a fresh one, so a visitor
never waits on the directory being built (140–370 ms) or on the control
plane's cold start, and the directory stays up for a day if the control
plane fails. The site fetches it with `cache: 'no-cache'`, so browsers ask
the edge instead of reusing a day-old copy of their own.

## Identity

- **Members** (people who create and run apps) are GitHub accounts in the
  `members` list of `platform.config.ts`.
  - **Console:** "Sign in with GitHub" through a GitHub App.
  - **CLI:** `plat login` exchanges the local `gh` token for a platform token.
  - **CI:** GitHub OIDC, no secrets.
  - Inviting someone is a PR plus a platform deploy.
- **Orgs** are how members share apps. Every app belongs to exactly one
  org, and every member of the org manages all of its apps: deploys,
  secrets, data, flags, settings, deletion. The rules are pure functions in
  `services/control-plane/src/authz.ts`.
  - Roles: `owner` also manages the org (its members and their roles, its
    description and GitHub account, moving its apps out, deleting it);
    `member` works on the apps. An org always keeps an owner. Platform admins
    see every org and act as owners of all of them.
  - Only platform members can be added, and the org's owners add them
    directly (they're already invited to the platform). Only a platform admin
    adds a platform admin, which keeps `auth.account`'s rule (below). Leaving
    the platform's `members` ends access everywhere at once, since every
    request checks membership; org rows stay until an owner removes them.
  - A member's personal org is their GitHub login, lowercased: an app
    registered without naming an org goes there, and the org is made then.
    Only they (or an admin) may take that name. Otherwise it's an org like
    any other.
  - Moving an app takes an owner of its org (the app leaves that org's
    members) who belongs to the other one. Deleting an org takes it having no
    apps.
  - An org may link a GitHub account (a user or a GitHub organization):
    CI may then deploy its apps from that account's repositories, beside
    members' own. So a team's repo can live in a GitHub organization; whoever
    can push to its `main` can deploy prod, as with a member's own repos.
  - Stored as `ORG#<name>` items holding the members inline and the apps as
    a string set the app's own `org` mirrors; the two change in one
    transaction, and deleting an org is conditional on the set being gone.
    Member changes are conditional on the version read (`records.ts`).
  - Apps from before orgs moved at the first platform deploy with orgs
    (`moveAppsIntoOrgs`, before the control plane goes live): one owner to
    their personal org, several to an org named after the app. The API's
    `AppRecord.owners` is now the org's members, for clients from before.
- **Access** (`AppRecord.access`, `plat access`, the app's Settings) keeps
  some or all of an app's stages to some people: private previews, a site for
  the team, one for a few people outside it. Core `access.ts` and the
  control plane's `access.ts` and `api/gate.ts` hold the rules.
  - `protect` is `none`, `previews` (every stage but prod) or `all`. The
    app's org's members and platform admins always get in; `members` lets in
    other platform members (GitHub), `emails` anyone with a verified address
    on the shared user pool, or `@domain` for a whole domain.
  - The router enforces it for every path of a protected stage (files, the
    server, public stores) but `/__platform/health`, so static sites are
    covered too and the pinger and deploys' edge checks keep working. A
    protected stage's route carries an access key (`g`); the router serves
    only requests with a cookie signed with it (`__Host-plat-access`, 7 days,
    the stage's host alone, never passed on to an origin), or a valid
    deployment pin, which only the deploy's caller holds (CI's browser tests).
  - Without one, a page load goes to the console's `/access?to=<url>`, which
    signs the viewer in (GitHub for members, the control plane's own shared
    user pool client for everyone else), checks the policy, and sends them
    back to `/__platform/access` on the stage's host with a grant (two
    minutes, that host only), which the router turns into the cookie. Other
    requests get a 401. `/__platform/access/signout` clears it.
  - Keys are derived from the session key, the app, the stage, the app's
    `accessEpoch` and a fingerprint of the platform's members, never stored
    apart from routes. A changed policy, someone leaving the app's org, or a
    move to another org bumps the epoch, and a change to `members` changes
    the fingerprint: either way every protected stage gets a new key and
    everyone signs in again (without a prompt while their sign-in holds).
  - Whoever writes a route writes the key the app calls for: deploys and
    rollbacks pass it to the engine, and an access change writes the live
    routes itself, claiming each stage as a deploy does (`routePending`) so
    it never overwrites one in flight. Deploys converge their app's access
    when they're done, and the watchdog converges every app every five
    minutes (two reads when nothing's out of line).
  - A pin opens a protected stage, and a public repo's CI logs are anyone's,
    so `plat deploy` masks it in Actions (which also keeps it out of the job's
    outputs) and says only that there is one (`pinned`); the browser-test job
    fetches its own with its token (`plat pin`; the API shows a pin to its
    deploy's caller alone).
  - A script that can't sign in (publishing to a private site from a
    laptop, a job on another machine) asks for the cookie itself:
    `plat access token` (`POST /v1/apps/:app/access/tokens?stage=`) has the
    control plane sign one with the key the stage's route carries, for an
    hour unless asked (at most 30 days). Whoever may deploy the stage may
    mint one, CI runs included: what the stage serves is theirs to change
    anyway. CI's browser tests need it where a pin can't help, as a deploy
    whose route changed more than its build (a preview's first, a changed
    config) has none: the app workflow runs
    `plat access token --export`, which masks it into
    `PLATFORM_ACCESS_TOKEN`, and `deploymentState()` sends it as the cookie.
    `plat deploy`'s own edge check mints one too when the gate answers it, and
    reads `index.html` as on an open stage. The router can't tell it
    from a sign-in's cookie, so nothing changes at the edge and nothing is
    stored: each mint is logged with who asked, and `plat access rotate`
    (`POST /v1/apps/:app/access/rotate`: a new epoch, the policy as it was)
    ends every token and cookie at once. It refuses a stage open to anyone
    (`not_protected`) and one whose route doesn't carry its key yet
    (`changed`), whose token would stop working within minutes.
  - A protected prod isn't listed in the public directory. The console's own
    app can't be protected: viewers sign in there.
- **App end users** use one shared Cognito user pool (Essentials tier: 10k MAU
  free, managed login, passkeys) at `login.platform.ericminassian.com`.
  - Each app stage gets its own public app client.
  - Its managed login pages look like the console, following the device's light
    or dark mode. The header names the platform's domain, the same account on
    every app, and the app's name sits above the form. Every deploy brings the
    client's style up to date.
  - Users sign in with a password or a passkey (relying party the login host,
    user verification required; clients allow `USER_AUTH`, which managed
    login needs for passkeys). An authenticator app (TOTP) is an optional
    second step; there are no SMS or email codes. Once a user turns one on,
    signing in takes a passkey, which counts as both steps
    (`MULTI_FACTOR_WITH_USER_VERIFICATION`), or a password and a code.
  - No client may write `email` (or `phone_number`): a token that could
    move the account to another address could reset its password there. A
    new address takes over only once it's verified. Managed login's sign-up
    sends the address as the username, which needs no write permission
    (checked on a throwaway pool, 2026-11-30).
  - A session ends only when Cognito says its refresh token is no good
    (`invalid_grant`): a 5xx, throttling or a trigger it couldn't run signs
    the request out but keeps the cookies, so an outage doesn't sign every
    user out of every app.
  - Every change to the pool is an in-place CloudFormation update: a
    replacement would be a new, empty pool. `foundation/test/stack.test.ts`
    pins its logical id and the properties that can't change in place, and
    `pnpm platform:diff` (a change set) shows it as a modification.
  - The SDK implements `/__platform/auth/{login,callback,logout,me}`: PKCE,
    HttpOnly cookies on the app's own host, and refresh. `reauth` signs in
    again with `prompt=login` (a fresh `auth_time`, even with a managed login
    session).
  - **`auth.required` at the edge.** The router keeps the stage's pages and
    server to signed-in browsers before a request reaches the server. A
    signed-out page load goes straight to `/__platform/auth/login`. Anything
    else for the server gets the platform's 401 (`UNAUTHORIZED_BODY`). The
    server's own gate stays, and it is the authority on who is signed in.
    - **Why a cookie of the platform's own.** CloudFront Functions' crypto
      is hashes and HMAC only, so the edge can't check Cognito's RS256
      tokens. The stage's server sets `__Host-plat-session` beside the
      session's cookies, and the edge checks that.
    - **The cookie.** Its value is `<expires>.<HMAC of s.<expires>>`, the
      access cookie's form, under the route's `u`: HKDF of the stage key,
      which the engine writes and the server derives. It is set with every
      session the server signs in or refreshes. It lasts as long as those
      (`AUTH_SESSION_SECONDS`) and leaves with them at sign-out or a refused
      refresh. No origin sees it.
    - **What it covers.** It covers what `decide()` serves as a page (a
      static key ending `.html`, the SPA's fallback included) and the
      server outside `/__platform/`. A server request with an
      `Authorization` header of its own (a native app's token) is the
      server's to check.
    - **What stays open.** Other files stay anyone's. Anyone may make an
      account on the shared pool, so hiding scripts would keep nothing
      from anyone, and browsers fetch a web manifest without cookies (a
      gated one leaves the app uninstallable).
    - **Pins.** A pin doesn't open it: a pin says which build to serve, not
      who's signed in.
    - **Login while signed in.** `login` with a session that holds answers
      with the cookie and goes straight back. That covers sessions from
      before the cookie and browser tests that hold only the session's
      cookies.
    - **Which routes carry `u`.** The engine gives a route `u` only for a
      build on an SDK that sets the cookie (`EDGE_SESSION_MIN_SDK`, from
      the deployment's `sdk`). An older build's sign-in would land back at
      the edge's redirect for good. A rollback writes the route its
      deployment had, `u` or none.
    - **Deploy checks.** `plat deploy`'s edge check reads only
      `/__platform/health` on such a stage. `plat dev`'s router checks the
      same, with the cookie named `plat-session`: a `__Host-` cookie needs
      https.
    - **Revocation.** A revoked session keeps the cookie until it lapses.
      That only gets it pages and files, which anyone with an account
      gets; the server refuses it everything else.
  - The result is one account across all of Eric's apps.
  - An app can graduate to a dedicated pool; Cognito's lazy-migration trigger
    moves users as they sign in.
- **`user.mfa`** is whether an authenticator app is on. The pool's
  pre-token-generation trigger (`platform-token-claims`, event version 2,
  `foundation/src/token-claims.ts`) adds `plat_mfa: true` to ID and access
  tokens when AdminGetUser lists `SOFTWARE_TOKEN_MFA`; Cognito keeps `amr`
  and `acr` to itself.
  - It never fails a sign-in: on an error, or with no answer in 3 s, it
    answers the event unchanged, and the absent claim reads as no
    authenticator app (an app that requires one refuses rather than lets
    in). Cognito may invoke it before the pool names it (its permission names
    any pool in the account, so the pool can depend on it).
  - Cognito fails a sign-in or refresh it can't run the trigger for, so it
    has 20 reserved concurrent executions: apps' functions using up the
    account's concurrency can't take them.
  - The claim changes when tokens are issued, so the account routes issue
    the session's again after turning the app on or off.
  - `plat dev`'s emulator runs no triggers: the local server asks it
    (AdminGetUser) once per user, until the account routes change it.
- **Account routes** (`auth.account`) back an app's own security settings:
  `GET /__platform/auth/account` (email, `mfa`, passkeys, a recent sign-in),
  `GET …/add-passkey` (managed login's `/passkeys/add`, which takes
  `/oauth2/authorize`'s parameters and comes back through the callback),
  `DELETE …/passkeys/<id>`, `POST …/authenticator` (secret and `otpauth:`
  URI, issuer the platform's domain), `POST …/authenticator/confirm`
  `{ code }` and `DELETE …/authenticator`.
  - They call Cognito's user APIs with the user's access token: a bearer
    one, or one the refresh-token cookie gets from the token endpoint per
    request, which never reaches the browser.
  - It needs `aws.cognito.signin.user.admin`, which acts on the user's
    account on every app (two-step sign-in, passkeys, deleting the user).
    Through managed login only clients of apps with `auth.account` may issue
    it, and the control plane deploys `auth.account` only for apps of an
    org a platform admin is in (only an admin adds an admin to an org), since such
    an app's 30-day sessions, native apps and previews all hold it. A
    session keeps the scopes it signed in with when refreshed, by the token
    endpoint or the API. The API's own sign-in (`USER_AUTH`, which managed
    login needs clients to allow for passkeys) issues it on any client, but
    only with the user's password or passkey.
  - A session from before the app opted in lacks the scope and gets
    `ReauthRequired` (403, `loginUrl` the reauth path).
  - A change also needs a sign-in within 15 minutes (`auth_time`), else the
    same 403, and by cookie the app's own `Origin` (CSRF; 403
    `CrossOriginRequest`). Every refusal has a tagged body `AccountApi`
    declares (`AccountRoutesOff` 404, `MethodNotAllowed` 405 too).
  - `add-passkey`'s flow is marked as such: managed login's passkey page
    may come back to the callback without a code, which then goes back to
    the app's page with the session as it was (a code with a state the flow
    can't vouch for is dropped the same way), instead of failing like a
    sign-in would.
  - Locally the authenticator routes run on the emulator's Cognito, and its
    sign-in page asks for the code; passkeys need managed login, so
    `add-passkey` says so (501). `Platform.layerMemory` answers them in
    memory, by the same rules.
- **Native apps** (`auth.native.callbacks`) sign in in the system browser
  with the code flow and PKCE (RFC 8252) against managed login, with the
  endpoints, client and scopes from the public `GET /__platform/auth/config`,
  and refresh at the token endpoint. A callback is a private-use scheme in
  reverse-domain form (`com.example.app:/callback`) or a path (https on each
  stage's own host); the stage's client lists each as a callback and
  sign-out URL.
- **Bearer tokens** reach servers in both compute modes. OAC signs a Web
  Function request into `Authorization`, overwriting the viewer's, so the
  router copies the viewer's into `x-platform-authorization` for every
  server request, and the SDK's adapters put it back before anything reads
  the request: a Web Function's on every request (all are the edge's,
  signed), dropping the signature when the viewer sent none; a request-mode
  server's after the origin-secret check. Cognito tokens (`Auth`, the
  realtime token) and an app's own (an MCP connector's OAuth tokens) arrive
  alike. It's a copy, not a move: request-mode servers on an older SDK keep
  reading `Authorization`, and the cache key, which has it, stays per token.

## End-to-end encryption

`e2ee: true` in `plat.config.ts` (it needs `auth` and `web.server`) lets an
app keep what its users write so that only they can read it: not the app's
server, not the platform's admins, not anyone with access to the AWS
account. Core `vault.ts` holds the cryptography, the SDK's `Sealed` and
`Vault` what apps use, and `services/vault` the vault.

- **What's sealed:** fields declared `Sealed(schema)` (`/api`) and files
  `Vault.sealFile` seals before they're uploaded to a private store. The
  browser seals and opens them; the server, the database and the bucket hold
  only the sealed form. A `Sealed` field can't be part of a key or index.
  Everything else stays readable to the server, as it must be for it to
  work: ids, keys, timestamps, sizes, and which documents exist. Only a
  user's own data, for now: nothing sealed is shared between users.
- **Keys:** each user has a random 256-bit root key, which the vault stores
  only wrapped. One wrapping per passkey, under its WebAuthn PRF output (the
  relying party is the vault's host, so the passkeys are the vault's). One
  under a recovery key: 160 random bits, shown once at setup and never
  stored. There's no passphrase, because whoever holds the stored blobs could
  guess one offline. An app stage's key is HKDF(root, app, stage), so each
  app (and each of its stages) gets its own, and none can read another's.
  The key's id (`kid`) goes in everything it seals, so values from before a
  reset are told apart (`SealedUnreadable`, `other-key`).
- **The handoff:** `Vault.unlock()` makes a one-time X25519 key pair, keeps
  the private key in the app's IndexedDB with a random `state`, and goes to
  `<vault>/unlock?to&key&user&state`. The private key is kept as PKCS#8
  bytes: WebKit stores an X25519 CryptoKey but can't read one back. It opens
  only the answer to its own `state`, and is deleted when that arrives.
  - The vault opens the root on its own origin with a passkey (or the
    recovery key).
  - It then works out which app stage `to` belongs to: core `vaultTarget`, in
    the vault's static code, from the URL alone. So whoever runs the vault's
    server can't steer one app's key to another origin. Only https app
    hosts and their aliases qualify, never a redirect host or the vault
    itself.
  - It wraps that stage's key to the app's public key: ECDH, then HKDF over
    both public keys, the origin and the state.
  - It sends the browser back with the answer in the URL's fragment, which
    never reaches a server. The browser lands on
    `/__platform/vault/return`, a page the SDK serves rather than the app.
    That page keeps the fragment in the tab's `sessionStorage` and goes on
    to the page `to` named. Browsers carry a fragment through redirects, so
    returning straight to an app page would hand the answer to wherever
    that page redirects.
  - The app's page unwraps the answer into a non-extractable AES-GCM key in
    its own IndexedDB.
- **A redirect, not an iframe:** a vault iframe on every app would skip the
  trip, but WebKit gives a cross-origin iframe its own storage, apart from
  the vault's top-level page, and refuses WebAuthn in one. That leaves each
  app holding its own key.
- **How long keys stay:** an app's key stays on the device until the user
  signs out. On load, the client asks `GET /__platform/vault` who is signed
  in, and drops a key it holds for anyone else. Offline, it keeps the key.
  The vault keeps the opened root (non-extractable) on its own origin until
  "Lock this device".
- **Formats:**
  - A value is `sealed1.<kid>.<data>`: AES-256-GCM of its schema's JSON, with
    `sealed1.<kid>[.<bind>]` as associated data. `bind` (a document's id)
    stops a value copied into another document from opening there.
  - A file is a header, then 64 KiB chunks, each sealed with a nonce made
    of a prefix, a counter and a last-chunk flag (STREAM). Truncated,
    reordered or swapped chunks fail to open.
- **Writes to a vault** need a proof, HKDF(root, `write-proof`); the vault
  stores only its hash. A stolen session alone can't add a passkey or
  replace the recovery key. A reset (a new root, and losing what the old one
  sealed) needs only the session, as the user may have lost everything else.
  Every app shares the vault's site, so `SameSite` doesn't keep the vault's
  cookie off a post from another app's page: the vault's writes and unlocks
  refuse a browser request whose `Origin` or `Sec-Fetch-Site` names anywhere
  but the vault.
- **What the operator can still do:**
  - Serve different code. Whatever a page runs can read what it opens. The
    vault is the platform's own app: only the platform's deploy ships it,
    the API refuses to deploy, destroy, delete or move `vault`, its CSP runs
    only its own files, and an hourly action (`vault-check.yml`) builds
    `main` and compares the result with what's served. An app's own pages
    are its developers' code: e2ee keeps data from the platform, AWS and the
    app's server, not from the app's own front end.
  - See the metadata above.
  - Not replays: an e2ee app's session replays mask all text.
- **Post-quantum:** what's stored is sealed with symmetric cryptography alone
  (AES-256-GCM, HKDF-SHA-256), so recorded data can't be opened later by a
  quantum computer. The handoff's X25519 is classical but lives only in a
  fragment between the vault's page and the app's. It moves to X-Wing when
  browsers ship ML-KEM.
- **Tests and `plat dev`:** `PlatformTest.seal` and `open` seal as the
  browser does, with a key per user id. `plat dev` serves a stand-in vault
  at `/__plat_dev/vault`, which derives keys from a local root without
  passkeys.

## Isolation and security

- App repos have no AWS access. Only the control plane provisions.
- The compile cache builder (`platform-compile-cache`, a foundation
  function) compiles an app's bundle without running any of its code, and
  its role can only write its own logs: the deploy hands it one presigned GET
  for the bundle and one PUT for the cache. Each build runs in a fresh
  process that exits after answering, so nothing one build loads is there for
  the next. A cache built by another Node or V8 is ignored by Node (another
  tag, or a failed checksum), so a mismatch only loses the speed-up.
- Each stage's runtime role:
  - lives under `/platform/apps/` with the platform permission boundary;
  - is scoped to that stage's table, dead-letter queue, bus, storage prefix
    and secrets paths, and its own worker functions (the SDK invokes them,
    and Scheduler invokes crons, retries and delayed sends as the role);
  - creates only `_`-prefixed one-shot schedules in its own group, and passes
    only itself to Scheduler;
  - can't create log groups. The engine creates them, so logs still in
    flight when a stage is destroyed can't bring its groups back;
  - publishes only to its own channel namespace. Browsers never publish;
  - reaches its stores under `<app>/<stage>/` and `_public/<app>/<stage>/`;
  - sends email only from its own address, through its own SES tenant;
  - reads only its own flags document (`flags#<app>#<stage>`, `dynamodb:LeadingKeys`).
- The analytics ingest (`platform-analytics`) writes only browser log groups,
  its own rows in the telemetry table, and the replay bucket; it reads source
  maps (`*/maps/*`) from the artifacts bucket. Its function URL refuses any
  request without the router's secret, and the app and stage come from the
  route record, never from the browser.
- Web Functions use `IamAuth` endpoints, and their resource policy trusts only
  the router distribution (`aws:SourceArn`). Request-mode function URLs take
  requests from anyone (CloudFront's OAC would make clients hash bodies), so
  the SDK refuses any without the stage's origin secret before app code runs.
  The secret is derived from the stage key and lives only in the route store
  and the control plane's records; the API never returns routes.
- The router distribution reads the storage bucket's `_public/` prefix only.
- A protected stage is served only to viewers with its access cookie or a
  deployment pin (see Access under Identity); its origins never see the
  cookie, and a request without it never reaches them.
- An `auth.required` stage's server sees no request without its session
  cookie or an `Authorization` header (see `auth.required` at the edge under
  Identity), and checks the session again itself.
- CI tokens are bound to a repo and a stage (prod only from main).
- The platform's own CI role trusts only `eric-minassian/platform` on `main`.
- This repo is public: no account ids, ARNs or emails are committed. They
  come from GitHub Actions variables and SSM.

## DNS

The root zone `ericminassian.com` stays in Eric's management account
(github.com/eric-minassian/aws).

- The `platform-prod` account is delegated `platform.ericminassian.com` through
  the existing scoped delegation role. That zone holds:
  - the console;
  - `edge.platform.ericminassian.com`, an alias to the distribution;
  - `login.platform.ericminassian.com` for Cognito;
  - `mail.platform.ericminassian.com`: SES's DKIM, MAIL FROM and DMARC records.
- The root zone has one static `*` CNAME to `edge.platform.ericminassian.com`,
  plus the ACM validation record for the `*.ericminassian.com` certificate.
- Explicit records and delegated siblings (orbit, forma, …) beat the wildcard.
  Those names are listed in `reservedAppNames`.
- Hosts in `hosts` point at the edge from there too: `www` with a CNAME to the
  edge host, the apex with A and AAAA aliases to the distribution (an apex
  can't be a CNAME). The edge certificate and distribution carry the apex only
  while `hosts` names it; ACM validates it with the wildcard's record.
- App creation also checks DNS, so it never shadows an existing name.
- **Adopting a name.** An app moving onto the platform keeps a name the root
  zone answers elsewhere until it moves (Orbit's, delegated to its own
  account). `plat apps create <app> --adopt` (admins only) registers it
  despite `reservedAppNames` and the DNS check; the platform's own names and
  `hosts` labels stay refused. Previews aren't delegated and work at once.
  Prod deploys go live on the platform, but the platform's edge isn't what
  answers the name: CloudFront sends a host to the distribution with the most
  specific alias whatever DNS says, so the old distribution keeps it. So while
  DNS answers the name elsewhere (the app-creation check, `servedElsewhere` on
  the stage and the deployment), deploys and rollbacks don't wait for the edge
  and deploys sign no pin (a pinned request would reach the old distribution
  too), `plat deploy` sets `served=false` and CI skips its smoke check, and
  the pinger records nothing. Each looks the name up again, so once the old
  distribution drops the alias and the delegation leaves the root zone,
  nothing on the platform changes: the route record, the `*.<domain>` alias
  and the certificate already cover it ([MOVE-APP.md](MOVE-APP.md)).

## Cost model

| Item                                                | Monthly                                                                                                                                                                                       |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hosted zone (delegated)                             | $0.50                                                                                                                                                                                         |
| KVS management calls                                | $1 per 1,000: one per deploy, rollback or destroy (the platform's own entries only when they change); ~$1 a month at 30 deploys a day                                                         |
| Telemetry table                                     | provisioned at the always-free 25 write and 25 read units: $0; since Firehose a rollup row is written once per ~60 s buffer, so its writes grow with the number of rows, not with traffic     |
| CloudFront, CloudFront Functions, KVS               | free tier: 1 TB, 10M requests, 2M function and KVS reads; then cents                                                                                                                          |
| Idle app (table, bus, schedules, functions at zero) | ~$0                                                                                                                                                                                           |
| Queues, events, crons (jobs)                        | $0 at rest; $0.20 per million messages (async invokes), retries and delays $1/M schedules after 14M free; dead letters ~$0                                                                    |
| Server, request mode (quiet stages, previews)       | $0 at rest; $0.0000133 per GB-s (INIT included) + $0.20/M requests, from the free 400k GB-s and 1M requests first: cents                                                                      |
| Server, instance mode (busy prod)                   | memory used while an environment lives (~290 s past a request): ~$2.40 per 256 MB held 24/7, + vCPU and $0.30/M requests                                                                      |
| Logs                                                | $0.50/GB ingested; ~0.3 KB a request (~$0.15 per million): spans only for failed, slow and 1 in 20; short retention                                                                           |
| Telemetry pipeline (Firehose)                       | $0 at rest; Firehose by the GB (records billed at 5 KB each), an S3 PUT and GET and an EventBridge event per ~60 s buffer: ~$0.35 a month (November 2026)                                     |
| Cognito                                             | free ≤ 10k MAU                                                                                                                                                                                |
| Realtime (AppSync Events)                           | $0 at rest; $1/M operations, $0.08/M connection-minutes (1,000 always-on users ≈ $3.50)                                                                                                       |
| Email (SES)                                         | $0 at rest; $0.10 per 1,000 emails, plus $0.005 per 1,000 sent as a tenant; 1,000 tenants included, then $0.005 a month each                                                                  |
| Rate limit checks                                   | one DynamoDB write each (~$0.63 per million on demand); refusals an instance already knows about are free                                                                                     |
| Public stores                                       | S3 storage, plus a $0.0004 per 1,000 GET on each edge miss; transfer counts toward CloudFront's; no Lambda                                                                                    |
| Edge floor (AWS WAF)                                | $0.10 for the alarm; while on, $6 a month by the hour (~$0.01/h) plus $0.60 per million requests                                                                                              |
| Response headers (viewer-response function)         | per response, $0.10 per million invocations and $0.03 per million KVS reads (one, plus a set's pieces), from the same free 2M of each as the router: ~$0.13–0.20 per million requests past it |
| Not-found origin (static misses)                    | $0 at rest; an invocation and a 404-page read per missing file the edge hasn't kept, inside the free tier                                                                                     |
| Edge access log (page views)                        | ~$0 below CloudFront's 750 bytes of log delivery per request (a line is ~200); kept a day; the processor's invocations cents                                                                  |
| Alarms / dashboards / custom metrics                | none per app                                                                                                                                                                                  |
| Alert rules                                         | a cron a minute (~43k invocations, inside the free tier) and one index read; per rule a rollup read a minute: cents                                                                           |
| Browser analytics                                   | $0 at rest; per page view ~2 beacons (edge requests, the ingest, a session row update), ~0.8 KB of logs; its rollups are written once per Firehose buffer, so they don't grow with views      |
| Session replay                                      | ~6 chunk uploads per recorded minute (S3 PUTs and invocations): ≈ $0.04 per 1,000 minutes, plus storage for 30 days                                                                           |
| Feature flags                                       | a GetItem per server environment every 30 s while it serves; browsers get theirs in the analytics answer: cents                                                                               |

Fixed cost is about $0.60 a month: the delegated zone and the edge floor's
alarm. An idle app adds about nothing: no server held warm, no queue polled,
no health check unless it has been quiet for 6 hours. Before the
scale-to-zero changes (measured November 2026) an idle prod app cost ~$2.30 a
month in a Web Function the uptime pinger kept warm plus ~$0.26 per queue,
and the always-on web ACL $6. `eric-minassian/aws` already puts a budget on
the account.

## Graduation

Nothing in an app mentions AWS: the SDK needs only `PLATFORM_BINDINGS` and IAM
permissions. Moving an app to its own account is therefore re-hosting:

- recreate its resources with ordinary infrastructure code;
- set the bindings;
- copy the data;
- switch DNS.

App code is unchanged. Because it's rare, it's a manual runbook,
[`docs/MOVE-APP.md`](MOVE-APP.md), not tooling.

## Repo layout

```
platform.config.ts       domain, region, members, reserved names, limits
packages/core            contracts (naming, manifest, bindings, telemetry, router, API types)
packages/sdk             runtime SDK + server/worker wrappers (@ericminassian/platform)
packages/engine          AWS SDK drivers + AWS Emulator wrapper
packages/cli             plat CLI (@ericminassian/plat)
services/control-plane   API, console, deployer, telemetry, pinger, cost, reaper
foundation               shared platform resources (CDK stack) + the platform deploy
templates/app            app template + AGENTS.md/CLAUDE.md
.github/workflows        ci, release, deploy-platform, reusable app.yml
docs                     DESIGN.md (this), SETUP.md (one-time runbook)
```

## Risks and open items

- **Web Function economics** (measured in the account, November 2026). An
  environment bills the memory it uses (~0.25 GB here) for its whole life,
  including ~290 s after its last request, gets no free tier, and Lambda
  starts spare, billed environments next to busy ones (CI bursts ran 9–25 at
  once). Quiet stages therefore run request mode, and endpoints are capped
  (`web.maxEnvironments`). See [Compute](#compute).
- **The compute chooser estimates.** Minute rollups hold averages, so
  bursts (many cold starts at once in request mode, more environments in
  instance mode) are underestimated, and a streamed response's billed time
  past its headers isn't in `dur`. Request mode's idle lifetime is
  undocumented; the simulation assumes 5 minutes (an environment survived 3
  idle minutes and was gone after 6). Neither estimate subtracts the free
  tier, which the account's workers share. The 25% margin and three-day
  streak keep a stage from flapping on these errors.
- **Lambda concurrency.** Request-mode servers and workers share the
  account's concurrent executions (1,000 since November 2026): one request in
  flight uses one, and Lambda refuses requests past it. The control plane
  reserves 50 of them so it isn't throttled with the apps.
- **Function URLs are public.** Anyone who learns a URL (it appears only in
  the route store and control plane records) can invoke it: each such
  request is answered 403 by the SDK in a few milliseconds, billed like any
  request. If one leaks, reserved concurrency caps what it can cost, and
  recreating the alias's URL config retires the address.
- **Request mode, verified 2026-11-16 on throwaway resources** (a
  distribution, KVS, router function and S3 origin built like the router's,
  two functions behind function URLs; deleted afterwards):
  - `updateRequestOrigin` switches from the S3 default origin to a function
    URL without OAC, with `customHeaders` (a plain `{ name: value }` object).
  - A viewer sending a header with the name the function adds as a custom
    origin header gets a 502 (`FunctionValidationError`), so the router
    deletes the viewer's copy first; with that, a forged `x-platform-origin`
    is replaced by the real secret.
  - The function URL with only `lambda:InvokeFunctionUrl` answered 403
    ("requires both the lambda:InvokeFunctionUrl and lambda:InvokeFunction
    permissions"); both grants on the alias, the second conditioned on
    `lambda:InvokedViaFunctionUrl`, work.
  - Straight to the URL: no secret or a wrong one, 403 from the SDK; the
    secret, 200. Through the edge, the app saw its public URL,
    `x-platform-host`, `cloudfront-viewer-address` and no origin header.
  - POST bodies arrived byte for byte (1 MB binary, 180 KB UTF-8 JSON, a
    form). The limit is Lambda's 6 MiB event: 5.9 MB of text and 4.7 MB of
    binary (base64-encoded in the event) passed; 6.3 MB of text and 4.8 MB
    of binary got 413.
  - Responses stream through CloudFront: five chunks a second apart reached
    the client a second apart (first at 0.38 s); 12 MB and 20 MB responses
    arrived whole (20 MB in 1.3 s). A 204 kept its headers, as did a 302
    and a HEAD; two Set-Cookie headers arrived separately; an app-gzipped
    body passed intact. CloudFront dropped `accept` from `Vary: accept,
    cookie` (the URL itself sent both).
  - Cold starts of the template app's server (2.1 MB bundle): INIT 460–650
    ms at 512, 1024 and 1769 MB; the first request after it ~115, ~60 and
    ~40 ms; warm requests 12–148, 5–11 and 5–11 ms; ~140 MB used. The SDK's
    `env` line's `initMs` was within ~30 ms of Lambda's INIT duration.
  - Cold starts, measured again 2026-11-29 (nodejs24.x 24.22.3, arm64): an
    empty function's INIT 128–133 ms; the template's server 470–516 ms, so
    ~350 ms of every app's cold start was the SDK's stack. INIT runs at full
    CPU whatever the memory (a fixed loop took 231 ms during INIT at 512 MB,
    1 GB and 2 GB, but 765, 387 and 225 ms during invocations), so the SDK
    does its start-up work there rather than in the first request. A V8
    compile cache built at deploy took 38–83 ms off INIT (servers and workers,
    Graviton2/3), and the template's first request went from 78 to 44 ms.
    Lambda arm64 hosts mix Graviton2, 3 and 4, which is most of the spread.
- **Verified on the first real deploy (2026-11-15).**
  - `updateRequestOrigin` switches from the default S3 origin to a Web
    Function with OAC, and POST bodies arrive unsigned.
  - The `x-platform-host` cache key keeps two hosts' responses apart.
  - KVS route changes reach the edge in roughly 5–15 s. Later checks the
    same day, from a client outside AWS, took 30–55 s per change, so waits
    allow 3 minutes. The deployer waits
    for `/__platform/health` to report the new revision before calling a
    deployment live. Edges elsewhere can still serve the previous version for
    a few seconds after that, so `plat deploy` and `plat rollback` then wait
    until the edge nearest the machine running them serves it too.
  - The servers of one edge location don't switch together (2026-12-03,
    Primer's first prod deploy). 49 s after the route write, `plat deploy`
    saw the new revision and `index.html`; 14 s later a browser on the same
    machine was sent the previous deployment's page, and its next request,
    a second later, reached the new server. So the CLI's check asks on a new
    connection each time and needs three answers in a row from each path.
  - Measured on the template app: first deploy ~25 s, redeploy ~14 s,
    rollback ~8 s at the edge. A Web Function cold start took ~0.4 s, peaking
    at 182 MB.
- **Two endpoints per stage (verified 2026-11-15 on a throwaway stage: three
  deploys, two rollbacks).** Sampling the API and `index.html` back to back
  during each switch never showed the new server with the old static files.
  That holds per edge server: a browser's requests can reach servers that
  haven't switched together (see the 2026-12-03 note above). Creating the second endpoint took ~3 s; rollback to the previous deployment
  was a 2.5 s route write.
- **KVS writes from a Web Function.**
  - `PutKey` (SigV4A-signed) failed with "Authentication failed" when called
    from the API's Web Function. The same call works from the worker (an Event
    Function).
  - So every engine operation that writes the KVS (deploy, rollback,
    destroy) runs in the control plane's worker. The API calls rollback
    synchronously (`services/control-plane/src/jobs/call.ts`).
  - Worth a closer look, or an AWS support case, if more code ever needs
    SigV4A from a Web Function.
- **Realtime (AppSync Events), verified 2026-11-15 on throwaway resources.**
  - The router's WebSocket switch works through CloudFront; it added no
    measurable latency. A publish from a Lambda in us-east-1 took ~175 ms
    (p50; min 28 ms), and reached a browser in the US West ~260 ms (p50)
    after it was sent.
  - 40 idle connections for 65 minutes got ~2,500 keep-alives (one a minute)
    and AppSync metered none of them (no OutboundMessages, Requests or
    TokensConsumed). CloudFront kept every routed connection open; AppSync
    closed 2 of 20 direct ones after ~31 minutes, so clients reconnect.
  - Fan-out cost grows with subscribers × events: live cursors need
    throttling and batching on the server.
  - 50 channel namespaces per Event API (adjustable), and previews count.
    Raise "Event APIs - Channel namespaces per API" before apps run into it.
  - 2,000 request tokens per second are shared by every Event API in the
    account and region.
- **Email, verified 2026-11-15 on throwaway resources.**
  - One domain identity can be associated with several tenants.
  - A role pinned to a from address, a tenant and a configuration set could
    send only with all three; another tenant, another address or no tenant
    was AccessDenied.
  - A paused tenant answers `MessageRejected: Sending disabled for <tenant>`.
  - Tenant metrics carry both `TenantId` and `TenantName` dimensions.
  - Cognito creates a user pool whose SES identity doesn't exist yet
    (checked 2026-11-25 on a throwaway pool), so a new account's first
    deploy doesn't wait for the mail domain to verify.
  - SES production access (`docs/SETUP.md` step 11) was granted in
    November 2026: 50,000 emails a day at 14 a second.
- **The edge floor counts IPv6 clients per address.** WAF can't group by
  prefix, so a client rotating through its /64 gets a budget per address;
  apps' own limits group by /64 (`clientInfo().network`).
- **The edge floor starts late.** It turns on only after CloudWatch has a
  full minute over `edgeFloorAt` and the alarm evaluates it, so the first
  minutes of a flood reach the apps (how long CloudFront's metric takes to
  arrive wasn't measured), and a flood just under the threshold isn't
  blocked at all.
- **Edge floor on demand, verified 2026-11-16 on a throwaway distribution and
  web ACL.**
  - `UpdateDistribution` with a `WebACLId` needs `wafv2:GetWebACL` on that web
    ACL besides `cloudfront:GetDistributionConfig` and
    `cloudfront:UpdateDistribution` (without it: `InvalidWebACLId`, "Unable to
    verify read permissions on Web ACL"); not `wafv2:AssociateWebACL`.
    Clearing it needs CloudFront's permissions only.
  - A web ACL created 8 s earlier attached fine. Attaching reached the nearest
    edge within 6 s and the distribution was Deployed after 29 s; clearing,
    15 s and 38 s.
  - WAF refused to delete a web ACL still attached
    (`WAFAssociatedItemException`) and deleted it 5 s after it was cleared,
    while the distribution was still deploying.
- **Public stores, verified 2026-11-16 on a throwaway bucket and
  distribution.**
  - A public file is served with its own `Content-Type` and `Cache-Control`
    and cached by it; the headers policy also covers S3's errors, the
    router's 404s and 304s. A 57 KB JSON file came back as 5.6 KB with brotli.
  - A missing file is a 404 with the listing scoped to `_public/`; listing
    anything else is refused.
  - CloudFront resolves `..` and `%2e` before choosing a behavior, and refuses
    (400) a function's URI that climbs above `/`. The function sees the raw
    URI, and S3 doesn't resolve dot segments, so the router's check is what
    keeps them out. No path reached a file outside `_public/`.
  - S3 honors `response-content-type` on the OAC-signed request, hence the
    dropped query string.
  - A Range request that also accepts gzip gets the whole compressed file
    (200), as CloudFront does for compressed responses.
  - `cf.updateRequestOrigin` to an S3 origin failed (502), so public stores
    have their own behavior instead of an origin switch.
  - The cache key ignores behavior and origin: a file and another behavior's
    response for the same URI and headers shared an entry until the router
    gave the file its own `x-platform-host`.
- **Custom domains** (non-`ericminassian.com`) need their own certificate.
  The plan is a second, multi-tenant (SaaS Manager) distribution reusing the
  same function and KVS.
- **Workflows.** Lambda durable functions (`app.workflow()`) are not wired yet.
  The deployer is a plain async job with idempotent steps.

- **Logs Insights returns at most 10,000 rows.** Funnels, retention, sessions
  and experiment results sample sessions by their `sb` bucket past that, and
  say so. If an app outgrows it, raw browser lines could also go to S3
  through Firehose (no hourly charge) for Athena.
- **Visitors are per day.** Without device storage, a week's visitors are
  visitor-days, and an anonymous visitor's funnel or experiment unit is a
  session. Signed-in users are exact.
- **Insights on a new log group.** On a group minutes old, an identical
  query sometimes answered with nothing scanned (1–2 runs in 8, 2026-11-28);
  not seen on older groups. If it shows on stages, retrying a query that
  scanned nothing would cost an empty query.
- **Browser flags ride on the analytics agent.** An extension that blocks
  the agent leaves a page on the declared defaults (from its tag), and its
  visits uncounted; the paths avoid the words blocklists match, so this
  should be rare.

## Decision log

| Decision                                                                                                                                      | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Control plane provisions with direct AWS SDK calls; apps ship code + `plat.config.ts`                                                         | Eric rejected app-owned CDK stacks: they couple apps to AWS and to CloudFormation. Direct calls deploy in seconds, and the platform owns a small, fixed resource vocabulary.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| App config is TypeScript (`plat.config.ts`), evaluated by the CLI                                                                             | Eric's call. The config is type-checked with editor docs, and the SDK checks resource names and payload types against it, so a misspelled queue or a missing worker handler fails `tsc`. The CLI sends the evaluated JSON, so the control plane never runs app code. Not `platform.config.ts`: that's this repo's own settings, and the CLI looks up through parent directories.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Apps are written with Effect v4 (the template, the SDK's Effect API)                                                                          | Eric's call (2026-11-15). One `HttpApi` definition gives the server, the typed web client and OpenAPI. Services and layers make every resource swappable, so unit tests run the whole app on an in-memory platform, and failures are typed instead of thrown `Response`s. The SDK is Effect-only, and so is every app (the control plane included).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Queue, event and channel payloads are declared with Schemas                                                                                   | Eric's call (2026-12-02): the SDK encodes and validates both ends, a payload that can't decode dead-letters at once, and the wire stays JSON.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Each API endpoint declares only the errors it can return                                                                                      | Eric's call (2026-12-02), revisiting one union of every error on every endpoint: the contract says what each call can answer, so the console, the CLI and tests handle only those. The middleware adds theirs (401 and 403 from `Authenticated`, `MemberOnly` and `AdminOnly`, 400 from request validation), each class's `code` is a literal of the codes it carries, and nothing changed on the wire.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Foundation is one CDK stack; stages stay on the engine                                                                                        | Eric's call (2026-11-15). The shared resources are one fixed set that rarely changes and serves every app, which suits CloudFormation: `cdk diff`, rollback on failure, removal of resources dropped from code, drift-aware deploys. Stages keep the engine: many, short-lived, deployed in seconds. The engine's resources were imported into the stack, not recreated.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Lambda Web Functions for HTTP                                                                                                                 | A normal HTTP server, multi-concurrency per environment, scale to zero, and OAC with unsigned bodies. GA Oct 12, 2026 in 5 regions including us-east-1. CDK 2.277 has L1s only, which doesn't matter here.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| One router distribution + KVS                                                                                                                 | Zero per-app DNS, certificate or distribution work, and instant rollbacks. CloudFront flat-rate plans stay an upgrade path for a big app (only 3 free plans per account).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| AWS Emulator for local dev (Eric's call)                                                                                                      | One code path (AWS adapters everywhere), and the real engine runs locally.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Moving an app out is a runbook, not tooling (Eric's call)                                                                                     | It should almost never happen, so a manual, documented process beats code that would rot unused.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| No MCP; CLI only                                                                                                                              | Eric's call. Agents use `plat … --json`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Members = GitHub usernames in config                                                                                                          | Invite-only with a code-reviewed change, and no emails in a public repo. GitHub is already the identity for repos and CI.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Apps belong to orgs; every org member manages all its apps                                                                                    | Eric asked (2026-11-30) for apps several people share and work on. One owner per app, an org, as Vercel, Fly.io, Supabase and Neon do: one rule for access, and sharing is adding someone to the org. Two roles (owner, member) rather than viewer/developer tiers: members are invited people. Kept: invite-only membership in config; orgs are data owners change in the console or with `plat orgs`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Access enforced at the edge, keys derived per app and stage                                                                                   | Eric asked (2026-12-01) for apps and previews only some people can open. The router is the one place every request passes, static files included, so the gate is there: a cookie signed with a key on the stage's route, checked by the CloudFront Function at no cost per request beyond the function. Keys derived (not stored) so every writer of a route agrees, and replacing them is how access ends. GitHub for members and the shared user pool for everyone else, so outsiders need no platform account.                                                                                                                                                                                                                                                                                                                                                                        |
| Access tokens are the edge's own cookie, minted by the control plane                                                                          | Eric asked (2026-12-03) for a private site that a script on his machine publishes to. The router already admits any unexpired cookie signed with the stage's key, so a token signed with that key needs no change at the edge and no lookup per request. Tokens end by key (`plat access rotate`, as any policy change does) rather than one by one, since a list the edge checks would need an entry per token in the route store; an hour by default and 30 days at most bound what a leaked one opens. Whoever may deploy the stage may mint one, CI included (2026-12-03, after Primer's first protected preview): its browser tests can't get in by pin when a deploy changed more than the build, and a CI run that can deploy the stage could serve anything there already.                                                                                                       |
| Shared Cognito pool for app users                                                                                                             | SSO across apps, no per-app OAuth setup, 10k MAU free.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `<app>--<stage>` hosts                                                                                                                        | Stays one DNS label under the single wildcard certificate.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Realtime on AppSync Events, same-origin through the router                                                                                    | Managed WebSocket pub/sub at $0 at rest, with no connection table or fan-out to run. API Gateway WebSocket APIs cost ~5× as much for always-on users and need a connection table and one PostToConnection per subscriber; SSE from Web Functions bills held memory and needs a backplane; IoT Core fits auth and naming poorly. Routing `/__platform/realtime` through the existing router avoids DNS, certificates and CORS.                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Browsers subscribe with platform tokens, never publish                                                                                        | The session cookie is HttpOnly and AppSync can't see it; exposing Cognito tokens to page JavaScript would let XSS steal sessions. AppSync can't rate-limit a client, so browser publishing could run up the fan-out bill. Channels under `user/<id>` are private to that user; finer access rules belong in the app's API.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Email on SES with a tenant per stage                                                                                                          | Tenants give each stage its own suppression list, metrics and reputation pause, so one app can't spoil mail for the rest, with nothing for the platform to process: no bounce notifications, no suppression table. The issue's first plan (SNS notifications into a control-plane suppression list) predates tenant-level suppression lists (June 2026).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| The daily email limit is counted by the SDK; the tenant pause is the backstop                                                                 | One conditional write per send is exact and immediate, and its failure is typed for the app. A control-plane pause driven by telemetry couldn't be bypassed, but would act minutes late; IAM still pins the role to its own tenant, whose reputation pause applies whatever the code does.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| One sender per stage, `<app>@mail.<zone>`, with a display name                                                                                | Custom local parts on one shared domain would be a namespace across every app. Per-app subdomains would avoid that but add length for little gain; the display name carries the app's name.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Rate limits: a sliding window in the stage's table                                                                                            | One conditional write per check in the app's own table is exact under concurrency, needs no new infrastructure and bills the app. A sliding window avoids fixed windows' 2× burst at boundaries, at the same cost. Not Effect's `persistence/RateLimiter`: its store must also keep token buckets and adaptive state, which DynamoDB can't update atomically.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| An edge floor on AWS WAF, per client and host                                                                                                 | Eric's call (2026-11-16), after rate limits shipped without it. Floods of static files never reach a function, so only the edge can stop them. Keyed per host so one app's busy client or a shared CI runner doesn't lose the others.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Public stores under `_public/` in the storage bucket, served by the router                                                                    | No Web Function invocation, memory or response-size cap per edge miss, and no DNS, certificate or CORS (same origin). A per-store grant in the bucket policy would be one document every deploy rewrites with no conditional write; a separate bucket would isolate as well, with one more bucket and runtime-config field.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Store expiry is a daily control-plane sweep, not S3 lifecycle rules                                                                           | One lifecycle document per bucket, shared by every app, can't be updated safely by concurrent deploys, and the foundation stack owns that bucket's configuration. The sweep touches only the stores that ask for it, for a LIST per 1,000 files a day.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| A store with files can't switch between public and private                                                                                    | Its files would have to move while the live deployment keeps writing to the old place until every edge switches, so some writes could be lost. A new store name is a one-line change.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| A handler with its own memory or timeout gets its own Lambda                                                                                  | Lambda sets both per function, so a handler idling 45 s on a socket paid for the 1 GB a snapshot parse needs. Same bundle, environment and log group: `defineWorker`, bindings, logs and telemetry don't change. One function per handler, not per setting, so changing one handler never moves another; setting either opts in. Stage roles may invoke `*--*--*`: a hashed name keeps only `<app>--<stage>--`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| us-east-1                                                                                                                                     | Web Functions are available there, CloudFront certificates must live there anyway, and new features land first.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Jobs are pushed: queue sends are async Lambda invokes, retries one-shot schedules                                                             | Eric's call (2026-11-16, the scale-to-zero review). A Lambda event source mapping polls an idle SQS queue ~890 times an hour (~$0.26 a month per queue, more with previews); an async invoke costs nothing until a message exists, and $0.20 per million against SQS's $1.20 (send, receive, delete). The SDK owns retries so `maxAttempts` means the same for queues, events and crons, and Lambda's retries cover only what the SDK can't see (crashes, timeouts). Lost: batching, messages over 240 KB (Scheduler's input cap) and sub-minute delays.                                                                                                                                                                                                                                                                                                                                 |
| One unpolled dead-letter queue per stage, for every writer                                                                                    | Failed events and crons were dropped after Lambda's two retries. An SQS queue nothing polls is free at rest and keeps letters 14 days; the SDK, Lambda's on-failure destination, Scheduler and EventBridge all write to it, and redrive re-invokes from the first attempt on the function the handler runs in now.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Deployments built with an SDK older than 0.4.0 are refused                                                                                    | Bindings (v2) and job payloads changed with pushed jobs, and an old worker can't read them. Live stages keep running what they run until they deploy again; their old queues drain, and their old dead letters move into the stage's queue.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| The control plane's deploys run on a queue with a function of its own                                                                         | The worker also processes every app's telemetry, and was 1 GB only because deploys ran there. Deploys and destroys get 1 GB and 15 minutes on a `stages` queue run once; the worker drops to 512 MB.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Spans are written for failed, slow and 1-in-20 traces; the rest are counted                                                                   | Measured 2026-11-16: a span line per call made a typical request ~1 KB of CloudWatch Logs ($0.50/GB), about $0.50 per million requests, more than the Web Function's request fee. Deciding when a request ends keeps every failed or slow trace whole, which deciding at its start can't; choosing by trace id keeps every hop of a sampled one. Lines keep `app`, `stage` and `rev`, so no reader has to infer them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| The edge floor is on only while the edge is busy (revisits the always-on floor)                                                               | Revisits Eric's 2026-11-16 always-on call: that web ACL was the largest fixed cost ($6 a month plus $0.60 per million requests). WAF bills by the hour and CloudFront doesn't bill requests WAF blocks, so a web ACL only while the edge is busy keeps the floor for $0.10 at rest; it starts minutes into a flood. The control plane owns it: an alarm can't run a stack deploy.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Uptime from traffic; health checks only for quiet stages                                                                                      | A Web Function bills held memory until ~290 s after its last request, so 5-minute checks kept every prod server warm (~$2.30 per app per month) and cold-started most checks. A stage's own requests already say whether it's up; checks stay where nothing else tells (no server, quiet 6 hours, just gone quiet, failing). Health probes are left out of the rollups.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Two compute modes for servers, chosen by cost (revisits the row above)                                                                        | Eric's call (2026-11-16), after measuring Web Functions here: they bill the memory an environment uses for its whole life, ~290 s past its last request, with no free tier and billed spare environments, so a visit to an idle app costs ~$0.00027. A regular Lambda bills by the millisecond from the free tier. So previews and quiet prod stages run request mode, and a busy prod stage moves to a Web Function.                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Request mode behind public function URLs and an origin secret, not OAC                                                                        | OAC to a function URL still needs clients to send `x-amz-content-sha256` with a body, which webhooks and forms can't. The router adds a header derived from the stage key, which the SDK checks before app code: no new resource or secret store. API Gateway would add a per-request charge and another origin type.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| One server bundle for both modes, two aliases like two endpoints                                                                              | A mode switch is a redeploy of the same artifacts, with no rebuild, and app code can't tell the modes apart. Two aliases with a URL each keep the route flip switching files and server together, and rollback a route write.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| A mode switch is a platform deployment, after three days at 25% cheaper                                                                       | It goes through the deployer, so it is logged, shows in the history and rolls back like any deploy. The margin and the streak absorb the estimate's error and keep a stage from flapping.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Request mode defaults to 1024 MB                                                                                                              | Measured on the template app: INIT doesn't speed up with memory, requests do. Warm requests took 5–11 ms at 1024 MB against 12–148 at 512, so 1024 also costs less per request; 1769 MB was no faster.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Web Function endpoints capped, runtime logs at WARN                                                                                           | Spare environments are billed, and the cap bounds them (previews 2, prod 10 unless `web.maxEnvironments`). The runtime's own log records repeat the SDK's `env` and `req` lines and cost ingest.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| The control plane's server runs in request mode, with 50 reserved                                                                             | Eric's call (2026-11-29), reversing instance mode, which it ran for its own quota while the account's Lambda limit was 10. At 1,000 a reservation isolates it as well, covers a console page's ~15 parallel calls (each its own environment), and costs nothing idle; the Web Function kept ~$0.5–2 a month of environments alive for the console.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `auto` waits for the account to have Lambda concurrency to spare                                                                              | A new account can run 10 Lambda invocations at once, shared by request-mode servers and every worker; past that, function URLs answer errors. Web Functions scale on their own quota, so on such an account `auto` keeps servers there, with a warning that names the fix (raise "Concurrent executions" to at least 100).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| The console: Effect UI with a One Theme look, a toolbar workspace (navigation, toolbar, split panel, drawers), light/dark/system              | Eric's call (2026-12-02): CloudWatch's depth with a simpler face, now in AWS's own visual language, so the console reads as part of the AWS it runs on; Cloudscape's components are a guide, not a spec, where the console needs its own (the log workspace, the waterfall, the replay player, chart groups). The toolbar workspace keeps a list in view while a row's details open under or beside it, where drawers covered it. Effect UI puts the console on the platform's own Effect services, schemas and typed API client, with state in Models and the URL, reads as cached queries and writes as commands; it replaced React, TanStack Router, ui-sdk and four refresh mechanisms, and the first load is about a third smaller (256 KB gzip, from 376). Typed routes still put the window, filters and queries of every view in its URL, so a link reproduces what someone saw. |
| The console in Eric's design language: a sidebar workspace with eight destinations, one scope switcher, an inspector (revisits the row above) | Eric's call (2026-12-03): the One Theme console read as the AWS console and its experience didn't suit an app's day; this takes after Vercel and Cloudflare in his own design language (quiet zinc, true black in the dark, glass on what floats, Geist). Twenty pages in five groups became eight destinations over the same routes and URLs, so a link from before still opens; app and stage became one switcher, as with Vercel's team and project, with previews as stages; details open on the right, so a list keeps its height; the Overview tells a story with one chart instead of a wall of them, and suggests what to add as `plat.config.ts` changes; the time range shows only on pages that read one. Effect UI stays.                                                                                                                                                    |
| Alert rules are evaluated by the control plane from the rollups                                                                               | CloudWatch alarms would need a custom metric per series ($0.30 a month) and $0.10 per alarm, per app and stage. The rollups already hold every series the explorer charts, so one cron a minute serves every rule for cents, and a rule can watch anything a chart shows.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| A rule's state is written when it changes, else every 10 minutes                                                                              | A write per rule per minute is ~$0.05 a rule a month, even for idle apps; reads cost less, and the history keeps every change.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Members' Logs Insights queries run only on their stage's log groups                                                                           | The control plane can read every log group, so the API picks the groups and refuses queries that name their own (`SOURCE`, `logGroups(`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Explorer expressions run in the browser                                                                                                       | Each query's series is fetched and cached once, and arithmetic over aligned buckets is cheap. Alert rules watch a single query, so the server never needs them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Page views come from the router's access log, through the telemetry processor                                                                 | Apps' telemetry sees only server requests, so static sites read as idle. CloudFront's standard logging to CloudWatch Logs carries the real status and content type, costs nothing under its 750 bytes per request, and reuses the processor and rollups; the router function logging each request would bill every line and can't see the response. The log arrives up to an hour late, which daily counts and charts tolerate and alert rules don't.                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| The public directory lists every prod by default                                                                                              | Eric's call (2026-11-26): his site should show every app he runs here without a step per app. What it shows is what a visitor of the app could see; `listed: false` keeps one out.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| A repo's visibility comes from the CI deploy's OIDC token                                                                                     | The token already states it, for free, on every prod deploy. Asking GitHub on each read would add a dependency and a rate limit to a public endpoint.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Long-running services are removed (0.5.0)                                                                                                     | Eric's call (2026-11-28). A service's container was billed all month whether it was used or not (its vCPU, memory and public IPv4 address), the only part of an app billed while idle: about $6 of the platform's ~$13 a month. A stream source is listened to by a cron for a while each run instead, with its own `memoryMb` and `timeoutSeconds`, merging what arrives into what it stored.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Hosts beyond `<app>.<domain>` are platform config: route-store aliases and redirects                                                          | Eric's site moved onto the platform at www, with the apex sent there (2026-11-28). Hosts in `plat.config.ts` would let any member claim any name; platform.config.ts is reviewed like `members`. An alias reads the app's own route, so deploys, rollbacks and previews need nothing new, and `www` stays a reserved app name.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| A static build's missing files fail over to a function that serves its 404 page                                                               | CloudFront's custom error responses are per distribution, so they'd replace servers' own 4xx too, and a viewer-response function can't set a body. An origin group the router makes per request touches only static GETs, and runs a function only on misses. Tried on a throwaway distribution first (2026-11-28).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| The router function is named after its code                                                                                                   | Code updated in place reaches the edges before a distribution change, so code that needs a new origin (the not-found one) would run for minutes without it. A new function arrives in the same distribution update.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Browser analytics on the platform's own pipeline, not CloudWatch RUM or PostHog                                                               | Eric's call (2026-11-28), after a comparison: RUM bills each resource timing and vital as an event (12–25 a page, $1 per 100k: ≈ $120–250 per million page views against ≈ $8–13 here), allows 50 app monitors per region and 50 events a second per account by default, and its script and endpoint are on EasyPrivacy. PostHog is richer and its free tier would cover today's traffic, but visitor data leaves the account, its free plan has one project, ad blockers drop `/i/v0/e/` even behind a proxy, and neither joins the platform's traces, error groups and users, which is what an agent debugging a page needs. Self-hosted PostHog is ~50 always-on services.                                                                                                                                                                                                            |
| Beacons go to one shared ingest function, not each app's server or the access log                                                             | Half the apps are static sites with no server, and waking a server per beacon bills it. The router's access log is free but arrives up to a day late and carries no bodies; CloudFront Functions can't read bodies (their network call, launched 2026-11-18, would carry data in an 8 KB URL). A request-mode function behind the router's origin secret is the pattern request-mode servers already use.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Cookieless visitors and server-side sessions                                                                                                  | Eric's call (2026-11-28). No device storage means no consent banner; a daily-salted hash (salts deleted) counts visitors per day, as Plausible and PostHog's cookieless mode do. Sessions live in rows the ingest updates, which also stitch multi-page sites. Signed-in users come from the platform's own session cookie, so funnels and retention by user stay exact.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| No click autocapture: declared events plus rage and dead clicks                                                                               | Eric's call (2026-11-28). Autocapture is most of an analytics product's events and its personal data; agents write the apps, so typed `track()` calls cost nothing, and frustration signals come free.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| The agent is injected at deploy, versioned with the deployment                                                                                | Static sites (Astro, Vite) need no build plugin, and an app's code doesn't change. A deployment's pages and agent roll back together; a fixed agent reaches an app on its next deploy, as login styles do.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Raw browser lines kept 90 days in prod                                                                                                        | Eric's call (2026-11-28): quarter-long funnels and 12-week retention, for a cent or two per million page views of storage.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Feature flags: declared in code, rules per stage at runtime, evaluated where read                                                             | Eric asked for flags and experiments with analytics (2026-11-28). Typed names like queues; rules change without a deploy; deterministic buckets let the server, worker and ingest agree without a call between them. Anonymous visitors are bucketed per session because nothing is stored on their device.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Previews deploy without waiting for the checks                                                                                                | Eric's call (2026-11-29): a preview is up 16–70 s sooner per push. A failing PR still gets one; its browser check, and prod's deploy, wait for the checks.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| The telemetry table runs on provisioned capacity in the free tier                                                                             | Eric's call (2026-11-29): rollup writes, ~113k units a day and ~87% of the account's DynamoDB writes, cost nothing at 25 units (the busiest minute averaged 14 a second; the burst bucket and writers' retries take spikes). Revisit near a million page views a month.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Routes still switch in the KeyValueStore; CI tests on a pin instead of waiting                                                                | Eric's call (2026-11-29), revising the same day's "edge wait included": the public switch still takes ~20–60 s to reach edges, but a signed pin lets CI's smoke and browser checks run on the new build as soon as the engine is done, so pipelines stop waiting for propagation whenever the routing is unchanged.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Unhashed static files stay a year at the edge                                                                                                 | Static keys name the deployment and a deploy never rewrites a prefix, so an edge copy can't go stale; page loads stop going to S3 (100–250 ms). Browsers still revalidate, so they see a new deployment once the route has.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Telemetry goes through Firehose, ~60 s buffers                                                                                                | Eric's call (2026-11-29): the processor merged only within a log batch, so at light traffic every event wrote many rows (~130k write units a day for a few thousand events), and the free 25-unit table would have capped growth (on-demand ~$12–30 per million events). One run per buffer writes each row once; ~$0.35 a month, and rollups, alerts (now 3 minutes back) and trace lists lag up to ~1 minute more.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| An adopted name's checks follow DNS                                                                                                           | An app moving onto the platform (Orbit, 2026-11) needs prod deployed and tried here before its name moves, and the move to need no platform step. Until the old distribution drops the alias, the platform can't reach its own edge under that name (CloudFront routes by the most specific alias), so deploys, rollbacks and the pinger skip their edge checks while DNS answers the name elsewhere, and start again by themselves; a flag would need someone to clear it. Only admins may adopt, since the name serves something else until then.                                                                                                                                                                                                                                                                                                                                      |
| Passkeys and an optional authenticator app on the shared pool                                                                                 | Orbit, a finance app moving onto the platform (2026-11), needs passkeys and two-step sign-in, and every app gets them with no setup. Optional, so no app's users must enrol; a user-verified passkey is both steps on its own. Authenticator apps only: SMS is paid and phishable, and an emailed code is no second factor next to the emailed password reset.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `user.mfa` from a claim a token trigger adds                                                                                                  | An app can require two-step sign-in without a call per request. Cognito's `amr` can't be set by a trigger, and wouldn't say whether an authenticator app is on after a passkey sign-in. The trigger fails to an absent claim, never a failed sign-in, for every app's users.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Account routes only for apps with `auth.account`, which an admin must own                                                                     | The pool is shared: a token with `aws.cognito.signin.user.admin` can turn off a user's two-step sign-in, remove their passkeys or delete them on every app, and such an app's sessions (30 days), native apps and previews hold one. So only clients of apps that opt in may issue it through managed login, the control plane deploys the opt-in only for apps a platform admin owns, no client may write `email` (which would move the account), and the platform's routes keep it on the server (the refresh cookie gets one per request).                                                                                                                                                                                                                                                                                                                                            |
| The router copies `Authorization` into a header of its own                                                                                    | OAC (`always-amz-auth`) overwrites `Authorization`, so bearer tokens (native apps, an MCP connector's) never reached a Web Function. A copy, not a move: request-mode servers on an older SDK keep reading `Authorization`, and the cache key keeps naming it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Response headers: a policy for the defaults, a viewer-response function for apps'                                                             | A response headers policy is one per behavior, so it can't be per host; Lambda@Edge would add an origin-response function per uncached request and per-region logs. The policy covers every status and the router's own answers; the function reads the host's set from the route store after the cache, so cached files serve every host's. CloudFront runs no viewer-response function on an origin's 4xx and 5xx, so the not-found origin and the SDK apply the set there. The platform merges its sources into an app's CSP rather than making apps list them: apps can't name the storage bucket or the login host, and a missing source fails quietly in a browser.                                                                                                                                                                                                                |
| The engine, CLI and foundation are Effect programs; the CLI keeps commander                                                                   | Eric's call (2026-12-02). Effect was already a runtime dependency through core, and the control plane, SDK and console use it. One `Aws` service sends every call with the fiber's AbortSignal and classifies failures once (`AwsError`, by reason), so interrupting a deploy stops it; schedules replace hand-rolled polls and retries; scopes release what `plat dev` and `plat test` start however they end; the CLI calls the API through a client generated from `PlatformApi`. Kept: commander (78 commands, help texts agents rely on); `analytics/` and the edge Lambdas stay promise-based for their cold starts.                                                                                                                                                                                                                                                               |
| App data end-to-end encrypted in the browser, with keys from a platform vault                                                                 | Eric asked (2026-12-09) for app data that no one but its user can read: not admins, not AWS. Sealing in the browser, with the server holding sealed values, is the only place that excludes the server. One vault for every app means one setup and one set of passkeys per user, and the platform, not each app, owns the code that holds root keys.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| The vault hands an app its key by a redirect, not an iframe                                                                                   | WebKit keeps a cross-origin iframe's storage apart from the vault's own pages and refuses WebAuthn in it, so an iframe vault would ask Safari users to unlock on every app, every visit. A redirect costs one trip per device per app, and leaves each app with a non-extractable key of its own.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Passkey PRF and a required recovery key; no passphrase                                                                                        | Eric's call (2026-12-09). Whoever reads the vault's table could guess a passphrase offline. PRF output and a 160-bit recovery key can't be guessed. The recovery key covers losing every passkey.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Private per-user data only; reset, no rotation                                                                                                | Eric's call (2026-12-09): sharing (per-recipient wrapping) and rotation (re-sealing everything) can come later on the same formats. The kid in each value tells a reset's new key from the old one's.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| An e2ee app's replays mask all text                                                                                                           | Eric's call (2026-12-09): a replay records what the page shows, which is what was opened. Marking each sealed field would miss text derived from them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
