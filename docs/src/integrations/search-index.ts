/**
 * Indexes the built site with Pagefind, for the search palette: only what's
 * inside `data-pagefind-body` (the page's content, not the navigation), into
 * `dist/pagefind/`.
 */
import { fileURLToPath } from 'node:url';
import type { AstroIntegration } from 'astro';
import { createIndex } from 'pagefind';

export function searchIndex(): AstroIntegration {
  return {
    name: 'search-index',
    hooks: {
      'astro:build:done': async ({ dir, logger }) => {
        const site = fileURLToPath(dir);
        const { index, errors } = await createIndex({});
        if (!index) throw new Error(`Pagefind didn't start: ${errors.join('; ')}`);
        const added = await index.addDirectory({ path: site });
        if (added.errors.length)
          throw new Error(`Pagefind couldn't index the site: ${added.errors.join('; ')}`);
        const written = await index.writeFiles({ outputPath: `${site}pagefind` });
        if (written.errors.length)
          throw new Error(`Pagefind couldn't write its index: ${written.errors.join('; ')}`);
        logger.info(`indexed ${added.page_count} pages`);
      },
    },
  };
}
