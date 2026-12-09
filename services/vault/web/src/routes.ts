/**
 * The vault's pages: `/unlock`, which an app sends the person to for its key
 * (core `HandoffRequest` in the query), and `/`, where they manage their
 * vault. Each search value is optional here: the unlock page says what's
 * missing rather than the Router failing.
 */
import { Schema } from 'effect';
import { Route } from 'effect/ui';

const text = Schema.optional(Schema.String);

export const VaultRoute = Route.union({
  /** `recovery`: back from signing in to use the recovery key, so its form opens. */
  Unlock: Route.make('/unlock', {
    search: { to: text, key: text, user: text, state: text, recovery: Schema.optional(Schema.Literal('1')) },
  }),
  Manage: Route.make('/'),
  NotFound: Route.make('/*'),
});
export type VaultRoute = typeof VaultRoute.Type;

export const UnlockRoute = VaultRoute.subset(['Unlock']);
export type UnlockRoute = typeof UnlockRoute.Type;
