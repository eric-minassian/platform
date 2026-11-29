import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { compressResponse, isCompressible, negotiateEncoding } from '../src/runtime/compress.ts';

const text = 'the quick brown fox jumps over the lazy dog '.repeat(100);

describe('response compression', () => {
  it('picks brotli unless the viewer prefers gzip or refuses it', () => {
    expect(negotiateEncoding('gzip, deflate, br, zstd')).toBe('br');
    expect(negotiateEncoding('br,gzip')).toBe('br');
    expect(negotiateEncoding('gzip')).toBe('gzip');
    expect(negotiateEncoding('br;q=0, gzip')).toBe('gzip');
    expect(negotiateEncoding('br;q=0.4, gzip;q=0.8')).toBe('gzip');
    expect(negotiateEncoding('*')).toBe('br');
    expect(negotiateEncoding('identity')).toBeUndefined();
    expect(negotiateEncoding(undefined)).toBeUndefined();
  });

  it('takes text-like types only', () => {
    for (const t of [
      'text/html; charset=utf-8',
      'application/json',
      'application/problem+json',
      'image/svg+xml',
    ])
      expect(isCompressible(t), t).toBe(true);
    for (const t of ['text/event-stream', 'image/png', 'application/octet-stream', 'application/zip', null])
      expect(isCompressible(t), String(t)).toBe(false);
  });

  it('leaves small, ranged, encoded and no-transform answers as they are', async () => {
    const cases = [
      new Response('small', { headers: { 'content-type': 'text/plain', 'content-length': '5' } }),
      new Response(text, {
        status: 206,
        headers: { 'content-type': 'text/plain', 'content-range': 'bytes 0-1/9' },
      }),
      new Response(text, { headers: { 'content-type': 'text/plain', 'content-encoding': 'gzip' } }),
      new Response(text, {
        headers: { 'content-type': 'text/plain', 'cache-control': 'public, no-transform' },
      }),
      new Response(null, { status: 304 }),
    ];
    for (const response of cases) expect(await compressResponse('br', response)).toBe(response);
  });

  it('leaves what has a length to CloudFront on a Web Function', async () => {
    const sized = new Response(text, {
      headers: { 'content-type': 'text/html', 'content-length': String(text.length) },
    });
    expect(await compressResponse('gzip', sized, { unsizedOnly: true })).toBe(sized);
    const unsized = await compressResponse(
      'gzip',
      new Response(text, { headers: { 'content-type': 'text/html', vary: 'cookie' } }),
      { unsizedOnly: true },
    );
    expect(unsized.headers.get('content-encoding')).toBe('gzip');
    expect(unsized.headers.get('vary')).toBe('cookie, accept-encoding');
    expect(gunzipSync(Buffer.from(await unsized.arrayBuffer())).toString()).toBe(text);
  });

  it('sends a known body in one go with its compressed length, keeping cookies', async () => {
    const headers = new Headers({ 'content-type': 'text/plain', 'content-length': String(text.length) });
    headers.append('set-cookie', 'a=1');
    headers.append('set-cookie', 'b=2');
    const res = await compressResponse('gzip', new Response(text, { headers }));
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(res.headers.get('content-length')).toBe(String(bytes.length));
    expect(res.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
    expect(gunzipSync(bytes).toString()).toBe(text);
  });
});
