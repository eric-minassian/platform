/**
 * Every AWS name a stage gets, computed in the browser by the platform's own
 * `names` (packages/core/src/naming.ts), the functions the engine provisions
 * with. Validation is the platform's too, against the reserved names in
 * platform.config.ts (src/generated/architecture.json).
 */
import { Button } from '@ericminassian/platform-control-plane/ui/button.tsx';
import { Input } from '@ericminassian/platform-control-plane/ui/input.tsx';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@ericminassian/platform-control-plane/ui/select.tsx';
import {
  emailDomain,
  emailFromAddress,
  type HandlerKind,
  hostsOf,
  IAM_APP_PATH,
  LOCAL_STAGE,
  names,
  PLATFORM_DEFAULTS,
  type PlatformConfig,
  platformNames,
  stageHost,
  telemetryKeys,
  validateAppName,
  validateStageName,
} from '@ericminassian/platform-core';
import { useId, useState } from 'react';
import generated from '../generated/architecture.json';
import { Breakable, Code, Control, Controls, Figure, Ticked } from './concepts/readout.tsx';
import { type BlockId, BLOCKS, blockUrl } from './site-links.ts';

/** What the generator writes from platform.config.ts that names depend on. */
interface PlatformFacts {
  readonly domain: string;
  readonly zone: string;
  readonly region: string;
  readonly reservedAppNames: readonly string[];
  readonly hosts: PlatformConfig['hosts'];
}
const platform = (generated as unknown as { platform: PlatformFacts }).platform;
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
const KIND_ITEMS = HANDLER_KINDS.map((k) => ({ value: k, label: k }));

export default function NamesExplorer() {
  const [app, setApp] = useState('todo');
  const [stage, setStage] = useState('pr-12');
  const [kind, setKind] = useState<HandlerKind>('event');
  const [handler, setHandler] = useState('todo.created');
  const id = useId();

  const appError = validateAppName(app, platform.reservedAppNames);
  const stageError = validateStageName(stage);
  const valid = !appError && !stageError;
  const field = 'font-mono text-[13px]';

  return (
    <Figure label="Resource names for an app and stage">
      <Controls className="grid grid-cols-2 items-start gap-x-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.6fr)]">
        <Control label="App" htmlFor={`${id}-app`}>
          <Input
            id={`${id}-app`}
            className={field}
            value={app}
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            aria-invalid={Boolean(appError)}
            aria-describedby={appError ? `${id}-app-error` : undefined}
            onValueChange={setApp}
          />
        </Control>
        <Control label="Stage" htmlFor={`${id}-stage`}>
          <Input
            id={`${id}-stage`}
            className={field}
            value={stage}
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            aria-invalid={Boolean(stageError)}
            aria-describedby={stageError ? `${id}-stage-error` : undefined}
            onValueChange={setStage}
          />
          <div className="-ml-1 flex gap-0.5" role="group" aria-label="Stage presets">
            {STAGES.map((s) => (
              <Button
                key={s}
                variant="ghost"
                size="xs"
                className="font-mono aria-pressed:bg-accent aria-pressed:text-foreground"
                aria-pressed={stage === s}
                onClick={() => setStage(s)}
              >
                {s}
              </Button>
            ))}
          </div>
        </Control>
        <Control
          label="Handler with its own function"
          labelId={`${id}-handler`}
          className="col-span-2 sm:col-span-1"
        >
          <div
            className="grid grid-cols-[6rem_minmax(0,1fr)] gap-1.5"
            role="group"
            aria-labelledby={`${id}-handler`}
          >
            <Select items={KIND_ITEMS} value={kind} onValueChange={(v) => v && setKind(v)}>
              <SelectTrigger aria-label="Kind" className={field}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {HANDLER_KINDS.map((k) => (
                  <SelectItem key={k} value={k}>
                    <span className="font-mono text-[13px]">{k}</span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Input
              aria-label="Name"
              className={field}
              value={handler}
              spellCheck={false}
              autoCapitalize="off"
              autoComplete="off"
              onValueChange={setHandler}
            />
          </div>
        </Control>
      </Controls>

      <div aria-live="polite">
        {appError && (
          <p id={`${id}-app-error`} className="px-4 pt-3 text-[13px] text-bad">
            {appError}
          </p>
        )}
        {stageError && (
          <p id={`${id}-stage-error`} className="px-4 pt-3 text-[13px] text-bad">
            {stageError}
          </p>
        )}
      </div>

      {valid ? (
        <>
          <p className="px-4 pt-3 pb-1 text-[13px] text-muted-foreground">
            Every name starts from <Code>{names.base(app, stage)}</Code>: <Code>--</Code> can't appear in an
            app or stage name, so one stage's resources never match another's.
          </p>
          <div className="divide-y">
            {groups(app, stage, kind, handler)
              .filter((g) => !g.hidden)
              .map((g) => (
                <section key={g.title} aria-label={g.title} className="px-4 py-3">
                  <header className="mb-1.5 flex items-baseline justify-between gap-4">
                    <h4 className="text-[13px] font-medium">{g.title}</h4>
                    {g.block && (
                      <a
                        href={blockUrl(g.block)}
                        className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                      >
                        {BLOCKS[g.block]}
                      </a>
                    )}
                  </header>
                  <dl className="grid gap-1.5">
                    {g.rows.map((r) => (
                      <div
                        key={r.label}
                        className="grid gap-x-4 gap-y-0.5 sm:grid-cols-[11rem_minmax(0,1fr)]"
                      >
                        <dt className="text-[13px] text-muted-foreground">{r.label}</dt>
                        <dd className="grid min-w-0 gap-0.5">
                          <span className="font-mono text-[12.5px] [overflow-wrap:anywhere]">
                            <Breakable text={r.value} />
                          </span>
                          {r.note && (
                            <span className="text-xs text-subtle">
                              <Ticked text={r.note} />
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
        <p className="px-4 py-3 text-[13px] text-muted-foreground">
          The platform refuses this name, so the stage gets nothing.
        </p>
      )}
    </Figure>
  );
}
