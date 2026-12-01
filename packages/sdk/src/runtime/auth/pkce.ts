import { createHash, randomBytes } from 'node:crypto';

/** RFC 7636 code verifier (43-128 chars of unreserved characters). */
export function createVerifier(): string {
  return randomBytes(32).toString('base64url');
}

export function challengeFor(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

export function randomState(): string {
  return randomBytes(16).toString('base64url');
}

export interface FlowState {
  /** PKCE verifier. */
  v: string;
  /** OAuth state. */
  s: string;
  /** Path to return to after sign-in. */
  r: string;
  /**
   * Adding a passkey on managed login's page, which may finish without a code: `passkey` the first
   * try, `passkey-sign-in` the sign-in on this app's client it can need, `passkey-again` the try after.
   */
  k?: FlowKind;
}

const FLOW_KINDS = ['passkey', 'passkey-sign-in', 'passkey-again'] as const;
type FlowKind = (typeof FLOW_KINDS)[number];
const isFlowKind = (k: unknown): k is FlowKind => FLOW_KINDS.includes(k as FlowKind);

export function encodeFlow(f: FlowState): string {
  return Buffer.from(JSON.stringify(f)).toString('base64url');
}

export function decodeFlow(raw: string | undefined): FlowState | null {
  if (!raw) return null;
  try {
    const f = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as FlowState;
    if (typeof f.v !== 'string' || typeof f.s !== 'string' || typeof f.r !== 'string') return null;
    return { v: f.v, s: f.s, r: f.r, ...(isFlowKind(f.k) ? { k: f.k } : {}) };
  } catch {
    return null;
  }
}
