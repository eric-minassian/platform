/**
 * Where the interactive pieces link inside the site. The pages are generated
 * (scripts/generate/), so these mirror their URLs: one place to change if a
 * generator moves a page or an anchor.
 */

export const BLOCKS = {
  web: 'Web',
  deploys: 'Deploys',
  auth: 'Auth',
  database: 'Database',
  jobs: 'Jobs',
  storage: 'Storage',
  secrets: 'Secrets',
  realtime: 'Realtime',
  email: 'Email',
  analytics: 'Analytics',
  flags: 'Flags',
  'rate-limits': 'Rate limits',
  observability: 'Observability',
} as const;
export type BlockId = keyof typeof BLOCKS;

/** DESIGN.md's sections, by the slug of their page under `/design/`. */
export const DESIGN_SECTIONS = {
  'goals-and-constraints': 'Goals and constraints',
  architecture: 'Architecture',
  'app-contract': 'The app contract',
  naming: 'Naming',
  routing: 'Routing',
  compute: 'Compute',
  storage: 'Storage',
  jobs: 'Jobs',
  realtime: 'Realtime',
  email: 'Email',
  'rate-limits': 'Rate limits',
  'deploy-flow': 'Deploy flow',
  'local-development': 'Local development',
  observability: 'Observability',
  'browser-analytics': 'Browser analytics',
  flags: 'Feature flags and experiments',
  'public-directory': 'Public directory',
  identity: 'Identity',
  'isolation-and-security': 'Isolation and security',
  dns: 'DNS',
  'cost-model': 'Cost model',
  graduation: 'Graduation',
  'repo-layout': 'Repo layout',
  'open-items': 'Risks and open items',
  decisions: 'Decision log',
} as const;
export type DesignSlug = keyof typeof DESIGN_SECTIONS;

/** The concept pages (`src/content/docs/concepts/`), in reading order. */
export const CONCEPTS = {
  'big-picture': 'The big picture',
  anatomy: 'Anatomy of an app',
  request: 'A request',
  deploy: 'A deploy',
  jobs: 'Jobs',
  data: 'Data and files',
  observability: 'Watching it run',
  cost: 'What it costs',
  access: 'Who can do what',
} as const;
export type ConceptSlug = keyof typeof CONCEPTS;
export const conceptUrl = (slug: ConceptSlug) => `/concepts/${slug}/`;

export const blockUrl = (block: BlockId) => `/build/${block}/`;
export const designUrl = (slug: DesignSlug) => `/design/${slug}/`;

/**
 * The config references give each top-level field a section (`## web`, `## limits`) and list its
 * nested fields as rows there, so a nested field links to its top-level field's section.
 */
const section = (field: string) => field.split('.')[0]!.toLowerCase();

/** A `plat.config.ts` field in the config reference: `configUrl('web.compute')` → `#web`. */
export const configUrl = (field: string) => `/reference/config/#${section(field)}`;
/** A `platform.config.ts` field in its reference. */
export const platformConfigUrl = (field: string) => `/reference/platform-config/#${section(field)}`;

export const CONFIG_URL = '/reference/config/';
export const CLI_URL = '/reference/cli/';
export const API_URL = '/reference/api/';
