import {
  fingerprint,
  type FlagEvaluation,
  type FlagUnit,
  type TrackProps,
} from '@ericminassian/platform-core';
import { Context, Effect, Layer, Option } from 'effect';
import { HttpServerRequest } from 'effect/http';
import { cleanProps } from './agent/events.ts';
import type { FlagName, FlagValue, TrackArgs, TrackedEventName } from './register.ts';
import { AuthSessions } from './runtime/auth/index.ts';
import { Bindings } from './runtime/bindings.ts';
import type { AwsClients } from './runtime/clients.ts';
import { RequestContext } from './runtime/context.ts';
import { exposureLine, firstExposure, makeFlagRules } from './runtime/flags.ts';
import { appendTo, MemoryLog, PlatformMemory } from './runtime/memory-log.ts';
import { bearerUser, type MemoryUser } from './runtime/memory.ts';
import { line } from './runtime/telemetry.ts';

type Request = HttpServerRequest.HttpServerRequest;

/** The part of a signed-in user analytics and flags use. */
export interface AnalyticsUser {
  readonly id: string;
  readonly email?: string | undefined;
}

/** Looks up a request's signed-in user (undefined when signed out, or the app has no auth). */
export type UserLookup = (request: Request) => Effect.Effect<AnalyticsUser | undefined>;

/** The signed-in user, once per request (the server wrapper and `Auth` share the lookup). */
const sessionUser = Effect.gen(function* () {
  const b = yield* Bindings;
  const sessions = yield* AuthSessions;
  const lookup: UserLookup = (request) =>
    Effect.gen(function* () {
      const known = (yield* RequestContext)?.user;
      if (known !== undefined) return known ?? undefined;
      if (!b.auth) return undefined;
      const web = yield* Effect.orDie(HttpServerRequest.toWeb(request));
      return (yield* sessions.user(web)) ?? undefined;
    });
  return lookup;
});

/** A `track` from the server or a worker, as `Analytics` hands it on. */
export interface ServerTrack {
  readonly name: string;
  readonly props?: TrackProps;
  readonly user?: AnalyticsUser;
  readonly sid?: string;
}

/**
 * Product events from the server and worker (`analytics.events` in
 * `plat.config.ts`), beside the browser's `track()`: the same names and
 * props, counted together in the console's Events and in funnels.
 */
export class Analytics extends Context.Service<
  Analytics,
  {
    /**
     * Records event `name` with its declared props. In a request it carries
     * the signed-in user and the browser session that made the call, so
     * funnels join it to the session's page views; in a worker job, neither.
     */
    track<E extends TrackedEventName>(name: E, ...props: TrackArgs<E>): Effect.Effect<void>;
  }
>()('@ericminassian/platform/Analytics') {
  /** Writes `track` lines (`src: 'server'`) with the stage's telemetry. */
  static readonly layer: Layer.Layer<Analytics, never, Bindings | AuthSessions> = Layer.effect(
    Analytics,
    Effect.map(sessionUser, (user) =>
      makeAnalytics(user, ({ name, props, user: who, sid }) =>
        line('track', {
          name,
          ...(props ? { props } : {}),
          src: 'server',
          ...(who ? { user: fingerprint([who.id]) } : {}),
          ...(sid ? { sid } : {}),
        }),
      ),
    ),
  );

  /**
   * In memory: events are recorded (`Platform.Memory`'s `tracked`), with the
   * user a request signs in as among `users` (`Authorization: Bearer <id>`).
   */
  static readonly layerMemory = (
    options: { readonly users?: ReadonlyArray<MemoryUser> } = {},
  ): Layer.Layer<Analytics | PlatformMemory> =>
    Layer.effect(
      Analytics,
      MemoryLog.useSync((log) => {
        const signedIn = bearerUser(options.users ?? []);
        return makeAnalytics(
          (request) => Effect.sync(() => signedIn(request)),
          ({ name, props, user }) =>
            appendTo(log.tracked, {
              name,
              ...(props ? { props } : {}),
              ...(user ? { userId: user.id } : {}),
            }),
        );
      }),
    ).pipe(Layer.provideMerge(PlatformMemory.layer));
}

export function makeAnalytics(
  user: UserLookup,
  record: (event: ServerTrack) => Effect.Effect<void>,
): Analytics['Service'] {
  const track = (name: string, props?: unknown) =>
    Effect.gen(function* () {
      const request = yield* Effect.serviceOption(HttpServerRequest.HttpServerRequest);
      const who = Option.isSome(request) ? yield* user(request.value) : undefined;
      const clean = cleanProps(props);
      const sid = (yield* RequestContext)?.sid;
      yield* record({
        name,
        ...(clean ? { props: clean } : {}),
        ...(who ? { user: who } : {}),
        ...(sid ? { sid } : {}),
      });
    });
  return Analytics.of({ track });
}

/**
 * Feature flags (`flags` in `plat.config.ts`), with the rules set per stage
 * in the console or with `plat flags`: a change applies within 30 s, without
 * a deploy. A flag reads as a boolean, or as one of its declared variants.
 */
export class Flags extends Context.Service<
  Flags,
  {
    /**
     * Flag `name` for the request's signed-in user, else the browser session
     * that made the call: what the page reads with `flag()`, so a page and its
     * API agree. The first read per request writes an exposure, which
     * experiments count.
     */
    get<F extends FlagName>(name: F): Effect.Effect<FlagValue<F>, never, Request>;
    /** Flag `name` for `key` (a user or account id): for worker jobs, which have no request. */
    get<F extends FlagName>(name: F, options: { readonly key: string }): Effect.Effect<FlagValue<F>>;
  }
>()('@ericminassian/platform/Flags') {
  /**
   * The stage's rules from the platform's table (cached 30 s), or `plat dev
   * --flag` values; each first read per request or job writes an `exposure` line.
   */
  static readonly layer: Layer.Layer<Flags, never, Bindings | AwsClients | AuthSessions> = Layer.effect(
    Flags,
    Effect.gen(function* () {
      const rules = yield* makeFlagRules;
      return makeFlags(rules.evaluate, yield* sessionUser, exposureLine);
    }),
  );

  /**
   * In memory, reading `flags` (reading one it doesn't hold is a defect
   * naming it); each first read per request or job is recorded
   * (`Platform.Memory`'s `exposures`).
   */
  static readonly layerMemory = (
    options: {
      readonly flags?: Readonly<Record<string, boolean | string>>;
      readonly users?: ReadonlyArray<MemoryUser>;
    } = {},
  ): Layer.Layer<Flags | PlatformMemory> =>
    Layer.effect(
      Flags,
      MemoryLog.useSync((log) => {
        const values = new Map(Object.entries(options.flags ?? {}));
        const signedIn = bearerUser(options.users ?? []);
        return makeFlags(
          (name) =>
            Effect.suspend(() => {
              const value = values.get(name);
              return value === undefined
                ? Effect.die(new Error(`Flag ${name} is not set in layerMemory({ flags })`))
                : Effect.succeed({ variant: String(value), value, reason: 'override' as const });
            }),
          (request) => Effect.sync(() => signedIn(request)),
          (flag, evaluation) =>
            Effect.flatMap(firstExposure(flag), (first) =>
              first ? appendTo(log.exposures, { flag, variant: evaluation.variant }) : Effect.void,
            ),
        );
      }),
    ).pipe(Layer.provideMerge(PlatformMemory.layer));
}

export function makeFlags(
  evaluateFlag: (name: string, unit: FlagUnit) => Effect.Effect<FlagEvaluation>,
  user: UserLookup,
  exposed: (name: string, evaluation: FlagEvaluation, unit: FlagUnit) => Effect.Effect<void>,
): Flags['Service'] {
  const get = (name: string, options?: { readonly key: string }) =>
    Effect.gen(function* () {
      let unit: FlagUnit;
      if (options) unit = { key: options.key };
      else {
        const who = yield* user(yield* HttpServerRequest.HttpServerRequest);
        const sid = (yield* RequestContext)?.sid;
        unit = {
          ...(who ? { user: fingerprint([who.id]), ...(who.email ? { email: who.email } : {}) } : {}),
          ...(sid ? { sid } : {}),
        };
      }
      const evaluation = yield* evaluateFlag(name, unit);
      yield* exposed(name, evaluation, unit);
      return evaluation.value;
    });
  // With a key, nothing needs the request; the overloads say so.
  return Flags.of({ get: get as Flags['Service']['get'] });
}
