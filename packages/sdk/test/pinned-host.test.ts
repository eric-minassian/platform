import { assert, it } from '@effect/vitest';
import { Effect } from 'effect';
import { PlatformTest } from '../src/testing.ts';

// The router gives a pinned deployment's server requests cache entries of their own by adding the
// pin's expiry to x-platform-host as a port (cloudfront-function.ts in core).
it.effect('a pinned request’s host is the public host, without the port the router adds for the cache', () =>
  Effect.gen(function* () {
    const { fetch } = yield* PlatformTest.fetch(async (req: Request) => Response.json({ url: req.url }), {
      bindings: { host: 'shop.example.com', url: 'https://shop.example.com' },
    });
    const res = yield* Effect.promise(() =>
      fetch(
        new Request('http://x/api/me?a=1', { headers: { 'x-platform-host': 'www.shop.example:1764470400' } }),
      ),
    );
    assert.strictEqual(
      ((yield* Effect.promise(() => res.json())) as { url: string }).url,
      'https://www.shop.example/api/me?a=1',
    );
  }),
);
