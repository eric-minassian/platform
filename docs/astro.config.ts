import react from '@astrojs/react';
import starlight from '@astrojs/starlight';
import { defineConfig } from 'astro/config';
import starlightLinksValidator from 'starlight-links-validator';
import starlightLlmsTxt from 'starlight-llms-txt';
import starlightOpenAPI, { createOpenAPISidebarGroup } from 'starlight-openapi';
import { GITHUB_REPO_URL, SITE_URL } from './scripts/lib/repo.ts';

const apiGroup = createOpenAPISidebarGroup();

/**
 * Everything under `src/content/docs` except `index.mdx`, `start/how-it-works.mdx` and `explore/`
 * is written by `scripts/generate.ts` before every build (see .gitignore); the sidebar names the
 * directories it writes.
 */
export default defineConfig({
  site: SITE_URL,
  integrations: [
    starlight({
      title: 'platform',
      description:
        'A personal, AI-first PaaS on AWS: apps are plain code plus a cloud-neutral plat.config.ts; the platform provisions, deploys, routes and observes them.',
      favicon: '/favicon.svg',
      social: [{ icon: 'github', label: 'GitHub', href: GITHUB_REPO_URL }],
      customCss: ['@fontsource-variable/geist', '@fontsource-variable/geist-mono', './src/styles/theme.css'],
      components: {
        SiteTitle: './src/components/SiteTitle.astro',
        SocialIcons: './src/components/SocialIcons.astro',
      },
      lastUpdated: false,
      pagination: true,
      tableOfContents: { minHeadingLevel: 2, maxHeadingLevel: 3 },
      expressiveCode: {
        themes: ['github-dark-default', 'github-light-default'],
        // Config examples carry end-of-line comments; wrap them rather than hide them behind a scrollbar.
        defaultProps: { wrap: true, preserveIndent: true },
        styleOverrides: {
          borderRadius: '8px',
          codeFontSize: '0.8125rem',
          frames: { shadowColor: 'transparent' },
        },
      },
      plugins: [
        starlightOpenAPI([
          {
            base: 'reference/api',
            schema: './src/generated/openapi.json',
            sidebar: { label: 'HTTP API', group: apiGroup, collapsed: true, operations: { badges: true } },
          },
        ]),
        starlightLinksValidator({
          errorOnRelativeLinks: true,
          // starlight-openapi's pages are routes, not content entries, so the validator can't see them;
          // scripts/generate/blocks.ts checks every link it writes there against the spec.
          // So are the plain-text and JSON files beside the pages.
          exclude: ['/reference/api/**', '/llms.txt', '/llms-full.txt', '/openapi.json'],
        }),
        starlightLlmsTxt({
          // The Markdown as written: rendering would need the React islands' renderer, and agents read
          // the source better than HTML converted back.
          rawContent: true,
          projectName: 'platform',
          description:
            'A personal, AI-first PaaS on one AWS account. Apps are TypeScript (Effect) code plus plat.config.ts; the `plat` CLI creates, runs, deploys and observes them. The HTTP API is at /openapi.json.',
          promote: ['index*', 'start/**', 'build/**'],
          demote: ['changelog*', 'design/decisions*'],
        }),
      ],
      sidebar: [
        {
          label: 'Start',
          items: [
            { label: 'Overview', link: '/' },
            { label: 'Quickstart', link: '/start/quickstart/' },
            { label: 'How it works', link: '/start/how-it-works/' },
          ],
        },
        { label: 'Build an app', items: [{ autogenerate: { directory: 'build' } }] },
        { label: 'Building blocks', items: [{ autogenerate: { directory: 'blocks' } }] },
        {
          label: 'Reference',
          items: [
            { label: 'plat.config.ts', link: '/reference/config/' },
            { label: 'SDK', collapsed: true, items: [{ autogenerate: { directory: 'reference/sdk' } }] },
            { label: 'CLI', collapsed: true, items: [{ autogenerate: { directory: 'reference/cli' } }] },
            apiGroup,
            { label: 'platform.config.ts', link: '/reference/platform-config/' },
            { label: 'Resource names', link: '/reference/names/' },
          ],
        },
        {
          label: 'Explore',
          items: [
            { label: 'Resource names', link: '/explore/names/' },
            { label: 'Router', link: '/explore/router/' },
            { label: 'Config builder', link: '/explore/config/' },
          ],
        },
        {
          label: 'Architecture',
          items: [
            { label: 'Design', collapsed: true, items: [{ autogenerate: { directory: 'design' } }] },
            { label: 'Runbooks', collapsed: true, items: [{ autogenerate: { directory: 'runbooks' } }] },
          ],
        },
        { label: 'Changelog', link: '/changelog/' },
      ],
    }),
    react(),
  ],
});
