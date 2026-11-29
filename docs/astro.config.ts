import mdx from '@astrojs/mdx';
import react from '@astrojs/react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'astro/config';
import { SITE_URL } from './scripts/lib/repo.ts';
import { checkLinks } from './src/integrations/check-links.ts';
import { searchIndex } from './src/integrations/search-index.ts';

/** Building blocks, whose pages moved from /blocks/ to /build/ when the site left Starlight. */
const BLOCKS = [
  'web',
  'deploys',
  'auth',
  'database',
  'jobs',
  'storage',
  'secrets',
  'realtime',
  'email',
  'analytics',
  'flags',
  'rate-limits',
  'observability',
];

/**
 * The first site's addresses (#82), pointed at where their content is now. A static build writes
 * each as a page that redirects, and the link check covers where they point.
 */
const MOVED: Record<string, string> = {
  ...Object.fromEntries(BLOCKS.map((b) => [`/blocks/${b}/`, `/build/${b}/`])),
  '/start/how-it-works/': '/concepts/big-picture/',
  '/explore/names/': '/concepts/data/',
  '/explore/router/': '/concepts/request/',
  '/explore/config/': '/concepts/anatomy/',
  '/build/': '/build/app-guide/',
  '/build/layout/': '/build/app-guide/#layout',
  '/build/how-the-code-fits-together/': '/build/app-guide/#how-the-code-fits-together',
  '/build/sdk/': '/build/app-guide/#sdk-reference-ericminassianplatform',
  '/build/recipes/': '/build/app-guide/#recipes',
  '/build/testing/': '/build/app-guide/#testing',
  '/build/local-development/': '/build/app-guide/#local-loop',
  '/build/deploying/': '/build/app-guide/#deploying',
  '/build/debugging/': '/build/app-guide/#debugging-add---json-for-machine-output',
};

/**
 * The docs site: the console's look (its stylesheet and UI components, from
 * `@ericminassian/platform-control-plane`), pages from `src/content/docs`
 * (mostly written by `scripts/generate.ts`), React islands for the
 * interactive pieces. After a build, Pagefind indexes it and every internal
 * link is checked.
 */
export default defineConfig({
  site: SITE_URL,
  trailingSlash: 'always',
  redirects: MOVED,
  integrations: [react(), mdx(), searchIndex(), checkLinks()],
  markdown: {
    // Both themes in every code block, switched by CSS with the site's color scheme.
    shikiConfig: {
      themes: { light: 'github-light-default', dark: 'github-dark-default' },
      defaultColor: false,
      wrap: true,
    },
  },
  vite: {
    plugins: [tailwindcss()],
    // The console's UI components resolve React from their own package; one copy for the islands.
    resolve: { dedupe: ['react', 'react-dom'] },
  },
});
