/**
 * Authentication: platform tokens (CLI), console session cookies, and GitHub
 * Actions OIDC tokens (CI). All platform-issued tokens are HS256 JWTs signed
 * with the session key in SSM. Membership is re-checked on every request, so
 * removing someone from `platform.config.ts` revokes access on the next deploy.
 */
import { PLATFORM_DEFAULTS } from '@ericminassian/platform-core';
import {
  AdminOnly,
  Authenticated,
  CSRF_HEADER,
  CurrentMember,
  CurrentPrincipal,
  Forbidden,
  MemberOnly,
  type MemberPrincipal,
  type Principal,
  Unauthenticated,
} from '@ericminassian/platform-core/platform-api';
import { Clock, Context, Effect, Layer, Option, Redacted, Schema } from 'effect';
import { HttpServerRequest } from 'effect/http';
import { createRemoteJWKSet, decodeJwt, jwtVerify, SignJWT } from 'jose';
import { ciPrincipalFromClaims, GithubOidcClaims, memberFor } from './authz.ts';
import { Settings } from './config.ts';

export const CONSOLE_COOKIE = '__plat_console';
const ISSUER = 'platform';
const GITHUB_OIDC_ISSUER = 'https://token.actions.githubusercontent.com';

export type TokenUse = 'cli' | 'console';

export const TOKEN_TTL_SECONDS: Record<TokenUse, number> = { cli: 30 * 86400, console: 7 * 86400 };

/** A token that doesn't verify; `message` is jose's reason. */
export class InvalidToken extends Schema.TaggedError<InvalidToken, { readonly brand: unique symbol }>()(
  'InvalidToken',
  { message: Schema.String },
) {}

const invalid = (e: unknown) => new InvalidToken({ message: e instanceof Error ? e.message : String(e) });

export class Tokens extends Context.Service<
  Tokens,
  {
    /** A platform token for a member: `cli` for `plat login`, `console` for the session cookie. */
    issue(
      github: string,
      use: TokenUse,
    ): Effect.Effect<{ readonly token: string; readonly expiresAt: string }>;
    /** The GitHub login a platform token was issued to. */
    verify(token: string, use: TokenUse): Effect.Effect<string, InvalidToken>;
    /** The claims of a GitHub Actions OIDC token minted for the platform's audience. */
    verifyGithubOidc(token: string): Effect.Effect<GithubOidcClaims, InvalidToken>;
  }
>()('@ericminassian/platform-control-plane/Tokens') {
  static readonly layer: Layer.Layer<Tokens, never, Settings> = Layer.effect(
    Tokens,
    Effect.gen(function* () {
      const settings = yield* Settings;
      const decodeClaims = Schema.decodeUnknownEffect(GithubOidcClaims);
      // jose caches the key set and refetches it when GitHub rotates keys.
      const githubJwks = createRemoteJWKSet(new URL(`${GITHUB_OIDC_ISSUER}/.well-known/jwks`));

      const issue = Effect.fn('Tokens.issue')(function* (github: string, use: TokenUse) {
        const key = yield* settings.sessionKey;
        const exp = Math.floor((yield* Clock.currentTimeMillis) / 1000) + TOKEN_TTL_SECONDS[use];
        const token = yield* Effect.promise(() =>
          new SignJWT({ use })
            .setProtectedHeader({ alg: 'HS256' })
            .setIssuer(ISSUER)
            .setAudience(`platform-${use}`)
            .setSubject(github)
            .setIssuedAt()
            .setExpirationTime(exp)
            .sign(Redacted.value(key)),
        );
        return { token, expiresAt: new Date(exp * 1000).toISOString() };
      });

      const verify = Effect.fn('Tokens.verify')(function* (token: string, use: TokenUse) {
        const key = yield* settings.sessionKey;
        const { payload } = yield* Effect.tryPromise({
          try: () =>
            jwtVerify(token, Redacted.value(key), {
              issuer: ISSUER,
              audience: `platform-${use}`,
              algorithms: ['HS256'],
            }),
          catch: invalid,
        });
        if (!payload.sub) return yield* new InvalidToken({ message: 'token has no subject' });
        return payload.sub;
      });

      const verifyGithubOidc = Effect.fn('Tokens.verifyGithubOidc')(function* (token: string) {
        const { payload } = yield* Effect.tryPromise({
          try: () =>
            jwtVerify(token, githubJwks, {
              issuer: GITHUB_OIDC_ISSUER,
              audience: PLATFORM_DEFAULTS.oidcAudience,
              algorithms: ['RS256'],
            }),
          catch: invalid,
        });
        // Signed by GitHub, so a claim of another shape is a token this code can't read: refused.
        return yield* decodeClaims(payload).pipe(
          Effect.mapError((e) => new InvalidToken({ message: `unexpected claims: ${e.message}` })),
        );
      });

      return Tokens.of({ issue, verify, verifyGithubOidc });
    }),
  );
}

/**
 * Dev-only escape hatch: every request acts as this member. Provided by
 * `src/dev.ts` alone, never read from the environment here, so it can't
 * reach Lambda.
 */
export const DevUser = Context.Reference<Option.Option<string>>(
  '@ericminassian/platform-control-plane/DevUser',
  {
    defaultValue: () => Option.none(),
  },
);

/** Who is signed in to the console, from its session cookie. */
export class ConsoleSession extends Context.Service<
  ConsoleSession,
  {
    /**
     * The member the request's console cookie was issued to, while they're
     * still a member; none without a cookie, or with one that doesn't verify.
     */
    readonly member: Effect.Effect<
      Option.Option<MemberPrincipal>,
      never,
      HttpServerRequest.HttpServerRequest
    >;
  }
>()('@ericminassian/platform-control-plane/ConsoleSession') {
  static readonly layer: Layer.Layer<ConsoleSession, never, Settings | Tokens> = Layer.effect(
    ConsoleSession,
    Effect.gen(function* () {
      const settings = yield* Settings;
      const tokens = yield* Tokens;
      const member = Effect.gen(function* () {
        const cookie = (yield* HttpServerRequest.HttpServerRequest).cookies[CONSOLE_COOKIE];
        if (!cookie) return Option.none<MemberPrincipal>();
        // A cookie that doesn't verify, or of someone no longer a member, counts as signed out.
        const login = yield* tokens.verify(cookie, 'console').pipe(Effect.option);
        return Option.flatMap(login, (github) => Option.fromNullishOr(memberFor(settings.platform, github)));
      }).pipe(Effect.withSpan('ConsoleSession.member'));
      return ConsoleSession.of({ member });
    }),
  );
}

/** Methods a cross-site form can't send with a body, so the CSRF header isn't needed. */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const notAMember = (github: string) =>
  new Forbidden({ code: 'not_a_member', message: `${github} is not a platform member` });

/** `Authenticated`: who is calling, from a bearer token or the console cookie. */
export const AuthenticatedLive: Layer.Layer<Authenticated, never, ConsoleSession | Settings | Tokens> =
  Layer.effect(
    Authenticated,
    Effect.gen(function* () {
      const settings = yield* Settings;
      const tokens = yield* Tokens;
      const session = yield* ConsoleSession;
      const devUser = yield* DevUser;
      const member = (github: string) => Option.fromNullishOr(memberFor(settings.platform, github));

      const fromBearer = Effect.fnUntraced(function* (token: string) {
        const iss = yield* Effect.try({
          try: () => decodeJwt(token).iss,
          catch: () => Unauthenticated.of('malformed bearer token'),
        });
        if (iss === GITHUB_OIDC_ISSUER) {
          const claims = yield* tokens
            .verifyGithubOidc(token)
            .pipe(Effect.mapError((e) => Unauthenticated.of(`invalid GitHub OIDC token: ${e.message}`)));
          const ci = ciPrincipalFromClaims(claims);
          if (!ci) return yield* Unauthenticated.of('GitHub OIDC token is missing repository claims');
          return ci;
        }
        const github = yield* tokens
          .verify(token, 'cli')
          .pipe(
            Effect.mapError(() => Unauthenticated.of('invalid or expired platform token; run `plat login`')),
          );
        return yield* Effect.fromOption(member(github)).pipe(Effect.mapError(() => notAMember(github)));
      });

      return Authenticated.of((httpEffect) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const bearer = request.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
          const principal: Option.Option<Principal> = Option.isSome(devUser)
            ? member(devUser.value)
            : bearer
              ? Option.some(yield* fromBearer(bearer))
              : yield* session.member;
          if (Option.isNone(principal))
            return yield* Unauthenticated.of('sign in at the console or run `plat login`');
          const viaCookie = Option.isNone(devUser) && !bearer;
          if (viaCookie && !SAFE_METHODS.has(request.method) && request.headers[CSRF_HEADER] !== '1') {
            return yield* new Forbidden({
              code: 'csrf',
              message: `cookie-authenticated writes need the ${CSRF_HEADER} header`,
            });
          }
          return yield* Effect.provideService(httpEffect, CurrentPrincipal, principal.value);
        }),
      );
    }),
  );

const membersOnly = new Forbidden({ code: 'members_only', message: 'this endpoint needs a member token' });
const adminsOnly = new Forbidden({ code: 'admins_only', message: 'this endpoint is for platform admins' });

/** `MemberOnly`: a CI run's token is refused; a member is the endpoint's `CurrentMember`. */
export const MemberOnlyLive: Layer.Layer<MemberOnly> = Layer.succeed(
  MemberOnly,
  MemberOnly.of((httpEffect) =>
    Effect.gen(function* () {
      const p = yield* CurrentPrincipal;
      if (p.kind !== 'member') return yield* membersOnly;
      return yield* Effect.provideService(httpEffect, CurrentMember, p);
    }),
  ),
);

/** `AdminOnly`: platform admins alone. */
export const AdminOnlyLive: Layer.Layer<AdminOnly> = Layer.succeed(
  AdminOnly,
  AdminOnly.of((httpEffect) =>
    Effect.gen(function* () {
      const p = yield* CurrentPrincipal;
      if (p.kind !== 'member') return yield* membersOnly;
      if (p.role !== 'admin') return yield* adminsOnly;
      return yield* Effect.provideService(httpEffect, CurrentMember, p);
    }),
  ),
);
