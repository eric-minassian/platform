/**
 * Screenshots of the console against the demo API (`src/demo`), so a UI
 * change can show its before and after without real data.
 *
 *   pnpm web:shots [--out <dir>] [--theme light|dark|both] [page…]
 *
 * Takes every page and state in PAGES and LOOKUPS (or the ones named) into
 * `shots/` by default, at 1440×900 (390×844 for the `phone-` ones) in the light
 * theme; `both` writes `<page>-light.png` and `<page>-dark.png`.
 *
 *   pnpm web:fit [page…]
 *
 * Takes no pictures: opens each page at every width in FIT_WIDTHS, with the demo's counts made those
 * of a busy app, and fails when something in it runs past the edge of the card or the page it's in,
 * where nobody can reach it, when most of a table's column is cut, or when two times on an axis touch.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const root = resolve(import.meta.dirname, '..');

/**
 * Each page worth a picture, on the demo's apps: atlas has jobs, inbox email, notes realtime,
 * shortlinks a host of its own in `hosts`; notes is in a shared org.
 */
const PAGES: Record<string, string> = {
  apps: '/',
  'apps-list': '/?view=list',
  overview: '/apps/atlas',
  'overview-host': '/apps/shortlinks',
  'overview-preview': '/apps/atlas?stage=pr-41',
  // An app that was never deployed.
  'overview-first': '/apps/moodboard',
  issues: '/apps/atlas/issues',
  // One of each kind that differs: a firing rule, an error, a secret unset on a preview.
  issue: '/apps/atlas/issues/alert%3Aa_jobs',
  'issue-error': '/apps/atlas/issues/err%3Afp_timeout',
  'issue-secret': '/apps/atlas/issues/secret%3ARANKING_KEY?stage=pr-41',
  deployments: '/apps/atlas/deployments',
  deployment: '/apps/atlas/deployments/d01m7tsqw40dpjx3tdhtasgq7dp',
  compare:
    '/apps/atlas/deployments/compare?base=d01m7tsqw40dpjx3tdhtasgq7dp&head=d01m7tfe980apxddsgszmfxwtes',
  activity: '/apps/atlas/activity',
  logs: '/apps/atlas/logs',
  lines: '/apps/atlas/logs?view=lines',
  insights: `/apps/atlas/logs?insights=${encodeURIComponent('stats count(*) by bin(1h), status')}`,
  database: '/apps/atlas/database',
  collection: `/apps/atlas/database/items?f=${encodeURIComponent('{"index":"byTag","partition":{"tag":"search"},"reverse":true}')}`,
  // A filter alone reads the whole table: it asks first.
  'collection-scan': `/apps/atlas/database/items?f=${encodeURIComponent('{"filters":[{"field":"tag","op":"eq","value":"search"}]}')}`,
  'collection-structure': '/apps/atlas/database/items?tab=structure',
  'collection-activity': '/apps/atlas/database/items?tab=activity',
  // shortlinks doesn't say how it keys its links, so they're only read.
  'collection-undeclared': '/apps/shortlinks/database/links',
  // notes declares `e2ee`: its sealed fields are marked.
  'collection-sealed': '/apps/notes/database/notes',
  storage: '/apps/atlas/storage',
  store: '/apps/atlas/storage/covers',
  // A private store opens as a list.
  'store-list': '/apps/atlas/storage/feeds?prefix=raw/',
  'store-activity': '/apps/atlas/storage/covers?tab=activity',
  file: '/apps/atlas/storage/covers?prefix=defaults/&item=defaults/og.png',
  jobs: '/apps/atlas/jobs',
  job: '/apps/atlas/jobs/queue/refresh',
  'job-run': '/apps/atlas/jobs/queue/refresh',
  'job-new': '/apps/atlas/jobs/queue/refresh?item=new',
  'job-dead': '/apps/atlas/jobs/queue/refresh?tab=dead',
  'job-discard': '/apps/atlas/jobs/queue/refresh?tab=dead',
  'job-config': '/apps/atlas/jobs/queue/refresh?tab=config',
  cron: '/apps/atlas/jobs/cron/digest',
  email: '/apps/inbox/email',
  message: '/apps/inbox/email',
  suppressed: '/apps/inbox/email?tab=suppressed',
  'email-domain': '/apps/inbox/email?tab=domain',
  realtime: '/apps/notes/realtime',
  // A pattern someone is always publishing to.
  channel: '/apps/notes/realtime/notes%2F*',
  'channel-quiet': '/apps/notes/realtime/announcements',
  metrics: '/apps/atlas/metrics',
  'metrics-compare': '/apps/atlas/metrics?compare=true',
  'metrics-chart': '/apps/atlas/metrics?chart=p95-latency-by-route',
  rules: '/apps/atlas/metrics?tab=rules',
  rule: '/apps/atlas/metrics?tab=rules&rule=a_jobs',
  'rule-new': '/apps/atlas/metrics?tab=rules&new=true',
  map: '/apps/atlas/map',
  'map-part': '/apps/atlas/map?item=queue%3Arefresh',
  // The strip under it with its marks close together, up to the end.
  'map-month': '/apps/atlas/map?range=30d',
  cost: '/apps/atlas/cost',
  traffic: '/apps/atlas/traffic',
  // One page from one channel: every figure and list is of the two together.
  'traffic-filtered': `/apps/atlas/traffic?f=${encodeURIComponent('[{"dim":"page","value":"/sources"},{"dim":"channel","value":"search"}]')}`,
  speed: '/apps/atlas/traffic?tab=speed',
  'speed-page': '/apps/atlas/traffic?tab=speed&page=/sources',
  events: '/apps/atlas/events',
  event: '/apps/atlas/events?event=search.run',
  funnels: '/apps/atlas/events?tab=funnels',
  retention: '/apps/atlas/events?tab=retention',
  sessions: '/apps/atlas/sessions',
  'sessions-filtered': `/apps/atlas/sessions?f=${encodeURIComponent('{"errors":true,"page":"/sources"}')}`,
  flags: '/apps/atlas/flags',
  'flags-queued': '/apps/atlas/flags',
  'flags-review': '/apps/atlas/flags',
  flag: '/apps/atlas/flags/new-ranking',
  'flag-preview': '/apps/atlas/flags/new-ranking?stage=pr-41',
  // One in a running experiment, and one whose last experiment is open.
  experiment: '/apps/atlas/flags/search-layout',
  'experiment-past': '/apps/atlas/flags/source-health?experiment=x_health',
  'experiment-start': '/apps/atlas/flags/new-ranking',
  'experiment-stop': '/apps/atlas/flags/search-layout',
  settings: '/apps/atlas/settings',
  domains: '/apps/atlas/settings?tab=domains',
  // Every stage protected, other members and addresses let in.
  access: '/apps/notes/settings?tab=access',
  secrets: '/apps/atlas/settings?tab=secrets',
  'settings-review': '/apps/atlas/settings',
  'app-delete': '/apps/atlas/settings',
  'access-review': '/apps/notes/settings?tab=access',
  'token-mint': '/apps/notes/settings?tab=access&ask=mint',
  'secret-set': '/apps/atlas/settings?tab=secrets',
  'secret-review': '/apps/atlas/settings?tab=secrets',
  orgs: '/orgs',
  'org-new': '/orgs?new=true',
  // A shared org: members of both roles, a linked GitHub account.
  org: '/orgs/kestrel',
  'org-role': '/orgs/kestrel',
  platform: '/platform',
  'platform-app': '/platform',
  'platform-edge': '/platform',
  login: '/login',
  'login-denied': '/login?denied=octocat',
  // An app nobody has: the platform's navigation around the not-found page.
  'app-not-found': '/apps/nope',
  'item-not-found': '/apps/atlas/database/nope',
  // States beyond a page's first look.
  rail: '/apps/atlas/database',
  // atlas protects its previews: pr-41 is marked in the scope switcher.
  switcher: '/apps/atlas/deployments',
  'item-switcher': '/apps/atlas/database/items',
  palette: '/apps/atlas',
  'palette-actions': '/apps/atlas/logs',
  'time-picker': '/apps/atlas/metrics',
  help: '/apps/atlas',
  document: '/apps/atlas/database/items',
  'document-new': '/apps/atlas/database/sources',
  'data-changes': '/apps/atlas/database/sources',
  'data-review': '/apps/atlas/database/sources',
  upload: '/apps/atlas/storage/covers?prefix=defaults/',
  line: '/apps/atlas/logs?view=lines',
  request: '/apps/atlas/logs',
  'rule-review': '/apps/atlas/metrics?tab=rules&rule=a_p95',
  review: '/apps/atlas/issues/err%3Afp_timeout',
  undo: '/apps/atlas/issues/secret%3ARANKING_KEY?stage=pr-41',
  'phone-apps': '/',
  'phone-overview': '/apps/atlas',
  'phone-issues': '/apps/atlas/issues',
  'phone-issue': '/apps/atlas/issues/err%3Afp_timeout',
  'phone-logs': '/apps/atlas/logs?view=lines',
  'phone-metrics': '/apps/atlas/metrics',
  'phone-rule': '/apps/atlas/metrics?tab=rules&rule=a_jobs',
  'phone-map': '/apps/atlas/map',
  'phone-cost': '/apps/atlas/cost',
  'phone-database': '/apps/atlas/database',
  'phone-collection': '/apps/atlas/database/items',
  'phone-document': '/apps/atlas/database/items',
  'phone-jobs': '/apps/atlas/jobs',
  'phone-job': '/apps/atlas/jobs/queue/refresh',
  'phone-email': '/apps/inbox/email',
  'phone-email-domain': '/apps/inbox/email?tab=domain',
  'phone-channel': '/apps/notes/realtime/notes%2F*',
  'phone-storage': '/apps/atlas/storage',
  'phone-store': '/apps/atlas/storage/covers',
  'phone-traffic': '/apps/atlas/traffic',
  'phone-speed': '/apps/atlas/traffic?tab=speed',
  'phone-event': '/apps/atlas/events?event=search.run',
  'phone-funnels': '/apps/atlas/events?tab=funnels',
  'phone-sessions': '/apps/atlas/sessions',
  'phone-flags': '/apps/atlas/flags',
  'phone-flag': '/apps/atlas/flags/new-ranking',
  'phone-settings': '/apps/atlas/settings',
  'phone-access': '/apps/notes/settings?tab=access',
  'phone-secrets': '/apps/atlas/settings?tab=secrets',
  'phone-orgs': '/orgs',
  'phone-org': '/orgs/kestrel',
  'phone-platform': '/platform',
  'phone-nav': '/apps/atlas',
  'phone-switcher': '/apps/atlas',
  'phone-item-switcher': '/apps/atlas/database/items',
};

/**
 * Pages whose path comes from the demo's data, which moves with the time the
 * demo started: looked up from it once it answers.
 */
const LOOKUPS: Record<string, (api: string) => Promise<string>> = {
  /** A trace with spans, for the waterfall and its selected span in the split panel. */
  trace: async (api) => traceHref((await recordedTraces(api, 1))[0]),
  /** One that ends just past a whole second, whose label comes closest to that second's. */
  'trace-scale': async (api) => {
    const past = (await recordedTraces(api, 60)).filter(({ dur }) => dur > 1000);
    return traceHref(past.toSorted((a, b) => (a.dur % 1000) - (b.dur % 1000))[0]);
  },
  session: recordedSession,
  'phone-session': recordedSession,
  /** On a phone, a window of its own, as a shared link or a zoom leaves it: the bar holds the trigger alone. */
  'phone-custom-range': async () => `/apps/atlas/traffic?${customWindow()}`,
  /** Its sheet, with zoom out and back to 24 hours over the presets. */
  'phone-time-sheet': async () => `/apps/atlas/metrics?${customWindow()}`,
};

interface Traced {
  readonly trace: string;
  readonly ts: string;
  /** ms. */
  readonly dur: number;
}

/** The last traces with spans. */
async function recordedTraces(api: string, limit: number): Promise<ReadonlyArray<Traced>> {
  const f = encodeURIComponent(JSON.stringify({ recorded: true }));
  const r = await fetch(`${api}/v1/apps/atlas/traces?stage=prod&range=24h&f=${f}&limit=${limit}`);
  return ((await r.json()) as { readonly traces: ReadonlyArray<Traced> }).traces;
}

const traceHref = (t: Traced | undefined) =>
  t ? `/apps/atlas/traces/${t.trace}?at=${Date.parse(t.ts)}` : '/apps/atlas/logs';

/** A recorded session with an error, for the replay and a timeline with every kind of moment. */
async function recordedSession(api: string): Promise<string> {
  const f = encodeURIComponent(JSON.stringify({ replay: true, errors: true }));
  const r = await fetch(`${api}/v1/apps/atlas/sessions?stage=prod&range=24h&f=${f}&limit=1`);
  const { sessions } = (await r.json()) as { sessions: ReadonlyArray<{ sid: string; start: string }> };
  const s = sessions[0];
  return s ? `/apps/atlas/sessions/${s.sid}?at=${Date.parse(s.start)}` : '/apps/atlas/sessions';
}

/** `from` and `to` for a window of the demo's last day, on whole half hours. */
function customWindow() {
  const halfHour = 30 * 60_000;
  const to = Math.floor(Date.now() / halfHour) * halfHour - 4 * halfHour;
  return `from=${to - 36 * halfHour}&to=${to}`;
}

type Page = import('playwright').Page;

const SQUARE =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><path d="M0 0h8v8H0z" fill="#4a7"/></svg>';

/** Whether the page has drawn what it read: runs in the page. */
const isRead = () =>
  document.querySelector('main h1, main form') !== null &&
  ![...document.querySelectorAll('[aria-busy="true"], .skeleton')].some(
    (waiting) => waiting.getClientRects().length > 0,
  );

/** What slides or fades in has settled. */
const settled = (page: Page) => page.waitForTimeout(400);

const openSwitcher = async (page: Page) => {
  await page
    .getByRole('button', { name: /^Switch app and stage/ })
    .and(page.locator(':visible'))
    .click();
  await page.getByRole('menuitem', { name: /^pr-41/ }).waitFor();
  await settled(page);
};

const openItemSwitcher = async (page: Page) => {
  await page
    .getByRole('button', { name: /switch collection$/i })
    .and(page.locator(':visible'))
    .click();
  await page.getByRole('menuitem', { name: /^sources/ }).waitFor();
  await settled(page);
};

const openDocument = async (page: Page) => {
  await page
    .getByRole('main')
    .getByRole('button', { name: /^Open / })
    .or(page.locator('.db-cards button'))
    .nth(2)
    .click();
  await page.getByRole('complementary', { name: 'Document' }).waitFor();
  await settled(page);
};

/** A title changed in its cell and two documents marked for deletion: none of it saved. */
const changeDocuments = async (page: Page) => {
  const title = page
    .getByRole('row', { name: /src_14/ })
    .getByRole('gridcell')
    .nth(2);
  await title.click();
  await page.keyboard.press('F2');
  await page.getByRole('textbox', { name: 'title' }).fill('Example Blog');
  await page.keyboard.press('Enter');
  for (const id of ['src_12', 'src_13']) await page.getByRole('checkbox', { name: `Select ${id}` }).click();
  await page
    .getByRole('toolbar', { name: 'Selected documents' })
    .getByRole('button', { name: 'Delete' })
    .click();
  await page.getByRole('region', { name: 'Changes to review' }).waitFor();
  await settled(page);
};

/** Two flags changed on production, waiting for their review. */
const changeFlags = async (page: Page) => {
  await page.getByRole('combobox', { name: 'Rollout of new-ranking on prod' }).click();
  await page.getByRole('option', { name: '25%' }).click();
  await page.getByRole('switch', { name: 'source-health on prod' }).click();
  await page.getByRole('region', { name: 'Changes to review' }).waitFor();
  await settled(page);
};

const openSecret = async (page: Page) => {
  await page.getByRole('button', { name: /^Set RANKING_KEY on pr-41/ }).click();
  await page.getByLabel('Value of RANKING_KEY').waitFor();
  await settled(page);
};

const openPalette = async (page: Page, text: string) => {
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByRole('combobox', { name: 'Search or run' }).fill(text);
};

/** What to do on a page once it has loaded, before its picture: open a popup, say. */
const STEPS: Record<string, (page: Page) => Promise<void>> = {
  rail: async (page) => {
    await page.keyboard.press('ControlOrMeta+b');
    await page.getByRole('button', { name: 'Observe' }).hover();
    await page.getByRole('menuitem', { name: 'Map' }).waitFor();
    await settled(page);
  },
  switcher: openSwitcher,
  'phone-switcher': openSwitcher,
  'item-switcher': openItemSwitcher,
  'phone-item-switcher': openItemSwitcher,
  document: openDocument,
  'phone-document': openDocument,
  'document-new': async (page) => {
    await page.getByRole('button', { name: 'Add document' }).click();
    await page.getByRole('button', { name: 'Open the new document' }).click();
    await page.getByRole('complementary', { name: 'Document' }).waitFor();
    await settled(page);
  },
  'data-changes': changeDocuments,
  'data-review': async (page) => {
    await changeDocuments(page);
    await page.getByRole('button', { name: 'Review' }).click();
    await page.getByRole('alertdialog').waitFor();
    await settled(page);
  },
  /** One new file and one that replaces another, before anything is sent. */
  upload: async (page) => {
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.getByRole('button', { name: 'Upload' }).click(),
    ]);
    const file = (name: string) => ({ name, mimeType: 'image/svg+xml', buffer: Buffer.from(SQUARE) });
    await chooser.setFiles([file('light.svg'), file('large.svg')]);
    await page.getByText('Replaces the live').waitFor();
    await settled(page);
  },
  line: async (page) => {
    await page.getByRole('listbox', { name: 'Log lines' }).getByRole('option').nth(2).click();
    await page.getByRole('complementary', { name: 'Log line' }).waitFor();
    await settled(page);
  },
  /** A request opened in its row, its trace under it. */
  request: async (page) => {
    await page.getByRole('main').getByRole('button', { expanded: false }).nth(2).click();
    await settled(page);
  },
  /** A lower threshold on production: what changes, and what it would have done. */
  'rule-review': async (page) => {
    await page.getByRole('textbox', { name: /^Threshold/ }).fill('450');
    await page.getByRole('button', { name: 'Save rule' }).click();
    await page.getByRole('alertdialog').waitFor();
    await settled(page);
  },
  palette: (page) => openPalette(page, 'lo'),
  'palette-actions': (page) => openPalette(page, 'new'),
  'time-picker': async (page) => {
    await page.getByRole('button', { name: /^Time range:/ }).click();
    await page.getByRole('listbox', { name: 'Time range' }).waitFor();
  },
  help: async (page) => {
    await page.getByRole('button', { name: 'Help' }).click();
    await page.getByRole('dialog', { name: 'Help' }).waitFor();
    await settled(page);
  },
  /** On production: the band, focus on Cancel. */
  review: async (page) => {
    await page.getByRole('button', { name: 'Resolve' }).click();
    await page.getByRole('alertdialog').waitFor();
    await settled(page);
  },
  /** On a preview: done at once, with Undo. */
  undo: async (page) => {
    // Muted by the last theme's picture: the demo keeps what's done to it.
    const unmute = page.getByRole('button', { name: 'Unmute' });
    if (await unmute.isVisible()) await unmute.click();
    await page.getByRole('button', { name: 'Mute', exact: true }).click();
    await page.getByRole('menuitem', { name: 'For a week' }).click();
    await page.getByRole('button', { name: 'Undo' }).waitFor();
    await settled(page);
  },
  /** Even a description is read back before it's saved: the app is production's too. */
  'settings-review': async (page) => {
    await page.getByRole('textbox', { name: 'Description' }).fill('Feeds, indexed and searchable');
    await page.getByRole('button', { name: 'Save' }).click();
    await page.getByRole('alertdialog').waitFor();
    await settled(page);
  },
  'app-delete': async (page) => {
    await page.getByRole('button', { name: 'Delete atlas' }).click();
    await page.getByRole('alertdialog').waitFor();
    await settled(page);
  },
  /** Someone let in no longer is: whose access changes, before it does. */
  'access-review': async (page) => {
    await page
      .getByRole('button', { name: /^Remove / })
      .first()
      .click();
    await page.getByRole('button', { name: 'Save' }).click();
    await page.getByRole('alertdialog').waitFor();
    await settled(page);
  },
  'token-mint': async (page) => {
    await page.getByRole('alertdialog').waitFor();
    await settled(page);
  },
  'flags-queued': changeFlags,
  'flags-review': async (page) => {
    await changeFlags(page);
    await page.getByRole('button', { name: 'Review' }).click();
    await page.getByRole('alertdialog').waitFor();
    await settled(page);
  },
  'experiment-start': async (page) => {
    await page.getByRole('button', { name: 'Start experiment' }).click();
    await page.getByRole('combobox', { name: 'Goal' }).click();
    await page.getByRole('option', { name: 'item.saved' }).click();
    await settled(page);
  },
  /** What the flag serves after is chosen, never assumed. */
  'experiment-stop': async (page) => {
    await page.getByRole('button', { name: 'Stop experiment' }).click();
    await page.getByRole('radio', { name: /^Everyone gets cards/ }).click();
    await settled(page);
  },
  'secret-set': openSecret,
  /** The value as dots: it's never shown back. */
  'secret-review': async (page) => {
    await openSecret(page);
    await page.getByLabel('Value of RANKING_KEY').fill('example');
    await page.getByRole('button', { name: 'Review' }).click();
    await page.getByRole('alertdialog').waitFor();
    await settled(page);
  },
  'org-role': async (page) => {
    await page.getByRole('button', { name: /sam-ferris/ }).click();
    await page.getByRole('menuitem', { name: /owner/i }).click();
    await page.getByRole('alertdialog').waitFor();
    await settled(page);
  },
  'platform-app': async (page) => {
    await page.getByRole('group', { name: 'Apps' }).getByRole('button', { name: 'inbox' }).click();
  },
  'platform-edge': async (page) => {
    await page.getByRole('button', { name: 'Edge floor', exact: true }).click();
    await settled(page);
  },
  'job-run': async (page) => {
    await page.getByRole('table', { name: 'Runs' }).getByRole('row').nth(1).click();
    await page.getByRole('complementary').waitFor();
    await settled(page);
  },
  /** Discarding on prod: the job's name is typed first. */
  'job-discard': async (page) => {
    await page.getByRole('row', { name: /src_19/ }).click();
    await page.getByRole('complementary').getByRole('button', { name: 'Discard' }).click();
    await page.getByRole('alertdialog').waitFor();
    await settled(page);
  },
  message: async (page) => {
    await page.getByRole('table', { name: 'Messages' }).getByRole('row').nth(1).click();
    await page.getByRole('complementary', { name: 'Message' }).waitFor();
    await settled(page);
  },
  'phone-nav': async (page) => {
    await page.getByRole('button', { name: 'More', exact: true }).click();
    await page.getByRole('dialog', { name: 'Pages' }).waitFor();
    await settled(page);
  },
  'phone-time-sheet': async (page) => {
    await page.getByRole('button', { name: /^Time range:/ }).click();
    await page
      .getByRole('dialog', { name: 'Time range' })
      .getByRole('button', { name: 'Zoom out' })
      .waitFor();
    await settled(page);
  },
};

/** The viewport a shot is taken at: a phone's for the `phone-` ones. */
const viewportOf = (name: string) =>
  name.startsWith('phone-') ? { width: 390, height: 844 } : { width: 1440, height: 900 };

/** A desktop's from the widest down to the narrowest, then a phone's. */
const FIT_WIDTHS = [1440, 1366, 1280, 1200, 1100, 1024, 900, 800, 768, 390];

/**
 * Pages the fit check does something on first: a panel open beside a list takes its room. Nothing they do
 * changes the demo.
 */
const FIT_STEPS = new Set(['document', 'job-run', 'line', 'message', 'request']);

/**
 * What's read to its last letter, so an ellipsis is a cut too: figures and times, an issue's title, a stack's
 * file and line, a DNS record, a span, how often a rule would fire, what a cron run did.
 */
const WHOLE = [
  '[aria-label="Open issues"] .row-name',
  'td:is([data-numeric], :has(> :is(time, .issue-count)))',
  '.issue-frame > .mono',
  '.mail-records :is(.mail-value > .mono, .mail-found)',
  '.wf-label > .truncate',
  '.section:has(> .rule-chart) .section-note',
  '.cron-runs .cron-c-result',
];

/** The times along a chart, a trace, the stages' deployments and the map's timeline. */
const TIME_AXES = '.ts-chart__axes, .trace-ruler, .lanes-axis, .map-tl-axis';

/** px. Closer than this and two times on an axis read as one. */
const AXIS_GAP = 6;

/** The demo's counts are a small app's. A busy one's are this many times those. */
const BUSY = 4321;
const COUNTS =
  /"(calls|count|delivered|documents|entries|errors|events|failed|files|loads|n|reads|requests|runs|sent|sessions|total|users|value|views|visitors|writes)":([1-9]\d*)(?=[,}])/g;

/** The demo's answers with a busy app's counts; a tail's never ends. */
const busy = (page: Page) =>
  page.route(/\/v1\/(?!.*\/tail\b)/, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch();
    if (!response.headers()['content-type']?.includes('json')) return route.fulfill({ response });
    const body = await response.text();
    return route.fulfill({
      response,
      body: body.replace(COUNTS, (_, name, n) => `"${name}":${Number(n) * BUSY}`),
    });
  });

/**
 * The words and controls that run past what holds them, and by how much. An ellipsis is a cut that
 * shows, except in `WHOLE`, in a column's header, or in most of a column, and what scrolls sideways
 * can be reached; the page itself never should have to be. Then the times on an axis that touch.
 */
const cutOff = (page: Page) =>
  page.evaluate(
    ({ whole, axes, gap }) => {
      const main = document.querySelector('main')!;
      const found = new Set<string>();
      const body = [main.querySelector('.frame-body'), document.documentElement];
      for (const box of body)
        if (box !== null && box.scrollWidth > box.clientWidth + 1)
          found.add(`the page scrolls sideways by ${box.scrollWidth - box.clientWidth}px`);
      for (const table of main.querySelectorAll('table')) {
        const over = table.offsetWidth - (table.parentElement?.clientWidth ?? 0);
        const frame = table.parentElement && getComputedStyle(table.parentElement).overflowX;
        // The documents' grid scrolls sideways by design; an index has every column it can show in view.
        const scrolls = frame === 'auto' && !table.classList.contains('index-table');
        if (over > 1 && table.checkVisibility() && frame !== 'visible' && !scrolls)
          found.add(`the table of ${table.getAttribute('aria-label') ?? 'no name'} by ${over}px`);
      }
      const check = (from: Element, words: string, drawn: DOMRect) => {
        if (drawn.width <= 1 || !from.checkVisibility({ visibilityProperty: true })) return;
        let edge = drawn;
        for (let box: Element | null = from; box !== null && main.contains(box); box = box.parentElement) {
          const style = getComputedStyle(box);
          if (style.overflowX === 'visible') continue;
          if (style.overflowX === 'auto' || style.overflowX === 'scroll') return;
          const holds = box.getBoundingClientRect();
          // Kept for a screen reader alone.
          if (holds.width <= 1) return;
          const over = Math.max(edge.right - holds.right, holds.left - edge.left);
          if (over > 1 && style.textOverflow !== 'ellipsis' && style.webkitLineClamp === 'none') {
            found.add(`“${words.trim().replace(/\s+/g, ' ').slice(0, 40)}” by ${Math.round(over)}px`);
            return;
          }
          edge = holds;
        }
      };
      const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      while (walker.nextNode()) {
        const text = walker.currentNode;
        const from = text.parentElement;
        if (from === null || !text.textContent?.trim() || from.closest('svg, .skeleton-text')) continue;
        range.selectNodeContents(text);
        check(from, text.textContent, range.getBoundingClientRect());
      }
      for (const control of main.querySelectorAll('button, input, [role="switch"]'))
        check(
          control.parentElement!,
          control.getAttribute('aria-label') ?? control.textContent ?? '',
          control.getBoundingClientRect(),
        );
      for (const kind of whole) {
        const cuts = [...main.querySelectorAll(kind)].filter(
          (each) =>
            each.clientWidth > 0 &&
            getComputedStyle(each).overflow !== 'visible' &&
            Math.max(each.scrollWidth - each.clientWidth, each.scrollHeight - each.clientHeight) > 1,
        );
        const [first, ...others] = cuts.map((each) => each.textContent.trim().slice(0, 40));
        if (first !== undefined)
          found.add(`“${first}”${others.length > 0 ? ` and ${others.length} more like it` : ''} isn’t whole`);
      }
      const isCut = (each: Element) => {
        const { overflowX, webkitLineClamp } = getComputedStyle(each);
        return (
          overflowX !== 'visible' &&
          each.clientWidth > 1 &&
          (each.scrollWidth > each.clientWidth + 1 ||
            (webkitLineClamp !== 'none' && each.scrollHeight > each.clientHeight + 1))
        );
      };
      // Not the documents' grid: its columns are as wide as they're dragged.
      for (const table of main.querySelectorAll<HTMLTableElement>('table:not([role="grid"])')) {
        const cells = new Map<number, { cut: number; of: number }>();
        for (const cell of table.querySelectorAll<HTMLTableCellElement>('tr > *')) {
          if (cell.colSpan > 1 || !cell.checkVisibility() || !cell.textContent.trim()) continue;
          const cut = [cell, ...cell.querySelectorAll('*')].some(isCut);
          const head = cell.closest('thead') !== null;
          if (head && cut) found.add(`the header “${cell.textContent.trim()}”`);
          if (head) continue;
          const column = cells.get(cell.cellIndex) ?? { cut: 0, of: 0 };
          cells.set(cell.cellIndex, { cut: column.cut + (cut ? 1 : 0), of: column.of + 1 });
        }
        for (const [at, { cut, of }] of cells)
          if (of > 3 && cut > of / 2) {
            const column = table.tHead?.rows[0]?.cells[at]?.textContent.trim();
            found.add(
              `${cut} of ${of} in ${column} of ${table.getAttribute('aria-label') ?? 'a table'} end in an ellipsis`,
            );
          }
      }
      for (const axis of main.querySelectorAll(axes)) {
        const drawn = [...axis.querySelectorAll('*')]
          .filter((each) => each.childElementCount === 0 && !each.matches('[data-ts-key^="y-"]'))
          .map((each) => ({ words: each.textContent.trim(), box: each.getBoundingClientRect() }))
          .filter(({ words, box }) => words !== '' && box.width > 1)
          .toSorted((a, b) => a.box.left - b.box.left);
        for (const [i, { words, box }] of drawn.entries()) {
          const next = drawn[i + 1];
          const apart = next && next.box.left - box.right;
          if (apart !== undefined && apart < gap && next!.box.top < box.bottom && box.top < next!.box.bottom)
            found.add(`${words} and ${next!.words} on an axis are ${Math.round(apart)}px apart`);
        }
      }
      return [...found];
    },
    { whole: WHOLE, axes: TIME_AXES, gap: AXIS_GAP },
  );

const { values, positionals } = parseArgs({
  options: {
    out: { type: 'string', default: 'shots' },
    theme: { type: 'string', default: 'light' },
    fit: { type: 'boolean', default: false },
  },
  allowPositionals: true,
});
const known = [...Object.keys(PAGES), ...Object.keys(LOOKUPS)];
const unknown = positionals.filter((p) => !known.includes(p));
if (unknown.length) {
  console.error(`Unknown pages: ${unknown.join(', ')}. Pages: ${known.join(', ')}`);
  process.exit(1);
}
const pages = positionals.length ? positionals : known;
const themes =
  values.theme === 'both'
    ? (['light', 'dark'] as const)
    : ([values.theme === 'dark' ? 'dark' : 'light'] as const);

/** A port nothing listens on, so other worktrees' dev servers are left alone. */
const freePort = () =>
  new Promise<number>((done, fail) => {
    const probe = createNetServer();
    probe.once('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() =>
        address && typeof address === 'object' ? done(address.port) : fail(new Error('no port')),
      );
    });
  });

async function waitFor(url: string, child: ChildProcess) {
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`The demo API exited with ${child.exitCode}`);
    try {
      await fetch(url);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error(`The demo API didn't answer at ${url}`);
}

/**
 * A page scrolls inside the shell's frame, so a full-page shot of the window would stop at the
 * fold: grow the viewport to the frame's content first. A page that fills the window (the log list,
 * the trace waterfall) and one with a popup open stay at the window's size.
 */
async function fullPanel(
  page: Page,
  path: string,
  viewport: { width: number; height: number },
  grow: boolean,
) {
  const extra = grow
    ? await page.evaluate(() => {
        const frame = document.querySelector('.frame-body');
        const html = document.documentElement;
        // On a phone the document scrolls, not the frame.
        return Math.max(
          0,
          frame ? frame.scrollHeight - frame.clientHeight : 0,
          html.scrollHeight - innerHeight,
        );
      })
    : 0;
  if (extra > 0) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height + extra });
    await page.waitForTimeout(400);
  }
  await page.screenshot({ path });
  await page.setViewportSize(viewport);
}

/** Shots of a popup, a panel or the phone's menu: what's open matters, not the page below the fold. */
const AT_WINDOW = new Set([
  'lines',
  'trace',
  'trace-scale',
  // Not the platform's parts that open in the page.
  ...Object.keys(STEPS).filter((name) => !name.startsWith('platform-')),
]);

/** Tabs at work at once: as many as a laptop draws without the pages slowing each other down. */
const TABS = 4;

/** Members' photos: the demo's logins are other people's on GitHub, so the pictures show initials. */
const PHOTOS = /^https:\/\/github\.com\/[^/]+\.png/;

const apiPort = await freePort();
const demo = spawn(process.execPath, [join(root, 'src/demo/server.ts')], {
  env: { ...process.env, PORT: String(apiPort) },
  stdio: ['ignore', 'ignore', 'inherit'],
});
// Read by web/vite.config.ts when the dev server starts: the demo, and no devtools badge in the pictures.
process.env.PLATFORM_DEV_API = `http://127.0.0.1:${apiPort}`;
process.env.PLATFORM_DEVTOOLS = 'off';
const vite = await createServer({
  configFile: join(root, 'web/vite.config.ts'),
  // An edit made meanwhile would reload the page under the picture.
  server: { host: '127.0.0.1', port: await freePort(), strictPort: true, hmr: false, watch: null },
  logLevel: 'warn',
});
const browser = await chromium.launch();
try {
  await waitFor(`${process.env.PLATFORM_DEV_API}/v1/me`, demo);
  await vite.listen();
  const base = vite.resolvedUrls?.local[0]?.replace(/\/$/, '');
  if (!base) throw new Error("Vite didn't report its address");
  const out = resolve(values.out);
  await mkdir(out, { recursive: true });
  /** One visitor's tab, with storage of its own, so several work side by side. */
  const newTab = async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(String(e)));
    page.on(
      'console',
      (m) => m.type() === 'error' && !PHOTOS.test(m.location().url) && problems.push(m.text()),
    );
    await page.route(PHOTOS, (route) => route.abort());
    if (values.fit) await busy(page);
    const open = async (name: string, viewport: { width: number; height: number }) => {
      problems.length = 0;
      const path = PAGES[name] ?? (await LOOKUPS[name]!(process.env.PLATFORM_DEV_API!));
      await page.setViewportSize(viewport);
      await page.goto(`${base}${path}`);
      // A page with a live feed is never idle.
      await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => undefined);
      await page.waitForFunction(isRead, undefined, { timeout: 15_000 }).catch(() => {
        console.warn(`  ${name}: still loading`);
      });
      // Charts draw after their data arrives; the fit check gives them a moment at each width.
      await page.waitForTimeout(values.fit ? 700 : 1500);
      await STEPS[name]?.(page);
      await page.waitForTimeout(300);
    };
    /** The next page starts as a first visit does: the sidebar open, nothing queued. */
    const forget = () =>
      page.evaluate(() => {
        localStorage.clear();
        sessionStorage.clear();
      });
    return { page, problems, open, forget };
  };
  type Tab = Awaited<ReturnType<typeof newTab>>;
  /** Does `work` for each of `items`, a tab each, `TABS` at a time. */
  const inTabs = async <T>(items: readonly T[], tabs: number, work: (tab: Tab, item: T) => Promise<void>) => {
    const left = [...items];
    await Promise.all(
      Array.from({ length: Math.min(tabs, left.length) }, async () => {
        const tab = await newTab();
        for (let item = left.shift(); item !== undefined; item = left.shift()) await work(tab, item);
        await tab.page.close();
      }),
    );
  };
  const steps = (name: string) => STEPS[name] !== undefined;

  if (values.fit) {
    let cut = 0;
    const still = (name: string) => !name.startsWith('phone-') && (!steps(name) || FIT_STEPS.has(name));
    await inTabs(
      positionals.length ? pages : pages.filter(still),
      TABS,
      async ({ page, open, forget }, name) => {
        await open(name, { width: 1440, height: 900 });
        for (const width of FIT_WIDTHS) {
          await page.setViewportSize({ width, height: 900 });
          // The shell folds and columns yield, then their transitions end, and the charts the fold held
          // refit.
          await page.waitForTimeout(300);
          await page.waitForFunction(() => document.querySelector('.chart-surface[style*="width"]') === null);
          for (const what of await cutOff(page)) {
            cut += 1;
            console.log(`${name} at ${width}: ${what}`);
          }
        }
        await forget();
      },
    );
    console.log(cut === 0 ? 'Everything fits.' : `${cut} cut off.`);
    process.exitCode = cut === 0 ? 0 : 1;
  } else {
    const shots = themes.flatMap((theme) => pages.map((name) => ({ theme, name })));
    const shoot = async (tab: Tab, { theme, name }: (typeof shots)[number]) => {
      const { page, problems, open, forget } = tab;
      // The console follows the system theme until someone picks one.
      await page.emulateMedia({ colorScheme: theme });
      const viewport = viewportOf(name);
      await open(name, viewport);
      const file = join(out, themes.length > 1 ? `${name}-${theme}.png` : `${name}.png`);
      await fullPanel(page, file, viewport, !AT_WINDOW.has(name));
      console.log(file);
      for (const p of problems) console.warn(`  ${name}: ${p.split('\n')[0]}`);
      await forget();
    };
    await inTabs(
      shots.filter(({ name }) => !steps(name)),
      TABS,
      shoot,
    );
    // What's done on a page changes the demo for every tab, so these go one after another.
    await inTabs(
      shots.filter(({ name }) => steps(name)),
      1,
      shoot,
    );
  }
} finally {
  await browser.close();
  await vite.close();
  demo.kill();
}
