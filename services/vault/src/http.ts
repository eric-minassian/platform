import { AppInfo, Auth, CurrentUser, RateLimits } from '@ericminassian/platform';
import { CrossOriginRequest } from '@ericminassian/platform/api';
import { Effect, Layer, Option } from 'effect';
import { HttpServerRequest } from 'effect/http';
import { HttpApiBuilder } from 'effect/http-api';
import { Api, SameOrigin } from './api.ts';
import { Vaults } from './vaults.ts';

/**
 * Per client network: `/unlock` reads whether a user has a vault before
 * anyone signs in, and a passkey opens a vault without a session, so both
 * are open to anyone and counted. Per user: writes, and what makes items.
 */
const LOOKUP = { max: 60, per: '1 minute' } as const;
const UNLOCK = { max: 30, per: '1 minute' } as const;
const ACCOUNT = { max: 60, per: '10 minutes' } as const;

const LookupHandlers = HttpApiBuilder.group(
  Api,
  'lookup',
  Effect.fn(function* (handlers) {
    const vaults = yield* Vaults;
    const auth = yield* Auth;
    const limits = yield* RateLimits;
    return handlers
      .handle('exists', ({ params }) =>
        limits.enforce('vault-lookup', LOOKUP).pipe(
          Effect.andThen(vaults.exists(params.user)),
          Effect.map((exists) => ({ exists })),
        ),
      )
      .handle('me', () => Effect.flatMap(auth.currentUser, (user) => vaults.me(Option.getOrNull(user))));
  }),
);

const UnlockHandlers = HttpApiBuilder.group(
  Api,
  'unlock',
  Effect.fn(function* (handlers) {
    const vaults = yield* Vaults;
    const limits = yield* RateLimits;
    const limited = limits.enforce('vault-unlock', UNLOCK);
    return handlers
      .handle('options', () => Effect.andThen(limited, vaults.unlockOptions))
      .handle('unlock', ({ payload }) => Effect.andThen(limited, vaults.unlock(payload.credential)));
  }),
);

const AccountHandlers = HttpApiBuilder.group(
  Api,
  'account',
  Effect.fn(function* (handlers) {
    const vaults = yield* Vaults;
    const limits = yield* RateLimits;
    /** Runs `f` for the signed-in user once their request fits under the per-user limit. */
    const asUser = <A, E, R>(f: (user: typeof CurrentUser.Service) => Effect.Effect<A, E, R>) =>
      Effect.flatMap(CurrentUser, (user) =>
        Effect.andThen(limits.enforce('vault-account', { ...ACCOUNT, key: user.id }), f(user)),
      );
    return handlers.handleAll({
      passkeyOptions: ({ payload }) => asUser((user) => vaults.passkeyOptions(user, payload.reset)),
      setup: ({ payload }) => asUser((user) => vaults.setup(user, payload)),
      recover: () => asUser((user) => vaults.recover(user)),
      addPasskey: ({ payload }) => asUser((user) => vaults.addPasskey(user, payload)),
      removePasskey: ({ params, payload }) =>
        asUser((user) => vaults.removePasskey(user, params.id, payload.proof)),
      replaceRecovery: ({ payload }) => asUser((user) => vaults.replaceRecovery(user, payload)),
    });
  }),
);

/**
 * `SameOrigin`: a browser names where a request comes from in `Sec-Fetch-Site`
 * and, on every POST, `Origin`; either naming anywhere but the vault refuses
 * it. A request with neither isn't a browser's, so carries no one's cookie.
 */
const SameOriginLive = Layer.effect(
  SameOrigin,
  Effect.gen(function* () {
    const own = new URL((yield* AppInfo).url).origin;
    return (httpEffect) =>
      Effect.gen(function* () {
        const { headers } = yield* HttpServerRequest.HttpServerRequest;
        const site = headers['sec-fetch-site'];
        const origin = headers.origin;
        if ((site !== undefined && site !== 'same-origin') || (origin !== undefined && origin !== own))
          return yield* new CrossOriginRequest({
            message: 'Requests to the vault must come from its own pages',
          });
        return yield* httpEffect;
      });
  }),
);

/**
 * The API's routes with their handlers, still needing the platform's
 * services: `server.ts` provides the real ones, tests the in-memory ones.
 */
export const HttpLive = HttpApiBuilder.layer(Api).pipe(
  Layer.provide([LookupHandlers, UnlockHandlers, AccountHandlers]),
  Layer.provide([Vaults.layer, SameOriginLive]),
);
