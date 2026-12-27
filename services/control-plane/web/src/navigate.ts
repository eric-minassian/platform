/** Goes to a printed URL of the console (`links.ts` prints them): what a row's click, ⌘K and J/K run. */
import { Effect, Schema } from 'effect';
import { Command, Router } from 'effect/ui';

export class Navigate extends Command.Service<Navigate>()('console/Navigate', {
  args: { href: Schema.String },
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Router.Router,
      (router) =>
        ({ href }: { readonly href: string }) =>
          Effect.asVoid(router.navigate(href)),
    ),
  );
}
