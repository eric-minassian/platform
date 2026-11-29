/**
 * Pick building blocks; get the `plat.config.ts` that declares them, its
 * manifest checked by the platform's own `parseManifest` (what `plat deploy`
 * and the API run), and what a stage of it is provisioned with, named by the
 * engine's `names`.
 */
import {
  emailDailyLimit,
  emailDomain,
  emailFromAddress,
  IAM_APP_PATH,
  MIN_SDK_VERSION,
  ManifestError,
  names,
  ownFunctionHandlers,
  PLATFORM_DEFAULTS,
  parseManifest,
  platformNames,
  publicStores,
  type ResolvedManifest,
  type StageFeature,
  stageFeatures,
  stageHost,
  telemetryKeys,
  webComputeFor,
} from '@ericminassian/platform-core';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Inline } from './inline.tsx';
import { type BlockId, BLOCKS, blockUrl, CONFIG_URL } from './site-links.ts';
import './ui.css';
import './ConfigBuilder.css';

// ---------------------------------------------------------------------------
// The choices.

const WEB = {
  both: 'Server and static files',
  static: 'Static files',
  server: 'Server',
  none: 'None',
} as const;
type Web = keyof typeof WEB;

const BLOCK_CHOICES = [
  { id: 'db', label: 'Database', field: 'db', block: 'database' },
  { id: 'auth', label: 'Auth', field: 'auth', block: 'auth' },
  { id: 'queue', label: 'Queue', field: 'queues', block: 'jobs' },
  { id: 'event', label: 'Event', field: 'events', block: 'jobs' },
  { id: 'cron', label: 'Cron', field: 'crons', block: 'jobs' },
  { id: 'storage', label: 'File store', field: 'storage', block: 'storage' },
  { id: 'publicStore', label: 'Public store', field: 'storage', block: 'storage' },
  { id: 'realtime', label: 'Realtime', field: 'realtime', block: 'realtime' },
  { id: 'email', label: 'Email', field: 'email', block: 'email' },
  { id: 'analytics', label: 'Analytics', field: 'analytics', block: 'analytics' },
  { id: 'flags', label: 'Flags', field: 'flags', block: 'flags' },
  { id: 'secrets', label: 'Secret', field: 'secrets', block: 'secrets' },
] as const satisfies ReadonlyArray<{ id: string; label: string; field: string; block: BlockId }>;
type Choice = (typeof BLOCK_CHOICES)[number]['id'];

interface Choices {
  readonly app: string;
  readonly stage: 'prod' | 'pr-12';
  readonly web: Web;
  readonly on: ReadonlySet<Choice>;
  readonly subscribe: 'public' | 'signed-in';
}

// ---------------------------------------------------------------------------
// The config, as JSON (what `plat` evaluates it to) and as the file an author writes.

function manifestOf(c: Choices): Record<string, unknown> {
  const has = (id: Choice) => c.on.has(id);
  const server = c.web === 'both' || c.web === 'server';
  const files = c.web === 'both' || c.web === 'static';
  const stores = {
    ...(has('storage') ? { uploads: {} } : {}),
    ...(has('publicStore') ? { exports: { public: true, expireAfterDays: 7 } } : {}),
  };
  return {
    name: c.app,
    ...(c.web !== 'none'
      ? {
          web: {
            ...(server ? { server: 'src/server.ts' } : {}),
            ...(files
              ? { static: 'web/dist', build: 'pnpm --dir web build', dev: { command: 'pnpm --dir web dev' } }
              : {}),
            ...(server && files ? { serverRoutes: ['/api/'] } : {}),
          },
        }
      : {}),
    ...(has('auth') ? { auth: true } : {}),
    ...(has('db') ? { db: true } : {}),
    ...(has('queue') ? { queues: { emails: {} } } : {}),
    ...(has('event') ? { events: { 'todo.created': {} } } : {}),
    ...(has('cron') ? { crons: { cleanup: '0 3 * * *' } } : {}),
    ...(Object.keys(stores).length ? { storage: stores } : {}),
    ...(has('secrets') ? { secrets: ['STRIPE_KEY'] } : {}),
    ...(has('realtime')
      ? {
          realtime: {
            ...(c.subscribe === 'signed-in' ? { subscribe: 'signed-in' } : {}),
            channels: { 'boards/*': {} },
          },
        }
      : {}),
    ...(has('email') ? { email: { name: displayName(c.app) } } : {}),
    ...(has('analytics') ? { analytics: true } : {}),
    ...(has('flags') ? { flags: { 'new-board': {} } } : {}),
  };
}

const displayName = (app: string) =>
  app
    .split('-')
    .filter(Boolean)
    .map((w, i) => (i === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : w))
    .join(' ');

/** `plat.config.ts` in the style of docs/DESIGN.md's example. */
function configSource(c: Choices): string {
  const has = (id: Choice) => c.on.has(id);
  const helpers = [
    has('realtime') && 'channel',
    'defineApp',
    has('event') && 'event',
    has('flags') && 'flag',
    has('queue') && 'queue',
  ].filter(Boolean);
  const types = [
    has('realtime') && 'BoardEvent',
    has('queue') && 'EmailJob',
    has('event') && 'TodoCreated',
  ].filter(Boolean);
  const server = c.web === 'both' || c.web === 'server';
  const files = c.web === 'both' || c.web === 'static';

  const lines = [`import { ${helpers.join(', ')} } from '@ericminassian/platform/config';`];
  if (types.length) lines.push(`import type { ${types.join(', ')} } from './src/domain.ts';`);
  lines.push('', 'const app = defineApp({', `  name: '${c.app}',`);
  if (c.web !== 'none') {
    lines.push('  web: {');
    if (server) lines.push("    server: 'src/server.ts',");
    if (files)
      lines.push(
        "    static: 'web/dist',",
        "    build: 'pnpm --dir web build',",
        "    dev: { command: 'pnpm --dir web dev' },",
      );
    if (server && files) lines.push("    serverRoutes: ['/api/'],");
    lines.push('  },');
  }
  if (has('auth')) lines.push('  auth: true,');
  if (has('db')) lines.push('  db: true, // collections are declared in code');
  if (has('queue')) lines.push('  queues: { emails: queue<EmailJob>() },');
  if (has('event')) lines.push("  events: { 'todo.created': event<TodoCreated>() },");
  if (has('cron')) lines.push("  crons: { cleanup: '0 3 * * *' }, // 5-field UTC cron or rate(...)");
  if (has('storage') || has('publicStore')) {
    const stores = [
      has('storage') && 'uploads: {}',
      has('publicStore') && 'exports: { public: true, expireAfterDays: 7 }',
    ].filter(Boolean);
    lines.push(`  storage: { ${stores.join(', ')} },`);
  }
  if (has('secrets')) lines.push("  secrets: ['STRIPE_KEY'], // set with `plat secrets set`");
  if (has('realtime')) {
    lines.push('  realtime: {');
    if (c.subscribe === 'signed-in') lines.push("    subscribe: 'signed-in',");
    lines.push("    channels: { 'boards/*': channel<BoardEvent>() },", '  },');
  }
  if (has('email')) lines.push(`  email: { name: '${displayName(c.app)}' },`);
  if (has('analytics')) lines.push('  analytics: true,');
  if (has('flags')) lines.push("  flags: { 'new-board': flag() }, // set per stage, no deploy");
  lines.push(
    '});',
    'export default app;',
    '',
    "declare module '@ericminassian/platform/config' {",
    '  interface Register {',
    '    app: typeof app;',
    '  }',
    '}',
  );
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// What a stage of it gets.

interface Provision {
  readonly block?: BlockId;
  readonly title: string;
  readonly rows: ReadonlyArray<readonly [label: string, value: string]>;
  readonly note?: string;
}

const REGION = PLATFORM_DEFAULTS.region;
const bucket = (of: (account: string, region: string) => string) => of('<account>', REGION);
const ZONE = `platform.${PLATFORM_DEFAULTS.domain}`;

function provisions(m: ResolvedManifest, stage: string): Provision[] {
  const app = m.name;
  const out: Provision[] = [];
  const served = publicStores(m);
  if (m.web || served.length) {
    const rows: Array<[string, string]> = [
      ['Route', `${stageHost(app, stage, PLATFORM_DEFAULTS.domain)} in ${platformNames.keyValueStore}`],
    ];
    let note: string | undefined;
    if (m.web?.static)
      rows.push([
        'Static files',
        `s3://${bucket(platformNames.sitesBucket)}/${names.sitePrefix(app, stage, '<deployment>')}/`,
      ]);
    if (m.web?.server) {
      const choice = webComputeFor({ setting: m.web.compute, stage, sdk: MIN_SDK_VERSION });
      if ('compute' in choice) {
        rows.push(
          choice.compute === 'request'
            ? ['Server, request mode', names.requestFunction(app, stage)]
            : ['Server, instance mode', names.webFunction(app, stage)],
        );
        note =
          stage === 'prod'
            ? 'Prod starts in request mode; a daily chooser moves it to a Web Function once that costs at least 25% less three days running.'
            : 'Previews run request mode.';
      }
      rows.push(['Server logs', names.logGroup(app, stage, 'web')]);
    }
    out.push({ block: 'web', title: 'Web', rows, ...(note ? { note } : {}) });
  }
  if (m.auth.enabled)
    out.push({
      block: 'auth',
      title: 'Auth',
      rows: [['App client', `${names.userPoolClient(app, stage)} in ${platformNames.userPool}`]],
    });
  if (m.db) out.push({ block: 'database', title: 'Database', rows: [['Table', names.table(app, stage)]] });
  if (m.worker) {
    const rows: Array<[string, string]> = [
      ['Worker', names.workerFunction(app, stage)],
      ...ownFunctionHandlers(m).map((h): [string, string] => [
        `${h.kind} ${h.name}`,
        names.handlerFunction(app, stage, h.kind, h.name),
      ]),
      ...m.events.map((e): [string, string] => [`Rule for ${e}`, names.eventRule(app, stage, e)]),
      ...Object.keys(m.crons).map((k): [string, string] => [
        `Cron ${k}`,
        `${names.schedule(k)} in group ${names.scheduleGroup(app, stage)}`,
      ]),
      ['Dead letters', names.deadLetters(app, stage)],
      ['Worker logs', names.logGroup(app, stage, 'worker')],
    ];
    out.push({ block: 'jobs', title: 'Jobs', rows });
  }
  if (m.storage.length)
    out.push({
      block: 'storage',
      title: 'Storage',
      rows: m.storage.map((s): [string, string] => [
        served.includes(s) ? `${s} (public)` : s,
        `s3://${bucket(platformNames.storageBucket)}/${
          served.includes(s) ? names.publicStoragePrefix(app, stage, s) : names.storagePrefix(app, stage, s)
        }`,
      ]),
      ...(served.length
        ? { note: `The edge serves public stores at /__platform/storage/<store>/<key>.` }
        : {}),
    });
  if (m.secrets.length)
    out.push({
      block: 'secrets',
      title: 'Secrets',
      rows: m.secrets.map((s): [string, string] => [s, `${names.secretsPath(app, stage)}${s}`]),
    });
  if (m.realtime)
    out.push({
      block: 'realtime',
      title: 'Realtime',
      rows: [['Channel namespace', `${names.realtimeNamespace(app, stage)} in ${platformNames.realtimeApi}`]],
    });
  if (m.email)
    out.push({
      block: 'email',
      title: 'Email',
      rows: [
        ['Sender', emailFromAddress(app, stage, emailDomain(ZONE))],
        ['SES tenant', names.emailTenant(app, stage)],
        ['Recipients a day', String(emailDailyLimit(stage, m.email.dailyLimit))],
      ],
    });
  if (m.analytics)
    out.push({
      block: 'analytics',
      title: 'Analytics',
      rows: [['Browser logs', names.logGroup(app, stage, 'browser')]],
      note: 'Every page gets the agent’s tag at deploy.',
    });
  if (Object.keys(m.flags).length)
    out.push({
      block: 'flags',
      title: 'Flags',
      rows: [['Flags document', `${telemetryKeys.flags(app, stage)} in ${platformNames.telemetryTable}`]],
    });
  out.push({
    title: 'Every stage',
    rows: [
      ['Runtime role', `${IAM_APP_PATH}${names.role(app, stage)}`],
      ['Event bus', names.eventBus(app, stage)],
      ['Stage key', names.stageKeyParameter(app, stage)],
    ],
  });
  return out;
}

const FEATURE_LABELS: Record<StageFeature, string> = {
  jobs: 'Jobs',
  email: 'Email',
  realtime: 'Realtime',
  db: 'Database',
  storage: 'Storage',
  analytics: 'Analytics',
  flags: 'Flags',
};

// ---------------------------------------------------------------------------
// TypeScript, lightly colored like the site's other code.

const TOKEN =
  /(\/\/[^\n]*)|('(?:[^'\\\n]|\\.)*'|`[^`]*`)|\b(import|type|from|const|export|default|declare|module|interface|typeof)\b|\b(true|false|\d+)\b|\b([A-Za-z_]\w*)(?=\s*[<(])/g;

function highlight(source: string) {
  const out: Array<string | { cls: string; text: string }> = [];
  let last = 0;
  for (const m of source.matchAll(TOKEN)) {
    if (m.index > last) out.push(source.slice(last, m.index));
    const cls = m[1] ? 'c' : m[2] ? 's' : m[3] ? 'k' : m[4] ? 'n' : 'f';
    out.push({ cls, text: m[0] });
    last = m.index + m[0].length;
  }
  out.push(source.slice(last));
  return out.map((p, i) =>
    typeof p === 'string' ? (
      p
    ) : (
      <span key={i} className={`cb-t-${p.cls}`}>
        {p.text}
      </span>
    ),
  );
}

// ---------------------------------------------------------------------------

const START: ReadonlySet<Choice> = new Set<Choice>(['db', 'auth', 'queue', 'email', 'analytics']);

export default function ConfigBuilder() {
  const id = useId();
  const [app, setApp] = useState('todo');
  const [stage, setStage] = useState<Choices['stage']>('prod');
  const [web, setWeb] = useState<Web>('both');
  const [on, setOn] = useState<ReadonlySet<Choice>>(START);
  const [subscribe, setSubscribe] = useState<Choices['subscribe']>('public');
  const [view, setView] = useState<'config' | 'manifest'>('config');
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(copyTimer.current), []);

  const choices = useMemo<Choices>(
    () => ({ app, stage, web, on, subscribe }),
    [app, stage, web, on, subscribe],
  );
  const manifest = useMemo(() => manifestOf(choices), [choices]);
  const source = useMemo(() => configSource(choices), [choices]);
  const json = JSON.stringify(manifest, null, 2);
  const result = useMemo((): { m: ResolvedManifest } | { issues: string[] } => {
    try {
      return { m: parseManifest(manifest) };
    } catch (e) {
      return { issues: e instanceof ManifestError ? e.issues : [String(e)] };
    }
  }, [manifest]);

  const toggle = (c: Choice) =>
    setOn((cur) => {
      const next = new Set(cur);
      if (!next.delete(c)) next.add(c);
      return next;
    });

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(view === 'config' ? source : json);
      setCopied(true);
      clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className="pd-ui not-content cb">
      <div className="cb-top">
        <div className="pd-field">
          <label className="pd-label" htmlFor={`${id}-app`}>
            App name
          </label>
          <input
            id={`${id}-app`}
            className="pd-input"
            value={app}
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            onChange={(e) => setApp(e.target.value.trim())}
          />
        </div>
        <div className="pd-field">
          <label className="pd-label" htmlFor={`${id}-web`}>
            Web
          </label>
          <select
            id={`${id}-web`}
            className="pd-select"
            value={web}
            onChange={(e) => setWeb(e.target.value as Web)}
          >
            {(Object.keys(WEB) as Web[]).map((w) => (
              <option key={w} value={w}>
                {WEB[w]}
              </option>
            ))}
          </select>
        </div>
        <div className="pd-field">
          <label className="pd-label" htmlFor={`${id}-stage`}>
            Stage
          </label>
          <select
            id={`${id}-stage`}
            className="pd-select"
            value={stage}
            onChange={(e) => setStage(e.target.value as Choices['stage'])}
          >
            <option value="prod">prod</option>
            <option value="pr-12">pr-12 (a preview)</option>
          </select>
        </div>
      </div>

      <fieldset className="cb-blocks">
        <legend className="pd-label">Building blocks</legend>
        {BLOCK_CHOICES.map((b) => (
          <label key={b.id} className="cb-block">
            <input type="checkbox" role="switch" checked={on.has(b.id)} onChange={() => toggle(b.id)} />
            <span className="cb-switch" aria-hidden="true" />
            <span className="cb-block-label">{b.label}</span>
            <code>{b.field}</code>
          </label>
        ))}
        {on.has('realtime') && (
          <label className="cb-sub">
            <span>Realtime subscribers</span>
            <select
              className="pd-select"
              value={subscribe}
              onChange={(e) => setSubscribe(e.target.value as Choices['subscribe'])}
            >
              <option value="public">public</option>
              <option value="signed-in">signed-in</option>
            </select>
          </label>
        )}
      </fieldset>

      <div className="cb-status" aria-live="polite">
        {'m' in result ? (
          <p className="cb-valid">
            <Check /> <code>parseManifest</code> accepts it.
          </p>
        ) : (
          <div className="cb-invalid">
            <p>
              <code>parseManifest</code> refuses it, as <code>plat deploy</code> would:
            </p>
            <ul>
              {result.issues.map((issue) => {
                // `ManifestError` issues read `<path>: <message>`.
                const at = issue.indexOf(': ');
                return (
                  <li key={issue}>
                    {at > 0 ? (
                      <>
                        <code>{issue.slice(0, at)}</code> <Inline text={issue.slice(at + 2)} />
                      </>
                    ) : (
                      <Inline text={issue} />
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>

      <div className="cb-code">
        <div className="cb-code-head">
          <div className="pd-seg" role="group" aria-label="Show">
            <button type="button" aria-pressed={view === 'config'} onClick={() => setView('config')}>
              plat.config.ts
            </button>
            <button type="button" aria-pressed={view === 'manifest'} onClick={() => setView('manifest')}>
              Manifest JSON
            </button>
          </div>
          <button type="button" className="pd-btn quiet" onClick={() => void copy()}>
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
        <pre
          className="pd-pre"
          tabIndex={0}
          aria-label={view === 'config' ? 'plat.config.ts' : 'Manifest JSON'}
        >
          <code>{view === 'config' ? highlight(source) : highlight(json)}</code>
        </pre>
        {view === 'manifest' && (
          <p className="cb-caption">
            What <code>plat</code> evaluates the config to: <code>plat build</code> writes it to{' '}
            <code>manifest.json</code> and <code>plat deploy</code> sends it, so the control plane never runs
            app code.
          </p>
        )}
      </div>

      {'m' in result && (
        <section className="cb-stage" aria-labelledby={`${id}-stage-title`}>
          <h4 id={`${id}-stage-title`}>
            What <code>{names.base(result.m.name, stage)}</code> gets
          </h4>
          <div className="cb-provisions">
            {provisions(result.m, stage).map((p) => (
              <div key={p.title} className="cb-provision">
                <div className="cb-provision-head">
                  <h5>{p.title}</h5>
                  {p.block && <a href={blockUrl(p.block)}>{BLOCKS[p.block]}</a>}
                </div>
                <dl>
                  {p.rows.map(([label, value]) => (
                    <div key={label}>
                      <dt>{label}</dt>
                      <dd>
                        <code>{value}</code>
                      </dd>
                    </div>
                  ))}
                </dl>
                {p.note && <p className="cb-note">{p.note}</p>}
              </div>
            ))}
          </div>
          {stageFeatures(result.m).length > 0 && (
            <p className="cb-features">
              The console's sidebar gets{' '}
              {stageFeatures(result.m)
                .map((f) => FEATURE_LABELS[f])
                .join(', ')}{' '}
              for this stage.
            </p>
          )}
          <p className="cb-features">
            Every field is in the <a href={CONFIG_URL}>plat.config.ts reference</a>.
          </p>
        </section>
      )}
    </div>
  );
}

function Check() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        d="M3.5 8.5 6.5 11.5 12.5 4.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
