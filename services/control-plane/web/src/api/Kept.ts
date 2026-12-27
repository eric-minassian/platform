/**
 * What a page's code brings and the console keeps: a service that goes on when its page is left (an
 * upload under way), though it's only loaded with the page. The first page to ask builds it, here, in
 * the root's own scope; later ones get that same one.
 *
 *   Component.provide(kept(Uploader.layer))
 */
import { Context, Effect, Layer } from 'effect';

export class Kept extends Context.Service<
  Kept,
  {
    readonly build: <A, E, R>(layer: Layer.Layer<A, E, R>) => Effect.Effect<Context.Context<A>, E, R>;
  }
>()('console/Kept') {
  static readonly layer = Layer.effect(
    Kept,
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const memoMap = yield* Layer.makeMemoMap;
      return Kept.of({
        build: <A, E, R>(layer: Layer.Layer<A, E, R>) => Layer.buildWithMemoMap(layer, memoMap, scope),
      });
    }),
  );
}

/** `layer`, built once and kept while the console runs. Always give it the same one. */
export const kept = <A, E, R>(layer: Layer.Layer<A, E, R>) =>
  Layer.effectContext(Effect.flatMap(Kept, ({ build }) => build(layer)));
