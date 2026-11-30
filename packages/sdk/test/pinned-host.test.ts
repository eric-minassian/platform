import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPlatformFetch, resetPlatform, useTestBindings } from '../src/testing.ts';

// The router gives a pinned deployment's server requests cache entries of their own by adding the
// pin's expiry to x-platform-host as a port (cloudfront-function.ts in core).
describe('a pinned request’s host', () => {
  beforeEach(() => {
    useTestBindings({ host: 'shop.example.com', url: 'https://shop.example.com' });
  });
  afterEach(() => resetPlatform());

  it('is the public host, without the port the router adds for the cache', async () => {
    const f = createPlatformFetch(async (req: Request) => Response.json({ url: req.url }));
    const res = await f(
      new Request('http://x/api/me?a=1', { headers: { 'x-platform-host': 'www.shop.example:1764470400' } }),
    );
    expect(((await res.json()) as { url: string }).url).toBe('https://www.shop.example/api/me?a=1');
  });
});
