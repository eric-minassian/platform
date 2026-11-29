/**
 * Every AWS name a stage gets, computed in the browser by the platform's own
 * `names` (packages/core/src/naming.ts), the functions the engine provisions
 * with. Validation is the platform's too, against the reserved names in
 * platform.config.ts (src/generated/architecture.json).
 */
import {
  emailDomain,
  emailFromAddress,
  type HandlerKind,
  hostsOf,
  IAM_APP_PATH,
  LOCAL_STAGE,
  names,
  PLATFORM_DEFAULTS,
  platformNames,
  stageHost,
  telemetryKeys,
  validateAppName,
  validateStageName,
} from '@ericminassian/platform-core';
import { useId, useState } from 'react';
import generated from '../generated/architecture.json';
import type { ArchitectureData } from './architecture/model.ts';
import { Inline, RepoPath } from './inline.tsx';
import { type BlockId, BLOCKS, blockUrl } from './site-links.ts';
import './ui.css';
import './NamesExplorer.css';

const { platform } = generated as unknown as ArchitectureData;
const ACCOUNT = '<account>';
const bucket = (of: (account: string, region: string) => string) => of(ACCOUNT, platform.region);

interface Row {
  readonly label: string;
  readonly value: string;
  /** `code` spans in backticks. */
  readonly note?: string | undefined;
}
interface Group {
  readonly title: string;
  readonly hidden?: boolean;
  readonly block?: BlockId;
  readonly rows: readonly Row[];
}

const HANDLER_KINDS: readonly HandlerKind[] = ['queue', 'event', 'cron'];

function groups(app: string, stage: string, kind: HandlerKind, handler: string): Group[] {
  const local = stage === LOCAL_STAGE;
  const host = local
    ? `${app}.${PLATFORM_DEFAULTS.localDomain}:${PLATFORM_DEFAULTS.localPort}`
    : stageHost(app, stage, platform.domain);
  const aliases = stage === 'prod' ? hostsOf(platform.hosts, app) : [];
  const unhashedHandler = `${app}--${stage}--worker--${kind}-${handler}`
    .replaceAll('.', '_')
    .replaceAll(':', '_');
  const handlerFn = handler ? names.handlerFunction(app, stage, kind, handler) : '';
  const namespace = names.realtimeNamespace(app, stage);
  return [
    {
      title: 'Host',
      block: 'web',
      rows: [
        {
          label: 'URL',
          value: `${local ? 'http' : 'https'}://${host}`,
          note: local
            ? '`plat dev` runs the server, worker and router itself; the AWS Emulator holds the rest.'
            : undefined,
        },
        ...aliases.map((a) => ({
          label: 'Also at',
          value: `https://${a}`,
          note: 'A host in platform.config.ts `hosts`.',
        })),
        ...(local
          ? []
          : [
              { label: 'Route', value: `${host} in ${platformNames.keyValueStore}` },
              {
                label: 'Static files',
                value: `s3://${bucket(platformNames.sitesBucket)}/${names.sitePrefix(app, stage, '<deployment>')}/`,
              },
            ]),
      ],
    },
    {
      title: 'Server',
      hidden: local,
      block: 'web',
      rows: [
        {
          label: 'Request mode',
          value: names.requestFunction(app, stage),
          note: `Aliases ${names.webEndpoints().join(', ')}, a function URL each.`,
        },
        {
          label: 'Instance mode',
          value: names.webFunction(app, stage),
          note: `Web Function endpoints ${names.webEndpoints().join(', ')}.`,
        },
      ],
    },
    {
      title: 'Jobs',
      block: 'jobs',
      rows: [
        { label: 'Worker', value: names.workerFunction(app, stage) },
        ...(handler
          ? [
              {
                label: `Own function, ${kind} ${handler}`,
                value: handlerFn,
                note:
                  handlerFn !== unhashedHandler
                    ? 'Hashed: function names are at most 64 characters.'
                    : undefined,
              },
            ]
          : []),
        ...(kind === 'event' && handler
          ? [{ label: 'Event rule', value: names.eventRule(app, stage, handler) }]
          : []),
        { label: 'Event bus', value: names.eventBus(app, stage) },
        { label: 'Schedule group', value: names.scheduleGroup(app, stage) },
        { label: 'Dead letters', value: names.deadLetters(app, stage) },
      ],
    },
    {
      title: 'Data',
      block: 'database',
      rows: [
        { label: 'Table', value: names.table(app, stage) },
        {
          label: 'Store',
          value: `s3://${bucket(platformNames.storageBucket)}/${names.storagePrefix(app, stage, '<store>')}`,
        },
        {
          label: 'Public store',
          value: `s3://${bucket(platformNames.storageBucket)}/${names.publicStoragePrefix(app, stage, '<store>')}`,
        },
      ],
    },
    {
      title: 'Realtime',
      block: 'realtime',
      rows: [
        {
          label: 'Channel namespace',
          value: namespace,
          note:
            namespace !== names.base(app, stage)
              ? `Hashed: namespaces are at most 50 characters. In ${platformNames.realtimeApi}.`
              : `In the ${platformNames.realtimeApi} Event API.`,
        },
      ],
    },
    {
      title: 'Email',
      block: 'email',
      rows: [
        { label: 'Sender', value: emailFromAddress(app, stage, emailDomain(platform.zone)) },
        { label: 'SES tenant', value: names.emailTenant(app, stage), note: 'And its configuration set.' },
        {
          label: 'Daily count',
          value: `${telemetryKeys.email(app, stage)} in ${platformNames.telemetryTable}`,
        },
      ],
    },
    {
      title: 'Auth',
      block: 'auth',
      rows: [
        {
          label: 'App client',
          value: names.userPoolClient(app, stage),
          note: `In the ${platformNames.userPool} user pool.`,
        },
      ],
    },
    {
      title: 'Logs',
      block: 'observability',
      rows: [
        { label: 'Server', value: names.logGroup(app, stage, 'web') },
        { label: 'Web Function runtime', value: names.logGroup(app, stage, 'web.local') },
        { label: 'Worker', value: names.logGroup(app, stage, 'worker') },
        { label: 'Browser', value: names.logGroup(app, stage, 'browser') },
        {
          label: 'Source maps',
          value: `s3://${bucket(platformNames.artifactsBucket)}/${names.sourceMapKey(app, stage, '<deployment>', '<path>.map')}`,
        },
        {
          label: 'Replays',
          value: `s3://${bucket(platformNames.replayBucket)}/${names.replayPrefix(app, stage)}<day>/<session>/<seq>`,
        },
      ],
    },
    {
      title: 'Flags',
      block: 'flags',
      rows: [
        {
          label: 'Flags document',
          value: `${telemetryKeys.flags(app, stage)} in ${platformNames.telemetryTable}`,
        },
      ],
    },
    {
      title: 'Secrets and access',
      block: 'secrets',
      rows: [
        { label: 'Secrets', value: `${names.secretsPath(app, stage)}<NAME>` },
        {
          label: 'Shared secrets',
          value: `${names.sharedSecretsPath(app)}<NAME>`,
          note: 'Every stage of the app reads these.',
        },
        { label: 'Stage key', value: names.stageKeyParameter(app, stage) },
        { label: 'Runtime role', value: `${IAM_APP_PATH}${names.role(app, stage)}` },
      ],
    },
  ];
}

const STAGES = ['prod', 'pr-12', 'local'] as const;

export default function NamesExplorer() {
  const [app, setApp] = useState('todo');
  const [stage, setStage] = useState('pr-12');
  const [kind, setKind] = useState<HandlerKind>('event');
  const [handler, setHandler] = useState('todo.created');
  const id = useId();

  const appError = validateAppName(app, platform.reservedAppNames);
  const stageError = validateStageName(stage);
  const valid = !appError && !stageError;

  return (
    <div className="pd-ui not-content ne">
      <div className="ne-inputs">
        <div className="pd-field">
          <label className="pd-label" htmlFor={`${id}-app`}>
            App
          </label>
          <input
            id={`${id}-app`}
            className="pd-input"
            value={app}
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            aria-invalid={Boolean(appError)}
            aria-describedby={appError ? `${id}-app-error` : undefined}
            onChange={(e) => setApp(e.target.value)}
          />
        </div>
        <div className="pd-field">
          <label className="pd-label" htmlFor={`${id}-stage`}>
            Stage
          </label>
          <input
            id={`${id}-stage`}
            className="pd-input"
            value={stage}
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            aria-invalid={Boolean(stageError)}
            aria-describedby={stageError ? `${id}-stage-error` : `${id}-stages`}
            onChange={(e) => setStage(e.target.value)}
          />
          <div className="ne-presets" id={`${id}-stages`}>
            {STAGES.map((s) => (
              <button key={s} type="button" aria-pressed={stage === s} onClick={() => setStage(s)}>
                {s}
              </button>
            ))}
          </div>
        </div>
        <div className="pd-field ne-handler">
          <span className="pd-label" id={`${id}-handler`}>
            Handler with its own function
          </span>
          <div className="ne-handler-inputs" role="group" aria-labelledby={`${id}-handler`}>
            <select
              className="pd-select"
              aria-label="Kind"
              value={kind}
              onChange={(e) => setKind(e.target.value as HandlerKind)}
            >
              {HANDLER_KINDS.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
            <input
              className="pd-input"
              aria-label="Name"
              value={handler}
              spellCheck={false}
              autoCapitalize="off"
              autoComplete="off"
              onChange={(e) => setHandler(e.target.value)}
            />
          </div>
        </div>
      </div>
      <div className="ne-errors" aria-live="polite">
        {appError && (
          <p id={`${id}-app-error`} className="pd-error">
            {appError}
          </p>
        )}
        {stageError && (
          <p id={`${id}-stage-error`} className="pd-error">
            {stageError}
          </p>
        )}
      </div>

      {valid ? (
        <>
          <p className="ne-base">
            Every name below starts from <code>{names.base(app, stage)}</code>: <code>--</code> can't appear
            in an app or stage name, so the engine finds what it owns from names alone.
          </p>
          <div className="ne-groups">
            {groups(app, stage, kind, handler)
              .filter((g) => !g.hidden)
              .map((g) => (
                <section key={g.title} className="ne-group" aria-label={g.title}>
                  <header>
                    <h4>{g.title}</h4>
                    {g.block && <a href={blockUrl(g.block)}>{BLOCKS[g.block]}</a>}
                  </header>
                  <dl>
                    {g.rows.map((r) => (
                      <div key={r.label}>
                        <dt>{r.label}</dt>
                        <dd>
                          <code>
                            <RepoPath path={r.value} />
                          </code>
                          {r.note && (
                            <span className="ne-note">
                              <Inline text={r.note} />
                            </span>
                          )}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </section>
              ))}
          </div>
        </>
      ) : (
        <p className="ne-empty">The platform refuses this name, so the stage gets nothing.</p>
      )}
    </div>
  );
}
