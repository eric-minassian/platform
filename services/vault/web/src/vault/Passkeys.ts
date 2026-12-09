/**
 * WebAuthn in the browser: passkeys made and used with the PRF extension,
 * whose output (`PRF_SALT` evaluated by the passkey) is the secret the root
 * key is wrapped under. That output stays in the page: what goes to the
 * server is the credential as WebAuthn's JSON, without extension results.
 *
 * Each call runs `navigator.credentials` as the Command's body starts,
 * inside the click that issued it, which Safari requires.
 */
import { PRF_SALT } from '@ericminassian/platform-core/vault';
import { Context, Effect, Layer, Schema } from 'effect';
import type {
  AuthenticationResponse,
  CreationOptions,
  RegistrationResponse,
  RequestOptions,
} from '../../../src/domain.ts';
import { fromBase64url, toBase64url } from './bytes.ts';

/** Why a passkey ceremony ended without one. */
export const PasskeyProblem = Schema.Literals([
  /** Dismissed, timed out, or no passkey was chosen. */
  'cancelled',
  /** This authenticator already has one of the vault's passkeys for the user (`excludeCredentials`). */
  'exists',
  /** The browser has no WebAuthn, or not on this page. */
  'unsupported',
  'failed',
]);
export type PasskeyProblem = typeof PasskeyProblem.Type;

export class PasskeyFailed extends Schema.TaggedError<PasskeyFailed, { readonly brand: unique symbol }>()(
  'PasskeyFailed',
  {
    problem: PasskeyProblem,
    message: Schema.String,
  },
) {}

export interface Created {
  readonly response: RegistrationResponse;
  /** The PRF's output, when the authenticator gave it at creation. */
  readonly prf: Uint8Array<ArrayBuffer> | undefined;
  /** Whether the passkey has a PRF at all: some give its output only when used (`Passkeys.get`). */
  readonly prfEnabled: boolean;
}

export interface Asserted {
  readonly response: AuthenticationResponse;
  readonly prf: Uint8Array<ArrayBuffer> | undefined;
}

const failure = (cause: unknown): PasskeyFailed => {
  const name = cause instanceof DOMException ? cause.name : undefined;
  if (name === 'NotAllowedError' || name === 'AbortError')
    return new PasskeyFailed({ problem: 'cancelled', message: 'No passkey was used' });
  if (name === 'InvalidStateError')
    return new PasskeyFailed({
      problem: 'exists',
      message: 'This device already has a passkey for your vault',
    });
  if (name === 'NotSupportedError')
    return new PasskeyFailed({
      problem: 'unsupported',
      message: 'This browser can’t make a passkey the vault can use',
    });
  return new PasskeyFailed({
    problem: 'failed',
    message: cause instanceof Error ? cause.message : 'The passkey didn’t work',
  });
};

const supported = () =>
  typeof window.PublicKeyCredential === 'function' && typeof navigator.credentials?.create === 'function'
    ? Effect.void
    : Effect.fail(new PasskeyFailed({ problem: 'unsupported', message: 'This browser has no passkeys' }));

const prfOutput = (credential: PublicKeyCredential): Uint8Array<ArrayBuffer> | undefined => {
  const first = credential.getClientExtensionResults().prf?.results?.first;
  if (!first) return undefined;
  return new Uint8Array(
    ArrayBuffer.isView(first)
      ? first.buffer.slice(first.byteOffset, first.byteOffset + first.byteLength)
      : first.slice(0),
  );
};

const attachment = (
  credential: PublicKeyCredential,
): { readonly authenticatorAttachment?: 'platform' | 'cross-platform' } => {
  const kind = credential.authenticatorAttachment;
  return kind === 'platform' || kind === 'cross-platform' ? { authenticatorAttachment: kind } : {};
};

const prfInputs = { prf: { eval: { first: PRF_SALT } } } satisfies AuthenticationExtensionsClientInputs;

export class Passkeys extends Context.Service<
  Passkeys,
  {
    /** A new passkey for the vault, asking its PRF's output. */
    create(options: CreationOptions): Effect.Effect<Created, PasskeyFailed>;
    /**
     * An assertion by one of the vault's passkeys (any discoverable one, or
     * `only`), with its PRF's output. A challenge made here, not by the
     * server, does for reading the PRF alone: nothing verifies it.
     */
    get(options: RequestOptions, only?: string): Effect.Effect<Asserted, PasskeyFailed>;
    /** Tells the passkey's provider the vault no longer has it, where the browser can (best effort). */
    forget(rpId: string, credentialId: string): Effect.Effect<void>;
  }
>()('vault/Passkeys') {
  static readonly layer = Layer.succeed(
    Passkeys,
    Passkeys.of({
      create: (options) =>
        supported().pipe(
          Effect.andThen(
            Effect.tryPromise({
              try: () =>
                navigator.credentials.create({
                  publicKey: {
                    challenge: fromBase64url(options.challenge),
                    rp: options.rp,
                    user: {
                      id: fromBase64url(options.user.id),
                      name: options.user.name,
                      displayName: options.user.displayName,
                    },
                    pubKeyCredParams: options.pubKeyCredParams.map((p) => ({ type: p.type, alg: p.alg })),
                    timeout: options.timeout,
                    excludeCredentials: options.excludeCredentials.map((c) => ({
                      type: c.type,
                      id: fromBase64url(c.id),
                      ...(c.transports ? { transports: c.transports as AuthenticatorTransport[] } : {}),
                    })),
                    authenticatorSelection: options.authenticatorSelection,
                    attestation: options.attestation,
                    extensions: prfInputs,
                  },
                }),
              catch: failure,
            }),
          ),
          Effect.flatMap((credential) => {
            if (
              !(credential instanceof PublicKeyCredential) ||
              !(credential.response instanceof AuthenticatorAttestationResponse)
            )
              return Effect.fail(
                new PasskeyFailed({ problem: 'failed', message: 'The browser returned no passkey' }),
              );
            const response = credential.response;
            const transports = typeof response.getTransports === 'function' ? response.getTransports() : [];
            return Effect.succeed({
              response: {
                id: credential.id,
                rawId: toBase64url(credential.rawId),
                type: 'public-key' as const,
                response: {
                  clientDataJSON: toBase64url(response.clientDataJSON),
                  attestationObject: toBase64url(response.attestationObject),
                  ...(transports.length ? { transports } : {}),
                },
                ...attachment(credential),
                clientExtensionResults: {},
              },
              prf: prfOutput(credential),
              prfEnabled:
                credential.getClientExtensionResults().prf?.enabled === true ||
                prfOutput(credential) !== undefined,
            });
          }),
        ),

      get: (options, only) =>
        supported().pipe(
          Effect.andThen(
            Effect.tryPromise({
              try: () =>
                navigator.credentials.get({
                  publicKey: {
                    challenge: fromBase64url(options.challenge),
                    rpId: options.rpId,
                    timeout: options.timeout,
                    userVerification: options.userVerification,
                    ...(only
                      ? { allowCredentials: [{ type: 'public-key' as const, id: fromBase64url(only) }] }
                      : {}),
                    extensions: prfInputs,
                  },
                }),
              catch: failure,
            }),
          ),
          Effect.flatMap((credential) => {
            if (
              !(credential instanceof PublicKeyCredential) ||
              !(credential.response instanceof AuthenticatorAssertionResponse)
            )
              return Effect.fail(new PasskeyFailed({ problem: 'cancelled', message: 'No passkey was used' }));
            const response = credential.response;
            return Effect.succeed({
              response: {
                id: credential.id,
                rawId: toBase64url(credential.rawId),
                type: 'public-key' as const,
                response: {
                  clientDataJSON: toBase64url(response.clientDataJSON),
                  authenticatorData: toBase64url(response.authenticatorData),
                  signature: toBase64url(response.signature),
                  ...(response.userHandle ? { userHandle: toBase64url(response.userHandle) } : {}),
                },
                ...attachment(credential),
                clientExtensionResults: {},
              },
              prf: prfOutput(credential),
            });
          }),
        ),

      forget: (rpId, credentialId) =>
        Effect.tryPromise(() =>
          'signalUnknownCredential' in PublicKeyCredential
            ? PublicKeyCredential.signalUnknownCredential({ rpId, credentialId })
            : Promise.resolve(),
        ).pipe(Effect.ignore),
    }),
  );
}

/** Options for a `get` that only reads a new passkey's PRF: a local challenge, since no server checks it. */
export const localRequest = (rpId: string): RequestOptions => ({
  challenge: toBase64url(crypto.getRandomValues(new Uint8Array(32))),
  rpId,
  timeout: 300_000,
  userVerification: 'required',
});
