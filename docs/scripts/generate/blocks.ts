/**
 * A page per building block (Database, Jobs, Realtime, …), each a hub over
 * every surface of the block: how to declare it in plat.config.ts, the
 * recipes for using it, its SDK exports, CLI commands and API endpoints, how
 * it works, and the commits that changed it. The registry below says which
 * surfaces belong to which block; everything on the pages comes from the
 * models the other generators read, and a name the registry gives that the
 * code no longer has is a gap.
 */
import { escapeHtml, renderInline } from '../lib/inline.ts';
import { cell, code, headings, sentence } from '../lib/markdown.ts';
import { commits, GITHUB_REPO_URL, githubUrl, readRepoFile, repoFileExists } from '../lib/repo.ts';
import type { Site } from '../lib/site.ts';
import type { ApiModel } from './api.ts';
import { parseCommit } from './changelog.ts';
import type { CliModel } from './cli.ts';
import type { GuidesModel } from './guides.ts';
import type { TypesModel } from './types.ts';

interface Block {
  readonly slug: string;
  readonly title: string;
  /** What an app gets, in one sentence: the page's lede and its card on the overview. */
  readonly summary: string;
  /** `AppConfig` fields the block is declared with. */
  readonly config: readonly string[];
  /** SDK exports, `<entry>#<name>`; `#<name>` is short for the main entry. */
  readonly sdk: readonly string[];
  readonly cli: readonly string[];
  /** Operation ids. */
  readonly api: readonly string[];
  /** Design pages (`/design/<slug>/`). */
  readonly design: readonly string[];
  /** Recipes in the app guide, by label. */
  readonly recipes: readonly string[];
  /** Code the block lives in, for its recent changes. */
  readonly paths: readonly string[];
  /** The concept page (`/concepts/<slug>/`) that pictures it. */
  readonly concept?: keyof typeof CONCEPTS;
}

/** The concept pages a block can point at, by slug, with their titles. */
const CONCEPTS = {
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

const SDK = '@ericminassian/platform';

const BLOCKS: readonly Block[] = [
  {
    slug: 'web',
    concept: 'request',
    title: 'Web server and site',
    summary:
      "An HTTP API server and a static site on the app's own host, scaled to zero, with every request logged and traced.",
    config: ['web'],
    sdk: ['#toFetchHandler', '#Platform', '#AppInfo', `${SDK}/api#User`],
    cli: ['plat dev', 'plat build'],
    api: [],
    design: ['routing', 'compute'],
    recipes: ['Endpoint'],
    paths: [
      'packages/sdk/src/http.ts',
      'packages/sdk/src/runtime/server.ts',
      'packages/sdk/src/runtime/lambda-http.ts',
      'packages/core/src/router',
      'packages/core/src/web-compute.ts',
      'packages/engine/src/static.ts',
    ],
  },
  {
    slug: 'deploys',
    concept: 'deploy',
    title: 'Deploys and previews',
    summary:
      'A preview for every pull request and prod on every merge, deployed from GitHub Actions with no AWS credentials, rolled back in seconds.',
    config: [],
    sdk: [],
    cli: ['plat deploy', 'plat deployments', 'plat stages', 'plat rollback', 'plat destroy'],
    api: [
      'deployments.create',
      'deployments.start',
      'deployments.get',
      'deployments.list',
      'stages.list',
      'stages.rollback',
      'stages.destroy',
    ],
    design: ['deploy-flow', 'naming'],
    recipes: [],
    paths: [
      '.github/workflows/app.yml',
      'packages/cli/src/deploy.ts',
      'services/control-plane/src/deploy.ts',
      'packages/engine/src/stage.ts',
      'packages/engine/src/drivers',
    ],
  },
  {
    slug: 'auth',
    concept: 'access',
    title: 'Auth',
    summary:
      "Sign-in with the shared user pool, managed login pages in the app's name, and the signed-in user in handlers.",
    config: ['auth'],
    sdk: ['#Authentication', '#CurrentUser', '#User', '#Unauthorized', '#loginUrl', '#logoutUrl', '#Auth'],
    cli: [],
    api: [],
    design: ['identity'],
    recipes: ['Protected endpoints'],
    paths: [
      'packages/sdk/src/api.ts',
      'packages/sdk/src/runtime/auth',
      'packages/engine/src/login-branding.ts',
    ],
  },
  {
    slug: 'database',
    concept: 'data',
    title: 'Database',
    summary:
      'A document database per stage on DynamoDB: typed collections declared in code, indexes, transactions and opaque cursors.',
    config: ['db'],
    sdk: [
      '#Db',
      '#DocumentNotFound',
      '#DocumentExists',
      '#ConditionFailed',
      '#TransactionCanceled',
      '#InvalidCursor',
    ],
    cli: ['plat data'],
    api: ['manage.collections', 'manage.items'],
    design: ['app-contract'],
    recipes: [
      'New collection or index',
      'Reading your own writes',
      'Writes that belong together',
      'Pagination',
    ],
    paths: ['packages/sdk/src/db.ts', 'packages/sdk/src/runtime/db.ts', 'packages/sdk/src/runtime/cursor.ts'],
  },
  {
    slug: 'jobs',
    concept: 'jobs',
    title: 'Jobs',
    summary:
      'Queues, events and crons handled by one worker: pushed, never polled, retried on failure and kept as dead letters you can redrive.',
    config: ['queues', 'events', 'crons', 'worker'],
    sdk: ['#Queues', '#Events', '#Jobs', '#defineWorker'],
    cli: ['plat jobs', 'plat cron'],
    api: [
      'observe.jobs',
      'observe.queues',
      'observe.deadLetters',
      'manage.redrive',
      'manage.discard',
      'manage.runCron',
    ],
    design: ['jobs'],
    recipes: ['Queue', 'Event subscription', 'Cron', 'WebSocket source'],
    paths: [
      'packages/sdk/src/worker.ts',
      'packages/sdk/src/runtime/worker.ts',
      'packages/sdk/src/runtime/jobs.ts',
      'packages/sdk/src/runtime/queue.ts',
      'packages/sdk/src/runtime/events.ts',
      'packages/core/src/jobs.ts',
      'packages/core/src/cron.ts',
    ],
  },
  {
    slug: 'storage',
    concept: 'data',
    title: 'Storage',
    summary:
      'Named file stores with browser uploads, and public stores the edge serves directly, with expiry.',
    config: ['storage'],
    sdk: ['#Storage', `${SDK}/client#storageUrl`],
    cli: ['plat data'],
    api: ['manage.storage', 'manage.storageUrl'],
    design: ['storage'],
    recipes: ['File store', 'Public files'],
    paths: ['packages/sdk/src/runtime/storage.ts', 'packages/core/src/storage.ts'],
  },
  {
    slug: 'secrets',
    concept: 'access',
    title: 'Secrets and config',
    summary: 'Secrets set per stage or for every stage, never shown again, and plain environment variables.',
    config: ['secrets', 'env'],
    sdk: ['#Secrets'],
    cli: ['plat secrets'],
    api: ['manage.secrets', 'manage.putSecret', 'manage.deleteSecret'],
    design: ['isolation-and-security'],
    recipes: ['Secret', 'Plain config'],
    paths: ['packages/sdk/src/runtime/secrets.ts', 'services/control-plane/src/secrets.ts'],
  },
  {
    slug: 'realtime',
    concept: 'request',
    title: 'Realtime',
    summary:
      'Typed channels the server and worker publish to and browsers subscribe to over WebSockets, $0 at rest.',
    config: ['realtime'],
    sdk: ['#Realtime', `${SDK}/client#RealtimeClient`],
    cli: [],
    api: ['observe.realtime'],
    design: ['realtime'],
    recipes: ['Live updates (realtime)'],
    paths: [
      'packages/sdk/src/runtime/realtime.ts',
      'packages/sdk/src/realtime-client.ts',
      'packages/core/src/realtime.ts',
    ],
  },
  {
    slug: 'email',
    title: 'Email',
    summary:
      "Transactional email from the app's own address, with a daily limit, bounce handling and a local inbox in plat dev.",
    config: ['email'],
    sdk: ['#Email', '#EmailNotSent'],
    cli: ['plat email'],
    api: ['observe.email', 'manage.suppressed', 'manage.unsuppress', 'manage.resumeEmail'],
    design: ['email'],
    recipes: ['Email'],
    paths: [
      'packages/sdk/src/runtime/email.ts',
      'packages/core/src/email.ts',
      'services/control-plane/src/email.ts',
    ],
  },
  {
    slug: 'analytics',
    concept: 'observability',
    title: 'Browser analytics',
    summary:
      'Page views, Core Web Vitals, errors, product events, funnels, retention and session replay, with nothing to instrument.',
    config: ['analytics'],
    sdk: ['#Analytics', `${SDK}/client#track`, `${SDK}/client#captureError`],
    cli: ['plat analytics', 'plat vitals', 'plat events', 'plat funnel', 'plat retention', 'plat sessions'],
    api: [
      'analytics.summary',
      'analytics.breakdown',
      'analytics.vitals',
      'analytics.events',
      'analytics.funnel',
      'analytics.retention',
      'analytics.sessions',
      'analytics.replay',
    ],
    design: ['browser-analytics'],
    recipes: ['Analytics'],
    paths: ['packages/sdk/src/agent', 'packages/engine/src/analytics', 'packages/core/src/analytics.ts'],
  },
  {
    slug: 'flags',
    title: 'Feature flags and experiments',
    summary:
      'Typed flags whose rules change per stage without a deploy, and experiments that measure a goal across variants.',
    config: ['flags'],
    sdk: ['#Flags', `${SDK}/client#flag`],
    cli: ['plat flags', 'plat experiments'],
    api: [
      'flags.list',
      'flags.update',
      'flags.remove',
      'flags.experiments',
      'flags.startExperiment',
      'flags.stopExperiment',
      'flags.experiment',
    ],
    design: ['flags'],
    recipes: ['Feature flags'],
    paths: [
      'packages/core/src/flags.ts',
      'packages/sdk/src/runtime/flags.ts',
      'services/control-plane/src/flags.ts',
    ],
  },
  {
    slug: 'rate-limits',
    concept: 'request',
    title: 'Rate limits',
    summary:
      "Abuse limits for public endpoints, counted in the stage's own table: per network, per client or per user.",
    config: [],
    sdk: ['#RateLimits', '#RateLimited', '#clientInfo'],
    cli: [],
    api: ['observe.limits'],
    design: ['rate-limits'],
    recipes: ['Rate limits', 'Client keys and dedupe'],
    paths: ['packages/sdk/src/rate-limit.ts', 'packages/sdk/src/runtime/rate-limit.ts'],
  },
  {
    slug: 'observability',
    concept: 'observability',
    title: 'Observability',
    summary:
      'Logs, metrics, traces, grouped errors, uptime and alerts for every app with no instrumentation, in the console and the CLI.',
    config: [],
    sdk: ['#Metrics', '#traced', '#observability'],
    cli: ['plat logs', 'plat metrics', 'plat errors', 'plat traces', 'plat alerts'],
    api: [
      'observe.logs',
      'observe.tail',
      'observe.metrics',
      'observe.series',
      'observe.errors',
      'observe.traces',
      'observe.uptime',
      'observe.insights',
      'alerts.list',
      'alerts.create',
    ],
    design: ['observability'],
    recipes: ['Custom metric'],
    paths: [
      'packages/sdk/src/observability.ts',
      'packages/sdk/src/runtime/telemetry.ts',
      'services/control-plane/src/telemetry',
    ],
  },
];

/** `AppConfig` fields that name and list the app rather than give it something. */
const IDENTITY_FIELDS = new Set(['name', 'description', 'listed']);

/** The top-level properties of the `defineApp({...})` example in DESIGN.md, as written there. */
function exampleConfig(): Map<string, string> {
  const design = readRepoFile('docs/DESIGN.md');
  const lines = design.split('\n');
  const heading = headings(design).find((h) => h.text === '`plat.config.ts`');
  const out = new Map<string, string>();
  if (!heading) return out;
  const start = lines.findIndex((l, i) => i > heading.line && l.startsWith('```ts'));
  let key: string | undefined;
  let depth = 0;
  let chunk: string[] = [];
  for (let i = start + 1; i < lines.length && !lines[i]!.startsWith('```'); i++) {
    const line = lines[i]!;
    const m = /^ {2}(\w+):/.exec(line);
    if (!key && m) {
      key = m[1]!;
      chunk = [];
      depth = 0;
    }
    if (!key) continue;
    chunk.push(line.slice(2));
    for (const ch of line.replace(/\/\/.*$/, '').replace(/'[^']*'/g, '')) {
      if ('{[('.includes(ch)) depth++;
      if ('}])'.includes(ch)) depth--;
    }
    if (depth <= 0 && /,\s*(\/\/.*)?$/.test(line)) {
      out.set(key, chunk.join('\n'));
      key = undefined;
    }
  }
  return out;
}

interface Models {
  readonly api: ApiModel;
  readonly cli: CliModel;
  readonly types: TypesModel;
  readonly guides: GuidesModel;
}

function sdkKey(ref: string): string {
  return ref.startsWith('#') ? `${SDK}${ref}` : ref;
}

/** A tab of a block's page: Markdown inside a `<section>` of `<pd-tabs>` (the site script makes the tab list). */
const tab = (label: string, body: readonly string[]) =>
  [`<section data-tab="${label}">`, '', ...body.filter(Boolean).flatMap((b) => [b, '']), '</section>'].join(
    '\n',
  );

function blockPage(site: Site, block: Block, models: Models, example: Map<string, string>): string {
  const where = `docs/scripts/generate/blocks.ts: ${block.slug}`;
  const tabs: string[] = [];
  const surfaces: string[] = [];

  // Declare
  if (block.config.length) {
    const fields = block.config.map((key) => {
      const field = models.types.appConfig.get(key);
      if (!field && models.types.appConfig.size)
        site.gap(`${where} → ${key}`, 'the block names a config field AppConfig does not have');
      return { key, field };
    });
    const snippet = block.config
      .map((key) => example.get(key))
      .filter(Boolean)
      .join('\n');
    const list = fields
      .map(
        ({ key, field }) =>
          `- ${field ? `[${code(key)}](${field.url})` : code(key)}${field?.comment ? `: ${field.comment.replace(/\s*\n\s*/g, ' ')}` : ''}`,
      )
      .join('\n');
    tabs.push(
      tab('Declare', [
        `In \`plat.config.ts\`${snippet ? ", as in the design's example app" : ''}:`,
        snippet ? '```ts\n' + snippet + '\n```' : '',
        list,
      ]),
    );
    surfaces.push(
      `<a href="${fields[0]?.field?.url ?? '/reference/config/'}"><span>Config</span>${escapeHtml(block.config.join(', '))}</a>`,
    );
  }

  // Use: the recipes, then what the SDK has for it.
  const recipes = block.recipes.map((label) => {
    const recipe = models.guides.recipes.get(label);
    if (!recipe) site.gap(`${where} → ${label}`, 'the block names a recipe the app guide does not have');
    return recipe;
  });
  const symbols = block.sdk.map((ref) => {
    const symbol = models.types.sdk.get(sdkKey(ref));
    if (!symbol && models.types.sdk.size)
      site.gap(`${where} → ${ref}`, 'the block names an SDK export that does not exist');
    return { ref, symbol };
  });
  if (recipes.some(Boolean) || symbols.length) {
    const rows = symbols.map(({ ref, symbol }) => {
      const name = ref.slice(ref.indexOf('#') + 1);
      const from = sdkKey(ref).slice(0, sdkKey(ref).indexOf('#'));
      return `| ${symbol ? `[${code(name)}](${symbol.url})` : code(name)} | ${code(from)} | ${cell(symbol?.summary ?? '')} |`;
    });
    tabs.push(
      tab('Use', [
        ...recipes.flatMap((r) => (r ? [`### ${r.label}`, r.markdown] : [])),
        recipes.some(Boolean)
          ? `From the [app guide's recipes](/build/app-guide/#recipes), which every new app gets as \`AGENTS.md\`.`
          : '',
        symbols.length ? '### In the SDK' : '',
        symbols.length ? ['| Export | From | |', '| --- | --- | --- |', ...rows].join('\n') : '',
      ]),
    );
    if (symbols.length) {
      surfaces.push(
        `<a href="${symbols[0]?.symbol?.url ?? '/reference/sdk/'}"><span>SDK</span>${escapeHtml(
          symbols
            .map((s) => s.ref.slice(s.ref.indexOf('#') + 1))
            .slice(0, 2)
            .join(', '),
        )}</a>`,
      );
    }
  }

  // Operate
  const commands = block.cli.flatMap((path) => {
    const c = models.cli.byPath.get(path);
    if (!c) {
      site.gap(`${where} → ${path}`, 'the block names a CLI command that does not exist');
      return [];
    }
    return [c, ...c.subcommands];
  });
  const operations = block.api.flatMap((id) => {
    const op = models.api.byId.get(id);
    if (!op) {
      site.gap(`${where} → ${id}`, 'the block names an API operation that does not exist');
      return [];
    }
    return [op];
  });
  if (commands.length || operations.length) {
    tabs.push(
      tab('Operate', [
        commands.length
          ? [
              '| Command | |',
              '| --- | --- |',
              ...commands.map((c) => `| [${code(c.path)}](${c.url}) | ${cell(sentence(c.description))} |`),
            ].join('\n')
          : '',
        operations.length
          ? `The console and \`plat\` call the platform's API for these; anything with a platform token can too.`
          : '',
        operations.length
          ? [
              '| Endpoint | |',
              '| --- | --- |',
              ...operations.map(
                (o) => `| [${code(`${o.method} ${o.path}`)}](${o.url}) | ${cell(o.summary)} |`,
              ),
            ].join('\n')
          : '',
      ]),
    );
    if (commands.length)
      surfaces.push(
        `<a href="${commands[0]!.url}"><span>CLI</span>${escapeHtml(block.cli.slice(0, 2).join(', '))}</a>`,
      );
    if (operations.length)
      surfaces.push(
        `<a href="${operations[0]!.url}"><span>API</span>${operations.length} endpoint${operations.length === 1 ? '' : 's'}</a>`,
      );
  }

  // How it works: the concept with its picture, then the design's own words.
  const design = block.design.map((slug) => {
    const s = models.guides.design.get(slug);
    if (!s) site.gap(`${where} → design/${slug}`, 'the block names a design section that does not exist');
    return s;
  });
  if (block.concept || design.some(Boolean)) {
    const concept = block.concept ? CONCEPTS[block.concept] : undefined;
    tabs.push(
      tab('How it works', [
        concept ? `See it in a picture: [${concept}](/concepts/${block.concept}/).` : '',
        ...design.flatMap((s) => (s ? [s.intro, `More in the design: [${s.title}](${s.url}).`] : [])),
      ]),
    );
    const first = design.find(Boolean);
    if (first) surfaces.push(`<a href="${first.url}"><span>Design</span>${escapeHtml(first.title)}</a>`);
  }

  // Changes
  for (const p of block.paths)
    if (!repoFileExists(p)) site.gap(`${where} → ${p}`, 'the block names a code path that does not exist');
  const recent = commits({ paths: block.paths.filter(repoFileExists), limit: 6 }).map(parseCommit);
  if (recent.length) {
    tabs.push(
      tab('Changes', [
        `<div class="pd-rows">${recent
          .map(
            (c) =>
              `<p><span class="pd-date">${c.date}</span><a class="pd-hash" href="${GITHUB_REPO_URL}/commit/${c.hash}">${c.hash.slice(0, 7)}</a><span>${renderInline(c.subject)}</span></p>`,
          )
          .join('')}</div>`,
        `The latest commits to its code (${block.paths.map((p) => `[${code(p)}](${githubUrl(p)})`).join(', ')}). The [changelog](/changelog/) has every release.`,
      ]),
    );
  }

  return [
    surfaces.length ? `<div class="pd-surfaces">${surfaces.join('')}</div>` : '',
    ['<pd-tabs>', ...tabs, '</pd-tabs>'].join('\n'),
  ]
    .filter(Boolean)
    .join('\n\n');
}

export interface BlockCard {
  readonly slug: string;
  readonly title: string;
  readonly summary: string;
  readonly url: string;
  readonly config: readonly string[];
}

export function generateBlocks(site: Site, models: Models): BlockCard[] {
  const example = exampleConfig();
  // Every field of AppConfig belongs to a block, so a new one gets a page before it ships.
  for (const key of models.types.appConfig.keys()) {
    if (!IDENTITY_FIELDS.has(key) && !BLOCKS.some((b) => b.config.includes(key))) {
      site.gap(
        `AppConfig.${key}`,
        'the config field belongs to no building block (scripts/generate/blocks.ts)',
      );
    }
  }
  const cards = BLOCKS.map((block, i) => {
    site.add({
      path: `build/${block.slug}.md`,
      // The tabs are the page's outline.
      data: {
        title: block.title,
        description: block.summary,
        sidebar: { order: i + 1 },
        editUrl: false,
        toc: false,
      },
      body: blockPage(site, block, models, example),
    });
    return {
      slug: block.slug,
      title: block.title,
      summary: block.summary,
      url: `/build/${block.slug}/`,
      config: block.config,
    };
  });
  site.addJson('blocks', cards);
  return cards;
}
