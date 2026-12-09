/**
 * `e2ee`'s return page (core `VAULT_RETURN_PATH`): where the vault sends the
 * browser back to with its answer in the fragment. The SDK serves it, not
 * the app, so no app route can redirect the answer elsewhere. Its script
 * leaves the fragment in the tab's `sessionStorage` and goes on to `next`,
 * a path on this origin, without it.
 */
import { VAULT_ANSWER_STORAGE_KEY, VAULT_RETURN_SCRIPT_PATH } from '@ericminassian/platform-core';

const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Unlocking…</title>
<script src="${VAULT_RETURN_SCRIPT_PATH}"></script>
</head>
<body></body>
</html>
`;

// `next` is resolved against this origin and dropped for any other: a URL parser turns `/\\x` or
// `/\t/x` into another host.
const script = `(() => {
  const here = new URL(location.href);
  let next = new URL(here.searchParams.get('next') || '/', here.origin);
  if (next.origin !== here.origin) next = new URL('/', here.origin);
  try {
    sessionStorage.setItem(${JSON.stringify(VAULT_ANSWER_STORAGE_KEY)}, here.hash.slice(1));
  } catch {}
  location.replace(next.pathname + next.search);
})();
`;

const headers = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

export const vaultReturnPage = (): Response =>
  new Response(page, {
    headers: {
      ...headers,
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy':
        "default-src 'none'; script-src 'self'; base-uri 'none'; frame-ancestors 'none'",
    },
  });

export const vaultReturnScript = (): Response =>
  new Response(script, { headers: { ...headers, 'content-type': 'text/javascript; charset=utf-8' } });
