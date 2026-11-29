// Shared with store files put without a content type.
export { contentTypeFor } from '@ericminassian/platform-core';

export const IMMUTABLE = 'public, max-age=31536000, immutable';
/**
 * Browsers ask again each time; the edge keeps it a year. A deployment's
 * files live under a prefix of its own, which is part of the edge's cache
 * key, so a file never changes under its key: a new deployment's
 * `index.html` is a new entry, and the edge doesn't go back to S3 on every
 * page load.
 */
export const REVALIDATE = 'public, max-age=0, s-maxage=31536000, must-revalidate';

/**
 * Hashed build output (Vite puts it under `assets/`, Astro under `_astro/`,
 * or any file with an 8+ char content hash in its name) never changes, so
 * browsers and the edge keep it for a year. Everything else (index.html,
 * robots.txt, ...) the edge keeps and browsers revalidate.
 */
export function cacheControlFor(path: string): string {
  const p = path.replace(/^\/+/, '');
  if (p.startsWith('assets/') || p.startsWith('_astro/')) return IMMUTABLE;
  const file = p.slice(p.lastIndexOf('/') + 1);
  // A content hash has a digit or capital letter; plain words like `-component.js` don't.
  if (/[.-](?=[A-Za-z0-9_]*[A-Z0-9])[A-Za-z0-9_]{8,}\.[a-z0-9]+$/.test(file) && !/\.html?$/.test(file)) {
    return IMMUTABLE;
  }
  return REVALIDATE;
}
