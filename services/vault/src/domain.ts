/**
 * What the vault's server and its page exchange, as schemas. Browser-safe:
 * the page's API client is generated from `api.ts`, which imports this.
 *
 * The server only ever holds the root key wrapped (core `wrapRoot`): under
 * each passkey's PRF output and under the recovery key. Nothing here carries
 * a PRF output, a recovery key or a root key.
 */
import { Schema } from 'effect';

const base64url = (max: number) =>
  Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]+$/), Schema.isMaxLength(max));

/** A credential id, as WebAuthn's JSON forms give it: at most 1023 bytes (the spec's limit), base64url. */
export const CredentialId = base64url(1364);

/** A root key wrapped by core `wrapRoot`: `w1.` and 60 bytes (iv, key, tag) in base64url. */
export const WrappedRoot = Schema.String.check(Schema.isPattern(/^w1\.[A-Za-z0-9_-]{80}$/));

/** Core `writeProof`, or `proofHash` of one: 32 bytes in base64url. */
export const Proof = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/));

/**
 * `PublicKeyCredential` from `navigator.credentials.create()`, as JSON
 * (WebAuthn's `RegistrationResponseJSON`). `clientExtensionResults` is always
 * empty: the page never sends the PRF's output, which is the secret wrapping
 * the root key.
 */
export const RegistrationResponse = Schema.Struct({
  id: CredentialId,
  rawId: CredentialId,
  type: Schema.Literal('public-key'),
  response: Schema.Struct({
    clientDataJSON: base64url(4096),
    attestationObject: base64url(16_384),
    transports: Schema.optionalKey(
      Schema.Array(Schema.String.check(Schema.isMaxLength(32))).check(Schema.isMaxLength(8)),
    ),
  }),
  authenticatorAttachment: Schema.optionalKey(Schema.Literals(['platform', 'cross-platform'])),
  clientExtensionResults: Schema.Struct({}),
});
export type RegistrationResponse = typeof RegistrationResponse.Type;

/** `PublicKeyCredential` from `navigator.credentials.get()`, as JSON (`AuthenticationResponseJSON`), without extension results. */
export const AuthenticationResponse = Schema.Struct({
  id: CredentialId,
  rawId: CredentialId,
  type: Schema.Literal('public-key'),
  response: Schema.Struct({
    clientDataJSON: base64url(4096),
    authenticatorData: base64url(4096),
    signature: base64url(1024),
    userHandle: Schema.optionalKey(base64url(128)),
  }),
  authenticatorAttachment: Schema.optionalKey(Schema.Literals(['platform', 'cross-platform'])),
  clientExtensionResults: Schema.Struct({}),
});
export type AuthenticationResponse = typeof AuthenticationResponse.Type;

/** The parts of `PublicKeyCredentialCreationOptionsJSON` the server sets; the page adds the PRF extension. */
export const CreationOptions = Schema.Struct({
  challenge: Schema.String,
  rp: Schema.Struct({ id: Schema.String, name: Schema.String }),
  user: Schema.Struct({ id: Schema.String, name: Schema.String, displayName: Schema.String }),
  pubKeyCredParams: Schema.Array(Schema.Struct({ type: Schema.Literal('public-key'), alg: Schema.Int })),
  timeout: Schema.Int,
  excludeCredentials: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      type: Schema.Literal('public-key'),
      transports: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  ),
  authenticatorSelection: Schema.Struct({
    residentKey: Schema.Literal('required'),
    requireResidentKey: Schema.Literal(true),
    userVerification: Schema.Literal('required'),
  }),
  attestation: Schema.Literal('none'),
});
export type CreationOptions = typeof CreationOptions.Type;

/** The parts of `PublicKeyCredentialRequestOptionsJSON` the server sets: any of the vault's passkeys may answer. */
export const RequestOptions = Schema.Struct({
  challenge: Schema.String,
  rpId: Schema.String,
  timeout: Schema.Int,
  userVerification: Schema.Literal('required'),
});
export type RequestOptions = typeof RequestOptions.Type;

/** A user as the vault knows them: the shared user pool's id, and the email they signed in with. */
export const VaultUser = Schema.Struct({ id: Schema.String, email: Schema.optionalKey(Schema.String) });
export type VaultUser = typeof VaultUser.Type;

/** One of a vault's passkeys, without what it wraps. */
export const PasskeySummary = Schema.Struct({
  id: Schema.String,
  createdAt: Schema.DateTimeUtcFromString,
  lastUsedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
  /** Synced by its provider (a password manager), so on the user's other devices too. */
  backedUp: Schema.Boolean,
});
export type PasskeySummary = typeof PasskeySummary.Type;

/** The signed-in user's vault, without what it wraps. */
export const VaultSummary = Schema.Struct({
  createdAt: Schema.DateTimeUtcFromString,
  recoveryUpdatedAt: Schema.DateTimeUtcFromString,
  passkeys: Schema.Array(PasskeySummary),
});
export type VaultSummary = typeof VaultSummary.Type;

/** `GET /api/me`: who the session is (null: signed out) and their vault (null: none yet). */
export const Me = Schema.Struct({ user: Schema.NullOr(VaultUser), vault: Schema.NullOr(VaultSummary) });
export type Me = typeof Me.Type;

export const SetupPayload = Schema.Struct({
  /** Null when the passkey has no PRF: the vault then opens with the recovery key alone. */
  passkey: Schema.NullOr(Schema.Struct({ credential: RegistrationResponse, wrapped: WrappedRoot })),
  recovery: WrappedRoot,
  proofHash: Proof,
  /** Reset: replace the user's vault, and drop its passkeys. */
  replace: Schema.Boolean,
});
export type SetupPayload = typeof SetupPayload.Type;

export const AddPasskeyPayload = Schema.Struct({
  credential: RegistrationResponse,
  wrapped: WrappedRoot,
  proof: Proof,
});
export type AddPasskeyPayload = typeof AddPasskeyPayload.Type;

export const ProofPayload = Schema.Struct({ proof: Proof });

export const ReplaceRecoveryPayload = Schema.Struct({ recovery: WrappedRoot, proof: Proof });
export type ReplaceRecoveryPayload = typeof ReplaceRecoveryPayload.Type;

/** `POST /api/unlock`: whose vault the passkey opens, and the root key wrapped under its PRF. */
export const Unlocked = Schema.Struct({ user: VaultUser, wrapped: WrappedRoot });
export type Unlocked = typeof Unlocked.Type;

// ---------------------------------------------------------------- errors

/** 409: setup for a user who has a vault, without `replace`. */
export class VaultExists extends Schema.TaggedError<VaultExists, { readonly brand: unique symbol }>()(
  'VaultExists',
  { message: Schema.String },
  { httpApiStatus: 409 },
) {}

/** 404: the signed-in user has no vault yet. */
export class NoVault extends Schema.TaggedError<NoVault, { readonly brand: unique symbol }>()(
  'NoVault',
  { message: Schema.String },
  { httpApiStatus: 404 },
) {}

/** 403: a write's `proof` isn't the one the vault's root key gives. */
export class ProofRefused extends Schema.TaggedError<ProofRefused, { readonly brand: unique symbol }>()(
  'ProofRefused',
  { message: Schema.String },
  { httpApiStatus: 403 },
) {}

/**
 * 400: a passkey's registration or assertion didn't verify. `stale`: it
 * belongs to a vault that was reset since; `unknown`: the vault has no such
 * passkey (removed, or never saved).
 */
export const PasskeyRefusal = Schema.Literals(['challenge', 'invalid', 'unknown', 'stale', 'limit']);
export type PasskeyRefusal = typeof PasskeyRefusal.Type;

export class PasskeyRefused extends Schema.TaggedError<PasskeyRefused, { readonly brand: unique symbol }>()(
  'PasskeyRefused',
  { reason: PasskeyRefusal, message: Schema.String },
  { httpApiStatus: 400 },
) {}

/** 404: removing a passkey the vault doesn't have. */
export class PasskeyNotFound extends Schema.TaggedError<PasskeyNotFound, { readonly brand: unique symbol }>()(
  'PasskeyNotFound',
  { message: Schema.String },
  { httpApiStatus: 404 },
) {}

/** Passkeys a vault keeps at most. */
export const MAX_PASSKEYS = 20;
