import type { ManifestChange } from './api.ts';
import { EMAIL_DEFAULT_DAILY_LIMIT } from './email.ts';
import { DEFAULT_ATTEMPTS } from './jobs.ts';
import type { HandlerConfig, HandlerKind, ResolvedManifest } from './manifest.ts';
import { WEB_REQUEST_MEMORY_MB } from './web-compute.ts';

/**
 * How a value reads, and whether it's what the config gets without asking for it: something added or
 * removed is described only by what was chosen for it.
 */
interface Said {
  readonly text: string;
  readonly unset?: boolean;
}
const said = (text: string, unset = false): Said => ({ text, unset });

const VALUE_MAX_CHARS = 200;
const short = (s: string) => (s.length <= VALUE_MAX_CHARS ? s : `${s.slice(0, VALUE_MAX_CHARS - 1)}…`);
const onOff = (on: boolean) => said(on ? 'on' : 'off', !on);
const joined = (parts: readonly Said[]) =>
  parts.length ? { text: short(parts.map((p) => p.text).join(' · ')) } : undefined;

/** A thing's parts, in the same order each time: a change says only those that differ. */
type Parts = readonly Said[];
type Things = Readonly<Record<string, Parts>>;

const handler = (
  kind: HandlerKind,
  h: HandlerConfig & { readonly maxAttempts?: number | undefined; readonly concurrency?: number | undefined },
  /** Whether the worker logs them for handlers that don't say. */
  logsPayloads: boolean,
): Parts => {
  const attempts = h.maxAttempts ?? DEFAULT_ATTEMPTS[kind];
  return [
    said(attempts === 1 ? '1 attempt' : `${attempts} attempts`, attempts === DEFAULT_ATTEMPTS[kind]),
    h.timeoutSeconds === undefined ? said('default timeout', true) : said(`${h.timeoutSeconds}s timeout`),
    h.memoryMb === undefined ? said('default memory', true) : said(`${h.memoryMb} MB`),
    h.concurrency === undefined ? said('any number at once', true) : said(`${h.concurrency} at once`),
    (h.logPayload ?? logsPayloads)
      ? said('payloads logged', true)
      : said('payloads not logged', h.logPayload === undefined),
  ];
};

const each = <V>(record: Readonly<Record<string, V>>, parts: (value: V) => Parts): Things =>
  Object.fromEntries(Object.entries(record).map(([name, value]) => [name, parts(value)]));
const named = (list: readonly string[]): Things => Object.fromEntries(list.map((name) => [name, []]));

const logsPayloads = (m: ResolvedManifest) => m.worker?.logPayload ?? true;

const things = (m: ResolvedManifest): Record<Exclude<ManifestChange['what'], 'env' | 'setting'>, Things> => ({
  queue: each(m.queues, (q) => handler('queue', q, logsPayloads(m))),
  event: Object.fromEntries(
    m.events.map((type) => [type, handler('event', m.eventOptions[type] ?? {}, logsPayloads(m))]),
  ),
  cron: each(m.crons, (c) => [
    said(c.timezone ? `${c.schedule} ${c.timezone}` : c.schedule),
    ...handler('cron', c, logsPayloads(m)),
  ]),
  store: Object.fromEntries(
    m.storage.map((name) => {
      const { public: open = false, expireAfterDays: days } = m.storageOptions[name] ?? {};
      return [
        name,
        [
          said(open ? 'public' : 'private'),
          days === undefined
            ? said('kept until deleted', true)
            : said(`deleted after ${days === 1 ? '1 day' : `${days} days`}`),
        ],
      ];
    }),
  ),
  channel: named(m.realtime?.channels ?? []),
  flag: each(m.flags, (f) => [f.variants ? said(f.variants.join(', ')) : said('on or off', true)]),
  secret: named(m.secrets),
});

/**
 * Settings by path. One that needs something the app doesn't have (`web.compute` without a server) is absent.
 */
function settings(m: ResolvedManifest): Record<string, Said | undefined> {
  const { web, worker, auth, email, analytics } = m;
  const server = web?.server ? web : undefined;
  return {
    listed: said(m.listed ? 'on' : 'off', m.listed),
    'web.server': web?.server ? said(web.server) : undefined,
    'web.static': web?.static ? said(web.static) : undefined,
    'web.spa': web?.static ? said(web.spa ? 'on' : 'off', web.spa) : undefined,
    'web.serverRoutes':
      server?.static !== undefined
        ? said(server.serverRoutes.join(', '), server.serverRoutes.join() === '/api/')
        : undefined,
    'web.compute': server && said(server.compute, server.compute === 'auto'),
    'web.memoryMb': server && said(`${server.memoryMb} MB`, server.memoryMb === WEB_REQUEST_MEMORY_MB),
    'web.timeoutSeconds': server && said(`${server.timeoutSeconds}s`, server.timeoutSeconds === 30),
    'web.concurrency': server && said(`${server.concurrency}`, server.concurrency === 64),
    'web.maxEnvironments':
      server?.maxEnvironments === undefined ? undefined : said(`${server.maxEnvironments}`),
    'web.reservedConcurrency':
      server?.reservedConcurrency === undefined ? undefined : said(`${server.reservedConcurrency}`),
    ...Object.fromEntries(
      Object.entries(web?.headers ?? {}).map(([name, value]) => [`web.headers.${name}`, said(value)]),
    ),
    'worker.entry': worker && said(worker.entry, worker.entry === 'src/worker.ts'),
    'worker.memoryMb': worker && said(`${worker.memoryMb} MB`, worker.memoryMb === 512),
    'worker.timeoutSeconds': worker && said(`${worker.timeoutSeconds}s`, worker.timeoutSeconds === 60),
    'worker.logPayload': worker && said(logsPayloads(m) ? 'on' : 'off', logsPayloads(m)),
    auth: onOff(auth.enabled),
    'auth.required': auth.enabled ? onOff(auth.required) : undefined,
    'auth.account': auth.enabled ? onOff(auth.account) : undefined,
    'auth.native.callbacks': auth.native.length ? said(auth.native.join(', ')) : undefined,
    db: onOff(m.db),
    'realtime.subscribe': m.realtime && said(m.realtime.subscribe, m.realtime.subscribe === 'public'),
    email: onOff(email !== undefined),
    'email.name': email?.name ? said(email.name) : undefined,
    'email.dailyLimit':
      email && said(`${email.dailyLimit} a day`, email.dailyLimit === EMAIL_DEFAULT_DAILY_LIMIT),
    'email.keepBodies': email && onOff(email.keepBodies),
    analytics: onOff(analytics !== undefined),
    'analytics.events': analytics?.events.length ? said(analytics.events.join(', ')) : undefined,
    'analytics.replay':
      analytics &&
      said(
        analytics.replay === 0 ? 'off' : `${Number((analytics.replay * 100).toFixed(2))}% of sessions`,
        analytics.replay === 0,
      ),
    e2ee: onOff(m.e2ee),
  };
}

function difference(
  what: ManifestChange['what'],
  name: string,
  was: Parts | undefined,
  is: Parts | undefined,
): ManifestChange[] {
  const chosen = (parts: Parts) => joined(parts.filter((p) => !p.unset))?.text;
  if (!was) {
    const after = chosen(is ?? []);
    return [{ change: 'added', what, name, ...(after ? { after } : {}) }];
  }
  if (!is) {
    const before = chosen(was);
    return [{ change: 'removed', what, name, ...(before ? { before } : {}) }];
  }
  const differsFrom = (other: Parts) => (part: Said, i: number) => part.text !== other[i]?.text;
  const before = joined(was.filter(differsFrom(is)))?.text;
  const after = joined(is.filter(differsFrom(was)))?.text;
  return before === undefined && after === undefined
    ? []
    : [{ change: 'changed', what, name, ...(before ? { before } : {}), ...(after ? { after } : {}) }];
}

const keysOf = (...records: ReadonlyArray<Readonly<Record<string, unknown>>>) => [
  ...new Set(records.flatMap(Object.keys)),
];

/**
 * How `next`'s config differs from `prev`'s, for a deployment's page: what was added, removed and
 * changed, each as short text. It leaves out what changes nothing on the stage (`web.build`,
 * `web.dev`, descriptions, payload schemas), and never says an `env` value.
 */
export function manifestChanges(prev: ResolvedManifest, next: ResolvedManifest): ManifestChange[] {
  const was = things(prev);
  const is = things(next);
  const wasSet = settings(prev);
  const isSet = settings(next);
  return [
    ...(Object.keys(is) as Array<keyof typeof is>).flatMap((what) =>
      keysOf(is[what], was[what]).flatMap((name) => difference(what, name, was[what][name], is[what][name])),
    ),
    ...keysOf(next.env, prev.env).flatMap((name): ManifestChange[] => {
      const [before, after] = [prev.env[name], next.env[name]];
      if (before === after) return [];
      return [
        {
          change: before === undefined ? 'added' : after === undefined ? 'removed' : 'changed',
          what: 'env',
          name,
        },
      ];
    }),
    ...keysOf(isSet, wasSet).flatMap((name) => {
      const [before, after] = [wasSet[name], isSet[name]];
      if (!before && !after) return [];
      // One that comes or goes with the rest of its section says something only when it was chosen.
      if ((!before || !after) && (before ?? after)?.unset) return [];
      return difference('setting', name, before && [before], after && [after]);
    }),
  ];
}
