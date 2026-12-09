import { defineApp } from '@ericminassian/platform/config';

const app = defineApp({
  name: 'vault',
  description: "Holds each user's end-to-end encryption key and hands apps theirs",
  // Only the platform's own deploy ships it (prod), and it isn't an app anyone browses to.
  listed: false,
  web: {
    server: 'src/server.ts',
    static: 'web/dist',
    build: 'pnpm web:build',
    // No `dev` server: `plat dev` serves the built page, so it runs under the same policy as
    // deployed (Vite's dev server injects inline styles, which `style-src 'self'` refuses).
    // `pnpm web:dev` rebuilds it as files change.
    spa: true,
    serverRoutes: ['/api/'],
    compute: 'request',
    headers: {
      // Whatever runs on this origin can read the keys the device holds, so it runs the vault's
      // own files and nothing else: no inline script or style, nothing from another origin, never
      // framed. The platform adds the sign-in origin to `form-action` itself.
      'Content-Security-Policy':
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      // Another site's window that opened or was opened by the vault can't script it or read its state.
      'Cross-Origin-Opener-Policy': 'same-origin',
      // `/unlock`'s query names the app and the user: no page it links to learns it.
      'Referrer-Policy': 'no-referrer',
    },
  },
  auth: true,
  db: true,
});

export default app;

declare module '@ericminassian/platform/config' {
  interface Register {
    app: typeof app;
  }
}
