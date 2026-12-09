/**
 * A software passkey for tests: a P-256 key made with Node's crypto, `none`
 * attestation, and assertions signed for real over authenticator data that
 * carries the UV flag and a counter, as a browser would send them. Its PRF
 * output is a fixed random secret, standing in for the authenticator's.
 */
import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto';
import type {
  AuthenticationResponse,
  CreationOptions,
  RegistrationResponse,
  RequestOptions,
} from '../src/domain.ts';

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const sha256 = (bytes: Uint8Array) => new Uint8Array(createHash('sha256').update(bytes).digest());
const concat = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));

// ---------------------------------------------------------------- CBOR, as much as attestation needs

type Cbor = number | string | Uint8Array | Map<Cbor, Cbor>;

const head = (major: number, n: number): Uint8Array => {
  if (n < 24) return Uint8Array.of((major << 5) | n);
  if (n < 0x100) return Uint8Array.of((major << 5) | 24, n);
  if (n < 0x10000) return Uint8Array.of((major << 5) | 25, n >> 8, n & 0xff);
  return Uint8Array.of((major << 5) | 26, (n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff);
};

function cbor(value: Cbor): Uint8Array {
  if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === 'string') {
    const bytes = new TextEncoder().encode(value);
    return concat(head(3, bytes.length), bytes);
  }
  if (value instanceof Uint8Array) return concat(head(2, value.length), value);
  return concat(head(5, value.size), ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)]));
}

// ---------------------------------------------------------------- flags

const UP = 0x01;
const UV = 0x04;
const BE = 0x08;
const BS = 0x10;
const AT = 0x40;

export interface SoftPasskey {
  readonly id: string;
  readonly userHandle: string;
  /** What this passkey's PRF evaluates to for the vault's salt. */
  readonly prf: Uint8Array<ArrayBuffer>;
  counter: number;
  readonly privateKey: KeyObject;
}

/** Answers `navigator.credentials.create()` for `options` at `origin`. */
export function register(
  options: CreationOptions,
  origin: string,
  opts: { readonly userVerified?: boolean } = {},
): { readonly passkey: SoftPasskey; readonly response: RegistrationResponse } {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const cose = cbor(
    new Map<Cbor, Cbor>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, new Uint8Array(Buffer.from(jwk.x!, 'base64url'))],
      [-3, new Uint8Array(Buffer.from(jwk.y!, 'base64url'))],
    ]),
  );
  const id = new Uint8Array(randomBytes(32));
  const idLength = Uint8Array.of(id.length >> 8, id.length & 0xff);
  const authData = concat(
    sha256(new TextEncoder().encode(options.rp.id)),
    Uint8Array.of(UP | (opts.userVerified === false ? 0 : UV) | BE | BS | AT),
    new Uint8Array(4),
    new Uint8Array(16),
    idLength,
    id,
    cose,
  );
  const clientData = JSON.stringify({
    type: 'webauthn.create',
    challenge: options.challenge,
    origin,
    crossOrigin: false,
  });
  const attestationObject = cbor(
    new Map<Cbor, Cbor>([
      ['fmt', 'none'],
      ['attStmt', new Map()],
      ['authData', authData],
    ]),
  );
  return {
    passkey: {
      id: b64url(id),
      userHandle: options.user.id,
      prf: new Uint8Array(randomBytes(32)),
      counter: 0,
      privateKey,
    },
    response: {
      id: b64url(id),
      rawId: b64url(id),
      type: 'public-key',
      response: {
        clientDataJSON: b64url(new TextEncoder().encode(clientData)),
        attestationObject: b64url(attestationObject),
        transports: ['internal', 'hybrid'],
      },
      authenticatorAttachment: 'platform',
      clientExtensionResults: {},
    },
  };
}

/** Answers `navigator.credentials.get()` for `options` at `origin`, counting the use unless `counter` says otherwise. */
export function assert(
  passkey: SoftPasskey,
  options: RequestOptions,
  origin: string,
  opts: { readonly counter?: number; readonly userVerified?: boolean } = {},
): AuthenticationResponse {
  passkey.counter = opts.counter ?? passkey.counter + 1;
  const counter = Uint8Array.of(
    (passkey.counter >>> 24) & 0xff,
    (passkey.counter >> 16) & 0xff,
    (passkey.counter >> 8) & 0xff,
    passkey.counter & 0xff,
  );
  const authData = concat(
    sha256(new TextEncoder().encode(options.rpId)),
    Uint8Array.of(UP | (opts.userVerified === false ? 0 : UV) | BE | BS),
    counter,
  );
  const clientData = new TextEncoder().encode(
    JSON.stringify({ type: 'webauthn.get', challenge: options.challenge, origin, crossOrigin: false }),
  );
  const signature = sign('sha256', concat(authData, sha256(clientData)), passkey.privateKey);
  return {
    id: passkey.id,
    rawId: passkey.id,
    type: 'public-key',
    response: {
      clientDataJSON: b64url(clientData),
      authenticatorData: b64url(authData),
      signature: b64url(signature),
      userHandle: passkey.userHandle,
    },
    authenticatorAttachment: 'platform',
    clientExtensionResults: {},
  };
}
