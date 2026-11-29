import { Duplex } from 'node:stream';
import type { ReadableWritablePair } from 'node:stream/web';
import { promisify } from 'node:util';
import { brotliCompress, constants, createBrotliCompress, createGzip, gzip } from 'node:zlib';

/**
 * Compression of what the server answers, where CloudFront doesn't do it:
 * CloudFront only compresses a response that has a Content-Length, and a
 * function URL streams a request-mode response without one. A Web Function's
 * responses keep theirs, so there only those without one (streams, pages the
 * analytics tag was added to) are compressed here.
 *
 * A body of known length up to 1 MiB is compressed in one go; anything else
 * streams through the compressor, which flushes each chunk as it arrives, so
 * a streamed response still reaches the viewer as it is written. Event
 * streams, ranges, already-encoded bodies and `no-transform` pass as they are.
 */

/** CloudFront's own floor: below it the headers outweigh what compression saves. */
const MIN_BYTES = 1000;
const ONE_SHOT_MAX_BYTES = 1024 * 1024;
/** Brotli's default (11) is meant for files compressed once; 4 compresses a dynamic answer about as fast as gzip, and smaller. */
const BROTLI_QUALITY = 4;
const GZIP_LEVEL = 6;

const brotli = promisify(brotliCompress);
const gzipped = promisify(gzip);

export type ContentEncoding = 'br' | 'gzip';

/** The encoding to answer with: brotli unless the viewer prefers gzip; none when it takes neither. */
export function negotiateEncoding(acceptEncoding: string | null | undefined): ContentEncoding | undefined {
  if (!acceptEncoding) return undefined;
  const weights = new Map<string, number>();
  for (const part of acceptEncoding.split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    if (!name) continue;
    const q = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
    weights.set(name.trim(), q ? Number(q.slice(2)) || 0 : 1);
  }
  const weight = (name: string) => weights.get(name) ?? weights.get('*') ?? 0;
  const br = weight('br');
  const gz = weight('gzip');
  if (br > 0 && br >= gz) return 'br';
  return gz > 0 ? 'gzip' : undefined;
}

/** Text-like types; event streams stay as they are, since each event must reach the browser when sent. */
export function isCompressible(contentType: string | null): boolean {
  const type = contentType?.split(';')[0]?.trim().toLowerCase();
  if (!type || type === 'text/event-stream') return false;
  return (
    type.startsWith('text/') ||
    type.endsWith('+json') ||
    type.endsWith('+xml') ||
    type === 'application/json' ||
    type === 'application/javascript' ||
    type === 'application/xml' ||
    type === 'application/x-ndjson' ||
    type === 'application/wasm' ||
    type === 'image/svg+xml'
  );
}

/**
 * `response` compressed for a viewer sending `acceptEncoding`, or itself when
 * it shouldn't be. With `unsizedOnly`, a response with a Content-Length is
 * left to CloudFront.
 */
export async function compressResponse(
  acceptEncoding: string | null | undefined,
  response: Response,
  options: { readonly unsizedOnly?: boolean } = {},
): Promise<Response> {
  const { headers, status } = response;
  if (!response.body || status < 200 || status === 204 || status === 206 || status === 304) return response;
  const encoded = headers.get('content-encoding');
  if ((encoded && encoded !== 'identity') || headers.has('content-range')) return response;
  if (/(^|,)\s*no-transform\s*(,|$)/i.test(headers.get('cache-control') ?? '')) return response;
  if (!isCompressible(headers.get('content-type'))) return response;
  const declared = headers.get('content-length');
  const length = declared === null ? undefined : Number(declared);
  if (length !== undefined && options.unsizedOnly) return response;
  if (length !== undefined && length < MIN_BYTES) return response;

  const encoding = negotiateEncoding(acceptEncoding);
  const out = new Headers(headers);
  const vary = out.get('vary');
  if (!vary) out.set('vary', 'accept-encoding');
  else if (!/(^|,)\s*(accept-encoding|\*)\s*(,|$)/i.test(vary)) out.set('vary', `${vary}, accept-encoding`);
  const init = (h: Headers) => ({ status, statusText: response.statusText, headers: h });
  if (!encoding) return new Response(response.body, init(out));

  out.set('content-encoding', encoding);
  // Compressed bytes are another representation: a strong validator would claim byte equality.
  const etag = out.get('etag');
  if (etag && !etag.startsWith('W/')) out.set('etag', `W/${etag}`);

  if (length !== undefined && length <= ONE_SHOT_MAX_BYTES) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    const compressed =
      encoding === 'br'
        ? await brotli(bytes, {
            params: {
              [constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
              [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
              [constants.BROTLI_PARAM_SIZE_HINT]: bytes.byteLength,
            },
          })
        : await gzipped(bytes, { level: GZIP_LEVEL });
    if (compressed.byteLength >= bytes.byteLength) {
      const plain = new Headers(headers);
      plain.set('vary', out.get('vary')!);
      return new Response(bytes, init(plain));
    }
    out.set('content-length', String(compressed.byteLength));
    return new Response(new Uint8Array(compressed), init(out));
  }

  out.delete('content-length');
  const compressor =
    encoding === 'br'
      ? createBrotliCompress({
          flush: constants.BROTLI_OPERATION_FLUSH,
          params: {
            [constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
            [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
          },
        })
      : createGzip({ flush: constants.Z_SYNC_FLUSH, level: GZIP_LEVEL });
  const pair = Duplex.toWeb(compressor) as ReadableWritablePair<Uint8Array, Uint8Array>;
  return new Response(response.body.pipeThrough(pair), init(out));
}
