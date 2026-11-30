import { createHmac, randomBytes } from 'node:crypto';

/**
 * RFC 6238 one-time codes (SHA-1, 6 digits, 30 s), as authenticator apps make
 * them: for the in-memory platform's authenticator, and for tests that answer
 * one (`totpCode` in the testing module). Deployed stages and `plat dev`
 * leave the codes to Cognito.
 */
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP_SECONDS = 30;

/** A new secret, base32 like Cognito's (`AssociateSoftwareToken`). */
export function newTotpSecret(): string {
  let bits = '';
  for (const byte of randomBytes(20)) bits += byte.toString(2).padStart(8, '0');
  return bits
    .match(/.{5}/g)!
    .map((b) => ALPHABET[Number.parseInt(b, 2)])
    .join('');
}

function base32(secret: string): Buffer {
  let bits = '';
  for (const c of secret.toUpperCase().replace(/[\s=]/g, '')) {
    const i = ALPHABET.indexOf(c);
    if (i < 0) throw new Error('not a base32 secret');
    bits += i.toString(2).padStart(5, '0');
  }
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => Number.parseInt(b, 2)));
}

/** The code `secret` shows at `atMs` (default now). */
export function totpCode(secret: string, atMs: number = Date.now()): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(atMs / 1000 / STEP_SECONDS)));
  const mac = createHmac('sha1', base32(secret)).update(counter).digest();
  const offset = mac[mac.length - 1]! & 0xf;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/** Whether `code` is `secret`'s now, or one step either side (clock drift, as Cognito allows). */
export function checkTotp(secret: string, code: string, atMs: number = Date.now()): boolean {
  return [-1, 0, 1].some((step) => totpCode(secret, atMs + step * STEP_SECONDS * 1000) === code);
}
