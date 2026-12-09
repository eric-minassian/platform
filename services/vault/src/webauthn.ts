/**
 * WebAuthn's checks, through `@simplewebauthn/server`: the relying party is
 * the vault's own host, and every ceremony requires user verification.
 */
import { verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server';
import { Effect, Schema } from 'effect';
import { type AuthenticationResponse, PasskeyRefused, type RegistrationResponse } from './domain.ts';

/** EdDSA, ES256, RS256: what the options offer and the checks accept, the same on every runtime. */
export const ALGORITHMS = [-8, -7, -257] as const;

/** How long a ceremony's challenge is good for, and how long the browser waits for the person. */
export const CHALLENGE_SECONDS = 300;

/**
 * How long a registration's challenge is good for: setup checks it when it
 * saves, after the person has written down their recovery key.
 */
export const REGISTRATION_SECONDS = 1800;

/** Who the vault's passkeys belong to: its host, and its origin as browsers report it. */
export interface RelyingParty {
  readonly id: string;
  readonly origin: string;
}

/** The relying party at the stage's public URL (`AppInfo.url`). */
export const relyingPartyAt = (url: string): RelyingParty => {
  const u = new URL(url);
  return { id: u.hostname, origin: u.origin };
};

export const toBase64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');
export const fromBase64url = (text: string): Uint8Array<ArrayBuffer> =>
  new Uint8Array(Buffer.from(text, 'base64url'));
export const randomBase64url = (bytes: number): string =>
  toBase64url(crypto.getRandomValues(new Uint8Array(bytes)));

const ClientData = Schema.fromJsonString(Schema.Struct({ challenge: Schema.String }));

/** The challenge a response's `clientDataJSON` signed, to find it by before verifying the rest. */
export const challengeOf = (clientDataJSON: string) =>
  Schema.decodeEffect(ClientData)(Buffer.from(clientDataJSON, 'base64url').toString('utf8')).pipe(
    Effect.map((data) => data.challenge),
    Effect.mapError(
      () => new PasskeyRefused({ reason: 'invalid', message: 'the response has no readable client data' }),
    ),
  );

const refused = (cause: unknown) =>
  new PasskeyRefused({
    reason: 'invalid',
    message: cause instanceof Error ? cause.message : 'the passkey’s response didn’t verify',
  });

/** A new passkey's public key and what its authenticator said of it, once its attestation verifies. */
export const verifyRegistration = (rp: RelyingParty, response: RegistrationResponse, challenge: string) =>
  Effect.tryPromise({
    try: () =>
      verifyRegistrationResponse({
        // The page never sends extension results; the library wants the field.
        response: {
          ...response,
          response: {
            clientDataJSON: response.response.clientDataJSON,
            attestationObject: response.response.attestationObject,
            ...(response.response.transports ? { transports: [...response.response.transports] } : {}),
          },
          clientExtensionResults: {},
        },
        expectedChallenge: challenge,
        expectedOrigin: rp.origin,
        expectedRPID: rp.id,
        requireUserVerification: true,
        supportedAlgorithmIDs: [...ALGORITHMS],
      }),
    catch: refused,
  }).pipe(
    Effect.flatMap((result) =>
      result.verified
        ? Effect.succeed({
            id: result.registrationInfo.credential.id,
            publicKey: toBase64url(result.registrationInfo.credential.publicKey),
            counter: result.registrationInfo.credential.counter,
            transports: response.response.transports ?? [],
            backedUp: result.registrationInfo.credentialBackedUp,
          })
        : Effect.fail(refused(undefined)),
    ),
  );

/** The authenticator's new counter and backup state, once an assertion by the passkey verifies. */
export const verifyAssertion = (
  rp: RelyingParty,
  response: AuthenticationResponse,
  challenge: string,
  passkey: {
    readonly id: string;
    readonly publicKey: string;
    readonly counter: number;
    readonly transports: ReadonlyArray<string>;
  },
) =>
  Effect.tryPromise({
    try: () =>
      verifyAuthenticationResponse({
        response: { ...response, response: { ...response.response }, clientExtensionResults: {} },
        expectedChallenge: challenge,
        expectedOrigin: rp.origin,
        expectedRPID: rp.id,
        credential: {
          id: passkey.id,
          publicKey: fromBase64url(passkey.publicKey),
          counter: passkey.counter,
          transports: [...passkey.transports],
        },
        requireUserVerification: true,
      }),
    catch: refused,
  }).pipe(
    Effect.flatMap((result) =>
      result.verified
        ? Effect.succeed({
            counter: result.authenticationInfo.newCounter,
            backedUp: result.authenticationInfo.credentialBackedUp,
          })
        : Effect.fail(refused(undefined)),
    ),
  );
