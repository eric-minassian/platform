/**
 * What the vault keeps in its table: per user a vault, per passkey a record,
 * and WebAuthn's challenges until they're used or expire. Nothing here opens
 * anything without a passkey's PRF output or the recovery key, neither of
 * which reaches the server.
 */
import { Schema } from 'effect';

/** A user's vault: the root key wrapped under the recovery key, and what proves a write comes from its holder. */
export const VaultRecord = Schema.Struct({
  userId: Schema.String,
  email: Schema.optionalKey(Schema.String),
  /** WebAuthn's `user.id` for this user's passkeys: 32 random bytes, base64url. Kept across resets. */
  userHandle: Schema.String,
  /** The root key wrapped under the recovery key (`w1.…`). */
  recovery: Schema.String,
  /** SHA-256 of core `writeProof(root)`, base64url. */
  proofHash: Schema.String,
  /**
   * Which root key this is: new at setup and at every reset. A passkey of
   * another epoch wraps a root key from before a reset, so it opens nothing.
   */
  epoch: Schema.String,
  createdAt: Schema.DateTimeUtcFromString,
  recoveryUpdatedAt: Schema.DateTimeUtcFromString,
  updatedAt: Schema.DateTimeUtcFromString,
});
export type VaultRecord = typeof VaultRecord.Type;

/** A passkey that opens a vault: its public key, and the root key wrapped under its PRF output. */
export const PasskeyRecord = Schema.Struct({
  /** The credential id, base64url. */
  id: Schema.String,
  userId: Schema.String,
  epoch: Schema.String,
  /** The COSE public key, base64url. */
  publicKey: Schema.String,
  /** The authenticator's signature counter as last seen (0 for those that keep none). */
  counter: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  transports: Schema.Array(Schema.String),
  backedUp: Schema.Boolean,
  /** The root key wrapped under this passkey's PRF output (`w1.…`). */
  wrapped: Schema.String,
  createdAt: Schema.DateTimeUtcFromString,
  lastUsedAt: Schema.NullOr(Schema.DateTimeUtcFromString),
});
export type PasskeyRecord = typeof PasskeyRecord.Type;

/** A WebAuthn challenge, good once, until `expiresAt`. */
export const ChallengeRecord = Schema.Struct({
  /** The challenge itself, base64url. */
  id: Schema.String,
  purpose: Schema.Literals(['register', 'unlock']),
  /** `register`: the signed-in user the options were for. */
  userId: Schema.optionalKey(Schema.String),
  /** `register`: the `user.id` the options named. */
  userHandle: Schema.optionalKey(Schema.String),
  /** Epoch seconds; the table's TTL deletes it some time after. */
  expiresAt: Schema.Int,
  /** Set by the one request that used it. */
  used: Schema.optionalKey(Schema.Boolean),
});
export type ChallengeRecord = typeof ChallengeRecord.Type;
