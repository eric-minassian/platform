import { Effect, Predicate, Result, Schema, SchemaIssue } from 'effect';
import { ANALYTICS_EVENT_MESSAGE, ANALYTICS_EVENT_PATTERN, type TrackProps } from './analytics.ts';
import { MAX_NATIVE_CALLBACKS, nativeCallbackIssue } from './auth.ts';
import { validateCron } from './cron.ts';
import { EMAIL_DEFAULT_DAILY_LIMIT, EMAIL_NAME_MESSAGE, EMAIL_NAME_PATTERN } from './email.ts';
import {
  FLAG_NAME_MESSAGE,
  FLAG_NAME_PATTERN,
  MAX_FLAGS,
  MAX_VARIANTS,
  VARIANT_MESSAGE,
  VARIANT_PATTERN,
} from './flags.ts';
import {
  cspIssues,
  MAX_RESPONSE_HEADER_BYTES,
  responseHeaderNameError,
  responseHeaderValueError,
} from './headers.ts';
import { DEFAULT_ATTEMPTS, handlerKey, MAX_ATTEMPTS } from './jobs.ts';
import {
  APP_NAME_PATTERN,
  ENV_NAME_PATTERN,
  EVENT_TYPE_PATTERN,
  names,
  RESOURCE_KEY_PATTERN,
} from './naming.ts';
import { CHANNEL_DECLARATION_PATTERN, CHANNEL_MESSAGE, realtimeIssues } from './realtime.ts';
import { WEB_COMPUTE_SETTINGS, WEB_REQUEST_MEMORY_MB, type WebComputeSetting } from './web-compute.ts';

/**
 * The app's config file, at the app root. `plat` evaluates it and sends the
 * result to the platform as JSON; the control plane never runs app code.
 */
export const APP_CONFIG_FILE = 'plat.config.ts';

/**
 * What `plat.config.ts` declares: everything an app needs, in cloud-neutral
 * terms. This is the whole contract between an app repo and the platform;
 * apps contain no infrastructure code. Keep this schema small and stable.
 *
 * `ManifestSchema` validates the evaluated config (CLI and API); `AppConfig`
 * below is the same shape written for authors. `test/manifest-types.test.ts`
 * keeps the two in step.
 */
const RESOURCE_KEY_MESSAGE = 'must be 1-20 chars of a-z, 0-9, hyphens';
const resourceKey = Schema.String.check(
  Schema.isPattern(RESOURCE_KEY_PATTERN, { message: RESOURCE_KEY_MESSAGE }),
);
const eventType = Schema.String.check(Schema.isPattern(EVENT_TYPE_PATTERN));
const envName = Schema.String.check(Schema.isPattern(ENV_NAME_PATTERN));

/**
 * A record whose keys must match `pattern`. `Schema.Record` drops keys that fail
 * its key schema, which would make a misnamed queue silently disappear, so
 * keys are checked here and reported at their path instead.
 */
const recordOf = <V extends Schema.Top>(pattern: RegExp, value: V, message = `must match ${pattern}`) =>
  Schema.Record(Schema.String, value).check(
    Schema.makeFilter((record) =>
      Object.keys(record)
        .filter((key) => !pattern.test(key))
        .map((key) => ({ path: [key], issue: message })),
    ),
  );
const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));
/** Absent (or `undefined`) decodes to `value`. */
const orElse =
  <S extends Schema.Top>(value: S['Encoded']) =>
  (schema: S) =>
    schema.pipe(Schema.withDecodingDefault(Effect.succeed(value)));

/** `web.headers`: names CloudFront and the platform let an app set, printable values, a bounded total. */
const ResponseHeadersSchema = Schema.Record(Schema.String, Schema.String).check(
  Schema.makeFilter((headers) => {
    const seen = new Set<string>();
    const issues: Array<{ path: [string]; issue: string }> = [];
    let bytes = 0;
    for (const [name, value] of Object.entries(headers)) {
      const issue =
        responseHeaderNameError(name) ??
        (seen.has(name.toLowerCase()) ? 'is set twice (names are case-insensitive)' : undefined) ??
        responseHeaderValueError(value);
      seen.add(name.toLowerCase());
      bytes += name.length + value.length;
      if (issue) issues.push({ path: [name], issue });
    }
    if (bytes > MAX_RESPONSE_HEADER_BYTES)
      issues.push({
        path: [Object.keys(headers).at(-1)!],
        issue: `headers take ${bytes} characters, more than the ${MAX_RESPONSE_HEADER_BYTES} the edge carries`,
      });
    return issues;
  }),
);

const WebSchema = Schema.Struct({
  server: Schema.optional(Schema.String),
  static: Schema.optional(Schema.String),
  build: Schema.optional(Schema.String),
  dev: Schema.optional(
    Schema.Struct({ command: Schema.String, port: Schema.optional(intBetween(1, 65535)) }),
  ),
  spa: Schema.Boolean.pipe(orElse(true)),
  serverRoutes: Schema.Array(Schema.String.check(Schema.isStartingWith('/'))).pipe(orElse(['/api/'])),
  timeoutSeconds: intBetween(3, 900).pipe(orElse(30)),
  concurrency: intBetween(1, 128).pipe(orElse(64)),
  compute: Schema.Literals(WEB_COMPUTE_SETTINGS).pipe(orElse('auto')),
  memoryMb: intBetween(128, 10240).pipe(orElse(WEB_REQUEST_MEMORY_MB)),
  maxEnvironments: Schema.optional(intBetween(2, 10000)),
  reservedConcurrency: Schema.optional(intBetween(1, 1000)),
  headers: Schema.optional(ResponseHeadersSchema),
})
  .check(
    Schema.makeFilter((w) =>
      w.server || w.static ? undefined : 'web needs a server, a static directory, or both',
    ),
  )
  .check(
    Schema.makeFilter((w) =>
      w.reservedConcurrency === undefined
        ? undefined
        : !w.server
          ? { path: ['reservedConcurrency'], issue: 'reserves concurrency for web.server, which is not set' }
          : w.compute === 'instance'
            ? {
                path: ['reservedConcurrency'],
                issue:
                  "applies to request mode, and web.compute is 'instance' (a Web Function scales on its own quota)",
              }
            : undefined,
    ),
  );

const WORKER_TIMEOUT_SECONDS = 60;
const WORKER_MEMORY_MB = 512;
const timeoutSeconds = intBetween(1, 900);
const memoryMb = intBetween(128, 10240);

const WorkerSchema = Schema.Struct({
  entry: Schema.String.pipe(orElse('src/worker.ts')),
  timeoutSeconds: timeoutSeconds.pipe(orElse(WORKER_TIMEOUT_SECONDS)),
  memoryMb: memoryMb.pipe(orElse(WORKER_MEMORY_MB)),
  logPayload: Schema.optional(Schema.Boolean),
});

/** A queue, event or cron handler's own settings; unset ones are the worker's. */
const HandlerFields = {
  timeoutSeconds: Schema.optional(timeoutSeconds),
  memoryMb: Schema.optional(memoryMb),
  logPayload: Schema.optional(Schema.Boolean),
};
const attempts = intBetween(1, MAX_ATTEMPTS);
/** An event handler's settings. Unset attempts are `DEFAULT_ATTEMPTS.event`. */
const HandlerSchema = Schema.Struct({ ...HandlerFields, maxAttempts: Schema.optional(attempts) });

const QueueFields = {
  maxAttempts: attempts.pipe(orElse(DEFAULT_ATTEMPTS.queue)),
  concurrency: Schema.optional(intBetween(1, 1000)),
  ...HandlerFields,
};

/** A field that was removed: present at all, it fails with `message`. */
const removed = (message: string) => Schema.optional(Schema.Unknown.check(Schema.makeFilter(() => message)));

// Queues were SQS queues polled by Lambda until 0.4.0; these settings had no meaning after.
const QueueSchema = Schema.Struct({
  ...QueueFields,
  batchSize: removed('removed in 0.4.0: a queue delivers one message per run'),
  visibilityTimeoutSeconds: removed("removed in 0.4.0: a run has its handler's timeoutSeconds"),
  maxReceiveCount: removed('renamed to maxAttempts in 0.4.0'),
});

const CronScheduleSchema = Schema.Struct({
  schedule: Schema.String,
  timezone: Schema.optional(Schema.String),
  maxAttempts: Schema.optional(attempts),
  ...HandlerFields,
});

const CronSchema = Schema.Union([Schema.String, CronScheduleSchema]).check(
  Schema.makeFilter((cron) => validateCron(typeof cron === 'string' ? cron : cron.schedule) ?? undefined),
);

const NativeSchema = Schema.Struct({
  callbacks: Schema.Array(Schema.String.check(Schema.makeFilter(nativeCallbackIssue))).check(
    Schema.makeFilter((c) =>
      c.length === 0 || c.length > MAX_NATIVE_CALLBACKS
        ? `must list 1-${MAX_NATIVE_CALLBACKS} callbacks`
        : new Set(c).size !== c.length
          ? 'must not repeat a callback'
          : undefined,
    ),
  ),
});

const AuthSchema = Schema.Union([
  Schema.Boolean,
  Schema.Struct({
    required: Schema.Boolean.pipe(orElse(false)),
    account: Schema.Boolean.pipe(orElse(false)),
    native: Schema.optional(NativeSchema),
  }),
]);

const StoreSchema = Schema.Struct({
  public: Schema.Boolean.pipe(orElse(false)),
  expireAfterDays: Schema.optional(intBetween(1, 3650)),
});
const RealtimeSubscribeSchema = Schema.Literals(['public', 'signed-in']);

const EmailSchema = Schema.Union([
  Schema.Boolean,
  Schema.Struct({
    name: Schema.optional(
      Schema.String.check(Schema.isPattern(EMAIL_NAME_PATTERN, { message: EMAIL_NAME_MESSAGE })),
    ),
    // The platform's ceiling (`limits.emailsPerDay`) is checked when a deployment is created.
    dailyLimit: Schema.optional(intBetween(1, 1_000_000)),
    keepBodies: Schema.optional(Schema.Boolean),
  }),
]);

const RealtimeSchema = Schema.Struct({
  subscribe: RealtimeSubscribeSchema.pipe(orElse('public')),
  channels: recordOf(CHANNEL_DECLARATION_PATTERN, Schema.Struct({}), CHANNEL_MESSAGE),
});

/** A share of sessions, 0 < share ≤ 1. */
const Share = Schema.Finite.check(
  Schema.makeFilter((n) => (n > 0 && n <= 1 ? undefined : 'must be more than 0 and at most 1')),
);

const AnalyticsSchema = Schema.Union([
  Schema.Boolean,
  Schema.Struct({
    events: recordOf(ANALYTICS_EVENT_PATTERN, Schema.Struct({}), ANALYTICS_EVENT_MESSAGE).pipe(orElse({})),
    replay: Schema.Union([Schema.Boolean, Share]).pipe(orElse(false)),
  }),
]);

/** What a secret or flag is for, shown beside it in the console. */
const Purpose = Schema.String.check(Schema.isMaxLength(200));

/** The JSON Schema of each payload declared with one, by name, which the CLI adds to the config. */
const PayloadSchemas = Schema.Struct({
  queues: Schema.Record(Schema.String, Schema.Unknown).pipe(orElse({})),
  events: Schema.Record(Schema.String, Schema.Unknown).pipe(orElse({})),
  channels: Schema.Record(Schema.String, Schema.Unknown).pipe(orElse({})),
});
/** All of a config's payload schemas together, as JSON; past it the CLI leaves the largest out. */
export const PAYLOAD_SCHEMAS_MAX_CHARS = 60_000;

const FlagSchema = Schema.Struct({
  description: Schema.optional(Purpose),
  variants: Schema.optional(
    Schema.Array(Schema.String.check(Schema.isPattern(VARIANT_PATTERN, { message: VARIANT_MESSAGE }))).check(
      Schema.makeFilter((v) =>
        v.length < 2 || v.length > MAX_VARIANTS
          ? `must list 2-${MAX_VARIANTS} variants`
          : new Set(v).size !== v.length
            ? 'must not repeat a variant'
            : undefined,
      ),
    ),
  ),
});

export const ManifestSchema = Schema.Struct({
  // Reserved names are enforced when an app is registered (API), not here:
  // the control plane itself is the app named `platform`.
  name: Schema.String.check(
    Schema.isPattern(APP_NAME_PATTERN, { message: 'must be 3-30 chars of a-z, 0-9, single hyphens' }),
  ),
  description: Schema.optional(Schema.String.check(Schema.isMaxLength(200))),
  listed: Schema.Boolean.pipe(orElse(true)),
  web: Schema.optional(WebSchema),
  worker: Schema.optional(WorkerSchema),
  auth: AuthSchema.pipe(orElse(false)),
  db: Schema.Boolean.pipe(orElse(false)),
  queues: recordOf(RESOURCE_KEY_PATTERN, QueueSchema, RESOURCE_KEY_MESSAGE).pipe(orElse({})),
  // The array form predates typed event payloads; deployments recorded
  // before then still store it.
  events: Schema.Union([Schema.Array(eventType), recordOf(EVENT_TYPE_PATTERN, HandlerSchema)]).pipe(
    orElse([]),
  ),
  crons: recordOf(RESOURCE_KEY_PATTERN, CronSchema, RESOURCE_KEY_MESSAGE).pipe(orElse({})),
  // The array form (every store private, kept forever) is still accepted.
  storage: Schema.Union([
    Schema.Array(resourceKey),
    recordOf(RESOURCE_KEY_PATTERN, StoreSchema, RESOURCE_KEY_MESSAGE),
  ]).pipe(orElse([])),
  secrets: Schema.Union([
    Schema.Array(envName),
    recordOf(ENV_NAME_PATTERN, Schema.Struct({ description: Schema.optional(Purpose) })),
  ]).pipe(orElse([])),
  schemas: Schema.optional(PayloadSchemas),
  env: recordOf(ENV_NAME_PATTERN, Schema.String).pipe(orElse({})),
  realtime: Schema.optional(RealtimeSchema),
  email: EmailSchema.pipe(orElse(false)),
  analytics: AnalyticsSchema.pipe(orElse(false)),
  e2ee: Schema.Boolean.pipe(orElse(false)),
  flags: recordOf(FLAG_NAME_PATTERN, FlagSchema, FLAG_NAME_MESSAGE)
    .check(
      Schema.makeFilter((f) =>
        Object.keys(f).length > MAX_FLAGS ? `at most ${MAX_FLAGS} flags` : undefined,
      ),
    )
    .pipe(orElse({})),
  // Long-running services ran on Fargate until 0.5.0. Each paid for its vCPU, memory and public
  // IPv4 address all month, the only part of an app billed while idle.
  services: removed(
    'removed in 0.5.0: hold a connection from a cron instead, listening for a while each run',
  ),
}).check(
  Schema.makeFilter((m) => {
    if (!m.realtime) return undefined;
    const issues = realtimeIssues({
      subscribe: m.realtime.subscribe,
      channels: Object.keys(m.realtime.channels),
      auth: m.auth !== false,
      server: Boolean(m.web?.server),
    });
    return issues.map((i) => ({ path: ['realtime', ...i.path], issue: i.message }));
  }),
  // Browsers get their flags from the analytics agent, and experiments measure with it.
  Schema.makeFilter((m) =>
    Object.keys(m.flags).length > 0 && m.analytics === false
      ? [
          {
            path: ['flags'],
            issue: 'flags need `analytics`: browsers read them through it, and experiments measure with it',
          },
        ]
      : undefined,
  ),
  Schema.makeFilter((m) =>
    m.analytics !== false && !m.web
      ? [{ path: ['analytics'], issue: 'analytics needs `web`: it measures the pages the app serves' }]
      : undefined,
  ),
  // A CSP the platform's own parts can work under (`mergeCsp` adds what they need to it).
  Schema.makeFilter((m) =>
    Object.entries(m.web?.headers ?? {}).flatMap(([name, value]) =>
      /^content-security-policy(-report-only)?$/i.test(name)
        ? cspIssues(value, {
            analytics: m.analytics !== false,
            storage: (Array.isArray(m.storage) ? m.storage.length : Object.keys(m.storage).length) > 0,
          }).map((issue) => ({
            path: ['web', 'headers', name],
            issue,
          }))
        : [],
    ),
  ),
  // Keys are the signed-in user's, and the server tells the browser who that is and where the vault is.
  Schema.makeFilter((m) =>
    m.e2ee && (m.auth === false || !m.web?.server)
      ? [
          {
            path: ['e2ee'],
            issue:
              "needs `auth` and web.server: keys are the signed-in user's, and the server says who that is",
          },
        ]
      : undefined,
  ),
  // The SDK's server wrapper serves the account routes and the native sign-in config.
  Schema.makeFilter((m) => {
    if (typeof m.auth !== 'object' || m.web?.server) return undefined;
    const needs = [...(m.auth.account ? ['account'] : []), ...(m.auth.native ? ['native'] : [])];
    return needs.map((k) => ({
      path: ['auth', k],
      issue: "needs web.server: the platform serves it from the app's server",
    }));
  }),
);

/** The evaluated config as JSON: what the CLI sends and deployments store. */
export type ManifestInput = typeof ManifestSchema.Encoded;
export type Manifest = typeof ManifestSchema.Type;

// ---------------------------------------------------------------------------
// Authoring types. Arrays are readonly so `defineApp` can keep literal names.

/**
 * Where a queue, event or channel declaration keeps its payload schema. A
 * symbol, so the config's JSON form (what the CLI validates and sends) leaves
 * it out, and the platform never sees app code.
 */
export const payloadSchema: unique symbol = Symbol.for('@ericminassian/platform/payloadSchema');

/**
 * A queue's message body, an event's detail or a channel's events, as a
 * schema. It needs no services, so the SDK can encode on send and decode on
 * receipt anywhere; its encoded form travels as JSON (`Schema.toCodecJson`).
 */
export type PayloadSchema = Schema.Codec<unknown, unknown>;

/** Type-only marker for a tracked event's props. Never set at runtime. */
declare const propsType: unique symbol;

// Type literals, not interfaces, so they fit the schema's `Record<string, never>` event options.
type Payload<S extends PayloadSchema> = { readonly [payloadSchema]?: S };
type PropsType<T> = { readonly [propsType]?: T };

/** The decoded payload a declaration's schema describes, or a tracked event's props; `unknown` if none. */
export type PayloadOf<D> = D extends { readonly [payloadSchema]?: infer S }
  ? [NonNullable<S>] extends [never]
    ? unknown
    : NonNullable<S> extends PayloadSchema
      ? NonNullable<S>['Type']
      : unknown
  : D extends PropsType<infer T>
    ? unknown extends T
      ? unknown
      : T
    : unknown;

/** The schema a queue, event or channel declaration carries (`queue(EmailJob)`), if any. */
export function payloadSchemaOf(declaration: unknown): PayloadSchema | undefined {
  return Predicate.hasProperty(declaration, payloadSchema)
    ? (declaration[payloadSchema] as PayloadSchema | undefined)
    : undefined;
}

export interface WebConfig {
  /** Entry module whose default export is `toFetchHandler(...)` from `@ericminassian/platform`. */
  server?: string;
  /** Directory of built static assets, served from the edge. */
  static?: string;
  /** Shell command that builds `static` (run by `plat build`). */
  build?: string;
  /**
   * Dev server for the frontend, proxied by `plat dev` (e.g. Vite). The command
   * listens on the port `plat dev` passes in `PLATFORM_DEV_WEB_PORT` (and `PORT`):
   * `port` when it is free, otherwise any free port.
   */
  dev?: { command: string; port?: number };
  /** Serve `index.html` for unknown non-file paths (client-side routing). Default `true`. */
  spa?: boolean;
  /** When both `server` and `static` exist, path prefixes handled by the server. Default `['/api/']`. */
  serverRoutes?: readonly string[];
  /** 3-900. Default 30. */
  timeoutSeconds?: number;
  /** Max concurrent requests per Web Function environment (instance mode), 1-128. Default 64. */
  concurrency?: number;
  /**
   * How the server runs. `request`: one invocation per request, billed by the
   * millisecond and nothing while idle. `instance`: a Web Function, whose
   * environments serve many requests at once and are billed for their memory
   * while they live (until about five minutes after the last request).
   * `auto` (default): previews run `request`; prod starts on `request` and
   * moves to whichever mode its traffic makes cheaper, checked daily.
   */
  compute?: WebComputeSetting;
  /** Memory of the server in request mode, 128-10240 MB (CPU grows with it). Default 1024. */
  memoryMb?: number;
  /** Most environments prod's Web Function (instance mode) runs at once, 2-10000. Default 10; previews 2. */
  maxEnvironments?: number;
  /**
   * Response headers for every response on the app's hosts: its files, the
   * SPA's `index.html`, its 404 page, and its server's responses that don't
   * set the header themselves (public stores keep their own). Each replaces
   * its default; every app gets `Strict-Transport-Security: max-age=63072000`,
   * `X-Content-Type-Options: nosniff`, `Referrer-Policy:
   * strict-origin-when-cross-origin` and `Content-Security-Policy:
   * frame-ancestors 'self'`.
   *
   * A `Content-Security-Policy` needs nothing for the platform's own parts:
   * the platform adds the analytics agent, its beacons, realtime, the session,
   * public stores, presigned storage URLs and the sign-in redirects to the
   * directives that govern them, as exact URLs where they restrict them, and
   * `frame-ancestors 'self'` when it has none. `platform-storage:` stands for
   * the storage origin (`frame-src 'self' platform-storage:` frames stored
   * files). It can't hold a nonce (a fixed header repeats it), nor
   * `'strict-dynamic'` with `analytics`.
   *
   * Headers that describe one response or the connection (`Set-Cookie`,
   * `Content-Type`, `Cache-Control`, hop-by-hop ones) are refused. At most
   * 6,000 characters in all.
   */
  headers?: { readonly [name: string]: string };
  /**
   * Lambda concurrency kept for the server in request mode alone, 1-1000:
   * it never runs more requests at once than this, and the account's other
   * functions can't take these. Each request in flight needs its own
   * environment in request mode, so a page that makes many calls at once
   * needs room for all of them. Reserved concurrency comes out of what the
   * account's other functions share, which Lambda keeps at least 100 of.
   * Default: none reserved (the server shares the account's pool).
   */
  reservedConcurrency?: number;
}

export interface WorkerConfig {
  /** Module whose default export is `defineWorker(...)`. Default `src/worker.ts`. */
  entry?: string;
  /** 1-900. Default 60. Handlers can set their own (`HandlerConfig`). */
  timeoutSeconds?: number;
  /** 128-10240. Default 512. Handlers can set their own (`HandlerConfig`). */
  memoryMb?: number;
  /**
   * Whether the worker's log keeps what each run was given (`HandlerConfig.logPayload`): for handlers
   * that don't say, and the only say for `invoke` handlers. Default `true`.
   */
  logPayload?: boolean;
}

/**
 * A queue, event or cron handler's own Lambda settings, for handlers whose
 * needs differ from the rest (a big parse, a long idle wait). A handler that
 * sets either runs in a function of its own, from the same worker bundle;
 * the one it doesn't set is the worker's.
 */
export interface HandlerConfig {
  /** 1-900. Default: the worker's `timeoutSeconds`. */
  timeoutSeconds?: number | undefined;
  /** 128-10240. Default: the worker's `memoryMb`. */
  memoryMb?: number | undefined;
  /**
   * Write what each run was given to the worker's log (its first 2,000 characters), which the console
   * lists beside the run and can send again. `false` for payloads that shouldn't be in a log. Default: the
   * worker's `logPayload`.
   */
  logPayload?: boolean | undefined;
}

/** How often a failed run is tried again, for every kind of handler. */
export interface RetryConfig {
  /**
   * Runs before the job goes to the stage's dead-letter queue, 1-100: the
   * first, then retries 1, 2, 4 … minutes apart (at most an hour). Default 5
   * for queues, 3 for events and crons.
   */
  maxAttempts?: number;
}

/** A queue's settings, beside its body's schema. */
export interface QueueOptions extends HandlerConfig, RetryConfig {
  /**
   * At most this many runs at once, 1-1000. Setting it runs the handler in a
   * function of its own with that much reserved Lambda concurrency; messages
   * past it wait (up to six hours) instead of failing.
   */
  concurrency?: number;
}

/**
 * Declare one with `queue(Body, { ... })`: the SDK encodes what is sent with
 * the schema and decodes it before the handler runs. Each message is one run
 * of its handler, at least once and in no set order.
 */
export interface QueueConfig<Body extends PayloadSchema = PayloadSchema>
  extends Payload<Body>, QueueOptions {}

/** Event handler options. */
export type EventOptions = HandlerConfig & RetryConfig;

/** Declare one with `event(Detail)`: the SDK encodes what is published and decodes it for the handler. */
export type EventConfig<Detail extends PayloadSchema = PayloadSchema> = Payload<Detail> & EventOptions;

/**
 * 5-field cron in UTC (`0 3 * * *`) or `rate(5 minutes)`; the object form adds
 * a timezone or the handler's own settings.
 */
export type CronConfig = string | CronSchedule;

export interface CronSchedule extends HandlerConfig, RetryConfig {
  schedule: string;
  /** IANA name, e.g. `America/Los_Angeles`. Default UTC. */
  timezone?: string;
}

/** Declare one with `channel(Event)`: the server encodes what it publishes, and browsers decode it. */
export type ChannelConfig<Event extends PayloadSchema = PayloadSchema> = Payload<Event>;

/** A file store. `{}` is a private store whose files are kept until deleted. */
export interface StoreConfig {
  /**
   * Serve the store's files from the edge at `/__platform/storage/<store>/<key>`
   * on the app's host, to anyone with the URL (`auth.required` doesn't cover
   * it), with no server in the path. Files are cached as their `cacheControl`
   * says; without one, browsers revalidate on each use. Default `false`.
   */
  public?: boolean;
  /** Delete files not written for this many days, 1-3650. Checked daily. Default: kept until deleted. */
  expireAfterDays?: number;
}

/**
 * Live updates pushed to browsers. The server and worker publish; browsers
 * subscribe (they never publish). Events aren't stored: a browser that was
 * away re-reads what it shows after reconnecting.
 */
export interface RealtimeConfig {
  /**
   * Who may subscribe: anyone (`public`, the default), or signed-in users of
   * this app (`signed-in`, needs `auth` and `web.server`).
   */
  subscribe?: 'public' | 'signed-in';
  /**
   * Channels and their events' schemas: `board: channel(BoardEvent)`, or
   * `'boards/*': channel(BoardEvent)` for every channel below `boards/`.
   * Names are 1-4 segments of a-z, 0-9 and hyphens. `'user/*'` channels
   * (`user/<user id>/...`) are private to that user (`signed-in` only).
   */
  channels: { readonly [pattern: string]: ChannelConfig };
}

/**
 * Transactional email, sent from `<app>@mail.<platform zone>` (previews from
 * `<app>--<stage>@…`). Replies need `replyTo`: the sending address takes no mail.
 */
export interface EmailConfig {
  /** Display name recipients see, e.g. `Todo` → `"Todo" <todo@mail…>`. */
  name?: string;
  /**
   * Recipients per UTC day (default 200), up to the platform's
   * `limits.emailsPerDay`. Previews and `plat dev` get at most 50.
   */
  dailyLimit?: number;
  /**
   * Keep each message's body for 30 days (`EMAIL_MESSAGE_DAYS`), so the console can show what was
   * sent to everyone who manages the app. Leave it off for mail such as sign-in links. Default `false`.
   */
  keepBodies?: boolean;
}

/** Declare one with `tracked<Props>()` to type a `track()` event's props. */
export type TrackedConfig<P extends TrackProps = TrackProps> = PropsType<P>;

/**
 * Browser analytics: page views, visitors and sessions (no cookies or device
 * storage), Core Web Vitals, JavaScript errors, failed calls and product
 * events, for every page the app serves. The deploy adds the platform's
 * agent to each HTML page; app code only calls `track()` for its own events.
 */
export interface AnalyticsConfig {
  /**
   * Product events and their props: `'list.shared': tracked<{ size: number }>()`.
   * `track()` in the browser and `Analytics.track` on the server take only these.
   */
  events?: { readonly [name: string]: TrackedConfig };
  /**
   * Record sessions for replay in the console: `true` for every session (up to
   * the platform's `limits.replaySessionsPerDay`), or the share to record,
   * e.g. `0.25`. Every input is masked. Default `false`.
   */
  replay?: boolean | number;
}

/**
 * Sign-in with the platform's shared user pool (one account on every app):
 * passwords, passkeys, and an authenticator app as a second step.
 */
export interface AuthConfig {
  /**
   * Only signed-in users get the app's pages and server: a signed-out page
   * load goes to sign-in, anything else for the server gets a 401. The edge
   * checks it before the request reaches the server, and the server again.
   * Other files (scripts, images, the manifest) and `/__platform/*` stay
   * anyone's. Default `false`.
   */
  required?: boolean;
  /**
   * The account routes under `/__platform/auth/account`, for the app's own
   * account security settings: list and remove passkeys, add one through
   * managed login, turn an authenticator app on or off. Sign-ins request the
   * scope that lets the platform make those changes for the user, which acts
   * on the user's account on every app, so the platform deploys this only for
   * an app a platform admin owns. Needs `web.server`. Default `false`.
   */
  account?: boolean;
  /**
   * Native apps (iPhone, Android, desktop) that sign in in the system browser
   * with the authorization code flow and PKCE (RFC 8252), against the
   * endpoints `GET /__platform/auth/config` names, and send the tokens as
   * `Authorization: Bearer`. Needs `web.server`.
   */
  native?: {
    /**
     * Where sign-in returns to the app, 1-5: a private-use scheme in
     * reverse-domain form (`com.example.app:/callback`), or a path, which is
     * https on each stage's own host (`/native/callback`, for universal or
     * app links). Each is also a sign-out URL.
     */
    callbacks: readonly string[];
  };
}

/** Declare one with `flag()` (on or off) or `flag({ variants: ['control', 'b'] })` (the first is the default). */
export interface FlagConfig<Variant extends string = string> {
  readonly variants?: readonly Variant[];
  /** What it turns on, up to 200 characters. The console shows it beside the flag. */
  readonly description?: string;
}

export interface AppConfig {
  /** 3-30 chars of a-z, 0-9 and single hyphens; also the app's host name. */
  name: string;
  /** One line, up to 200 chars. The public directory shows it next to the app. */
  description?: string;
  /**
   * Whether the platform's public directory (`GET /v1/public/apps`) lists the
   * prod stage, with its page views. Default true; `false` keeps the app out.
   */
  listed?: boolean;
  web?: WebConfig;
  /** Present automatically when any queue, event or cron exists. */
  worker?: WorkerConfig;
  /** Sign-in with the shared user pool: `true`, or `{ required, account, native }`. */
  auth?: boolean | AuthConfig;
  /** One document database per stage; collections are declared in code. */
  db?: boolean;
  /** Keys are 1-20 chars of a-z, 0-9 and hyphens. Each needs a handler in the worker. */
  queues?: { readonly [name: string]: QueueConfig };
  /** Event types the worker subscribes to, e.g. `order.created`. Each needs a handler in the worker. */
  events?: readonly string[] | { readonly [type: string]: EventConfig };
  /** Scheduled jobs. Each needs a handler in the worker. */
  crons?: { readonly [name: string]: CronConfig };
  /**
   * Named file stores: `{ uploads: {}, snapshots: { public: true, expireAfterDays: 7 } }`.
   * A list of names (`['uploads']`) declares private stores. Keys are 1-20
   * chars of a-z, 0-9 and hyphens. A store can't switch between public and
   * private once it has files: declare a new one instead.
   */
  storage?: readonly string[] | { readonly [name: string]: StoreConfig };
  /**
   * Secret names like `STRIPE_KEY`; values are set in the console or with `plat secrets set`. A record
   * says what each is for: `{ STRIPE_KEY: { description: 'Charges cards' } }`.
   */
  secrets?: readonly string[] | { readonly [name: string]: { readonly description?: string } };
  /** Plain, non-secret configuration exposed as environment variables. */
  env?: { readonly [name: string]: string };
  /** Live updates pushed to browsers on typed channels. */
  realtime?: RealtimeConfig;
  /** Send email with the SDK's `Email` service: `true`, or `{ name, dailyLimit }`. */
  email?: boolean | EmailConfig;
  /** Browser analytics: `true`, or `{ events, replay }`. Needs `web`. */
  analytics?: boolean | AnalyticsConfig;
  /**
   * End-to-end encryption: browsers seal values (`Sealed` fields) and files
   * with a key only the signed-in user holds, which the platform's vault
   * hands to this app's pages and to nothing else. The server, the worker,
   * the database and everyone with access to them see sealed values only.
   * Session replays record no text. Needs `auth` and `web.server`. Default `false`.
   */
  e2ee?: boolean;
  /**
   * Feature flags, set per stage in the console or with `plat flags` (no
   * deploy): `{ 'new-board': flag(), pricing: flag({ variants: ['control', 'cheap'] }) }`.
   * Names are 1-40 chars of a-z, 0-9 and single hyphens. Needs `analytics`.
   */
  flags?: { readonly [name: string]: FlagConfig };
}

/**
 * Maps every key `T` has but `Shape` doesn't to `never`, recursively, so a
 * misspelled field is a type error. `defineApp` needs this because a generic
 * parameter (which keeps the literal names) skips excess-property checks.
 */
type Exact<T, Shape> = Shape extends readonly (infer S)[]
  ? T extends readonly (infer E)[]
    ? readonly Exact<E, S>[]
    : Shape
  : Shape extends object
    ? T extends object
      ? {
          [K in keyof T]: K extends typeof payloadSchema
            ? T[K]
            : K extends keyof Shape
              ? Exact<T[K], Shape[K]>
              : never;
        }
      : Shape
    : Shape;

/**
 * The default export of `plat.config.ts`. Returns the config unchanged with
 * its literal names, which `Register` hands to the SDK so queue, event, cron,
 * store and secret names (and payload types) are checked in app code.
 */
export function defineApp<const T extends AppConfig>(config: T & Exact<T, AppConfig>): T {
  return config;
}

/** A queue whose messages are `Body`'s: `queues: { emails: queue(EmailJob, { maxAttempts: 3 }) }`. */
export function queue<Body extends PayloadSchema>(body: Body, options: QueueOptions = {}): QueueConfig<Body> {
  return { ...options, [payloadSchema]: body };
}

/** An event subscription whose detail is `Detail`'s: `events: { 'todo.created': event(TodoCreated) }`. */
export function event<Detail extends PayloadSchema>(
  detail: Detail,
  options: EventOptions = {},
): EventConfig<Detail> {
  return { ...options, [payloadSchema]: detail };
}

/** A realtime channel whose events are `Event`'s: `realtime: { channels: { board: channel(BoardEvent) } }`. */
export function channel<Event extends PayloadSchema>(events: Event): ChannelConfig<Event> {
  return { [payloadSchema]: events };
}

/** A product event whose props are `Props`: `analytics: { events: { 'list.shared': tracked<{ size: number }>() } }`. */
export function tracked<Props extends TrackProps = {}>(): TrackedConfig<NoInfer<Props>> {
  // NoInfer: inside `analytics.events`, `tracked()` would otherwise take its props from the
  // declaration's type (any props) instead of its default (none).
  return {};
}

/**
 * A feature flag: `flag()` is on or off (off by default); `flag({ variants:
 * ['control', 'cheap'] })` serves one of its variants (the first by default).
 */
export function flag<const Variant extends string = never>(
  options: { readonly variants?: readonly Variant[]; readonly description?: string } = {},
): FlagConfig<NoInfer<Variant>> {
  // NoInfer: `flag()` inside `flags` would otherwise take `string` variants from the declaration's type.
  return options;
}

// ---------------------------------------------------------------------------

/**
 * Manifest with defaults applied and derived fields normalized: what
 * deployments store. Decoding fills defaults for fields added since a stored
 * manifest was written, so earlier deployments keep decoding.
 */
export const ResolvedManifest = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  /** Listed in the public directory (prod only). Deployments recorded before it existed were. */
  listed: Schema.Boolean.pipe(orElse(true)),
  web: Schema.optional(WebSchema),
  /** Present when any queue, event subscription or cron exists. */
  worker: Schema.optional(WorkerSchema),
  /** `account` and `native` are absent from deployments recorded before them: off, and none. */
  auth: Schema.Struct({
    enabled: Schema.Boolean,
    required: Schema.Boolean,
    account: Schema.Boolean.pipe(orElse(false)),
    native: Schema.Array(Schema.String).pipe(orElse([])),
  }),
  db: Schema.Boolean,
  queues: Schema.Record(Schema.String, Schema.Struct(QueueFields)),
  events: Schema.Array(Schema.String),
  /**
   * Each event handler's own settings, by type. Absent from deployments
   * recorded before handlers had any. A field of its own, so clients that
   * know only `events` keep decoding manifests.
   */
  eventOptions: Schema.Record(Schema.String, HandlerSchema).pipe(orElse({})),
  crons: Schema.Record(Schema.String, CronScheduleSchema),
  /** Every store's name. */
  storage: Schema.Array(Schema.String),
  /**
   * Each store's options, by name. Absent from deployments recorded before
   * stores had any: those stores are private and kept until deleted. A field
   * of its own, so clients that know only `storage` keep decoding manifests.
   */
  storageOptions: Schema.Record(
    Schema.String,
    Schema.Struct({ public: Schema.Boolean, expireAfterDays: Schema.optional(Schema.Finite) }),
  ).pipe(orElse({})),
  secrets: Schema.Array(Schema.String),
  /** What each secret is for, where the config says. A field of its own, as `eventOptions` is. */
  secretDescriptions: Schema.Record(Schema.String, Schema.String).pipe(orElse({})),
  /** The JSON Schema of declared payloads (`PayloadSchemas`). Absent from deployments by older CLIs. */
  schemas: Schema.optional(PayloadSchemas),
  env: Schema.Record(Schema.String, Schema.String),
  /** Present when the stage has a channel namespace. `channels` are the declared patterns. */
  realtime: Schema.optional(
    Schema.Struct({ subscribe: RealtimeSubscribeSchema, channels: Schema.Array(Schema.String) }),
  ),
  /**
   * Present when the stage sends email. `dailyLimit` is the declared one (prod's); `keepBodies` is
   * absent from deployments recorded before bodies were kept, whose SDK keeps none.
   */
  email: Schema.optional(
    Schema.Struct({
      name: Schema.optional(Schema.String),
      dailyLimit: Schema.Finite,
      keepBodies: Schema.Boolean.pipe(orElse(false)),
    }),
  ),
  /**
   * Present when the stage has browser analytics: its declared event names,
   * and the share of sessions it records for replay (0: none).
   */
  analytics: Schema.optional(Schema.Struct({ events: Schema.Array(Schema.String), replay: Schema.Finite })),
  /** End-to-end encryption (`e2ee`). Absent from deployments recorded before it: off. */
  e2ee: Schema.Boolean.pipe(orElse(false)),
  /** Declared flags, by name: their variants, absent for on/off flags. */
  flags: Schema.Record(
    Schema.String,
    Schema.Struct({
      variants: Schema.optional(Schema.Array(Schema.String)),
      description: Schema.optional(Schema.String),
    }),
  ).pipe(orElse({})),
});
export type ResolvedManifest = typeof ResolvedManifest.Type;

/** The parts of a stage the console has pages for, when its live deployment declares them. */
export const STAGE_FEATURES = ['jobs', 'email', 'realtime', 'db', 'storage', 'analytics', 'flags'] as const;
export type StageFeature = (typeof STAGE_FEATURES)[number];

/** Which `STAGE_FEATURES` a deployment declares: the console's sidebar lists their pages. */
export function stageFeatures(m: ResolvedManifest): StageFeature[] {
  const has: Record<StageFeature, boolean> = {
    jobs: Object.keys(m.queues).length + m.events.length + Object.keys(m.crons).length > 0,
    email: m.email !== undefined,
    realtime: m.realtime !== undefined,
    db: m.db,
    storage: m.storage.length > 0,
    analytics: m.analytics !== undefined,
    flags: Object.keys(m.flags).length > 0,
  };
  return STAGE_FEATURES.filter((f) => has[f]);
}

const decodeManifest = Schema.decodeUnknownResult(ManifestSchema, { errors: 'all' });
const flattenIssues = SchemaIssue.makeFormatterStandardSchemaV1();

/**
 * The config's JSON form, validated and resolved, or every issue with it as
 * `path: message`. `parseManifest` (`@ericminassian/platform-core/parse-manifest`)
 * is its Effect form.
 */
export function checkManifest(input: unknown): Result.Result<ResolvedManifest, ReadonlyArray<string>> {
  return decodeManifest(input).pipe(
    Result.map(resolveManifest),
    Result.mapError((error) =>
      flattenIssues(error.issue).issues.map((i) => {
        const path = (i.path ?? []).map((p) => String(typeof p === 'object' ? p.key : p)).join('.');
        return `${path || '(root)'}: ${i.message}`;
      }),
    ),
  );
}

/** How a config's issues read in one message. */
export const manifestIssuesMessage = (issues: ReadonlyArray<string>): string =>
  `Invalid ${APP_CONFIG_FILE}:\n  - ${issues.join('\n  - ')}`;

export function resolveManifest(m: Manifest): ResolvedManifest {
  const eventOptions: ResolvedManifest['eventOptions'] = isEventList(m.events)
    ? Object.fromEntries(m.events.map((type) => [type, {}]))
    : m.events;
  const events = Object.keys(eventOptions);
  const needsWorker =
    Object.keys(m.queues).length > 0 || events.length > 0 || Object.keys(m.crons).length > 0;
  const worker = m.worker ?? (needsWorker ? Schema.decodeUnknownSync(WorkerSchema)({}) : undefined);
  const auth: ResolvedManifest['auth'] =
    typeof m.auth === 'boolean'
      ? { enabled: m.auth, required: false, account: false, native: [] }
      : {
          enabled: true,
          required: m.auth.required,
          account: m.auth.account,
          native: [...(m.auth.native?.callbacks ?? [])],
        };
  // Validation refused the removed queue settings, so only the current ones remain.
  const queues: ResolvedManifest['queues'] = Object.fromEntries(
    Object.entries(m.queues).map(([key, q]) => [
      key,
      {
        maxAttempts: q.maxAttempts,
        ...(q.concurrency !== undefined ? { concurrency: q.concurrency } : {}),
        ...(q.timeoutSeconds !== undefined ? { timeoutSeconds: q.timeoutSeconds } : {}),
        ...(q.memoryMb !== undefined ? { memoryMb: q.memoryMb } : {}),
        ...(q.logPayload !== undefined ? { logPayload: q.logPayload } : {}),
      },
    ]),
  );
  const email: ResolvedManifest['email'] =
    m.email === false
      ? undefined
      : {
          ...(m.email !== true && m.email.name ? { name: m.email.name } : {}),
          dailyLimit: (m.email !== true && m.email.dailyLimit) || EMAIL_DEFAULT_DAILY_LIMIT,
          keepBodies: m.email !== true && m.email.keepBodies === true,
        };
  const analytics: ResolvedManifest['analytics'] =
    m.analytics === false
      ? undefined
      : m.analytics === true
        ? { events: [], replay: 0 }
        : {
            events: Object.keys(m.analytics.events),
            replay: m.analytics.replay === true ? 1 : m.analytics.replay === false ? 0 : m.analytics.replay,
          };
  const flags: ResolvedManifest['flags'] = Object.fromEntries(
    Object.entries(m.flags).map(([name, f]) => [
      name,
      {
        ...(f.variants ? { variants: [...f.variants] } : {}),
        ...(f.description ? { description: f.description } : {}),
      },
    ]),
  );
  const crons: ResolvedManifest['crons'] = Object.fromEntries(
    Object.entries(m.crons).map(([key, c]) => [key, typeof c === 'string' ? { schedule: c } : c]),
  );
  const stores: Record<string, typeof StoreSchema.Type> = isStoreList(m.storage)
    ? Object.fromEntries(m.storage.map((name) => [name, { public: false }]))
    : m.storage;
  return {
    name: m.name,
    ...(m.description ? { description: m.description } : {}),
    listed: m.listed,
    ...(m.web ? { web: m.web } : {}),
    ...(worker ? { worker } : {}),
    auth,
    db: m.db,
    queues,
    events,
    eventOptions,
    crons,
    storage: Object.keys(stores),
    storageOptions: stores,
    secrets: isSecretList(m.secrets) ? [...new Set(m.secrets)] : Object.keys(m.secrets),
    secretDescriptions: isSecretList(m.secrets)
      ? {}
      : Object.fromEntries(
          Object.entries(m.secrets).flatMap(([name, s]) => (s.description ? [[name, s.description]] : [])),
        ),
    ...(m.schemas ? { schemas: m.schemas } : {}),
    env: m.env,
    ...(m.realtime
      ? { realtime: { subscribe: m.realtime.subscribe, channels: Object.keys(m.realtime.channels) } }
      : {}),
    ...(email ? { email } : {}),
    ...(analytics ? { analytics } : {}),
    e2ee: m.e2ee,
    flags,
  };
}

const isStoreList = (storage: Manifest['storage']): storage is readonly string[] => Array.isArray(storage);
const isSecretList = (secrets: Manifest['secrets']): secrets is readonly string[] => Array.isArray(secrets);
const isEventList = (events: Manifest['events']): events is readonly string[] => Array.isArray(events);

/** The stores the edge serves (`public: true`). */
export function publicStores(m: Pick<ResolvedManifest, 'storage' | 'storageOptions'>): string[] {
  return m.storage.filter((name) => m.storageOptions[name]?.public === true);
}

// ---------------------------------------------------------------------------
// Worker functions

const HANDLER_KINDS = ['queue', 'event', 'cron'] as const;
export type HandlerKind = (typeof HANDLER_KINDS)[number];

/** A queue, event or cron handler and the settings it runs with. */
export interface HandlerSettings {
  kind: HandlerKind;
  /** The queue or cron key, or the event type. */
  name: string;
  timeoutSeconds: number;
  memoryMb: number;
  /** Runs before its job is dead-lettered. */
  maxAttempts: number;
  /** Reserved concurrency of its function (queues that set `concurrency`). */
  concurrency?: number;
  /**
   * It sets its own memory, timeout or (a queue) concurrency, so it runs in a
   * function of its own (`names.handlerFunction`).
   */
  own: boolean;
}

type WorkerManifest = Pick<ResolvedManifest, 'worker' | 'queues' | 'eventOptions' | 'crons'>;

/** Each kind's handlers, by name, with what they set. */
const declaredHandlers = (
  m: WorkerManifest,
): Record<
  HandlerKind,
  {
    readonly [name: string]: HandlerConfig & {
      maxAttempts?: number | undefined;
      concurrency?: number | undefined;
    };
  }
> => ({
  queue: m.queues,
  event: m.eventOptions,
  cron: m.crons,
});

/** A handler's settings: its own, and the worker's for any it doesn't set. */
export function handlerSettings(m: WorkerManifest, kind: HandlerKind, name: string): HandlerSettings {
  const own = declaredHandlers(m)[kind][name] ?? {};
  // Reserved concurrency is per function, so a queue that caps it needs one to itself.
  const concurrency = kind === 'queue' ? own.concurrency : undefined;
  return {
    kind,
    name,
    timeoutSeconds: own.timeoutSeconds ?? m.worker?.timeoutSeconds ?? WORKER_TIMEOUT_SECONDS,
    memoryMb: own.memoryMb ?? m.worker?.memoryMb ?? WORKER_MEMORY_MB,
    maxAttempts: own.maxAttempts ?? DEFAULT_ATTEMPTS[kind],
    ...(concurrency !== undefined ? { concurrency } : {}),
    own: own.timeoutSeconds !== undefined || own.memoryMb !== undefined || concurrency !== undefined,
  };
}

/** Every queue, event and cron handler with its settings. */
export function workerHandlers(m: WorkerManifest): HandlerSettings[] {
  const declared = declaredHandlers(m);
  return HANDLER_KINDS.flatMap((kind) =>
    Object.keys(declared[kind]).map((name) => handlerSettings(m, kind, name)),
  );
}

/**
 * `JobBindings.unlogged`: the handlers whose payloads stay out of the log, each as it says or else as
 * the worker does, and `invoke` when the worker says so (its direct jobs have no settings of their own).
 * Not crons: they're given nothing, and a function's environment, which this goes in, holds 4 KB.
 */
export function unloggedHandlers(m: WorkerManifest): string[] {
  const declared = declaredHandlers(m);
  const byDefault = m.worker?.logPayload ?? true;
  const unlogged = (['queue', 'event'] as const).flatMap((kind) =>
    Object.entries(declared[kind]).flatMap(([name, h]) =>
      (h.logPayload ?? byDefault) ? [] : [handlerKey(kind, name)],
    ),
  );
  return byDefault ? unlogged : [...unlogged, 'invoke'];
}

/** The handlers that run in functions of their own. The worker's function runs the rest. */
export function ownFunctionHandlers(m: WorkerManifest): HandlerSettings[] {
  return workerHandlers(m).filter((h) => h.own);
}

/** The Lambda function a handler runs in: its own, or the worker's. */
export function handlerFunctionName(
  app: string,
  stage: string,
  m: WorkerManifest,
  kind: HandlerKind,
  name: string,
): string {
  return handlerSettings(m, kind, name).own
    ? names.handlerFunction(app, stage, kind, name)
    : names.workerFunction(app, stage);
}
