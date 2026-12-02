/**
 * AWS APIs that page with a token (`NextToken`, `nextToken`, `Marker`…) as
 * streams: a page is read when the reader needs more, so `Stream.take(n)`
 * reads no page past the one that fills it.
 */
import { Effect, Option, Stream } from 'effect';

/**
 * Every page of a token-paged call: `fetch(undefined)` reads the first,
 * `fetch(next(page))` the following ones, until `next` has no token.
 */
export const pages = <P, E, R>(
  fetch: (token: string | undefined) => Effect.Effect<P, E, R>,
  next: (page: P) => string | undefined,
): Stream.Stream<P, E, R> =>
  Stream.paginate(undefined as string | undefined, (token) =>
    Effect.map(fetch(token), (page) => {
      const following = next(page);
      // An empty token ends the listing too: some APIs answer `""` on the last page.
      return [[page], following ? Option.some(following) : Option.none()] as const;
    }),
  );

/** The items of every page (`items(page)`), as one stream. */
export const pagedItems = <P, A, E, R>(
  fetch: (token: string | undefined) => Effect.Effect<P, E, R>,
  next: (page: P) => string | undefined,
  items: (page: P) => ReadonlyArray<A> | undefined,
): Stream.Stream<A, E, R> =>
  Stream.flatMap(pages(fetch, next), (page) => Stream.fromIterable(items(page) ?? []));
