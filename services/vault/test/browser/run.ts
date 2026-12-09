/**
 * The vault in a real browser, under `plat dev`: Chromium with a virtual
 * authenticator (CDP WebAuthn: resident keys, user verification, PRF) takes
 * an app's handoff through sign-in and setup, answers the next one without a
 * prompt, unlocks with the passkey and with the recovery key after the device
 * is locked, goes back without a key, refuses a link to another site, removes
 * the passkey and resets. Every answer is opened as the app opens it, and the
 * app keys must agree until the reset, and differ after it.
 *
 * It builds the page, starts `plat dev` on a free port and stops it at the end.
 * With `VAULT_SHOTS=<dir>`, it saves each screen there, light and dark.
 *
 *   node test/browser/run.ts
 */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  beginHandoff,
  completeHandoff,
  HANDOFF_ERROR_FRAGMENT,
  HANDOFF_FRAGMENT,
  handoffUrl,
  openBytes,
  sealBytes,
  VAULT_RETURN_PATH,
  type VaultKey,
} from '@ericminassian/platform-core/vault';
import { Effect } from 'effect';
import { chromium, type Page } from 'playwright';

const VAULT_DIR = fileURLToPath(new URL('../..', import.meta.url));
/** An app the vault hands keys to (an https host on the platform's domain); the browser never reaches it. */
const APP_ORIGIN = 'https://todo.ericminassian.com';
const EMAIL = 'vault-browser-test@example.com';

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const portFree = (port: number) =>
  new Promise<boolean>((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });

async function freePort(from: number): Promise<number> {
  for (let port = from; port < from + 200; port++) if (await portFree(port)) return port;
  throw new Error(`no free port from ${from}`);
}

async function until(what: string, ms: number, probe: () => Promise<boolean>) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await probe().catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Stops `plat dev` and everything it started: its process group. */
async function stop(dev: ChildProcess) {
  if (dev.pid === undefined || dev.exitCode !== null) return;
  const exited = new Promise<void>((resolve) => dev.once('exit', () => resolve()));
  process.kill(-dev.pid, 'SIGTERM');
  const timer = setTimeout(() => dev.pid !== undefined && process.kill(-dev.pid, 'SIGKILL'), 15_000);
  await exited;
  clearTimeout(timer);
}

const build = spawnSync('pnpm', ['web:build'], { cwd: VAULT_DIR, encoding: 'utf8' });
if (build.status !== 0) throw new Error(`web:build failed\n${build.stdout}\n${build.stderr}`);

const port = await freePort(47_610);
const vault = `http://vault.localhost:${port}`;
const log: string[] = [];
const dev = spawn('pnpm', ['exec', 'plat', 'dev', '--port', String(port)], {
  cwd: VAULT_DIR,
  detached: true,
  stdio: ['ignore', 'pipe', 'pipe'],
});
dev.stdout?.on('data', (d: Buffer) => log.push(d.toString()));
dev.stderr?.on('data', (d: Buffer) => log.push(d.toString()));
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => void stop(dev).finally(() => process.exit(130)));

const browser = await chromium.launch();
const results: string[] = [];
const pass = (name: string) => {
  results.push(name);
  console.log(`  ✓ ${name}`);
};

try {
  await until('plat dev', 180_000, async () => (await fetch(`http://localhost:${port}/api/me`)).ok);

  // The page's own headers and its build stamp.
  const served = await fetch(`http://localhost:${port}/unlock`);
  const csp = served.headers.get('content-security-policy') ?? '';
  check(csp.includes("script-src 'self'") && csp.includes("frame-ancestors 'none'"), `CSP: ${csp}`);
  check(served.headers.get('cross-origin-opener-policy') === 'same-origin', 'COOP');
  check(served.headers.get('referrer-policy') === 'no-referrer', 'Referrer-Policy');
  const stamp = (await (await fetch(`http://localhost:${port}/build.json`)).json()) as { commit?: string };
  check(typeof stamp.commit === 'string' && /^[0-9a-f]{40}$/.test(stamp.commit), 'build.json');
  pass('serves its headers and build.json');

  const context = await browser.newContext();
  const page = await context.newPage();
  const violations: string[] = [];
  // The vault's own pages; `plat dev`'s sign-in page stands in for managed login (another origin in prod).
  const vaultPage = () =>
    new URL(page.url()).origin === vault && !new URL(page.url()).pathname.startsWith('/__platform/');
  page.on('console', (m) => {
    if (vaultPage() && /Content Security Policy|Refused to/i.test(m.text()))
      violations.push(`${page.url()}: ${m.text()}`);
  });
  page.on('pageerror', (e) => violations.push(`${page.url()}: ${e.message}`));

  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable', { enableUI: false });
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      ctap2Version: 'ctap2_1',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      hasPrf: true,
      automaticPresenceSimulation: true,
    },
  });

  // The app's page: the browser never leaves for it.
  await context.route(`${APP_ORIGIN}/**`, (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>app</title>' }),
  );

  // Who the test user is: the app and the vault share the user pool.
  await page.goto(`${vault}/__platform/auth/login?redirect=%2F`);
  await page.getByLabel('Email address').fill(EMAIL);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL(`${vault}/`);
  const me = (await page.evaluate(() => fetch('/api/me').then((r) => r.json()))) as {
    user: { id: string } | null;
  };
  check(me.user !== null, 'signed in');
  const user = me.user.id;
  await page.goto(`${vault}/__platform/auth/logout?redirect=%2F`);

  /** A handoff from the app: the vault's page, what `act` does there, and the return URL's fragment. */
  const visit = async (act: (page: Page) => Promise<void>) => {
    const pending = await run(beginHandoff());
    await page.goto(
      handoffUrl(vault, { to: `${APP_ORIGIN}/back`, key: pending.publicKey, user, state: pending.state }),
    );
    await act(page);
    await page.waitForURL((url) => url.origin === APP_ORIGIN, { timeout: 60_000 });
    // Back through the platform's return page, which goes on to the page that asked.
    const back = new URL(page.url());
    check(back.pathname === VAULT_RETURN_PATH, `expected the return page, got ${back.pathname}`);
    check(back.searchParams.get('next') === '/back', `expected next=/back, got ${back.search}`);
    return { pending, fragment: back.hash.slice(1) };
  };

  /** The app key the vault answered with, opened as the app opens it. */
  const answered = async (act: (page: Page) => Promise<void> = async () => {}) => {
    const { pending, fragment } = await visit(act);
    check(fragment.startsWith(`${HANDOFF_FRAGMENT}=`), `expected an answer, got #${fragment}`);
    return run(completeHandoff(fragment.slice(HANDOFF_FRAGMENT.length + 1), pending, APP_ORIGIN));
  };

  /** What the vault said when it returned without a key, and the request's state. */
  const leftWithout = async (act: (page: Page) => Promise<void>) => {
    const { pending, fragment } = await visit(act);
    check(fragment.startsWith(`${HANDOFF_ERROR_FRAGMENT}=`), `expected no key, got #${fragment}`);
    return { error: fragment.slice(HANDOFF_ERROR_FRAGMENT.length + 1), state: pending.state };
  };

  /** The screen as it is, light and dark, when `VAULT_SHOTS` names a directory. */
  const shot = async (name: string) => {
    const dir = process.env.VAULT_SHOTS;
    if (!dir) return;
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme });
      await page.screenshot({ path: `${dir}/${name}-${colorScheme}.png`, fullPage: true });
    }
    await page.emulateMedia({ colorScheme: 'light' });
  };

  const recoveryKey = async () => (await page.locator('.recovery-key span').allTextContents()).join('-');
  const confirmRecovery = async (key: string, action: string) => {
    await page.getByLabel('Type its last four characters').fill(key.split('-').at(-1) ?? '');
    await page.getByRole('button', { name: action }).click();
  };

  // 1. Setup from an app's request: sign in to the vault, a passkey, the recovery key.
  let recovery = '';
  const first = await answered(async (p) => {
    await p.getByRole('link', { name: 'Sign in' }).waitFor();
    await shot('unlock-sign-in');
    await p.getByRole('link', { name: 'Sign in' }).click();
    await p.getByLabel('Email address').fill(EMAIL);
    await p.getByRole('button', { name: 'Sign in' }).click();
    await p.getByRole('button', { name: 'Create passkey' }).waitFor();
    await shot('unlock-setup');
    await p.getByRole('button', { name: 'Create passkey' }).click();
    await p.getByRole('heading', { name: 'Save your recovery key' }).waitFor();
    await shot('unlock-recovery-key');
    recovery = await recoveryKey();
    check(/^([0-9A-Z]{4}-){7}[0-9A-Z]{4}$/.test(recovery), `recovery key ${recovery}`);
    await confirmRecovery(recovery, 'Finish setup');
  });
  const sealed = await run(sealBytes(first.key, first.kid, new TextEncoder().encode('hello')));
  pass('sets up a vault from a handoff (sign-in, passkey with PRF, recovery key)');

  const sameKey = async (answer: { key: VaultKey; kid: string }, what: string) => {
    check(answer.kid === first.kid, `${what}: kid ${answer.kid} ≠ ${first.kid}`);
    const plain = await run(openBytes(answer.key, answer.kid, sealed));
    check(new TextDecoder().decode(plain) === 'hello', `${what}: opens what the first key sealed`);
  };

  // 2. The device holds the key: the next request is answered without a prompt.
  await sameKey(await answered(), 'held');
  pass('answers at once on a device that holds the key');

  const lock = async () => {
    await page.goto(`${vault}/`);
    await page.getByRole('button', { name: 'Lock this device' }).click();
    await page.getByText('This device is locked.').waitFor();
  };

  await page.goto(`${vault}/`);
  await page.getByRole('button', { name: 'Lock this device' }).waitFor();
  await shot('manage');

  // 3. Locked: the passkey unlocks.
  await lock();
  await shot('manage-locked');
  await sameKey(
    await answered(async (p) => {
      await p.getByRole('button', { name: 'Unlock with passkey' }).waitFor();
      await shot('unlock');
      await p.getByRole('button', { name: 'Unlock with passkey' }).click();
    }),
    'passkey',
  );
  pass('unlocks with the passkey (PRF) after locking');

  // 4. Locked: the recovery key unlocks (the vault's session is still the user's).
  await lock();
  await sameKey(
    await answered(async (p) => {
      await p.getByRole('button', { name: 'Use recovery key instead' }).click();
      await shot('unlock-recovery');
      await p.getByLabel('Recovery key').fill(recovery.toLowerCase());
      await p.getByRole('button', { name: 'Unlock', exact: true }).click();
    }),
    'recovery',
  );
  pass('unlocks with the recovery key after locking');

  // 5. Back to the app without a key.
  await lock();
  const cancelled = await leftWithout((p) => p.getByRole('button', { name: 'Back to todo' }).click());
  check(cancelled.error === `cancelled.${cancelled.state}`, `cancelled: ${cancelled.error}`);
  pass('goes back with cancelled');

  // 6. A return URL that isn't an app's: no key, no redirect.
  await page.goto(
    `${vault}/unlock?to=${encodeURIComponent('https://example.com/x')}&key=AAAA&user=${user}&state=abcdefgh12`,
  );
  await page.getByRole('heading', { name: 'This link can’t be used' }).waitFor();
  await shot('unlock-invalid');
  check(new URL(page.url()).origin === vault, 'stays on the vault');
  pass('refuses a link that returns to another site');

  // 7. Remove the passkey (unlocking with the recovery key first): the authenticator is told to
  // forget it, and a copy elsewhere (put back here) no longer opens the vault.
  const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
  check(credentials.length === 1, `one passkey on the authenticator, found ${credentials.length}`);
  await page.goto(`${vault}/`);
  await page.getByRole('button', { name: 'Use recovery key instead' }).click();
  await page.getByLabel('Recovery key').fill(recovery);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
  await page.getByRole('button', { name: /^Remove passkey/ }).click();
  await page.getByRole('button', { name: 'Remove', exact: true }).click();
  await page.getByText('Passkey removed.').waitFor();
  await page.getByText('No passkeys. Your vault opens with the recovery key alone.').waitFor();
  const left = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
  check(left.credentials.length === 0, 'the authenticator was told to forget the removed passkey');
  for (const credential of credentials)
    await cdp.send('WebAuthn.addCredential', { authenticatorId, credential });
  await lock();
  const pending = await run(beginHandoff());
  await page.goto(
    handoffUrl(vault, { to: `${APP_ORIGIN}/back`, key: pending.publicKey, user, state: pending.state }),
  );
  await page.getByRole('button', { name: 'Unlock with passkey' }).click();
  await page.getByRole('alert').filter({ hasText: 'isn’t one of your vault’s' }).waitFor();
  check(new URL(page.url()).origin === vault, 'a removed passkey opens nothing');
  pass('removes a passkey: its provider forgets it, and a copy opens nothing');

  // 8. Reset: a new key, so the app's key changes.
  await page.goto(`${vault}/`);
  await page.getByRole('button', { name: 'Reset', exact: true }).click();
  await page.getByLabel('Type reset to confirm').fill('reset');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Create passkey' }).click();
  await page.getByRole('heading', { name: 'Save your recovery key' }).waitFor();
  await confirmRecovery(await recoveryKey(), 'Reset encryption');
  await page.getByText('Encryption reset.').waitFor();
  const reset = await answered();
  check(reset.kid !== first.kid, 'a reset gives the app another key');
  pass('resets to a new key');

  check(violations.length === 0, `CSP violations or page errors:\n${violations.join('\n')}`);
  pass('no CSP violations or page errors');
  console.log(`\n${results.length} passed`);
} catch (error) {
  console.error(log.join('').split('\n').slice(-60).join('\n'));
  throw error;
} finally {
  await browser.close();
  await stop(dev);
}
