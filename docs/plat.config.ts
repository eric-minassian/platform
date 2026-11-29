import { defineApp } from '@ericminassian/platform/config';

/**
 * The docs site, a static app on the platform like any other: previews per
 * pull request (`docs--pr-<n>`), prod at docs.ericminassian.com.
 * `.github/workflows/docs.yml` deploys it.
 */
const app = defineApp({
  name: 'docs',
  description: "The platform's docs: guides, reference generated from the code, and the design",
  web: {
    static: 'dist',
    build: 'pnpm build',
    // Pages are directories with an index.html; a missing one gets the site's own 404.html.
    spa: false,
    dev: { command: 'pnpm dev --port $PLATFORM_DEV_WEB_PORT' },
  },
  analytics: true,
});
export default app;

declare module '@ericminassian/platform/config' {
  interface Register {
    app: typeof app;
  }
}
