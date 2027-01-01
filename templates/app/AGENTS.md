# template-app: agent guide

This app runs on **the platform** (github.com/eric-minassian/platform), a PaaS for small apps. You write
the app; the platform provisions, deploys, routes, signs users in and monitors it. Live at
`https://template-app.ericminassian.com`.

The app is written with [Effect](https://effect.website) v4. Effect's own agent docs ship inside the
package: start with `node_modules/effect/AGENTS.md` and its `ai-docs/` examples, and treat them as the
reference over anything you remember about Effect 2 or 3.

## Golden rules

1. **No infrastructure code and no AWS SDK in this repo.** Declare what you need in `plat.config.ts`; use
   it through `@ericminassian/platform`. No CDK, CloudFormation, Terraform or `@aws-sdk/*` imports.
2. **`plat.config.ts` is the source of truth for names and payload types.** `pnpm typecheck` fails unless
   `src/worker.ts` handles exactly its queues, events and crons, and every queue, event, store, secret and
   realtime channel name used in code is declared with the declared payload type. Declare messages there with
   their schemas from `src/domain.ts` (`queue(EmailJob)`, `event(TodoCreated)`, `channel(BoardEvent)`)
   rather than annotating handlers, and keep the `Register` block at the end of the file.
3. **All data has a schema.** Request bodies, responses, documents and messages are `Schema`s in
   `src/domain.ts`. The SDK encodes queue messages, event details and realtime events with the schemas
   `plat.config.ts` declares for them and decodes them before a handler sees them; decode anything else from
   outside (a webhook, another API) with a schema too. Never cast.
4. **Never commit secrets.** Use `plat secrets set NAME` for deployed stages and `.env.local` (git-ignored)
   for `plat dev`. Declare each name under `secrets`.
5. **Run `pnpm format && pnpm typecheck && pnpm lint && pnpm test` before you push.** CI runs the same
   checks (`pnpm format:check` for formatting), plus `plat test` when `*.integration.test.ts` files exist, and
   after deploying it runs `pnpm test:e2e` against the stage. `typecheck` includes Effect's diagnostics (an
   Effect that is never run, a missing `yield*`) and `lint` is type-aware oxlint (a floating promise, an unsafe
   cast), so fix what they report rather than disabling rules.

## Layout

| Path                         | What                                                                                                     |
| ---------------------------- | -------------------------------------------------------------------------------------------------------- |
| `plat.config.ts`             | Everything the app needs (web, auth, db, jobs, storage, secrets, env, realtime, email, analytics, flags) |
| `src/domain.ts`              | Schemas and tagged errors, shared by server, worker and web                                              |
| `src/api.ts`                 | The HTTP API as an `HttpApi` definition. The web app imports it: no server-only code                     |
| `src/todos.ts`               | The `Todos` service: the app's rules, over the platform's services                                       |
| `src/http.ts`                | Handlers for `src/api.ts` (`HttpLive`)                                                                   |
| `src/server.ts`              | `export default toFetchHandler(HttpLive.pipe(Layer.provide(Platform.layer)), { app })`                   |
| `src/worker.ts`              | Background handlers: `defineWorker({ app, layer, queues, events, crons })`                               |
| `web/`                       | React SPA (Vite) on a client generated from `src/api.ts`; built into `web/dist`                          |
| `web/src/ErrorBoundary.tsx`  | Reports render errors with `captureError` and shows a fallback                                           |
| `test/*.test.ts`             | Unit tests on the in-memory platform (`pnpm test`)                                                       |
| `test/*.integration.test.ts` | The real services against the AWS Emulator (`plat test`)                                                 |
| `e2e/*.spec.ts`              | Browser tests (Playwright) against a running stage (`pnpm test:e2e`)                                     |

Requests for `/api/*` and `/__platform/*` go to the server; files go to `web/dist`. Any other path
serves `index.html`, which is how client-side routing works. Change the server prefixes with
`web.serverRoutes` (default `['/api/']`). The API's OpenAPI document is at `/api/openapi.json`.

## How the code fits together

- **API first.** Endpoints, payloads, responses and errors are declared once in `src/api.ts`. The server
  implements them with `HttpApiBuilder.group` (`src/http.ts`); the browser calls them through a client
  generated from the same definition (`web/src/client.ts`), so a change that breaks either side fails
  `pnpm typecheck`.
- **Services and layers.** App logic lives in services (`Context.Service`) built by layers from the
  platform's services. `Platform.layer` provides the real ones at the entry points (`src/server.ts`,
  `src/worker.ts`); tests provide `Platform.layerMemory()` instead. Handlers stay thin.
- **Errors.** Expected failures are `Schema.TaggedError`s. Give one an `httpApiStatus` and list it in the
  endpoint's `error` to answer with that status. Anything else (a bug, a failed AWS call, a document that no
  longer decodes) is a defect: the request answers 500 and the platform records it as an error group with
  its stack and trace id. A job that fails retries.
- **Functions.** Write service methods with `Effect.fn('Service.method')` and inline code with `Effect.gen`.
  Use `DateTime` and `Clock` rather than `Date`, so tests control time.

## SDK reference (`@ericminassian/platform`)

```ts
import {
  Analytics,
  AppInfo,
  Auth,
  clientInfo,
  CurrentUser,
  Db,
  Email,
  Events,
  Flags,
  Jobs,
  Metrics,
  Platform,
  Queues,
  RateLimits,
  Realtime,
  Secrets,
  Storage,
} from '@ericminassian/platform';
import {
  AccountClient,
  addPasskeyUrl,
  Authentication,
  RateLimited,
  Sealed,
  User,
  loginUrl,
  logoutUrl,
  reauthUrl,
} from '@ericminassian/platform/api'; // browser-safe
import { captureError, flag, RealtimeClient, track, Vault } from '@ericminassian/platform/client'; // browser only
```

| Export                           | Example                                                                                                   |
| -------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `AppInfo`                        | `const app = yield* AppInfo`: `app.name`, `app.stage` (`prod`, `pr-12`, `local`, `test`), `app.url`       |
| `Db.collection`                  | `db.collection('todos', { schema: Todo, partition: 'userId', sort: 'id' })` with `const db = yield* Db`   |
| `.get/.put/.delete`              | `yield* todos.get({ userId, id })` → `Option<Todo>`; `put` creates or replaces                            |
| `.insert/.update`                | `todos.insert(t)` fails `DocumentExists`; `todos.update(key, { done: true })` fails `DocumentNotFound`    |
| `.query`                         | `yield* todos.query({ userId }, { beginsWith: '2026', limit: 20, reverse: true })` → `{ items, cursor }`  |
| `.queryAll`                      | `yield* todos.queryAll({ userId })` → every matching document, across all pages                           |
| `.putMany/.deleteMany`           | `yield* tiles.putMany(copies)`, `yield* tiles.deleteMany(keys)`: batches of 25, not atomic                |
| `db.transact`                    | `yield* db.transact([tiles.tx.put(t), feed.tx.insert(e)])`: all or none; fails `TransactionCanceled`      |
| `Queues`                         | `yield* queues.send('emails', { to, subject, body }, { delay: '10 minutes' })`, `sendBatch`               |
| `Events`                         | `yield* events.publish('todo.created', { userId, id, title })`                                            |
| `Storage`                        | `const uploads = storage.store('uploads')`: `put`, `get`, `getText` (`Option`), `list(prefix)`, `delete`  |
|                                  | `yield* uploads.uploadUrl(key, { contentType, contentLength })`: browser-direct upload URL (HTTP PUT)     |
|                                  | for exactly that `Content-Type` and size (S3 refuses others); `downloadUrl`                               |
|                                  | `put(key, body, { cacheControl })`; a public store's `yield* store.publicUrl(key)` → its edge URL         |
| `Secrets`                        | `yield* secrets.get('STRIPE_KEY')` → `Redacted` (a defect naming the fix if unset), `getOptional`         |
| `Realtime`                       | `yield* realtime.publish('boards/b1', event)`, `publishMany`: to browsers subscribed right now            |
| `Email`                          | `yield* email.send({ to, subject, text, html, replyTo })` → `{ id }`; fails `EmailNotSent`                |
| `RealtimeClient` (browser)       | `RealtimeClient.subscribe('boards/b1', BoardEvent)` → `Stream` of decoded events; `.status` → its states  |
| `storageUrl` (browser)           | `fetch(storageUrl('exports', 'fires/latest.json'))`: a public store's file, from the edge                 |
| `track` (browser)                | `track('todo.completed', { open: 3 })`: an event declared under `analytics.events`, with its props        |
| `flag` (browser)                 | `await flag('open-count')` → `true`/`false` or a variant; `undefined` where there's no agent (tests)      |
| `captureError` (browser)         | `captureError(error)` from an error boundary: grouped with the app's other errors                         |
| `Sealed`                         | `title: Sealed(Title)` in a schema: a field only the user's browser can read (`e2ee`, below)              |
| `Vault` (browser)                | `Vault.seal(Title, text, { bind: id })`, `Vault.open(note.title, { bind: id })`, `sealFile`, `openFile`   |
| `Analytics`                      | `yield* analytics.track('todo.completed', { open })` on the server or worker, with the request's user     |
| `Flags`                          | `yield* flags.get('open-count')` for the request's user or session; a worker passes `{ key: user.id }`    |
| `Authentication`, `CurrentUser`  | `.middleware(Authentication)` on a group, then `yield* CurrentUser` in its handlers; signed out → 401     |
| `Auth`                           | `yield* auth.currentUser` → `Option<User>` for endpoints that work signed in or out                       |
| `user.mfa`                       | `true` when the user has an authenticator app on (two-step sign-in)                                       |
| `loginUrl/logoutUrl`             | `loginUrl('/dashboard')` → `/__platform/auth/login?redirect=...`                                          |
| `reauthUrl/addPasskeyUrl`        | `reauthUrl('/settings')`: sign in again; `addPasskeyUrl('/settings')`: managed login adds a passkey       |
| `AccountClient` (browser)        | `const account = yield* AccountClient` (`AccountClient.layer`): `account.status()`, `deletePasskey(...)`  |
| `clientInfo`                     | `const client = yield* clientInfo`: `client.network` to rate-limit by, `client.ip`, `client.country`      |
| `RateLimits`                     | `yield* limits.enforce('signups', { max: 5, per: '1 hour' })`: per client network; fails `RateLimited`    |
| `RateLimits.middleware`          | `RateLimits.middleware(WriteLimit, { max: 120, per: '1 minute' })`: 429 for every request behind it       |
| `Jobs`                           | `yield* jobs.invoke('reindex', { id })`: runs the worker's `invoke.reindex` handler asynchronously        |
| `Metrics`                        | `yield* metrics.count('signups')`, `metrics.value('cart.total', 42.5, 'usd')`: free, shown in the console |
| `Effect.log*`                    | `Effect.logInfo('charged').pipe(Effect.annotateLogs({ orderId }))`: structured, traced, searchable        |
| `defineWorker`                   | `defineWorker({ app, layer: Platform.layer, queues: { emails: (msg) => ... }, events, crons, invoke })`   |
| `PermanentFailure`               | `Effect.fail(new PermanentFailure({ message }))` in a handler: dead-letter the job now, without retries   |
| `Effect.withSpan`                | `save(batch).pipe(Effect.withSpan('save'))`: a unit of work in a request or job, as a span of its trace   |
| `toFetchHandler`                 | `export default toFetchHandler(layer, { app })` in `src/server.ts`                                        |
| `Platform.layer` / `layerMemory` | Every service for real, or in memory for tests; `Platform.Memory` shows what was sent and published       |

User ids (`user.id`) are stable and shared across all platform apps. Every request, job, database call,
queue send and `fetch` is traced automatically. Don't add your own tracing or metrics plumbing.

## Recipes

- **Endpoint.**
  1. Add it to a group in `src/api.ts`: `HttpApiEndpoint.get('stats', '/stats', { success: Stats })`, with
     `params`, `query` or `payload` schemas as needed and `error` for its tagged errors.
  2. Implement it in that group's handlers in `src/http.ts` (a missing handler is a type error).
  3. Call it from the web app: `ApiClient.query('todos', 'stats', {})` or `ApiClient.mutation(...)`.
- **New collection or index.** Declare it in code; no infra change is needed. `db: true` must be in
  `plat.config.ts`. For a secondary index:
  `db.collection('users', { schema: User, partition: 'id', indexes: { byEmail: { slot: 1, partition: 'email' } } })`,
  then `users.query({ email }, { index: 'byEmail' })`.
  - Slots 1-3 are fixed GSIs. Never reuse a slot for a different key in the same collection.
  - For expiry, set `ttl: 'expiresAt'` (epoch seconds).
  - Documents are encoded with the schema on write and decoded on read. When you change a schema, keep it
    able to decode what's already stored (optional fields, defaults), or migrate the data first.
- **Reading your own writes.** Reads are eventually consistent: a `get` or `query` right after a write
  can miss it for a moment. Pass `{ consistent: true }` to `get`, `query` or `queryAll` to see every write
  that finished first, at twice the read cost. Indexes are always eventually consistent, so an index
  query can't take it (a type error).
- **Writes that belong together.** When data is stored more than once (a copy per tile, a count beside a
  list) or a change has a feed event, write it with `db.transact([...])`: up to 100 documents, all or none.
  - Build the writes with each collection's `tx`: `put`, `insert`, `update`, `delete`, and `check(key)`
    (`{ exists: false }` for absent), which writes nothing but must hold.
  - A failed condition (`insert` over an existing key, `update` or `check` of a missing document) cancels
    all of it with `TransactionCanceled`; its `failed` lists the positions of the writes that failed. A
    transaction of only `put` and `delete` can't fail that way, and its type says so.
  - A transaction writes each document once. Its `update` doesn't read the document, so a patch that
    changes a field of a secondary index must give every field of that index.
  - Many writes that needn't be atomic (imports, cleanup): `putMany`/`deleteMany`.
- **Pagination.** Return `page.cursor` to the client and pass it back as `{ cursor }`, with the same
  partition, index and sort condition.
  - `cursor` set means there may be more pages, even when `items` is shorter than `limit`: a page also
    ends at 1 MB. Stop when `cursor` is absent, never on the item count. The next page can be empty.
  - Cursors are opaque and safe to send to browsers. A query given one that was edited or issued for
    another query fails with `InvalidCursor`; list it in the endpoint's `error` to answer with a 400.
  - On the server, `queryAll` follows the pages for you.
- **Queue.**
  1. Add `thumbnails: queue(ThumbnailJob)` under `queues` in `plat.config.ts`, with the `ThumbnailJob`
     schema and type in `src/domain.ts`.
  2. Add a `queues.thumbnails` handler in `src/worker.ts`: `message.body` is already decoded with the schema.
  3. Send with `queues.send('thumbnails', job)`: `job` is the schema's type, and the send encodes it (a body
     the schema refuses is a defect at the send). The message on the wire is the encoded JSON.

  Each message is one run of its handler, at least once and in no set order, so handlers must be safe to
  run twice. A failed run is tried again 1, 2, 4 … minutes later, up to `maxAttempts` (default 5; events
  and crons take it too, default 3), then the message goes to the stage's dead letters: `plat jobs dead`,
  `plat jobs redrive`, or the console's Jobs tab. A message is at most 240 KB of JSON; put anything bigger
  in a store and send its key. `delay` is kept to the minute (up to a year). `concurrency: n` caps the
  handler's runs at once; leave it out unless something downstream needs the cap.

  A message that doesn't decode (sent before a schema change) goes to the dead letters at once, without
  retries: keep a changed schema able to decode what's still queued. So does a run that fails with
  `PermanentFailure`, for work no retry can fix (an address the mail service refused). A run still going
  when its function's timeout nears is interrupted, its finalizers run, and it's tried again like a failure.

- **Event subscription.** Add `'order.paid': event(OrderPaid)` under `events`, then an
  `events['order.paid']` handler, which gets `event.detail` decoded. Publish with
  `events.publish('order.paid', detail)`.
- **Cron.** Add `digest: '0 8 * * 1-5'` under `crons` (5-field cron, UTC; or
  `{ schedule: '...', timezone: 'America/Los_Angeles' }`, or `'rate(15 minutes)'`), then a `crons.digest`
  handler.
- **One-off job.** For work run by hand on a deployed stage (an import, a backfill): add an `invoke.import`
  handler to `defineWorker` (an app without queues, events or crons declares `worker: {}`), deploy, then
  `plat jobs invoke import --stage prod --payload '{"key":"export.json"}'` (or `--payload-file`, or JSON
  on stdin).
  - The handler gets the payload exactly as from `jobs.invoke('import', payload)`: at most 240 KB of
    JSON, so pass a store key for anything bigger.
  - It runs asynchronously. The command prints the run's trace: `plat logs --trace <trace>
    --follow` and `plat traces <trace>` follow it.
  - A run that throws is tried twice more (Lambda's retries), then dead-lettered, so make the handler safe
    to run again. A name the worker has no handler for fails the same way and shows in `plat errors`.
  - Members of the app's org and platform admins run it; CI tokens can't.
- **File store.** Add `avatars: {}` under `storage` (or `'avatars'` to a list), then use
  `storage.store('avatars')`. For browser uploads, return `uploadUrl(...)` from an endpoint and `PUT` the
  file to it.
- **Upload size limits.** Bound every browser upload: the browser sends the file's size and type when it
  asks for a URL, the endpoint's payload schema caps the size
  (`size: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000_000 }))` for 10 MB) and allows
  the types it takes (`Schema.Literals(['application/pdf', 'image/jpeg'])`), and the handler passes both on:
  `uploads.uploadUrl(key, { contentType, contentLength: size })`.
  - The URL is signed for exactly that many bytes and that `Content-Type`, so S3 answers any other file
    with a 403, whatever the browser claimed.
  - `PUT` the `File` itself with `fetch`, setting the `Content-Type` header to exactly the type the URL was
    signed for (`headers: { 'content-type': type }`): leaving it to the browser sends the file's own type,
    or none, and a string body is `text/plain;charset=UTF-8`. The browser sends the real length.
  - Treat a 403 as a file that changed size or type. Without `contentType` the browser's type is stored as
    it sends it: always give one for a public store, whose files are served on the app's origin.
- **Public files.** For large, read-mostly files browsers fetch (feed snapshots, exports, images), declare
  `exports: { public: true }` under `storage`. The edge serves them at
  `/__platform/storage/exports/<key>` on the app's host, to anyone with the URL, with no server in the
  path:
  - Write from the worker or server with `put(key, body, { cacheControl })`. Give a key that never
    changes (`fires/2026-11-15T10-05.json`) `public, max-age=31536000, immutable`; a key you overwrite
    (`fires/latest.json`) a short `max-age`, or none to have browsers revalidate each time.
  - In the browser, `fetch(storageUrl('exports', key))` from `@ericminassian/platform/client`; on the
    server, `yield* storage.store('exports').publicUrl(key)` gives the absolute URL.
  - Query strings are ignored, so put versions in the key. Script never runs from these files.
  - Reads skip the server, so rate limits don't apply to them. If browsers upload into a public store,
    rate-limit the endpoint that returns `uploadUrl` (per user, `key: user.id`): anything uploaded is
    served to anyone.
  - `expireAfterDays: 7` (any store) deletes files not written for 7 days, checked daily.
  - A store with files can't switch between public and private; declare a new store instead.
- **Secret.**
  1. Add `'STRIPE_KEY'` to `secrets` in `plat.config.ts`.
  2. Set it: `plat secrets set STRIPE_KEY --stage prod`, or `--shared` for all stages.
  3. Locally, put `STRIPE_KEY=...` in `.env.local`.
  4. Read it in a layer or handler: `Redacted.value(yield* secrets.get('STRIPE_KEY'))`.
- **Protected endpoints.** Add `.middleware(Authentication)` to the group and read `yield* CurrentUser`.
  To require sign-in for everything, including pages, set `auth: { required: true }`. The edge then
  sends a signed-out page load to sign-in before any of the app's code runs, and answers the server's
  other requests with the platform's 401. Scripts, images and the web manifest stay public: anyone may
  make an account, and browsers fetch a manifest without cookies. So keep anything private behind the
  server, not in the web build.
- **Two-step sign-in (`user.mfa`).** Every account signs in with a password or a passkey, and can turn on
  an authenticator app as a second step. `user.mfa` is `true` once it's on: signing in then takes a
  passkey, or a password and a code. To require it, check it where it matters and fail with a tagged
  error of your own that the web app answers by sending the user to its security settings (below):
  `if (!user.mfa) return yield* new TwoStepRequired({ message: '…' })`. `mfa` comes with the session's
  tokens; turning the app on or off through the account routes changes it at once.
- **Account security settings.** Set `auth: { account: true }` (needs `web.server`). The platform deploys
  it only for an app a platform admin owns: its sign-ins hold tokens that act on the user's account on
  every app. The platform serves the routes under `/__platform/auth/account`; a page calls them with
  the `AccountClient` service from `@ericminassian/platform/api` (provide `AccountClient.layer`, which
  needs an `HttpClient`: `FetchHttpClient.layer`), or a client generated from its `AccountApi`. With
  `const account = yield* AccountClient`:
  1. `yield* account.status()` → `{ email, mfa, passkeys: [{ id, name, createdAt, attachment }], recentSignIn }`.
  2. Passkeys: navigate to `addPasskeyUrl('/settings')` (managed login's page, which comes back signed in);
     `account.deletePasskey({ params: { id } })` removes one.
  3. Authenticator app: `const { secret, uri } = yield* account.beginAuthenticator()`, then show `uri` as a
     QR code and `secret` to type in. `account.confirmAuthenticator({ payload: { code } })` with its 6-digit
     code turns it on (a wrong code fails `InvalidCode`); `account.disableAuthenticator()` turns it off.
  4. Changes need a sign-in within the last 15 minutes and fail `ReauthRequired` otherwise, as they do for
     a session from before `auth.account`. Send the browser to its `loginUrl` (`reauthUrl('/settings')`),
     which comes back once the user has signed in again; `status.recentSignIn` says so ahead of time.
  5. Other refusals are typed too: `Unauthorized` (signed out), `CrossOriginRequest` (a change from another
     site), `AccountRoutesOff` (no `auth.account` on this stage), `RateLimited`.

  Locally the authenticator app works against the emulator; adding a passkey needs a deployed stage.

- **End-to-end encryption (`e2ee`).** For what only its user should read (notes, a journal, health data):
  set `e2ee: true` (needs `auth` and `web.server`). The browser seals it with a key only the user holds, so
  the server, the database, the platform's operators and AWS hold only the sealed form.
  1. Declare the private fields `Sealed` in `src/domain.ts`: `title: Sealed(Title)`. The server stores,
     returns and compares them but can't read them, so it can't validate, search, sort or index by them (a
     `Sealed` field in a collection's key or index throws). Keep what the server works with plain: ids,
     the owner, timestamps, flags.
  2. In the browser, `yield* Vault.status` says where the user stands: `unlocked`; `locked` (show a button
     that runs `Vault.unlock()`, which goes to the platform's vault and back: the first time, the user
     sets up a passkey and saves a recovery key there); `signed-out`. The key stays on the device until
     the user signs out.
  3. Seal before sending and open after reading: `yield* Vault.seal(Title, text, { bind: id })`, then
     `yield* Vault.open(note.title, { bind: note.id })`. `bind` ties a value to its document, so the server
     can't move it to another; make the id in the browser (`crypto.randomUUID()`) so it can be bound. A
     value that won't open fails `SealedUnreadable` (`reason: 'other-key'` once the user has reset their
     encryption): show a placeholder for it rather than failing the page.
  4. Files: `const sealed = yield* Vault.sealFile(file)`, then upload `sealed` to a private store's
     `uploadUrl` with `contentType: 'application/octet-stream'` and `contentLength: sealed.size`; after
     downloading, `yield* Vault.openFile(blob, { type })`.
  - Tests: `yield* PlatformTest.seal(Title, 'Buy milk', { user: alice.id, bind: id })` makes a field's value
    as the browser would; `PlatformTest.open` reads one back. `plat dev` runs a stand-in vault without
    passkeys.
  - It doesn't hide which documents exist, their sizes and timestamps, or anything plain. Session replays
    of an `e2ee` app mask all text.

- **Native sign-in (iPhone, Android).** Declare where sign-in returns to the app:
  `auth: { native: { callbacks: ['com.example.todo:/callback'] } }`, a private-use scheme in reverse-domain
  form, or a path (`'/native/callback'`) for universal or app links on the app's own host; up to 5.
  1. The app reads `GET /__platform/auth/config` → `{ issuer, authorizationEndpoint, tokenEndpoint,
     endSessionEndpoint, revocationEndpoint, clientId, scopes, redirectUris }`.
  2. It runs the authorization code flow with PKCE in the system browser (`ASWebAuthenticationSession`,
     Custom Tabs; RFC 8252) with those `scopes`, and refreshes at `tokenEndpoint`.
  3. It sends the ID or access token as `Authorization: Bearer <token>`: `Authentication` and `Auth` take
     either. With `auth.account`, a bearer access token can call the account routes too.

  Native sign-in needs a deployed stage: `plat dev` has no managed login.

- **Bearer tokens.** `Authorization` reaches the server as the client sent it, whichever way the platform
  runs the server, so an app can take its own tokens too (API keys, an OAuth server's access tokens): read
  `request.headers.authorization` in a handler or middleware and check it there.
- **Rate limits.** Limit public and no-auth endpoints: signups per network, writes per client per
  minute, sends per user per day. Counts live in the stage's table, so `db: true` must be set.
  - Whole endpoints, per client: declare a middleware in `src/api.ts`,
    `class WriteLimit extends HttpApiMiddleware.Service<WriteLimit>()('WriteLimit', { error: RateLimited }) {}`,
    and add `.middleware(WriteLimit)` to the group or endpoint. Provide its limit in `src/http.ts`, next to
    the handlers: `Layer.provide(RateLimits.middleware(WriteLimit, { max: 120, per: '1 minute' }))`. A
    client over the limit gets a 429 with `Retry-After` before the handler runs. Endpoints behind one
    middleware share its count.
  - In a handler or a worker job: take `const limits = yield* RateLimits` in the group's setup, then
    `yield* limits.enforce('signups', { max: 5, per: '1 hour' })`, which fails with `RateLimited`; list
    `RateLimited` in the endpoint's `error`. `limits.check(...)` returns `{ ok, remaining, retryAfter }`
    instead of failing.
  - The key defaults to the client's network. Pass `key: user.id` to count per user; the worker has no
    request, so it always passes one. `cost: stroke.points.length` counts one use as several; bound it in
    the payload's schema, since a cost above `max` is a defect.
  - A limit allows `max` uses in any span of `per` (1 second to 30 days): the previous window counts in
    proportion to how much of it is still inside `per`. A use that doesn't fit isn't counted, so a client
    that waits `retryAfter` gets back in. Use one `max` per name.
  - The web client gets `RateLimited` with `retryAfter` (whole seconds) as a typed error.
  - The console's Overview and `plat metrics` show allowed and denied checks per limit.
  - Under every app, the edge answers a client sending one host more than 1,000 requests a minute with the
    same `RateLimited` 429 (`Retry-After: 60`), static files included. Your limits sit well below it.
  - Unit tests count in memory: `Platform.Memory`'s `rateLimits` lists every check with its key.
- **Client keys and dedupe.** Key abuse controls (one vote per client, signup throttles) by
  `client.network` from `yield* clientInfo`: the IPv4 address, or the IPv6 /64, since one IPv6 client
  rotates through the addresses in its /64. The edge sets the client address and replaces any copy a
  client sends, so trust it, and never read `X-Forwarded-For` or other headers yourself. `client.country`
  is absent under `plat dev`.
  - One per client: `votes.insert({ pollId, network: client.network })` fails `DocumentExists` the second
    time; add `ttl` to let it lapse.
  - Unit test requests need the address: `headers: clientHeaders('203.0.113.7')` from
    `@ericminassian/platform/testing`. Without it, `clientInfo` (and a rate limit keyed by it) is a defect
    (500).
- **Response headers.** Every response already carries `Strict-Transport-Security`,
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin` and
  `Content-Security-Policy: frame-ancestors 'self'` (no other site can frame the app). Add headers, or replace
  those, under `web.headers` in `plat.config.ts`:
  `headers: { 'Content-Security-Policy': "default-src 'self'; img-src 'self' data:", 'Permissions-Policy': 'camera=()' }`.
  - They go on every response: files, the SPA's `index.html`, the 404 page, and server responses that don't
    set the header themselves (the server's own wins). Public files keep theirs.
  - Write a CSP for the app's own needs only. The platform adds what its parts need (the analytics agent and
    its beacons, realtime, the session, public files, `uploadUrl`/`downloadUrl` URLs, sign-in) to the
    directives that govern them, as exact URLs (never `'self'`), and `frame-ancestors 'self'` when there's none.
  - To show stored files in a frame (a PDF preview from `downloadUrl`), name the storage origin in
    `frame-src`: `frame-src 'self' platform-storage:`. The platform replaces `platform-storage:` with it (the
    app can't name it), and doesn't add it unasked.
  - No nonce in it (a fixed header repeats it: set a CSP with a fresh nonce from the server instead, and the
    agent's tag gets it) and, with `analytics`, no `'strict-dynamic'`. Headers of one response or of the
    connection (`Set-Cookie`, `Content-Type`, `Cache-Control`, ...) are refused: set those in the server.
  - `plat dev` sends them too, but not the CSP on the frontend dev server's pages, whose hot-reload scripts
    a build doesn't have. A preview runs the browser tests under it.
- **Plain config.** Use `env: { FEATURE_X: 'on' }` and read it with `yield* Config.String('FEATURE_X')`.
  Not for secrets.
- **Custom metric.** `yield* metrics.count('name')` or `metrics.value('name', n)`. It appears in the
  console and in `plat metrics`.
- **Live updates (realtime).** For anything browsers should see without polling: shared boards, presence,
  notifications.
  1. Declare the channels and their event types under `realtime` in `plat.config.ts`:
     `realtime: { channels: { 'boards/*': channel(BoardEvent) } }` (`boards/<id>`; a plain `board` is one
     channel). Names are 1-4 segments of a-z, 0-9 and hyphens: no underscores, dots or capitals.
  2. After the change is saved, publish from an endpoint or a worker handler:
     ``yield* realtime.publish(`boards/${id}`, { type: 'stroke', id: stroke.id })``.
  3. In the browser, run ``RealtimeClient.subscribe(`boards/${id}`, BoardEvent)`` (a `Stream` of events
     decoded with the channel's schema, e.g. in an atom; one that doesn't decode is reported and skipped) and
     re-read the data whenever `RealtimeClient.status` becomes `connected`: events aren't stored, so a
     browser that was offline or reconnecting missed them.

  Who may subscribe:
  - `subscribe: 'public'` (the default): anyone, on every channel.
  - `subscribe: 'signed-in'` (needs `auth`): signed-in users of this app. Channels under `user/<user id>`
    (declare `'user/*': channel(Notice)`) reach only that user: ``realtime.publish(`user/${user.id}`, …)``.
    For anything finer (rooms, teams), publish a hint and let the browser fetch through an endpoint that
    checks access.

  Browsers never publish; send through an endpoint. Each event reaches every subscriber and is billed per
  5 KB delivered, so publish small hints (ids, small diffs) and batch fast streams such as cursors on the
  server (a few per second, `publishMany`). Events over 240 KB are refused.

- **Email.** Transactional mail (sign-in links, receipts, notifications), sent from
  `template-app@mail.platform.ericminassian.com` (previews: `template-app--pr-<n>@…`).
  1. Declare it in `plat.config.ts`: `email: { name: 'Todo' }` (the display name recipients see), or
     `email: true`.
  2. Send from a queue handler in `src/worker.ts`, like the template's `emails` queue:
     `yield* email.send({ to, subject, text, html })`. A failed send then retries the message and finally
     dead-letters it instead of failing a request. `to` takes up to 50 addresses; `html` is optional.
  3. Set `replyTo` when replies matter: the sending address takes no mail.

  Every recipient counts against `email.dailyLimit` per UTC day (default 200; previews and `plat dev` get
  at most 50). `email.send` fails with `EmailNotSent`, whose `reason` is:
  - `daily-limit`: today's recipients would pass the limit;
  - `paused`: sending is paused for the stage (too many bounces or complaints, or paused by hand).
    `plat email` shows why and `plat email resume` resumes it;
  - `rejected`: the message or an address is invalid, or SES refused it.

  Catch it with `Effect.catchTag('EmailNotSent', …)` where the app can do something else. An address that
  bounced or complained is suppressed: the send succeeds but nothing is delivered (`plat email suppressed`,
  `plat email unsuppress <address>`).

  Locally nothing is sent: `plat dev` shows every message at `http://template-app.localhost:3000/__platform/mail`
  and prints a line for it. Deployed stages skip recipients at reserved test domains (`example.com`,
  `example.net`, `example.org`, `*.test`, `*.example`, `*.invalid`, `localhost`) with a log line, so use
  those in tests and seed data.

- **Analytics.** `analytics` in `plat.config.ts` adds the platform's agent to every page at deploy:
  page views (client-side route changes too), visitors and sessions (no cookies or device storage),
  signed-in users, Core Web Vitals with the element behind each poor score, JavaScript errors
  (source-mapped through `build.sourcemap: 'hidden'`), failed API calls, time on page, scroll depth,
  rage and dead clicks. Every API call joins the page view's trace. Nothing else to instrument.
  1. Declare the app's own events and their props: `events: { 'todo.completed': tracked<{ open: number }>() }`.
     Props are flat strings, numbers and booleans, at most 20.
  2. Record one where it happens: `track('todo.completed', { open })` in the browser, or
     `yield* analytics.track(...)` on the server or in a worker. Undeclared names are a type error.
  3. Keep the error boundary around the app (`web/src/main.tsx`): what it catches reaches the console's
     Errors with the session it happened in.

  `replay: true` (or a share, `0.25`) in `analytics` records sessions for the console's player. Every
  input is masked; add `data-plat-mask` to an element to mask its text and `data-plat-block` to leave it
  out. Browsers sending Global Privacy Control aren't recorded.

- **Feature flags.** Declare them in `plat.config.ts`: `flags: { 'open-count': flag() }` (on or off), or
  `flag({ variants: ['control', 'compact'] })` (the first is the default). Who gets what is set per stage
  in the console or with `plat flags`, without a deploy; a new flag is off.
  - In the browser: `await flag('open-count')`. It resolves about one round trip after the page loads,
    or with the default after 3 s. Render the default until it resolves (see `web/src/App.tsx`).
  - On the server: `yield* flags.get('open-count')`, for the signed-in user, else the browser session,
    so a page and its API agree. In a worker, `flags.get('open-count', { key: user.id })`.
  - Anonymous visitors are bucketed per session; signed-in users keep their value across devices.
  - An experiment runs on a flag (console or `plat experiments`): it splits units between the
    variants, counts a goal (a declared event or a page view), and reports each variant's conversion
    and its chance to beat the control. Reads record exposures automatically.
  - `plat dev --flag open-count=true` fixes a value locally.

- **WebSocket source.** A feed that pushes (WebSocket, server-sent events) is read by a cron that
  listens for a while each run, in a function of its own:
  `listen: { schedule: '*/5 * * * *', memoryMb: 256, timeoutSeconds: 120 }` under `crons`. Its handler
  connects, keeps what arrives for 45 s from the first message
  (`Stream.interruptWhen(Effect.sleep('45 seconds'))`), then merges it into what it stored (keyed by the
  source's ids, so a repeat overwrites) and finishes well inside `timeoutSeconds`. Give connecting its
  own generous timeout: some sources take tens of seconds to accept a connection, and a run gets no
  retry before the next. Nothing listens between runs; pick the schedule for how much of the feed the
  app needs.

- **Browser test.** Add a test to `e2e/`. Use it for what only a browser shows: rendering, styles, focus,
  client-side state.
  - CI runs the suite against the PR's preview and, after each deploy, production, with the stage's URL in
    `BASE_URL`. A failure in production doesn't roll back; fix forward or run `plat rollback`.
  - Tests share those stages' data, so leave nothing behind: only read, or remove what a test writes. Keep
    each test's data apart, for example under a random id, so tests can run in parallel.
  - Deployed stages sign in through the real user pool, so tests there run signed out.
  - When it fails, the run's `playwright-traces` artifact has a trace per failed test:
    `pnpm exec playwright show-trace <trace.zip>`.

## Testing

- **Unit tests** (`test/*.test.ts`, `@effect/vitest`) run the whole app on `Platform.layerMemory()`: the
  platform's server wrapper, routing, validation, sign-in and handlers, with no emulator.
  `PlatformTest.client(Api, HttpLive, { app, users })` from `@ericminassian/platform/testing` serves the app
  that way and gives a typed client per user (`yield* client(alice)`; `client()` is signed out), `fetch`
  for raw requests, `memory` (`Platform.Memory`) and the request `telemetry` (see `test/server.test.ts`).
  In memory, `Authorization: Bearer <id>` signs a request in as the user with that id.
  `Platform.Memory` returns what was sent (queue messages and `emails`), published (events and realtime)
  and counted; its `upload(url, body, { contentType })` answers a browser's `PUT` to an `uploadUrl` as S3
  does (200 with the file stored, or 403 for another size or type).
  `layerMemory({ email: { dailyLimit: 1 } })` or `{ email: { paused: true } }` makes
  `Email.send` fail as a deployed stage would. The in-memory `Db` follows DynamoDB's key, index, ordering
  and cursor rules. `layerMemory({ flags: { 'open-count': true } })` sets what `Flags.get` reads (an
  unset flag is a defect); `Platform.Memory`'s `tracked` and `exposures` list `Analytics.track` events
  and flag reads. A user in `users` takes `mfa`, `passkeys` and `recentSignIn: false`, and the account
  routes answer for them; the authenticator app takes `totpCode(secret)` from
  `@ericminassian/platform/testing`. Each service has its own `layerMemory` too (`Queues.layerMemory`,
  `Flags.layerMemory({ flags })`, `Secrets.layerMemory({ secrets })`) for testing one service of the app
  alone; services built together share one `Platform.Memory`.
- **Browser code** needs no setup: without the agent, `track()` and `captureError()` do nothing and
  `flag()` resolves `undefined`. `overrideFlags({ 'open-count': true })` fixes values for a test or story.
- **Worker tests** run a job through the worker as deployed with `runJob(worker, queueJob('emails', body))`
  from `@ericminassian/platform/testing`: the body decoded with the config's schemas, the handler run, and
  a failure retried or dead-lettered. It returns the run (`status`, and `next`: `'retry'` or `'dead'`); on
  `Platform.layerMemory()`, `Platform.Memory` has the `emails` sent and the `deadLetters` (see
  `test/worker.test.ts`).
- **Integration tests** (`test/*.integration.test.ts`, `plat test`) use `Platform.layer` against the AWS
  Emulator with a provisioned `test` stage. A test that calls the app's services directly provides
  `PlatformTest.payloads(app)` too, so sends are encoded as the server's are. Mail goes to `plat test`'s
  inbox: `waitForEmail((m) => …)` from `@ericminassian/platform/testing` waits for a message the worker
  sends.
- `it.effect` runs on a test clock that starts at 0; use `it.live` or `layer(..., { excludeTestServices:
  true })` where real time matters.

## Local loop

```sh
pnpm install
pnpm dev                     # whole app on the AWS Emulator: http://template-app.localhost:3000
pnpm test                    # unit tests (in-memory platform)
pnpm lint                    # oxlint, type-aware; `pnpm lint --fix` applies safe fixes
pnpm format                  # oxfmt (CI runs `pnpm format:check`)
pnpm test:integration        # plat test: the real services against a throwaway emulator
pnpm test:e2e                # browser tests against plat dev (started if needed), or BASE_URL=<url>
plat dev run-cron cleanup    # fire a cron in the running `plat dev`
```

`plat dev` has these properties:

- It provisions real (emulated) DynamoDB, SQS, EventBridge, S3, Cognito, SSM and realtime channels.
  Signed-in realtime tokens aren't checked locally (the emulator skips the authorizer).
- Email is never sent: it appears at `/__platform/mail` on the app's local URL.
- The worker runs as a real Lambda inside the emulator.
- The server and the worker restart when you edit.
- Sign-in uses a local page where any email works; a user with an authenticator app on is asked for its
  code.
- State is in memory and is gone when it stops.
- Pages get the analytics agent; browser errors and poor vitals print in the terminal.
- It needs the `aws-emulator` binary (see the hint it prints).

Browser tests need Chromium once: `pnpm exec playwright install chromium`.

## Deploying

- **Pull request:** deploys a preview to `https://template-app--pr-<n>.ericminassian.com`, then runs the
  browser tests against it as their own check. The URL is commented on the PR, and the preview is
  destroyed when the PR closes.
- **Merge to `main`:** deploys `https://template-app.ericminassian.com`, then runs the browser tests
  against it.
- Deploys take seconds. A failed deploy never goes live. Roll back with `plat rollback`.
- The platform runs the server one invocation per request (previews, quiet prod) or as a Web
  Function (busy prod), and moves prod between them by cost (`web.compute`, default `auto`). Per
  request, a request body is at most 6 MB (about 4.5 MB of binary): send files to storage with
  `uploadUrl`, not through the server.
- One-time per app: `plat apps create template-app --repo <owner>/<repo>` registers the repo with the
  platform. Without it, CI deploys are rejected.
  - The app goes in your personal org unless you pass `--org <org>`. Every member of the app's org manages
    it; `plat orgs --help` covers sharing it.
  - CI deploys only from a repo owned by a platform member or by the org's linked GitHub account
    (`plat orgs link <org> <account>`).
- Prod is listed in the platform's public directory (`/v1/public/apps`, which ericminassian.com shows):
  its `description` from `plat.config.ts`, its address, daily page views, and its repository when that's
  public. `listed: false` in `plat.config.ts` keeps it out.
- **Private sites and previews.** Every stage is open to anyone until `plat access protect previews` (every
  stage but prod) or `plat access protect all`. Then only the app's org's members, platform admins and whoever
  `plat access allow <github|email|@domain>` adds get in; other visitors sign in at the console first.
  `plat access` shows who gets in.
  - CI's browser tests keep running against protected stages: the deployment pin in `playwright.config.ts`'s
    `storageState: deploymentState()` passes the check, for `page` and `request` alike. Keep it there.
  - `/__platform/health` stays open, and a protected prod is left out of the public directory.

## Debugging (add `--json` for machine output)

```sh
plat logs --since 30m [--stage pr-12] [--filter "error"] [--follow]
                                    # newest first; `more:` or `nextToken` means go on with --cursor
plat errors                         # grouped errors with sample stack + trace id
plat traces <traceId>               # one request across server → queue → worker
plat metrics --since 6h             # requests, 5xx, p95, cold starts, per-route, per-job and rate-limit stats
plat metrics --metric page_views --since 7d --res 1d   # pages served, static ones too (up to an hour behind)
plat analytics [--by page|entry|channel|referrer|utm|country|device|browser|os]
plat vitals [--page /board]         # p75 LCP, INP, CLS, FCP and TTFB, with the elements behind poor scores
plat events [todo.completed] [--by open]
plat funnel view:/ track:todo.completed [--within 1d]
plat retention [--weeks 8]          # weekly cohorts of signed-in users
plat sessions [--errors] | plat sessions <sid>   # a session's pages, events, errors, calls and replay
plat errors --source browser
plat flags                          # each flag's rules on the stage
plat experiments                    # running and past experiments with their results
plat jobs invoke import --payload-file export.json   # run invoke.import now (JSON from --payload or stdin too)
plat jobs dead                      # queue messages, events and cron runs that failed every attempt
plat jobs redrive <id>... | --all   # run them again from the first attempt; `plat jobs discard` drops them
plat data todos --partition userId=<id>
plat deployments / plat stages / plat rollback
```

The console at https://platform.ericminassian.com shows the same data with graphs, and its Analytics,
Vitals, Events, Sessions and Flags pages the browser's.

A trace shows every call (db, queue, `fetch` …) only for requests and jobs that failed or took 1 s or
more, and for 1 in 20 traces; the rest show how many calls they made and how long those took.
