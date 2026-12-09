/**
 * The analytics agent's tag in server-rendered HTML, the same one the deploy
 * puts in static pages (`agentScriptTag`), at the place `agentTagPlace`
 * finds. The body streams through as bytes, untouched but for the tag: only
 * the part before the place is held, at most `AGENT_TAG_WITHIN_BYTES`.
 */
import { type AnalyticsBindings, agentScriptTag, agentTagPlace } from '@ericminassian/platform-core';

/** A `'nonce-…'` source in a `Content-Security-Policy`, which the tag must carry to run. */
export function cspNonce(policy: string | null): string | undefined {
  return policy ? /'nonce-([A-Za-z0-9+/_=-]+)'/.exec(policy)?.[1] : undefined;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (!a.length) return b;
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

/**
 * `body` with `tag` before `</head>`, or after the opening `<body…>` of a
 * page without a head, either of which may be split across chunks. A
 * fragment, a page whose head runs past `AGENT_TAG_WITHIN_BYTES`, and a page
 * that already has an agent tag pass through as they are.
 */
export function injectAgentStream(body: ReadableStream<Uint8Array>, tag: string): ReadableStream<Uint8Array> {
  const tagBytes = new TextEncoder().encode(tag);
  let held: Uint8Array = new Uint8Array(0);
  let from = 0;
  let done = false;
  const release = (
    place: { at: number } | undefined,
    controller: TransformStreamDefaultController<Uint8Array>,
  ) => {
    done = true;
    if (place) {
      if (place.at) controller.enqueue(held.subarray(0, place.at));
      controller.enqueue(tagBytes);
      if (place.at < held.length) controller.enqueue(held.subarray(place.at));
    } else if (held.length) controller.enqueue(held);
    held = new Uint8Array(0);
  };
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        if (done) return controller.enqueue(chunk);
        held = concat(held, chunk);
        const place = agentTagPlace(held, from);
        if (place && 'wait' in place) from = place.wait;
        else release(place, controller);
      },
      flush(controller) {
        if (done) return;
        const place = agentTagPlace(held, from, true);
        release(place && 'at' in place ? place : undefined, controller);
      },
    }),
  );
}

/**
 * `response` with the agent's tag, when it's an HTML page answering a GET:
 * not compressed (the app's own encoding is left alone) and in UTF-8. The
 * length changes, so `content-length` goes.
 */
export function withAgent(
  request: Request,
  response: Response,
  analytics: AnalyticsBindings | undefined,
  revision: string,
): Response {
  if (!analytics || request.method !== 'GET' || !response.body) return response;
  const type = response.headers.get('content-type') ?? '';
  if (!/^text\/html\b/i.test(type)) return response;
  const charset = /charset=["']?([^;"'\s]+)/i.exec(type)?.[1];
  if (charset && !/^utf-?8$/i.test(charset)) return response;
  const encoding = response.headers.get('content-encoding');
  if (encoding && encoding.toLowerCase() !== 'identity') return response;
  const nonce = cspNonce(response.headers.get('content-security-policy'));
  const tag = agentScriptTag({
    path: analytics.agent,
    rev: revision,
    ...(nonce ? { nonce } : {}),
    ...(analytics.maskText ? { maskText: true } : {}),
  });
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  return new Response(injectAgentStream(response.body, tag), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
