/**
 * Screenshots of the console against the demo API (`src/demo`), so a UI
 * change can show its before and after without real data.
 *
 *   pnpm web:shots [--out <dir>] [--theme light|dark|both] [page…]
 *
 * Takes every page and state in PAGES and LOOKUPS (or the ones named) into
 * `shots/` by default, at 1440×900 (390×844 for the `phone-` ones) in the light
 * theme; `both` writes `<page>-light.png` and `<page>-dark.png`.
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
  overview: '/apps/atlas',
  'overview-host': '/apps/shortlinks',
  metrics: '/apps/atlas/metrics',
  logs: '/apps/atlas/logs',
  traces: '/apps/atlas/traces',
  errors: '/apps/atlas/errors',
  alerts: '/apps/atlas/alerts?rule=a_jobs',
  vitals: '/apps/atlas/vitals',
  analytics: '/apps/atlas/analytics',
  events: '/apps/atlas/events',
  funnels: '/apps/atlas/events?tab=funnels',
  retention: '/apps/atlas/events?tab=retention',
  sessions: '/apps/atlas/sessions',
  flags: '/apps/atlas/flags',
  flag: '/apps/atlas/flags/search-layout',
  jobs: '/apps/atlas/jobs',
  email: '/apps/inbox/email',
  realtime: '/apps/notes/realtime',
  database: '/apps/atlas/database',
  // notes declares `e2ee`: its sealed fields are marked.
  'database-sealed': '/apps/notes/database',
  storage: '/apps/atlas/storage',
  deployments: '/apps/atlas/deployments',
  deployment: '/apps/atlas/deployments/d01m7tsqw40dpjx3tdhtasgq7dp',
  secrets: '/apps/atlas/secrets',
  cost: '/apps/atlas/cost',
  settings: '/apps/atlas/settings',
  // Every stage protected, other members and addresses let in.
  access: '/apps/notes/settings?tab=access',
  // atlas protects its previews: pr-41 is marked in the scope switcher.
  switcher: '/apps/atlas/deployments',
  orgs: '/orgs',
  // A shared org: members of both roles, a linked GitHub account.
  org: '/orgs/kestrel',
  platform: '/platform',
  login: '/login',
  // An app nobody has: the platform's navigation around the not-found page.
  'app-not-found': '/apps/nope',
  // States beyond a page's first look.
  'logs-line': '/apps/atlas/logs',
  'logs-insights': `/apps/atlas/logs?insights=${encodeURIComponent('stats count(*) by bin(1h), status')}`,
  'deployment-panel': '/apps/atlas/deployments',
  palette: '/apps/atlas',
  'palette-actions': '/apps/atlas/logs',
  'time-picker': '/apps/atlas',
  'drawer-alerts': '/apps/atlas',
  'drawer-help': '/apps/atlas',
  'phone-apps': '/',
  'phone-overview': '/apps/atlas',
  'phone-logs': '/apps/atlas/logs',
  'phone-nav': '/apps/atlas',
};

/**
 * Pages whose path comes from the demo's data, which moves with the time the
 * demo started: looked up from it once it answers.
 */
const LOOKUPS: Record<string, (api: string) => Promise<string>> = {
  /** A trace with spans, for the waterfall and its selected span in the split panel. */
  trace: async (api) => {
    const f = encodeURIComponent(JSON.stringify({ recorded: true }));
    const r = await fetch(`${api}/v1/apps/atlas/traces?stage=prod&range=24h&f=${f}&limit=1`);
    const { traces } = (await r.json()) as { traces: ReadonlyArray<{ trace: string; ts: string }> };
    const t = traces[0];
    return t ? `/apps/atlas/traces/${t.trace}?at=${Date.parse(t.ts)}` : '/apps/atlas/traces';
  },
  /** A recorded session with an error, for the replay and a timeline with every kind of moment. */
  session: async (api) => {
    const f = encodeURIComponent(JSON.stringify({ replay: true, errors: true }));
    const r = await fetch(`${api}/v1/apps/atlas/sessions?stage=prod&range=24h&f=${f}&limit=1`);
    const { sessions } = (await r.json()) as { sessions: ReadonlyArray<{ sid: string; start: string }> };
    const s = sessions[0];
    return s ? `/apps/atlas/sessions/${s.sid}?at=${Date.parse(s.start)}` : '/apps/atlas/sessions';
  },
  /** On a phone, a window of its own, as a shared link or a zoom leaves it: the bar holds the trigger alone. */
  'phone-custom-range': async () => `/apps/atlas?${customWindow()}`,
  /** Its sheet, with zoom out and back to 24 hours over the presets. */
  'phone-time-sheet': async () => `/apps/atlas/errors?${customWindow()}`,
};

/** `from` and `to` for a window of the demo's last day, on whole half hours. */
function customWindow() {
  const halfHour = 30 * 60_000;
  const to = Math.floor(Date.now() / halfHour) * halfHour - 4 * halfHour;
  return `from=${to - 36 * halfHour}&to=${to}`;
}

/** What to do on a page once it has loaded, before its picture: open a popup, say. */
const STEPS: Record<string, (page: import('playwright').Page) => Promise<void>> = {
  switcher: async (page) => {
    await page
      .getByRole('navigation', { name: 'Navigation' })
      .getByRole('button', { name: /^Switch app and stage/ })
      .click();
    await page
      .getByRole('dialog', { name: 'Switch app and stage' })
      .getByRole('link', { name: /^pr-41/ })
      .waitFor();
  },
  'logs-line': async (page) => {
    await page.getByRole('listbox', { name: 'Log lines' }).getByRole('option').nth(2).click();
    await page.getByRole('region', { name: 'Log line' }).waitFor();
  },
  'deployment-panel': async (page) => {
    await page
      .getByRole('link', { name: /^Open [0-9a-z]{8}$/ })
      .nth(1)
      .click();
    await page
      .getByRole('region', { name: 'Deployment' })
      .getByRole('heading', { name: 'Event log' })
      .waitFor();
  },
  palette: async (page) => {
    await page.keyboard.press('ControlOrMeta+k');
    await page.getByRole('combobox', { name: 'Search pages, apps, traces and sessions' }).fill('lo');
  },
  'palette-actions': async (page) => {
    await page.keyboard.press('ControlOrMeta+k');
    await page.getByRole('combobox', { name: 'Search pages, apps, traces and sessions' }).fill('new');
  },
  'time-picker': async (page) => {
    await page.getByRole('button', { name: /^Time range:/ }).click();
    await page.getByRole('listbox', { name: 'Time range' }).waitFor();
  },
  'drawer-alerts': async (page) => {
    await page.getByRole('button', { name: /^Alerts/ }).click();
    await page.getByRole('dialog', { name: 'Alerts' }).waitFor();
  },
  'drawer-help': async (page) => {
    await page.getByRole('button', { name: 'Help' }).click();
    await page.getByRole('dialog', { name: 'Help' }).waitFor();
  },
  'phone-nav': async (page) => {
    await page.getByRole('navigation', { name: 'Sections' }).getByRole('button', { name: 'More' }).click();
    await page.waitForTimeout(400);
  },
  'phone-time-sheet': async (page) => {
    await page.getByRole('button', { name: /^Time range:/ }).click();
    await page
      .getByRole('dialog', { name: 'Time range' })
      .getByRole('button', { name: 'Zoom out' })
      .waitFor();
    await page.waitForTimeout(400);
  },
};

/** The viewport a shot is taken at: a phone's for the `phone-` ones. */
const viewportOf = (name: string) =>
  name.startsWith('phone-') ? { width: 390, height: 844 } : { width: 1440, height: 900 };

const { values, positionals } = parseArgs({
  options: { out: { type: 'string', default: 'shots' }, theme: { type: 'string', default: 'light' } },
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
  page: import('playwright').Page,
  path: string,
  viewport: { width: number; height: number },
  grow: boolean,
) {
  const extra = grow
    ? await page.evaluate(() => {
        const frame = document.querySelector('.frame-body');
        return frame ? Math.max(0, frame.scrollHeight - frame.clientHeight) : 0;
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
  'logs',
  'logs-line',
  'logs-insights',
  'trace',
  'deployment-panel',
  'palette',
  'palette-actions',
  'time-picker',
  'drawer-alerts',
  'drawer-help',
  'switcher',
  'phone-nav',
  'phone-time-sheet',
]);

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
  server: { host: '127.0.0.1', port: await freePort(), strictPort: true },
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
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const problems: string[] = [];
  page.on('pageerror', (e) => problems.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
  for (const theme of themes) {
    // The console follows the system theme until someone picks one.
    await page.emulateMedia({ colorScheme: theme });
    for (const name of pages) {
      problems.length = 0;
      const path = PAGES[name] ?? (await LOOKUPS[name]!(process.env.PLATFORM_DEV_API));
      const viewport = viewportOf(name);
      await page.setViewportSize(viewport);
      await page.goto(`${base}${path}`, { waitUntil: 'networkidle' });
      // Charts draw after their data arrives.
      await page.waitForTimeout(1500);
      await STEPS[name]?.(page);
      await page.waitForTimeout(300);
      const file = join(out, themes.length > 1 ? `${name}-${theme}.png` : `${name}.png`);
      await fullPanel(page, file, viewport, !AT_WINDOW.has(name));
      console.log(file);
      for (const p of problems) console.warn(`  ${name}: ${p.split('\n')[0]}`);
    }
  }
} finally {
  await browser.close();
  await vite.close();
  demo.kill();
}
