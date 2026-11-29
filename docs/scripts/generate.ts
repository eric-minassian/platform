/**
 * Writes the site's generated pages and data from the repo, then fails if the
 * code leaves a gap the docs would have to paper over. `astro build` runs
 * after it (`pnpm build`).
 *
 *   node scripts/generate.ts           # fail on gaps (the build, CI)
 *   node scripts/generate.ts --warn    # report gaps, don't fail (`pnpm dev`, typecheck)
 *   node scripts/generate.ts --quiet   # print nothing but gaps
 */
import { buildApi } from './generate/api.ts';
import { generateArchitecture } from './generate/architecture.ts';
import { generateBlocks } from './generate/blocks.ts';
import { generateChangelog } from './generate/changelog.ts';
import { generateCli, readCli } from './generate/cli.ts';
import { generateConfig } from './generate/config.ts';
import { generateGuides } from './generate/guides.ts';
import { generateLlms } from './generate/llms.ts';
import { generateMeta } from './generate/meta.ts';
import { generateNames } from './generate/names.ts';
import { generateSdk } from './generate/sdk.ts';
import { readTypes } from './generate/types.ts';
import { Site } from './lib/site.ts';

const warnOnly = process.argv.includes('--warn');
const quiet = process.argv.includes('--quiet');
const started = performance.now();

const site = new Site();
// Models first: the building-block pages link into all three.
const api = buildApi(site);
const cli = readCli(site);
const types = await readTypes(site);

const guides = generateGuides(site);
generateCli(site, cli);
generateSdk(site, types);
generateConfig(site, types);
generateArchitecture(site);
generateChangelog(site);
generateNames(site);
generateBlocks(site, { api, cli, types, guides });
generateMeta(site);
// Last: it reads every page the others wrote.
generateLlms(site);

site.write();

const ms = Math.round(performance.now() - started);
if (!quiet) console.log(`docs: ${site.pages.length} pages, ${site.json.size} data files in ${ms} ms`);
if (site.gaps.length) {
  const byProblem = Map.groupBy(site.gaps, (g) => g.problem);
  console.error(`docs: ${site.gaps.length} gaps in what the code documents:`);
  for (const [problem, gaps] of byProblem) {
    console.error(`  ${problem} (${gaps.length}):`);
    for (const g of gaps) console.error(`    ${g.where}`);
  }
  if (!warnOnly) {
    console.error('Fill them in the code (see docs/scripts/generate.ts), or run with --warn while you work.');
    process.exitCode = 1;
  }
}
