/**
 * Runs the platform's own `decide()` (packages/core/src/router/decide.js), the
 * file the edge's CloudFront Function inlines and `plat dev`'s router imports,
 * on a route record and a request, and says what the edge does with the
 * answer (packages/core/src/cloudfront-function.ts).
 */
import { decide, type RouteDecision } from '@ericminassian/platform-core/router/decide.js';
import { useId, useMemo, useState } from 'react';
import { Inline } from './inline.tsx';
import { blockUrl, designUrl } from './site-links.ts';
import './ui.css';
import './RouterPlayground.css';

const DEPLOYMENT = 'd01kcpn8q3wv7x2m4e6r9t5y1za';

/** Route records as the engine writes them to the KeyValueStore (packages/core/src/router.ts). */
const RECORDS = {
  full: {
    label: 'Server, static files and the rest',
    host: 'todo.ericminassian.com',
    record: {
      v: 1,
      app: 'todo',
      stage: 'prod',
      d: DEPLOYMENT,
      o: 'q3fz7k2m9x4w8v1n6p0r5t2y7u3s9e4a.lambda-url.us-east-1.on.aws',
      c: 'r',
      k: 'origin-secret-from-the-stage-key',
      s: `todo/prod/${DEPLOYMENT}`,
      r: ['/api/'],
      spa: 1,
      rt: { n: 'todo--prod', m: 's' },
      p: ['exports'],
      an: { r: 0.25 },
    },
  },
  static: {
    label: 'Static site',
    host: 'docs.ericminassian.com',
    record: { v: 1, app: 'docs', stage: 'prod', d: DEPLOYMENT, s: `docs/prod/${DEPLOYMENT}`, spa: 0, an: {} },
  },
  instance: {
    label: 'Server only, instance mode',
    host: 'api--pr-7.ericminassian.com',
    record: { v: 1, app: 'api', stage: 'pr-7', d: DEPLOYMENT, o: '<web function endpoint domain>' },
  },
} as const;
type RecordId = keyof typeof RECORDS;

const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;

const EXAMPLES: ReadonlyArray<readonly [method: string, path: string]> = [
  ['GET', '/'],
  ['GET', '/boards/42'],
  ['GET', '/assets/index-4f2a9c.js'],
  ['POST', '/api/todos'],
  ['GET', '/__platform/health'],
  ['GET', '/__platform/realtime'],
  ['GET', '/__platform/realtime/token'],
  ['GET', '/__platform/storage/exports/fires/1105.json'],
  ['GET', '/__platform/storage/uploads/avatar.png'],
  ['GET', '/__platform/storage/exports/%2e%2e/secret'],
  ['GET', '/__platform/page.3f9c2a1b.js'],
  ['POST', '/__platform/page'],
  ['GET', '/__platform/page'],
  ['GET', '/guide'],
];

type Rec = Record<string, unknown>;

const pretty = (v: unknown) => JSON.stringify(v, null, 2).replace(/\[\n\s+("[^"\n]*")\n\s+\]/g, '[$1]');

type Explain<D extends RouteDecision> = (d: D, rec: Rec, method: string) => string;

/** What the CloudFront Function does with each decision, in a sentence or two. */
const EXPLAIN: { readonly [T in RouteDecision['t']]: Explain<Extract<RouteDecision, { t: T }>> } = {
  server: (_d, rec) =>
    rec.c === 'r'
      ? 'Request mode: the router switches the origin to the function URL in `o` without OAC, adding the origin secret `k` as `x-platform-origin` after deleting any copy the viewer sent. The SDK answers 403 to a request without it, before any app code runs.'
      : 'Instance mode: the router switches the origin to the Web Function endpoint in `o`, signed with OAC (`always-amz-auth`), so browsers can POST without hashing bodies. The server sees the host the viewer asked for in `x-platform-host`.',
  static: (d, _rec, method) =>
    `The router rewrites the URI to \`${d.key}\` in the sites bucket, keeps the app's host in \`x-platform-host\` (the cache key, with the URI) and drops cookies and \`Authorization\`.${
      method === 'GET' || method === 'HEAD'
        ? " If the build has no such file, CloudFront falls over to the not-found origin, which serves the build's `404.html`."
        : " Only GET and HEAD fail over to the not-found origin, so a missing file here gets S3's 403."
    }`,
  health: (_d, rec) =>
    `The record has no server, so the router answers itself: \`{ "ok": true, "app": "${String(rec.app)}", "stage": "${String(rec.stage)}", "revision": "${String(rec.d)}" }\`. Deploys and the uptime pinger read which deployment the edge serves from it.`,
  realtime: (_d, rec) => {
    const rt = rec.rt as { n?: string; m?: string } | undefined;
    const signedIn = rt?.m === 's';
    return `A WebSocket handshake (it carries \`Sec-WebSocket-Key\`) goes to AppSync's realtime endpoint, without OAC. A plain GET is answered by the router: AppSync's host, namespace \`${rt?.n ?? ''}\` and \`${signedIn ? 'signed-in' : 'public'}\`${signedIn ? '' : ', with the subscribe-only API key'}.`;
  },
  storage: (d) =>
    `A public store's file: the router rewrites the URI to \`${d.key}\` on the storage behavior, whose origin path adds \`_public\`, drops the query string, cookies and \`Authorization\`, and sets \`x-platform-host\` to \`__storage\` so the file has a cache entry of its own.`,
  agent: (d) =>
    `The analytics agent: \`${d.key}\` in the sites bucket, one cache entry for every host (\`x-platform-host: __agent\`).`,
  beacon: (_d, rec) => {
    const an = rec.an as { r?: number } | undefined;
    return `Passed to the analytics ingest's function URL with its secret, and with the app and stage from this record, never from the browser${an?.r ? `, and the replay share ${an.r}` : ''}.`;
  },
  notfound: () =>
    'The router answers 404 itself (`Nothing is deployed here.`): nothing this record names serves that path and method, so the request never reaches a server.',
};

// Each entry takes its own kind of decision; `d.t` picks the matching one.
const explain = (d: RouteDecision, rec: Rec, method: string) =>
  (EXPLAIN[d.t] as Explain<RouteDecision>)(d, rec, method);

export default function RouterPlayground() {
  const id = useId();
  const [recordId, setRecordId] = useState<RecordId>('full');
  const [text, setText] = useState(() => pretty(RECORDS.full.record));
  const [method, setMethod] = useState('GET');
  const [path, setPath] = useState('/boards/42');

  const parsed = useMemo((): { rec: Rec } | { error: string } => {
    try {
      const value: unknown = JSON.parse(text);
      if (!value || typeof value !== 'object' || Array.isArray(value))
        return { error: 'A route record is a JSON object.' };
      return { rec: value as Rec };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }, [text]);

  const uri = path.split('?')[0] || '/';
  const pathError = uri.startsWith('/') ? undefined : 'A path starts with /.';
  const decision = 'rec' in parsed && !pathError ? decide(parsed.rec as never, uri, method) : undefined;

  const pickRecord = (next: RecordId) => {
    setRecordId(next);
    setText(pretty(RECORDS[next].record));
  };

  return (
    <div className="pd-ui not-content rp">
      <div className="rp-grid">
        <div className="rp-request">
          <div className="rp-target">
            <label className="pd-label" htmlFor={`${id}-preset`}>
              Route record
            </label>
            <select
              id={`${id}-preset`}
              className="pd-select rp-preset"
              value={recordId}
              onChange={(e) => pickRecord(e.target.value as RecordId)}
            >
              {(Object.keys(RECORDS) as RecordId[]).map((k) => (
                <option key={k} value={k}>
                  {RECORDS[k].label}
                </option>
              ))}
            </select>
          </div>
          <div className="rp-line">
            <div className="pd-field rp-method">
              <label className="pd-label" htmlFor={`${id}-method`}>
                Method
              </label>
              <select
                id={`${id}-method`}
                className="pd-select"
                value={method}
                onChange={(e) => setMethod(e.target.value)}
              >
                {METHODS.map((m) => (
                  <option key={m}>{m}</option>
                ))}
              </select>
            </div>
            <div className="pd-field">
              <label className="pd-label" htmlFor={`${id}-path`}>
                Path
              </label>
              <input
                id={`${id}-path`}
                className="pd-input"
                value={path}
                spellCheck={false}
                autoCapitalize="off"
                autoComplete="off"
                aria-invalid={Boolean(pathError)}
                onChange={(e) => setPath(e.target.value)}
              />
            </div>
          </div>
          <div className="rp-examples" role="group" aria-label="Example requests">
            {EXAMPLES.map(([m, p]) => (
              <button
                key={`${m} ${p}`}
                type="button"
                aria-pressed={m === method && p === path}
                onClick={() => {
                  setMethod(m);
                  setPath(p);
                }}
              >
                {m !== 'GET' && <span>{m}</span>}
                {p}
              </button>
            ))}
          </div>

          <section className="rp-result" aria-live="polite" aria-label="Decision">
            {pathError && <p className="pd-error">{pathError}</p>}
            {decision && 'rec' in parsed && (
              <>
                <div className="rp-decision">
                  <span className="rp-kind" data-kind={decision.t}>
                    {decision.t}
                  </span>
                  <code>{JSON.stringify(decision)}</code>
                </div>
                <p>
                  <Inline text={explain(decision, parsed.rec, method)} />
                </p>
              </>
            )}
            {'error' in parsed && <p className="rp-muted">Fix the record to see a decision.</p>}
          </section>
          <p className="rp-more">
            More in <a href={designUrl('routing')}>Routing</a> and the <a href={blockUrl('web')}>Web</a>{' '}
            block.
          </p>
        </div>
        <div className="rp-record">
          <label className="pd-label rp-json-label" htmlFor={`${id}-record`}>
            The record, as the KeyValueStore holds it under <code>{RECORDS[recordId].host}</code>
          </label>
          <textarea
            id={`${id}-record`}
            className="pd-textarea rp-json"
            value={text}
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            rows={Math.min(22, text.split('\n').length + 1)}
            wrap="off"
            aria-invalid={'error' in parsed}
            aria-describedby={'error' in parsed ? `${id}-record-error` : `${id}-fields`}
            onChange={(e) => setText(e.target.value)}
          />
          {'error' in parsed ? (
            <p id={`${id}-record-error`} className="pd-error">
              {parsed.error}
            </p>
          ) : (
            <p id={`${id}-fields`} className="rp-fields">
              <code>o</code> server, <code>c</code> request mode, <code>k</code> origin secret, <code>s</code>{' '}
              static prefix, <code>r</code> server routes, <code>spa</code>, <code>rt</code> realtime,{' '}
              <code>p</code> public stores, <code>an</code> analytics.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
