/**
 * DESIGN.md's example `plat.config.ts`, annotated: point at or focus a line
 * and the panel says what it makes in AWS for a stage, named by core's
 * `names`, and what that costs at rest (the design's cost model). The
 * config is built with core's own helpers and checked with `parseManifest`,
 * what `plat deploy` and the API run, and every annotated path must exist
 * in it, or the page fails to build.
 */
import { Segmented } from '@ericminassian/platform-control-plane/ui/segmented.tsx';
import {
  channel,
  defineApp,
  emailDailyLimit,
  emailDomain,
  emailFromAddress,
  event,
  flag,
  ManifestError,
  MIN_SDK_VERSION,
  names,
  parseManifest,
  platformNames,
  queue,
  stageHost,
  telemetryKeys,
  tracked,
  webComputeFor,
} from '@ericminassian/platform-core';
import { cn } from 'cn';
import { CircleCheck, CircleX } from 'lucide-react';
import { type KeyboardEvent, useId, useMemo, useRef, useState } from 'react';
import generated from '../../generated/architecture.json';
import type { ArchitectureData } from '../architecture/model.ts';
import { Inline } from '../inline.tsx';
import { type BlockId, BLOCKS, blockUrl, CONFIG_URL, configUrl } from '../site-links.ts';

const data = generated as unknown as ArchitectureData;

// ---------------------------------------------------------------------------
// The config: DESIGN.md's example, built with the helpers an app imports, and the source an author writes.

const CONFIG = defineApp({
  name: 'todo',
  description: 'Shared todo lists',
  web: {
    server: 'src/server.ts',
    static: 'web/dist',
    build: 'pnpm --dir web build',
    dev: { command: 'pnpm --dir web dev' },
    spa: true,
    serverRoutes: ['/api/'],
    compute: 'auto',
  },
  auth: true,
  db: true,
  worker: { timeoutSeconds: 120, memoryMb: 1024 },
  queues: { emails: queue({ maxAttempts: 3 }) },
  events: { 'todo.created': event() },
  crons: {
    cleanup: '0 3 * * *',
    listen: { schedule: 'rate(1 minute)', memoryMb: 256, timeoutSeconds: 90 },
  },
  storage: { uploads: {}, exports: { public: true, expireAfterDays: 7 } },
  secrets: ['STRIPE_KEY'],
  env: { FEATURE_X: 'on' },
  realtime: { subscribe: 'signed-in', channels: { 'user/*': channel() } },
  email: { name: 'Todo', dailyLimit: 500 },
  analytics: { events: { 'todo.completed': tracked() }, replay: 0.25 },
  flags: { 'new-board': flag(), pricing: flag({ variants: ['control', 'cheap'] }) },
});

/** Each line, and the field it belongs to: a path into CONFIG, or one of the parts around it. */
const SOURCE: ReadonlyArray<readonly [field: string, line: string]> = [
  ['imports', 'import {'],
  ['imports', '  channel, defineApp, event, flag, queue, tracked,'],
  ['imports', "} from '@ericminassian/platform/config';"],
  ['imports', 'import type {'],
  ['imports', '  EmailJob, TodoChanged, TodoCreated,'],
  ['imports', "} from './src/domain.ts';"],
  ['', ''],
  ['defineApp', 'const app = defineApp({'],
  ['name', "  name: 'todo',"],
  ['description', "  description: 'Shared todo lists',"],
  ['web', '  web: {'],
  ['web.server', "    server: 'src/server.ts',"],
  ['web.static', "    static: 'web/dist',"],
  ['web.build', "    build: 'pnpm --dir web build',"],
  ['web.dev', "    dev: { command: 'pnpm --dir web dev' },"],
  ['web.spa', '    spa: true,'],
  ['web.serverRoutes', "    serverRoutes: ['/api/'],"],
  ['web.compute', "    compute: 'auto',"],
  ['', '  },'],
  ['auth', '  auth: true,'],
  ['db', '  db: true,'],
  ['worker', '  worker: { timeoutSeconds: 120, memoryMb: 1024 },'],
  ['queues.emails', '  queues: {'],
  ['queues.emails', '    emails: queue<EmailJob>({ maxAttempts: 3 }),'],
  ['queues.emails', '  },'],
  ['events.todo.created', "  events: { 'todo.created': event<TodoCreated>() },"],
  ['crons.cleanup', '  crons: {'],
  ['crons.cleanup', "    cleanup: '0 3 * * *',"],
  ['crons.listen', '    listen: {'],
  ['crons.listen', "      schedule: 'rate(1 minute)',"],
  ['crons.listen', '      memoryMb: 256,'],
  ['crons.listen', '      timeoutSeconds: 90,'],
  ['crons.listen', '    },'],
  ['', '  },'],
  ['storage.uploads', '  storage: {'],
  ['storage.uploads', '    uploads: {},'],
  ['storage.exports', '    exports: { public: true, expireAfterDays: 7 },'],
  ['', '  },'],
  ['secrets', "  secrets: ['STRIPE_KEY'],"],
  ['env', "  env: { FEATURE_X: 'on' },"],
  ['realtime', '  realtime: {'],
  ['realtime', "    subscribe: 'signed-in',"],
  ['realtime.channels', "    channels: { 'user/*': channel<TodoChanged>() },"],
  ['', '  },'],
  ['email', "  email: { name: 'Todo', dailyLimit: 500 },"],
  ['analytics', '  analytics: {'],
  ['analytics', "    events: { 'todo.completed': tracked<{ list: string }>() },"],
  ['analytics', '    replay: 0.25,'],
  ['analytics', '  },'],
  ['flags', '  flags: {'],
  ['flags', "    'new-board': flag(),"],
  ['flags', "    pricing: flag({ variants: ['control', 'cheap'] }),"],
  ['flags', '  },'],
  ['', '});'],
  ['', 'export default app;'],
  ['', ''],
  ['register', "declare module '@ericminassian/platform/config' {"],
  ['register', '  interface Register {'],
  ['register', '    app: typeof app;'],
  ['register', '  }'],
  ['register', '}'],
];

/** Fields that annotate the code around the config rather than a path in it. */
const AROUND = new Set(['imports', 'defineApp', 'register', '']);

/** `events.todo.created` → CONFIG.events['todo.created']: the first segment is a field, the rest one key. */
function lookup(path: string): unknown {
  const [top, ...rest] = path.split('.');
  const field = (CONFIG as Record<string, unknown>)[top!];
  return rest.length ? (field as Record<string, unknown> | undefined)?.[rest.join('.')] : field;
}

interface Run {
  readonly field: string;
  /** Its lines, from 1. */
  readonly lines: ReadonlyArray<readonly [n: number, text: string]>;
}

/** The lines in runs of one field each; a field is one run, so it's one stop for the keyboard. */
const RUNS: readonly Run[] = SOURCE.reduce<Run[]>((runs, [field, text], i) => {
  const last = runs.at(-1);
  if (last && last.field === field) (last.lines as Array<readonly [number, string]>).push([i + 1, text]);
  else runs.push({ field, lines: [[i + 1, text]] });
  return runs;
}, []);

// The annotations can't drift from the example: a field split in two, or one that isn't in the config, stops the build.
for (const run of RUNS) {
  if (!run.field) continue;
  if (RUNS.filter((r) => r.field === run.field).length > 1)
    throw new Error(`ConfigAnatomy: ${run.field} is in two places in the source`);
  if (!AROUND.has(run.field) && lookup(run.field) === undefined)
    throw new Error(`ConfigAnatomy: ${run.field} isn't in the example config`);
}

const RESULT = (() => {
  try {
    return { manifest: parseManifest(JSON.parse(JSON.stringify(CONFIG))) };
  } catch (e) {
    return { issues: e instanceof ManifestError ? e.issues : [String(e)] };
  }
})();

// ---------------------------------------------------------------------------
// What each field makes for a stage.

interface Note {
  /** What it is, a sentence or two. */
  readonly text: string;
  /** What it makes in AWS: label and name. */
  readonly creates: ReadonlyArray<readonly [label: string, name: string]>;
  /** What that costs while nothing happens. */
  readonly rest?: string;
  readonly block?: BlockId;
}

const APP = CONFIG.name;
const DOMAIN = data.platform.domain;
const ZONE = data.platform.zone;
const REGION = data.platform.region;
const bucket = (of: (account: string, region: string) => string) => of('<account>', REGION);
const retention = (stage: string) =>
  stage === 'prod' ? data.platform.logRetentionDays.prod : data.platform.logRetentionDays.other;
const analyticsRetention = (stage: string) =>
  stage === 'prod' ? data.platform.analyticsRetentionDays.prod : data.platform.analyticsRetentionDays.other;

function notes(stage: string): Record<string, Note> {
  const base = names.base(APP, stage);
  const choice = webComputeFor({ setting: CONFIG.web.compute, stage, sdk: MIN_SDK_VERSION });
  const mode = 'compute' in choice ? choice.compute : 'request';
  return {
    imports: {
      text: "The helpers come from the SDK's `@ericminassian/platform/config`. The types are the app's own, so the SDK checks every queue body, event detail and channel event against them.",
      creates: [],
    },
    defineApp: {
      text: '`plat` bundles this file, imports it and validates the default export’s JSON form with `parseManifest`, the check the API runs too. `plat build` writes it to `manifest.json`, so the control plane never runs app code.',
      creates: [],
    },
    register: {
      text: "Hands the literal config to the SDK's types, so a misspelled queue or store, a wrong body or a missing worker handler fails `tsc`.",
      creates: [],
    },
    name: {
      text: `The app's name, and the start of every name its stages get: everything this stage owns is named after \`${base}\` and tagged, so the engine finds it again with no state file.`,
      creates: [
        ['Host', stageHost(APP, stage, DOMAIN)],
        ['Base name', base],
      ],
      rest: 'Nothing: a name.',
    },
    description: {
      text: 'Shown in the public directory of apps; `listed: false` keeps an app out of it.',
      creates: [],
    },
    web: {
      text: 'What the app serves: a server, a static build, or both. A stage with either gets a route at the edge.',
      creates: [['Route', `${stageHost(APP, stage, DOMAIN)} in ${platformNames.keyValueStore}`]],
      rest: 'Nothing: a KeyValueStore entry.',
      block: 'web',
    },
    'web.server': {
      text: `The app's \`toFetchHandler(layer)\`, bundled with the SDK's \`serve\`. One bundle runs either way; this stage runs ${mode} mode${stage === 'prod' ? ' at first' : ''}.`,
      creates: [
        mode === 'request'
          ? ['Function, request mode', names.requestFunction(APP, stage)]
          : ['Web Function, instance mode', names.webFunction(APP, stage)],
        ['Aliases or endpoints', names.webEndpoints().join(', ')],
        ['Logs', `${names.logGroup(APP, stage, 'web')}, kept ${retention(stage)} days`],
      ],
      rest: '$0. Request mode bills each request; an instance-mode environment lives only until about 290 s after its last one.',
      block: 'web',
    },
    'web.static': {
      text: "The build's output. Each deployment's files go under a prefix of their own, so the live one keeps serving while a deploy uploads the next.",
      creates: [
        [
          'Static files',
          `s3://${bucket(platformNames.sitesBucket)}/${names.sitePrefix(APP, stage, '<deployment>')}/`,
        ],
      ],
      rest: 'S3 storage for the files.',
      block: 'web',
    },
    'web.build': {
      text: '`plat build` runs it, then zips what it wrote to `web.static`.',
      creates: [],
    },
    'web.dev': {
      text: '`plat dev` runs it beside the local router, on `$PLATFORM_DEV_WEB_PORT`.',
      creates: [],
    },
    'web.spa': {
      text: 'A path that names no file gets `index.html`, so the app routes in the browser.',
      creates: [['Route record', 'spa: 1']],
      block: 'web',
    },
    'web.serverRoutes': {
      text: 'Paths under these prefixes go to the server; everything else is a file. `/__platform/` always belongs to the platform.',
      creates: [['Route record', "r: ['/api/']"]],
      block: 'web',
    },
    'web.compute': {
      text: '`auto` lets the platform choose: previews run request mode, and prod starts there; a daily chooser moves prod once the other mode costs at least 25% less three days running.',
      creates: [['This stage', `${mode} mode`]],
      block: 'web',
    },
    auth: {
      text: 'Sign-in through the one user pool every app shares, so one account works across apps. The SDK serves `/__platform/auth/*` and keeps the session in HttpOnly cookies.',
      creates: [['App client', `${names.userPoolClient(APP, stage)} in ${platformNames.userPool}`]],
      rest: 'Free up to 10,000 monthly active users.',
      block: 'auth',
    },
    db: {
      text: 'One table for every collection, declared in code with `Db.collection()`, so a new collection needs no deploy.',
      creates: [['Table', names.table(APP, stage)]],
      rest: 'On demand: nothing but the data it holds.',
      block: 'database',
    },
    worker: {
      text: 'The settings every queue, event and cron handler runs with, unless it sets its own. One function runs them all.',
      creates: [
        ['Function', names.workerFunction(APP, stage)],
        ['Logs', `${names.logGroup(APP, stage, 'worker')}, kept ${retention(stage)} days`],
      ],
      rest: '$0: invoked only when a job runs.',
      block: 'jobs',
    },
    'queues.emails': {
      text: 'A send is an async invoke of the worker, with no SQS queue to poll. A failed run is retried with backoff, 3 attempts here, then dead-lettered.',
      creates: [
        ['Runs in', names.workerFunction(APP, stage)],
        ['Retries', `_q-emails-… in ${names.scheduleGroup(APP, stage)}`],
        ['Dead letters', names.deadLetters(APP, stage)],
      ],
      rest: '$0. A message is an invocation; retries are one-shot schedules.',
      block: 'jobs',
    },
    'events.todo.created': {
      text: "Events of this type published on the stage's bus invoke the worker through a rule.",
      creates: [
        ['Bus', names.eventBus(APP, stage)],
        ['Rule', names.eventRule(APP, stage, 'todo.created')],
      ],
      rest: '$0 until an event is published.',
      block: 'jobs',
    },
    'crons.cleanup': {
      text: 'A 5-field UTC cron, run by a schedule in the stage’s group.',
      creates: [['Schedule', `${names.schedule('cleanup')} in ${names.scheduleGroup(APP, stage)}`]],
      rest: '$0 between runs.',
      block: 'jobs',
    },
    'crons.listen': {
      text: 'This cron sets its own memory and timeout, so it runs in a function of its own: the same bundle, environment and log group.',
      creates: [
        ['Function', names.handlerFunction(APP, stage, 'cron', 'listen')],
        ['Schedule', `${names.schedule('listen')} in ${names.scheduleGroup(APP, stage)}`],
      ],
      rest: '$0 between runs.',
      block: 'jobs',
    },
    'storage.uploads': {
      text: 'A private store under the stage’s prefix of the shared bucket, reached through presigned URLs.',
      creates: [
        [
          'Store',
          `s3://${bucket(platformNames.storageBucket)}/${names.storagePrefix(APP, stage, 'uploads')}`,
        ],
      ],
      rest: 'S3 storage for the files.',
      block: 'storage',
    },
    'storage.exports': {
      text: 'A public store, served by the edge at `/__platform/storage/exports/<key>` with no server in the path. A daily job deletes files not written for 7 days.',
      creates: [
        [
          'Store',
          `s3://${bucket(platformNames.storageBucket)}/${names.publicStoragePrefix(APP, stage, 'exports')}`,
        ],
        ['Route record', "p: ['exports']"],
      ],
      rest: 'S3 storage, plus a GET for each file the edge hasn’t cached.',
      block: 'storage',
    },
    secrets: {
      text: 'Set with `plat secrets set`; the SDK reads them at runtime. A name not declared here is refused.',
      creates: [['Parameter', `${names.secretsPath(APP, stage)}STRIPE_KEY`]],
      rest: 'Nothing: a standard SSM parameter.',
      block: 'secrets',
    },
    env: {
      text: 'Plain values, set as environment variables on the server’s and worker’s functions.',
      creates: [],
      block: 'secrets',
    },
    realtime: {
      text: 'Live updates to browsers. `signed-in`: browsers subscribe with the SDK’s short-lived tokens, which the platform’s authorizer checks.',
      creates: [
        ['Namespace', `${names.realtimeNamespace(APP, stage)} in ${platformNames.realtimeApi}`],
        ['Route record', `rt: { n: '${names.realtimeNamespace(APP, stage)}', m: 's' }`],
      ],
      rest: '$0 at rest.',
      block: 'realtime',
    },
    'realtime.channels': {
      text: 'The channels the server and worker may publish to and browsers may subscribe to. A `user/<id>` channel belongs to that user alone.',
      creates: [],
      block: 'realtime',
    },
    email: {
      text: 'Mail from the app’s own address, through an SES tenant of its own, counted against a daily limit of recipients.',
      creates: [
        ['Sender', emailFromAddress(APP, stage, emailDomain(ZONE))],
        ['Tenant', names.emailTenant(APP, stage)],
        ['Recipients a day', emailDailyLimit(stage, CONFIG.email.dailyLimit).toLocaleString('en-US')],
      ],
      rest: '$0 at rest; 1,000 tenants are included.',
      block: 'email',
    },
    analytics: {
      text: 'Every page gets the analytics agent at deploy, for views, Web Vitals, errors and sessions; `replay: 0.25` records a quarter of sessions.',
      creates: [
        ['Logs', `${names.logGroup(APP, stage, 'browser')}, kept ${analyticsRetention(stage)} days`],
        ['Route record', 'an: { r: 0.25 }'],
      ],
      rest: '$0 at rest.',
      block: 'analytics',
    },
    flags: {
      text: 'Set per stage from the console or `plat flags`, with no deploy.',
      creates: [['Document', `${telemetryKeys.flags(APP, stage)} in ${platformNames.telemetryTable}`]],
      rest: 'Nothing at rest; a server reads its flags every 30 s while it serves.',
      block: 'flags',
    },
  };
}

// ---------------------------------------------------------------------------
// TypeScript, colored as the site's code blocks are (GitHub's themes).

const TOKEN =
  /(\/\/[^\n]*)|('(?:[^'\\\n]|\\.)*')|\b(import|type|from|const|export|default|declare|module|interface|typeof)\b|\b(true|false|\d+(?:\.\d+)?)\b|\b([A-Za-z_]\w*)(?=\s*[<(])/g;
const TONE = {
  c: '[color:light-dark(#6e7781,#8b949e)]',
  s: '[color:light-dark(#0a3069,#a5d6ff)]',
  k: '[color:light-dark(#cf222e,#ff7b72)]',
  n: '[color:light-dark(#0550ae,#79c0ff)]',
  f: '[color:light-dark(#8250df,#d2a8ff)]',
} as const;

function highlight(line: string) {
  const out: Array<string | { tone: keyof typeof TONE; text: string }> = [];
  let last = 0;
  for (const m of line.matchAll(TOKEN)) {
    if (m.index > last) out.push(line.slice(last, m.index));
    const tone = m[1] ? 'c' : m[2] ? 's' : m[3] ? 'k' : m[4] ? 'n' : 'f';
    out.push({ tone, text: m[0] });
    last = m.index + m[0].length;
  }
  out.push(line.slice(last));
  return out.map((p, i) =>
    typeof p === 'string' ? (
      p
    ) : (
      <span key={i} className={TONE[p.tone]}>
        {p.text}
      </span>
    ),
  );
}

// ---------------------------------------------------------------------------

const STAGES = [
  { value: 'prod', label: 'prod' },
  { value: 'pr-12', label: 'pr-12' },
] as const;

/** The fields in order: where Up and Down go. */
const STOPS = RUNS.filter((r) => r.field).map((r) => r.field);

export default function ConfigAnatomy() {
  const id = useId();
  const [stage, setStage] = useState<'prod' | 'pr-12'>('prod');
  const [picked, setPicked] = useState('web.server');
  const [hovered, setHovered] = useState<string | undefined>();
  const code = useRef<HTMLDivElement>(null);
  const field = hovered ?? picked;
  const all = useMemo(() => notes(stage), [stage]);
  const note = all[field]!;
  const blockOf = note.block;

  const onKey = (e: KeyboardEvent<HTMLDivElement>, from: string) => {
    const at = STOPS.indexOf(from);
    const to =
      e.key === 'ArrowDown'
        ? STOPS[at + 1]
        : e.key === 'ArrowUp'
          ? STOPS[at - 1]
          : e.key === 'Home'
            ? STOPS[0]
            : e.key === 'End'
              ? STOPS.at(-1)
              : undefined;
    if (to === undefined) return;
    e.preventDefault();
    code.current?.querySelector<HTMLElement>(`[data-field="${to}"]`)?.focus();
  };

  return (
    <div className="not-prose @container my-8 overflow-clip rounded-xl border bg-background">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2 @xl:px-4">
        <div className="flex min-w-0 items-center gap-3">
          <span className="font-mono text-[13px] font-medium">plat.config.ts</span>
          {'manifest' in RESULT ? (
            <span className="inline-flex items-center gap-1 text-xs text-ok">
              <CircleCheck aria-hidden className="size-3.5" />
              <span>
                <code className="font-mono">parseManifest</code> accepts it
              </span>
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 text-xs text-bad">
              <CircleX aria-hidden className="size-3.5" />
              {RESULT.issues.join('; ')}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <span className="text-xs text-subtle">Stage</span>
          <Segmented label="Stage" size="xs" value={stage} onChange={setStage} options={STAGES} />
        </div>
      </div>

      <div className="grid @2xl:grid-cols-[minmax(0,1fr)_15.5rem]">
        <div
          ref={code}
          role="group"
          aria-label="plat.config.ts, a line per field: arrow keys move between fields"
          className="overflow-x-auto py-3 font-mono text-[12px] leading-5 @2xl:border-r"
          onMouseLeave={() => setHovered(undefined)}
        >
          {RUNS.map((run) => {
            const lines = run.lines.map(([n, text]) => (
              <div key={n} className="grid grid-cols-[2.25rem_minmax(0,1fr)] pr-4 whitespace-pre">
                <span aria-hidden className="pr-3 text-right text-subtle select-none">
                  {n}
                </span>
                <span>{highlight(text)}</span>
              </div>
            ));
            if (!run.field)
              return (
                <div key={run.lines[0]![0]} className="border-l-2 border-transparent">
                  {lines}
                </div>
              );
            const f = run.field;
            const on = f === field;
            return (
              <div
                key={f}
                data-field={f}
                role="button"
                tabIndex={f === picked ? 0 : -1}
                aria-pressed={f === picked}
                aria-label={AROUND.has(f) ? f : `${f}: ${run.lines.map(([, t]) => t.trim()).join(' ')}`}
                onClick={() => setPicked(f)}
                onFocus={() => setPicked(f)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    setPicked(f);
                  } else onKey(e, f);
                }}
                onMouseEnter={() => setHovered(f)}
                className={cn(
                  'cursor-default border-l-2 border-transparent outline-hidden transition-colors hover:bg-muted focus-visible:bg-accent',
                  on && 'border-info bg-accent hover:bg-accent',
                )}
              >
                {lines}
              </div>
            );
          })}
        </div>

        <aside
          aria-labelledby={`${id}-title`}
          className="sticky bottom-0 z-[1] max-h-[48vh] overflow-y-auto border-t bg-background p-4 shadow-[0_-8px_16px_-12px_rgb(0_0_0/0.25)] @2xl:top-16 @2xl:bottom-auto @2xl:max-h-none @2xl:self-start @2xl:border-t-0 @2xl:shadow-none"
        >
          <div className="grid gap-3" aria-live="polite">
            <div className="flex items-baseline justify-between gap-2">
              <h3 id={`${id}-title`} className="font-mono text-[13px] font-semibold">
                {AROUND.has(field)
                  ? field === 'imports'
                    ? 'imports'
                    : field === 'register'
                      ? 'Register'
                      : 'defineApp'
                  : field}
              </h3>
              {!AROUND.has(field) && (
                <a
                  href={configUrl(field)}
                  className="shrink-0 text-xs text-muted-foreground hover:text-foreground hover:underline"
                >
                  Reference
                </a>
              )}
            </div>
            <p className="text-[13px] leading-relaxed text-pretty text-muted-foreground">
              <Inline styled text={note.text} />
            </p>
            <div className="grid gap-1.5">
              <h4 className="text-xs font-medium text-subtle">
                In <span className="font-mono">{names.base(APP, stage)}</span>
              </h4>
              {note.creates.length ? (
                <dl className="grid gap-1.5">
                  {note.creates.map(([label, value]) => (
                    <div
                      key={label}
                      className="arrive grid gap-0.5 rounded-md border bg-muted/50 px-2.5 py-1.5"
                    >
                      <dt className="text-[11.5px] text-subtle">{label}</dt>
                      <dd className="font-mono text-[12px] leading-[1.15rem] break-all">{value}</dd>
                    </div>
                  ))}
                </dl>
              ) : (
                <p className="text-[13px] text-subtle">Nothing in AWS.</p>
              )}
            </div>
            {note.rest && (
              <p className="text-[13px] leading-relaxed">
                <span className="text-subtle">At rest </span>
                <Inline styled text={note.rest} />
              </p>
            )}
            {blockOf && (
              <a
                href={blockUrl(blockOf)}
                className="text-xs text-muted-foreground hover:text-foreground hover:underline"
              >
                The {BLOCKS[blockOf]} guide
              </a>
            )}
          </div>
        </aside>
      </div>
      <p className="border-t px-3 py-2 text-xs text-subtle @xl:px-4">
        Every field is in the{' '}
        <a
          href={CONFIG_URL}
          className="text-muted-foreground underline underline-offset-2 hover:text-foreground"
        >
          plat.config.ts reference
        </a>
        .
      </p>
    </div>
  );
}
