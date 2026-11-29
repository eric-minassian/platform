/**
 * Fails the build on an internal link that points nowhere: a page that
 * wasn't built, or a heading id that isn't on it. It reads the built HTML, so
 * it covers every page, including the generated ones and the links the
 * interactive pieces render.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AstroIntegration } from 'astro';

/** Files beside the pages that links may point at without being pages. */
const NOT_PAGES = [
  /^\/pagefind\//,
  /^\/openapi\.json$/,
  /^\/llms(-full)?\.txt$/,
  /^\/favicon\.svg$/,
  /^\/_astro\//,
];

function htmlFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && e.name.endsWith('.html'))
    .map((e) => join(e.parentPath, e.name));
}

const decode = (s: string) =>
  s
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");

export function checkLinks(): AstroIntegration {
  return {
    name: 'check-links',
    hooks: {
      'astro:build:done': ({ dir, logger }) => {
        const site = fileURLToPath(dir);
        const pages = htmlFiles(site);
        const ids = new Map<string, Set<string>>();
        const idsOf = (file: string) => {
          let set = ids.get(file);
          if (!set) {
            set = new Set(
              [...readFileSync(file, 'utf8').matchAll(/\sid="([^"]+)"/g)].map((m) => decode(m[1]!)),
            );
            ids.set(file, set);
          }
          return set;
        };
        const broken: string[] = [];
        for (const page of pages) {
          const from = `/${relative(site, page)}`.replace(/index\.html$/, '');
          const html = readFileSync(page, 'utf8');
          for (const [, raw] of html.matchAll(/\shref="([^"]+)"/g)) {
            const href = decode(raw!);
            if (!href.startsWith('/') || href.startsWith('//')) {
              if (
                href.startsWith('#') &&
                href.length > 1 &&
                !idsOf(page).has(decodeURIComponent(href.slice(1)))
              ) {
                broken.push(`${from} → ${href} (no such heading)`);
              }
              continue;
            }
            const [path, hash] = href.split('#', 2) as [string, string?];
            if (NOT_PAGES.some((re) => re.test(path))) {
              if (!existsSync(join(site, path))) broken.push(`${from} → ${href} (no such file)`);
              continue;
            }
            const file = path.endsWith('/') ? join(site, path, 'index.html') : join(site, path);
            if (!existsSync(file)) {
              broken.push(`${from} → ${href} (no such page)`);
              continue;
            }
            if (hash && file.endsWith('.html') && !idsOf(file).has(decodeURIComponent(hash))) {
              broken.push(`${from} → ${href} (no such heading)`);
            }
          }
        }
        if (broken.length) {
          for (const b of broken) logger.error(b);
          throw new Error(`${broken.length} broken internal links`);
        }
        logger.info(`checked the links of ${pages.length} pages`);
      },
    },
  };
}
