/**
 * The vault's HTTP API, under `/api/`. The server implements it
 * (`http.ts`) and the page calls it through a client generated from it, so
 * both agree on every path, payload and error. Browser-safe.
 *
 * Three groups by what they need: `lookup` nothing (what `/unlock` reads
 * before anyone signs in), `unlock` a passkey (a signed-in session isn't
 * needed to open a vault with one), `account` a session. Both of those take
 * requests from the vault's own pages only (`SameOrigin`).
 */
import { Authentication, CrossOriginRequest, RateLimited } from '@ericminassian/platform/api';
import { Schema } from 'effect';
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiMiddleware,
  HttpApiSchema,
  OpenApi,
} from 'effect/http-api';
import {
  AddPasskeyPayload,
  AuthenticationResponse,
  CreationOptions,
  CredentialId,
  Me,
  NoVault,
  PasskeyNotFound,
  PasskeyRefused,
  ProofPayload,
  ProofRefused,
  ReplaceRecoveryPayload,
  RequestOptions,
  SetupPayload,
  Unlocked,
  VaultExists,
  WrappedRoot,
} from './domain.ts';

/**
 * Refuses what a browser sends from another origin. Every app on the platform
 * shares the vault's site, so `SameSite` doesn't keep the vault's session
 * cookie off a request from another app's page: without this, any app's page
 * could post a reset to the vault of whoever visits it.
 */
export class SameOrigin extends HttpApiMiddleware.Service<SameOrigin>()('vault/SameOrigin', {
  error: CrossOriginRequest,
}) {}

export class LookupApi extends HttpApiGroup.make('lookup', { topLevel: true }).add(
  /** Whether a user has a vault: `/unlock` offers to unlock it, or to set one up. Rate-limited per network. */
  HttpApiEndpoint.get('exists', '/vaults/:user', {
    params: { user: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)) },
    success: Schema.Struct({ exists: Schema.Boolean }),
    error: RateLimited,
  }),
  /** The session's user (null when signed out) and their vault. */
  HttpApiEndpoint.get('me', '/me', { success: Me }),
) {}

/** Opening a vault with a passkey: a discoverable credential, so the passkey says whose vault it is. */
export class UnlockApi extends HttpApiGroup.make('unlock')
  .add(
    HttpApiEndpoint.post('options', '/options', { success: RequestOptions, error: RateLimited }),
    /** The root key wrapped under the passkey's PRF, and whose it is. */
    HttpApiEndpoint.post('unlock', '/', {
      payload: Schema.Struct({ credential: AuthenticationResponse }),
      success: Unlocked,
      error: [PasskeyRefused, RateLimited],
    }),
  )
  .prefix('/unlock')
  .middleware(SameOrigin) {}

/** The signed-in user's own vault. Writes to an existing vault need `proof` (core `writeProof`), but a reset. */
export class AccountApi extends HttpApiGroup.make('account')
  .add(
    /** Options to create a passkey: for setup, a reset (`reset`: the vault's passkeys aren't excluded) or another device. */
    HttpApiEndpoint.post('passkeyOptions', '/passkeys/options', {
      payload: Schema.Struct({ reset: Schema.Boolean }),
      success: CreationOptions,
      error: RateLimited,
    }),
    HttpApiEndpoint.post('setup', '/setup', {
      payload: SetupPayload,
      success: HttpApiSchema.NoContent,
      error: [VaultExists, PasskeyRefused, RateLimited],
    }),
    /** The root key wrapped under the recovery key. */
    HttpApiEndpoint.post('recover', '/recover', {
      success: Schema.Struct({ wrapped: WrappedRoot }),
      error: [NoVault, RateLimited],
    }),
    HttpApiEndpoint.post('addPasskey', '/passkeys', {
      payload: AddPasskeyPayload,
      success: HttpApiSchema.NoContent,
      error: [NoVault, ProofRefused, PasskeyRefused, RateLimited],
    }),
    HttpApiEndpoint.post('removePasskey', '/passkeys/:id/remove', {
      params: { id: CredentialId },
      payload: ProofPayload,
      success: HttpApiSchema.NoContent,
      error: [NoVault, ProofRefused, PasskeyNotFound, RateLimited],
    }),
    HttpApiEndpoint.post('replaceRecovery', '/recovery', {
      payload: ReplaceRecoveryPayload,
      success: HttpApiSchema.NoContent,
      error: [NoVault, ProofRefused, RateLimited],
    }),
  )
  .middleware(SameOrigin)
  .middleware(Authentication) {}

export class Api extends HttpApi.make('vault')
  .add(LookupApi)
  .add(UnlockApi)
  .add(AccountApi)
  .prefix('/api')
  .annotateMerge(OpenApi.annotations({ title: 'vault' })) {}
