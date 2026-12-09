/** What went wrong, in words for the page, from anything a key step can fail with. */
import { Predicate } from 'effect';
import type { PasskeyRefusal } from '../../../src/domain.ts';

const REFUSALS: Record<PasskeyRefusal, string> = {
  challenge: 'That request expired. Try again.',
  invalid: 'The vault couldn’t verify that passkey.',
  unknown: 'That passkey isn’t one of your vault’s. It may have been removed.',
  stale: 'That passkey is from before your vault was reset.',
  limit: 'Your vault has as many passkeys as it can keep. Remove one first.',
};

export function problemOf(error: unknown): string {
  if (!Predicate.hasProperty(error, '_tag')) return 'Something went wrong. Try again.';
  switch (error._tag) {
    case 'PasskeyRefused':
      return (
        REFUSALS[(error as unknown as { reason: PasskeyRefusal }).reason] ?? 'The vault refused that passkey.'
      );
    case 'RateLimited':
      return `Too many attempts. Try again in ${(error as unknown as { retryAfter: number }).retryAfter} seconds.`;
    case 'Unauthorized':
      return 'Your sign-in to the vault ended. Sign in again.';
    case 'ProofRefused':
      return 'Your vault changed on another device. Reload this page.';
    case 'NoVault':
      return 'You have no vault yet.';
    case 'VaultExists':
      return 'You already have a vault. Reload this page.';
    case 'VaultKeyRefused':
      return (error as unknown as { message: string }).message;
    case 'PasskeyFailed':
    case 'DeviceError':
      return (error as unknown as { message: string }).message;
    case 'HttpClientError':
      return 'The vault couldn’t be reached. Check your connection and try again.';
    default:
      return 'Something went wrong. Try again.';
  }
}
