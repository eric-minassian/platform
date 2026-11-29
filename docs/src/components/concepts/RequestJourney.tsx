/**
 * One request through the edge: the platform's own `decide()`
 * (packages/core/src/router/decide.js, the file the CloudFront Function
 * inlines and `plat dev`'s router imports) runs on a route record as the
 * engine writes it, and the figure shows where the answer sends the request
 * and what the function does there (packages/core/src/cloudfront-function.ts).
 */
import { Button } from '@ericminassian/platform-control-plane/ui/button.tsx';
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from '@ericminassian/platform-control-plane/ui/collapsible.tsx';
import { Input } from '@ericminassian/platform-control-plane/ui/input.tsx';
import { Label } from '@ericminassian/platform-control-plane/ui/label.tsx';
import { Segmented } from '@ericminassian/platform-control-plane/ui/segmented.tsx';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@ericminassian/platform-control-plane/ui/select.tsx';
import { Switch } from '@ericminassian/platform-control-plane/ui/switch.tsx';
import { PLATFORM_DEFAULTS } from '@ericminassian/platform-core/constants';
import { names, platformNames, stageHost } from '@ericminassian/platform-core/naming';
import { decide, type RouteDecision } from '@ericminassian/platform-core/router/decide.js';
import { cn } from 'cn';
import { ChevronRight } from 'lucide-react';
import { type ReactNode, useId, useMemo, useState } from 'react';
import generated from '../../generated/architecture.json';
import type { ArchitectureData } from '../architecture/model.ts';
import type { RequestRef } from '../architecture/refs.ts';
import { Inline } from '../inline.tsx';
import { CodeLinks } from './details.tsx';
import { Wires, type WireSpec } from './wires.tsx';

const data = generated as unknown as ArchitectureData;

// ---------------------------------------------------------------------------
// The stage: DESIGN.md's example app, with the route record the engine writes for it.

const APP = 'todo';
const STAGE = 'prod';
const HOST = stageHost(APP, STAGE, PLATFORM_DEFAULTS.domain);
const DEPLOYMENT = 'd01kcpn8q3wv7x2m4e6r9t5y1za';
const PREFIX = names.sitePrefix(APP, STAGE, DEPLOYMENT);
/** The files its static build has. */
const BUILD = new Set([
  'index.html',
  '404.html',
  'favicon.svg',
  'assets/index-4f2a9c.js',
  'assets/index-8b1d3e.css',
]);

const MODES = {
  request: 'Request mode',
  instance: 'Instance mode',
  none: 'No server',
} as const;
type Mode = keyof typeof MODES;

type Rec = Record<string, unknown>;

/** The route record, in the engine's field order (packages/engine/src/stage.ts, the route flip). */
function recordFor(mode: Mode): Rec {
  const server =
    mode === 'request'
      ? { o: '<function URL domain>', c: 'r', k: '<origin secret>' }
      : mode === 'instance'
        ? { o: '<Web Function endpoint domain>' }
        : {};
  return {
    v: 1,
    app: APP,
    stage: STAGE,
    d: DEPLOYMENT,
    ...server,
    s: PREFIX,
    ...(mode !== 'none' ? { r: ['/api/'] } : {}),
    spa: 1,
    rt: { n: names.realtimeNamespace(APP, STAGE), m: 's' },
    p: ['exports'],
    an: { r: 0.25 },
  };
}

const pretty = (v: unknown) =>
  JSON.stringify(v, null, 2)
    .replace(/\[\n\s+("[^"\n]*")\n\s+\]/g, '[$1]')
    .replace(/\{\n\s+("[^\n]*)\n\s+\}/g, '{ $1 }');

// ---------------------------------------------------------------------------
// Requests to try.

const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;

const PRESETS = [
  { label: 'A page', method: 'GET', path: '/boards/42', ws: false },
  { label: 'An API call', method: 'POST', path: '/api/todos', ws: false },
  { label: 'The realtime socket', method: 'GET', path: '/__platform/realtime', ws: true },
  {
    label: 'A public store file',
    method: 'GET',
    path: '/__platform/storage/exports/fires/1105.json',
    ws: false,
  },
  { label: 'A missing file', method: 'GET', path: '/assets/index-71ce0d.js', ws: false },
  { label: 'Health', method: 'GET', path: '/__platform/health', ws: false },
  { label: 'An analytics beacon', method: 'POST', path: '/__platform/page', ws: false },
] as const;

// ---------------------------------------------------------------------------
// Where the decision sends it.

const DESTINATIONS = {
  static: { title: 'Static files', sub: 'S3 sites bucket' },
  missing: { title: 'Not-found origin', sub: platformNames.notFoundFunction },
  server: { title: 'Server', sub: 'Lambda' },
  realtime: { title: 'Realtime', sub: 'AppSync Events' },
  storage: { title: 'Public store', sub: 'S3 storage bucket' },
  ingest: { title: 'Analytics ingest', sub: platformNames.analyticsFunction },
} as const;
type Dest = keyof typeof DESTINATIONS;

interface Outcome {
  /** Where the request goes; absent when the edge answers it. */
  readonly dest?: Dest;
  /** Parts the request passes on the way that don't answer it. */
  readonly via?: Dest;
  readonly title: string;
  readonly text: string;
  readonly response: string;
  readonly ref: RequestRef;
}

function outcomeOf(d: RouteDecision, rec: Rec, method: string, path: string, ws: boolean): Outcome {
  switch (d.t) {
    case 'notfound':
      return {
        title: 'The edge answers',
        text: 'Nothing the record names serves this path and method, so the router answers itself and the request never reaches a server.',
        response: '404 `Nothing is deployed here.`',
        ref: 'notfound',
      };
    case 'health':
      return {
        title: 'The edge answers',
        text: 'The record has no server to ask, so the router answers from the record itself, with its deployment as the revision. Deploys and the uptime pinger read which deployment the edge serves from it.',
        response: `200 \`${JSON.stringify({ ok: true, app: rec.app, stage: rec.stage, revision: rec.d })}\``,
        ref: 'health',
      };
    case 'realtime':
      return ws
        ? {
            dest: 'realtime',
            title: 'To AppSync',
            text: "A WebSocket handshake carries `Sec-WebSocket-Key`, so the router passes it to AppSync's realtime endpoint, without OAC, cookies or query string. The stage is `signed-in`, so AppSync asks the platform's Lambda authorizer about the subscribe token.",
            response: '101, then events on the socket',
            ref: 'realtime',
          }
        : {
            title: 'The edge answers',
            text: "A plain GET is the browser asking how to connect: the router answers with AppSync's host, the stage's namespace and `signed-in`. A `public` stage's answer also carries the subscribe-only API key.",
            response: `200 \`{ "host": "…", "namespace": "${names.realtimeNamespace(APP, STAGE)}", "subscribe": "signed-in" }\``,
            ref: 'realtime',
          };
    case 'beacon':
      return {
        dest: 'ingest',
        title: 'To the analytics ingest',
        text: "The router passes the beacon to the shared ingest's function URL with the ingest's secret, and with the app and stage from this record, never from the browser.",
        response: "the ingest's answer, with the page's flags on a first view",
        ref: 'beacon',
      };
    case 'agent':
      return {
        dest: 'static',
        title: 'To the sites bucket',
        text: 'The analytics agent: one file under `_platform/` in the sites bucket, with one cache entry for every app.',
        response: '200, the agent script',
        ref: 'agent',
      };
    case 'storage':
      return {
        dest: 'storage',
        title: 'To the public store',
        text: `The router rewrites the URI to \`${d.key}\`, which the storage behavior's origin path puts under \`_public/\`, drops the query string, cookies and \`Authorization\`, and gives the file a cache entry of its own. No server runs.`,
        response: 'the file from the edge cache or S3, or a 404',
        ref: 'storage',
      };
    case 'server':
      return {
        dest: 'server',
        title: 'To the server',
        text:
          (rec.c === 'r'
            ? "The router switches the origin to the stage's function URL, without OAC, adding the origin secret as `x-platform-origin` after deleting any copy the browser sent. The SDK answers 403 to a request without it, before any app code runs."
            : 'The router switches the origin to the Web Function endpoint, signed with OAC, so browsers can POST without hashing bodies. The server sees the host the browser asked for in `x-platform-host`.') +
          (path === '/__platform/health'
            ? " With a server, `/__platform/health` is the SDK's: it answers with the deployment it was built for."
            : ''),
        response:
          path === '/__platform/health'
            ? `200 \`${JSON.stringify({ ok: true, app: rec.app, stage: rec.stage, revision: rec.d })}\``
            : "the app's response, streamed back through the edge",
        ref: path === '/__platform/health' ? 'serverHealth' : 'server',
      };
    // The last kind; `default` keeps every path returning.
    case 'static':
    default: {
      const file = d.key.slice(PREFIX.length + 2);
      const rewrite = `The router rewrites the URI to \`${d.key}\` in the sites bucket, keeps the app's host in \`x-platform-host\` for the cache key, and drops cookies and \`Authorization\`.`;
      const why =
        file === 'index.html' && !path.endsWith('index.html')
          ? path.endsWith('/') || path === ''
            ? ''
            : ` \`${path}\` names no file, and the record has \`spa\`, so it gets the app's \`index.html\`.`
          : '';
      if (BUILD.has(file)) {
        return {
          dest: 'static',
          title: 'To the static files',
          text: rewrite + why,
          response: `200 \`${file}\``,
          ref: 'static',
        };
      }
      const fails = method === 'GET' || method === 'HEAD';
      return fails
        ? {
            dest: 'missing',
            via: 'static',
            title: 'To the not-found origin',
            text: `${rewrite} The build has no \`${file}\`, so S3 answers 403 (the edge can't list the bucket) and CloudFront asks the not-found origin, which reads this deployment's \`404.html\`.`,
            response: "404, the build's `404.html`",
            ref: 'missing',
          }
        : {
            dest: 'static',
            title: 'To the static files',
            text: `${rewrite} The build has no \`${file}\`, and the router sets up the not-found fallback only for GET and HEAD, so this gets S3's 403.`,
            response: '403',
            ref: 'static',
          };
    }
  }
}

// ---------------------------------------------------------------------------

function Node({
  id,
  title,
  sub,
  state,
  badge,
  className,
}: {
  id: string;
  title: string;
  sub: string;
  state: 'idle' | 'dim' | 'active' | 'passed';
  badge?: string | undefined;
  className?: string;
}) {
  return (
    <div
      data-node={id}
      className={cn(
        'relative z-[1] grid min-w-0 gap-0.5 rounded-lg border bg-background px-3 py-2 transition-[color,border-color,box-shadow] duration-200',
        state === 'dim' && 'border-border text-subtle *:opacity-60',
        state === 'passed' && 'border-border-strong',
        state === 'active' && 'border-info shadow-[0_0_0_1px_var(--info)]',
        className,
      )}
    >
      <span className="text-[13px] leading-5 font-medium">{title}</span>
      <span className="font-mono text-[11px] leading-4 break-all text-subtle">{sub}</span>
      {badge && (
        <span className="absolute -top-2.5 right-2 rounded-full border border-info bg-background px-1.5 text-[10.5px] leading-4 font-medium text-info">
          {badge}
        </span>
      )}
    </div>
  );
}

export default function RequestJourney() {
  const id = useId();
  const [method, setMethod] = useState<string>('GET');
  const [path, setPath] = useState('/boards/42');
  const [ws, setWs] = useState(false);
  const [mode, setMode] = useState<Mode>('request');
  const [replays, setReplays] = useState(0);

  const rec = useMemo(() => recordFor(mode), [mode]);
  const uri = (path.split(/[?#]/)[0] ?? '').trim();
  const pathError = uri.startsWith('/') ? undefined : 'A path starts with /.';
  const decision = pathError ? undefined : decide(rec as never, uri, method);
  const outcome = decision ? outcomeOf(decision, rec, method, uri, ws) : undefined;
  const pulse = `${method} ${uri} ${ws} ${mode} ${replays}`;

  const wires = useMemo<WireSpec[]>(() => {
    // Only the way this request goes: lines to every destination would cross on a phone.
    const out: WireSpec[] = [
      { from: 'browser', to: 'edge', state: outcome ? 'active' : 'idle', pulse: outcome ? pulse : undefined },
    ];
    if (outcome?.via) out.push({ from: 'edge', to: outcome.via, state: 'lit', route: 'rail' });
    if (outcome?.dest)
      out.push({ from: 'edge', to: outcome.dest, state: 'active', pulse, delay: 0.6, route: 'rail' });
    return out;
  }, [outcome, pulse]);

  const nodeState = (d: Dest) =>
    outcome?.dest === d ? 'active' : outcome?.via === d ? 'passed' : outcome ? 'dim' : 'idle';
  const server =
    mode === 'request'
      ? names.requestFunction(APP, STAGE)
      : mode === 'instance'
        ? names.webFunction(APP, STAGE)
        : 'none on this record';

  const preset = PRESETS.find((p) => p.method === method && p.path === path && p.ws === ws);

  return (
    <div className="not-prose @container my-8 overflow-hidden rounded-xl border bg-background">
      <div className="grid gap-3 border-b p-3 @xl:p-4">
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Example requests">
          {PRESETS.map((p) => (
            <Button
              key={p.label}
              variant={preset === p ? 'secondary' : 'outline'}
              size="xs"
              aria-pressed={preset === p}
              onClick={() => {
                setMethod(p.method);
                setPath(p.path);
                setWs(p.ws);
              }}
            >
              {p.label}
            </Button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Select
            items={METHODS.map((m) => ({ value: m, label: m }))}
            value={method}
            onValueChange={(v) => typeof v === 'string' && setMethod(v)}
          >
            <SelectTrigger aria-label="Method" className="w-[6.5rem] font-mono text-[13px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {METHODS.map((m) => (
                <SelectItem key={m} value={m}>
                  <span className="font-mono text-[13px]">{m}</span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <div className="flex min-w-48 flex-1 items-center gap-2">
            <span className="hidden font-mono text-[13px] text-subtle @2xl:inline">{HOST}</span>
            <Input
              aria-label="Path"
              value={path}
              onValueChange={setPath}
              spellCheck={false}
              autoCapitalize="off"
              autoComplete="off"
              aria-invalid={Boolean(pathError)}
              className="font-mono text-[13px]"
            />
          </div>
          <Label className="font-normal text-muted-foreground">
            <Switch size="sm" checked={ws} onCheckedChange={setWs} />
            WebSocket
          </Label>
        </div>
        {pathError && <p className="text-[13px] text-bad">{pathError}</p>}
      </div>

      <div className="relative bg-[radial-gradient(var(--border)_1px,transparent_1px)] [background-size:16px_16px] px-3 py-7 @xl:px-6">
        <div className="relative grid grid-cols-2 gap-x-3 gap-y-8 @xl:grid-cols-[minmax(0,10rem)_minmax(0,10rem)_minmax(0,13rem)] @xl:justify-between @xl:gap-y-0">
          <div className="col-span-2 flex justify-center @xl:col-span-1 @xl:items-center">
            <Node
              id="browser"
              title="Browser"
              sub={`${method} ${uri || '…'}`}
              state={outcome ? 'passed' : 'idle'}
              className="w-full max-w-[13rem]"
            />
          </div>
          <div className="col-span-2 flex justify-center @xl:col-span-1 @xl:items-center">
            <Node
              id="edge"
              title="Edge"
              sub={platformNames.routerFunction}
              state={outcome ? (outcome.dest ? 'passed' : 'active') : 'idle'}
              badge={outcome && !outcome.dest ? 'answers' : undefined}
              className="w-full max-w-[13rem]"
            />
          </div>
          <div className="col-span-2 grid gap-2 pl-5 @xl:col-span-1 @xl:pl-0">
            {(Object.keys(DESTINATIONS) as Dest[]).map((d) => (
              <Node
                key={d}
                id={d}
                title={DESTINATIONS[d].title}
                sub={d === 'server' ? server : DESTINATIONS[d].sub}
                state={nodeState(d)}
              />
            ))}
          </div>
          <Wires wires={wires} layout={mode} />
        </div>
      </div>

      {outcome && decision && (
        <ol className="grid gap-0 border-t" aria-live="polite" aria-atomic="true">
          <Step n={1} title="The browser asks">
            <p>
              <Inline
                styled
                text={`\`${method} ${uri}\` on \`${HOST}\`${ws ? ', as a WebSocket handshake' : ''}.`}
              />
            </p>
          </Step>
          <Step n={2} title="The edge decides">
            <p>
              <Inline
                styled
                text={`The router function reads the host's route record from \`${platformNames.keyValueStore}\` and runs \`decide()\` on it:`}
              />
            </p>
            <code className="block overflow-x-auto rounded-md border bg-muted px-2.5 py-1.5 font-mono text-[12px] leading-5 whitespace-pre text-foreground">
              {JSON.stringify(decision)}
            </code>
            <CodeLinks links={data.refs['request:lookup'] ?? []} />
          </Step>
          <Step n={3} title={outcome.title} key={pulse}>
            <p>
              <Inline styled text={outcome.text} />
            </p>
            <p className="text-foreground">
              <span className="text-subtle">Response </span>
              <Inline styled text={outcome.response} />
            </p>
            <CodeLinks links={data.refs[`request:${outcome.ref}`] ?? []} />
          </Step>
        </ol>
      )}

      <Collapsible className="border-t">
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 @xl:px-4">
          <CollapsibleTrigger className="group/rec inline-flex h-7 cursor-default items-center gap-1.5 rounded-md px-1.5 text-[13px] font-medium text-muted-foreground outline-hidden hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid">
            <ChevronRight
              aria-hidden
              className="size-3.5 transition-transform group-data-open/rec:rotate-90"
            />
            The route record
          </CollapsibleTrigger>
          <div className="flex items-center gap-2">
            <Segmented
              label="The stage's server"
              value={mode}
              onChange={setMode}
              size="xs"
              options={(Object.keys(MODES) as Mode[]).map((m) => ({ value: m, label: MODES[m] }))}
            />
            <Button variant="ghost" size="xs" onClick={() => setReplays((r) => r + 1)}>
              Replay
            </Button>
          </div>
        </div>
        <CollapsiblePanel className="px-3 pb-3 @xl:px-4">
          <p className="mb-2 text-[12.5px] text-muted-foreground">
            <Inline
              styled
              text={`What the KeyValueStore holds under \`${HOST}\`: \`o\` the server, \`c\` request mode, \`k\` the origin secret, \`s\` the static prefix, \`r\` server routes, \`rt\` realtime, \`p\` public stores, \`an\` analytics.`}
            />
          </p>
          {/* Not a <pre>: the site script gives every one in the page a copy button, before this hydrates. */}
          <code
            id={`${id}-record`}
            className="block overflow-x-auto rounded-md border bg-muted px-3 py-2 font-mono text-[12px] leading-5 whitespace-pre text-foreground"
          >
            {pretty(rec)}
          </code>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
}

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <li className="arrive grid grid-cols-[1.5rem_minmax(0,1fr)] gap-x-3 border-b px-3 py-3 last:border-b-0 @xl:px-4">
      <span className="grid size-6 place-items-center rounded-full border font-mono text-[11px] text-subtle">
        {n}
      </span>
      <div className="grid min-w-0 gap-2 text-[13.5px] leading-relaxed text-muted-foreground">
        <h4 className="pt-0.5 text-[13.5px] leading-5 font-medium text-foreground">{title}</h4>
        {children}
      </div>
    </li>
  );
}
