import { timingSafeEqual } from 'node:crypto';
import { Readable, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { ORIGIN_HEADER, originSecret } from '@ericminassian/platform-core';
import { tryBindings } from './bindings.ts';
import { compressResponse } from './compress.ts';
import { restoreViewerAuthorization } from './http.ts';

/**
 * Request mode: the server bundle as a regular Lambda function behind a
 * function URL whose invoke mode is RESPONSE_STREAM. Lambda calls the handler
 * once per request with the URL's payload (format 2.0), and the response
 * streams back as the app produces it.
 *
 * - A request body is at most 6 MB (Lambda's limit for a synchronous invoke;
 *   a binary body arrives base64-encoded, which counts). A response streams
 *   up to 200 MB; past its first 6 MB, at up to 2 MB/s.
 * - The function URL streams a response without a Content-Length, which
 *   CloudFront needs to compress it, so text-like answers are compressed here
 *   (`compressResponse`).
 * - Function URLs take requests from anyone, so the router sends the stage's
 *   origin secret in `ORIGIN_HEADER` and anything without it is answered 403
 *   before any app code runs. The app never sees the header.
 * - Only then is the viewer's `Authorization` taken from the router's copy
 *   (`restoreViewerAuthorization`), as on a Web Function.
 */

/** A function URL request (payload format 2.0): what the handler reads of it. */
export interface FunctionUrlEvent {
  rawPath: string;
  rawQueryString?: string;
  /** Lowercase names; repeated headers arrive comma-joined. */
  headers?: Record<string, string | undefined>;
  /** The request's cookies, moved out of `headers`. */
  cookies?: string[];
  body?: string;
  isBase64Encoded?: boolean;
  requestContext: { domainName?: string; http: { method: string } };
}

/** What the response stream's prelude carries (status, headers, Set-Cookie values). */
export interface ResponsePrelude {
  statusCode: number;
  headers: Record<string, string>;
  cookies?: string[];
}

/** The Node.js runtime's response streaming API (the `awslambda` global). */
export interface LambdaStreaming {
  streamifyResponse(handler: RequestModeHandler): RequestModeHandler;
  HttpResponseStream: { from(stream: Writable, prelude: ResponsePrelude): Writable };
}

export type RequestModeHandler = (
  event: FunctionUrlEvent,
  responseStream: Writable,
  context: unknown,
) => Promise<void>;

/**
 * The function URL's request as a web `Request` (cookies, base64 bodies and
 * the viewer's `Authorization` restored). Only for requests `fromEdge` passed.
 */
export function toWebRequest(event: FunctionUrlEvent): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(event.headers ?? {})) {
    if (value !== undefined && name !== ORIGIN_HEADER) headers.set(name, value);
  }
  restoreViewerAuthorization(headers, false);
  if (event.cookies?.length) headers.set('cookie', event.cookies.join('; '));
  const host = headers.get('host') ?? event.requestContext.domainName ?? 'localhost';
  const query = event.rawQueryString ? `?${event.rawQueryString}` : '';
  const method = event.requestContext.http.method;
  const hasBody = method !== 'GET' && method !== 'HEAD' && event.body !== undefined;
  return new Request(`https://${host}${event.rawPath}${query}`, {
    method,
    headers,
    ...(hasBody ? { body: event.isBase64Encoded ? Buffer.from(event.body!, 'base64') : event.body! } : {}),
  });
}

/** Status and headers for the stream's prelude. Repeated headers are comma-joined, as HTTP allows; Set-Cookie is not. */
export function responsePrelude(response: Response): ResponsePrelude {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    if (name !== 'set-cookie') headers[name] = value;
  });
  const cookies = response.headers.getSetCookie();
  return { statusCode: response.status, headers, ...(cookies.length ? { cookies } : {}) };
}

/** Streams `response` to Lambda's response stream: the prelude, then the body as it arrives. */
export async function streamResponse(
  streaming: LambdaStreaming,
  responseStream: Writable,
  response: Response,
): Promise<void> {
  const out = streaming.HttpResponseStream.from(responseStream, responsePrelude(response));
  if (!response.body) {
    // The prelude is only sent with the first write, so a bodiless response (204, 304, HEAD)
    // writes an empty chunk.
    out.write('');
    out.end();
    return;
  }
  await pipeline(Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>), out);
}

let expected: { stageKey: string; secret: Promise<Buffer> } | undefined;

/** The stage's origin secret, derived (an HKDF) once per stage key. */
function expectedSecret(stageKey: string): Promise<Buffer> {
  if (expected?.stageKey !== stageKey) {
    const secret = originSecret(stageKey).then((s) => Buffer.from(s));
    // Derived ahead of a request (`prepareRequestPath`), a failure surfaces in the request that awaits it.
    secret.catch(() => {});
    expected = { stageKey, secret };
  }
  return expected.secret;
}

/**
 * What every request needs, done while the function starts rather than in its first request:
 * Lambda runs a function's INIT at full speed whatever its memory, where an invocation at 1 GB
 * gets ~60% of that CPU and at 512 MB ~30%. Node loads undici, behind `Headers`, `Request` and
 * `Response`, when one of them is first read (~80 ms, the most a first request pays), and the
 * origin check needs the secret.
 */
export function prepareRequestPath(): void {
  void globalThis.Headers;
  const stageKey = tryBindings()?.stageKey;
  if (stageKey) void expectedSecret(stageKey);
}

/** Whether the request carries the stage's origin secret (compared in constant time). */
export async function fromEdge(event: FunctionUrlEvent): Promise<boolean> {
  const given = event.headers?.[ORIGIN_HEADER];
  const stageKey = tryBindings()?.stageKey;
  if (!given || !stageKey) return false;
  const secret = await expectedSecret(stageKey);
  const candidate = Buffer.from(given);
  // The secret's length is fixed and public; only its bytes need a constant-time compare.
  return candidate.length === secret.length && timingSafeEqual(candidate, secret);
}

/** The streaming handler Lambda calls for each request: the origin check, then `fetch`. */
export function createRequestModeHandler(
  fetch: (request: Request) => Promise<Response>,
  streaming: LambdaStreaming,
): RequestModeHandler {
  return streaming.streamifyResponse(async (event, responseStream) => {
    if (!(await fromEdge(event))) {
      await streamResponse(
        streaming,
        responseStream,
        new Response('Forbidden', {
          status: 403,
          headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' },
        }),
      );
      return;
    }
    const response = await fetch(toWebRequest(event));
    await streamResponse(
      streaming,
      responseStream,
      await compressResponse(event.headers?.['accept-encoding'], response),
    );
  });
}
