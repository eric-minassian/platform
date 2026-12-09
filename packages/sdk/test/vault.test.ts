import { runInNewContext } from 'node:vm';
import { it } from '@effect/vitest';
import {
  answerHandoff,
  appKeyFor,
  handoffReturnUrl,
  newRootKey,
  sealBytes,
  VAULT_ANSWER_STORAGE_KEY,
  VAULT_CONFIG_PATH,
  VAULT_RETURN_PATH,
  VAULT_RETURN_SCRIPT_PATH,
  VAULT_UNLOCK_PATH,
} from '@ericminassian/platform-core/vault';
import { Effect, Exit, Fiber, Option, Schema } from 'effect';
import { describe, expect } from 'vitest';
import { Db, Sealed, SealedUnreadable } from '../src/index.ts';
import { memoryAuth } from '../src/runtime/memory.ts';
import { vaultReturnScript } from '../src/runtime/vault-return.ts';
import { isSealed, isSealedSchema, makeSealed } from '../src/sealed.ts';
import { PlatformTest } from '../src/testing.ts';
import { makeVaultClient, type VaultEnv, type VaultStore } from '../src/vault-client.ts';

const ORIGIN = 'https://notes.example.com';
const VAULT = 'https://vault.example.com';
const Title = Schema.String.check(Schema.isMaxLength(200));

const ENVELOPE = `sealed1.kid0.${'A'.repeat(40)}`;

describe('Sealed', () => {
  const Note = Schema.Struct({ id: Schema.String, title: Sealed(Title) });

  it('carries the envelope on the wire and a Sealed in code', () => {
    const note = Schema.decodeSync(Note)({ id: 'n1', title: ENVELOPE });
    expect(isSealed(note.title)).toBe(true);
    expect(note.title.envelope).toBe(ENVELOPE);
    expect(note.title.toString()).toBe('<sealed>');
    expect(JSON.stringify(note)).toBe(JSON.stringify({ id: 'n1', title: ENVELOPE }));
    expect(Schema.encodeSync(Note)(note)).toEqual({ id: 'n1', title: ENVELOPE });
  });

  it('refuses plaintext and oversized values', () => {
    expect(() => Schema.decodeSync(Note)({ id: 'n1', title: 'Buy milk' })).toThrow(/sealed value/);
    const small = Schema.Struct({ title: Sealed(Title, { maxLength: 20 }) });
    expect(() => Schema.decodeSync(small)({ title: ENVELOPE })).toThrow(/at most 20/);
  });

  it('marks its schema, through optional and nullable fields', () => {
    expect(isSealedSchema(Sealed(Title))).toBe(true);
    expect(isSealedSchema(Schema.optional(Sealed(Title)))).toBe(true);
    expect(isSealedSchema(Schema.NullOr(Sealed(Title)))).toBe(true);
    expect(isSealedSchema(Title)).toBe(false);
    expect(isSealedSchema(undefined)).toBe(false);
  });

  it.effect('is not a key or index of a collection', () =>
    Effect.gen(function* () {
      const db = yield* Db;
      const Doc = Schema.Struct({ owner: Schema.String, id: Schema.String, title: Sealed(Title) });
      expect(() => db.collection('notes', { schema: Doc, partition: 'title' })).toThrow(
        /"title" is Sealed, so it can't be part of a key or an index/,
      );
      expect(() =>
        db.collection('notes', {
          schema: Doc,
          partition: 'owner',
          sort: 'id',
          indexes: { byTitle: { slot: 1, partition: 'owner', sort: 'title' } },
        }),
      ).toThrow(/"title" is Sealed/);
      // As a plain field it stores and comes back as it was.
      const notes = db.collection('notes', { schema: Doc, partition: 'owner', sort: 'id' });
      const title = makeSealed(ENVELOPE, Title);
      yield* notes.put({ owner: 'u1', id: 'n1', title });
      const got = Option.getOrThrow(yield* notes.get({ owner: 'u1', id: 'n1' }));
      expect(isSealed(got.title) && got.title.envelope).toBe(ENVELOPE);
    }).pipe(Effect.provide(Db.layerMemory())),
  );
});

// ---------------------------------------------------------------- the browser client

/** Who the app's server says is signed in, or that it's unreachable or has `e2ee` off. */
type ServerSays = { readonly user: string | null } | 'offline' | 'off';

/** The return page's script, as the SDK serves it, run on `url`: where it goes on to. */
const runReturnPage = (url: string, session: Map<string, string>) =>
  Effect.promise(async () => {
    const script = await vaultReturnScript().text();
    let next: string | undefined;
    const location = { href: url, replace: (to: string) => void (next = to) };
    const sessionStorage = { setItem: (k: string, v: string) => void session.set(k, v) };
    runInNewContext(script, { location, sessionStorage, URL });
    return new URL(next!, url).href;
  });

/** A browser for the client: one origin's IndexedDB and session storage, the URL bar, and the app's server. */
function browser(options: ServerSays) {
  const records = new Map<string, unknown>();
  const session = new Map<string, string>();
  const store: VaultStore = {
    get: async (k) => records.get(k),
    set: async (k, v) => void records.set(k, v),
    delete: async (k) => void records.delete(k),
  };
  const page = { href: `${ORIGIN}/notes`, assigned: [] as string[] };
  let server = options;
  const env = (): VaultEnv => ({
    fetch: async (url) => {
      expect(url).toBe(VAULT_CONFIG_PATH);
      if (server === 'offline') throw new TypeError('Failed to fetch');
      if (server === 'off') return { status: 404, json: async () => ({}) };
      const { user } = server;
      return { status: 200, json: async () => ({ vault: VAULT, user }) };
    },
    location: {
      get href() {
        return page.href;
      },
      origin: ORIGIN,
      assign: (url) => void page.assigned.push(url),
    },
    takeAnswer: () => {
      const answer = session.get(VAULT_ANSWER_STORAGE_KEY) ?? null;
      session.delete(VAULT_ANSWER_STORAGE_KEY);
      return answer;
    },
    store: async () => store,
    now: () => Date.now(),
  });
  const load = (href = page.href) => {
    page.href = href;
    return makeVaultClient(env());
  };
  return {
    records,
    session,
    page,
    /** The page loads anew (at `href`), with a client of its own. */
    load,
    /** Back from the vault: the return page at `url`, then the page it goes on to. */
    arrive: (url: string) =>
      Effect.map(runReturnPage(url, session), (next) => {
        expect(new URL(url).pathname).toBe(VAULT_RETURN_PATH);
        return load(next);
      }),
    serverSays: (says: ServerSays) => {
      server = says;
    },
  };
}

/** What the vault does with the request the client sent the page to: the return URL with its answer. */
const vaultAnswers = (requestUrl: string, root: Uint8Array) =>
  Effect.gen(function* () {
    const url = new URL(requestUrl);
    expect(url.origin + url.pathname).toBe(VAULT + VAULT_UNLOCK_PATH);
    const p = url.searchParams;
    const to = p.get('to')!;
    const answer = yield* answerHandoff({
      root,
      target: { origin: new URL(to).origin, app: 'notes', stage: 'prod' },
      appPublicKey: p.get('key')!,
      state: p.get('state')!,
    });
    return { back: handoffReturnUrl(to, { answer }), to, user: p.get('user'), state: p.get('state')! };
  });

/** Runs `unlock` until it sends the page away, and returns where to. */
const unlockOnce = (
  client: ReturnType<typeof makeVaultClient>,
  page: { assigned: string[] },
  returnTo?: string,
) =>
  Effect.gen(function* () {
    const before = page.assigned.length;
    const fiber = yield* Effect.forkChild(client.unlock(returnTo === undefined ? {} : { returnTo }));
    while (page.assigned.length === before) yield* Effect.yieldNow;
    yield* Fiber.interrupt(fiber);
    return page.assigned.at(-1)!;
  });

describe('the vault client', () => {
  it.effect('gets the key from the vault, seals and opens, and keeps it until sign-out', () =>
    Effect.gen(function* () {
      const root = newRootKey();
      const b = browser({ user: 'u1' });
      const first = b.load();
      expect(yield* first.status).toEqual({ state: 'locked' });
      const locked = yield* Effect.flip(first.seal(Title, 'x'));
      expect(locked).toMatchObject({ _tag: 'VaultLocked', state: 'locked' });

      const request = yield* unlockOnce(first, b.page);
      const { back: returnUrl, to, user } = yield* vaultAnswers(request, root);
      expect(user).toBe('u1');
      expect(to).toBe(`${ORIGIN}/notes`);
      expect(returnUrl.startsWith(`${ORIGIN}${VAULT_RETURN_PATH}?next=%2Fnotes#plat-vault=v1.`)).toBe(true);

      // Back from the vault: the return page passes the answer on, and the key is this device's.
      const back = yield* b.arrive(returnUrl);
      expect(b.page.href).toBe(`${ORIGIN}/notes`);
      expect(yield* back.status).toEqual({ state: 'unlocked' });
      expect(b.session.size).toBe(0);
      expect(b.records.has('pending')).toBe(false);

      const sealed = yield* back.seal(Title, 'Buy milk', { bind: 'n1' });
      expect(sealed.envelope).toMatch(/^sealed1\./);
      expect(yield* back.open(sealed, { bind: 'n1' })).toBe('Buy milk');
      // Moved to another document, it doesn't open there.
      const moved = yield* Effect.flip(back.open(sealed, { bind: 'n2' }));
      expect(moved).toBeInstanceOf(SealedUnreadable);
      // A value off the wire opens with its field's schema; one that no longer decodes is unreadable.
      const Doc = Schema.Struct({ title: Sealed(Title) });
      const wire = yield* Schema.decodeUnknownEffect(Doc)(JSON.parse(JSON.stringify({ title: sealed })));
      expect(yield* back.open(wire.title, { bind: 'n1' })).toBe('Buy milk');
      const long = yield* back.seal(Schema.String, 'x'.repeat(300));
      const strict = makeSealed(long.envelope, Title);
      expect(yield* Effect.flip(back.open(strict))).toMatchObject({
        _tag: 'SealedUnreadable',
        reason: 'malformed',
      });

      // The key handed over is the app stage's own (what tests and `plat dev` derive).
      const own = yield* appKeyFor(root, 'notes', 'prod');
      const elsewhere = yield* sealBytes(own.key, own.kid, new TextEncoder().encode(JSON.stringify('hi')));
      expect(yield* back.open(makeSealed(elsewhere, Schema.String))).toBe('hi');

      // Files.
      const file = new Blob([new Uint8Array(200_000).map((_, i) => i % 251)], { type: 'image/png' });
      const sealedFile = yield* back.sealFile(file);
      expect(sealedFile.size).toBeGreaterThan(file.size);
      const opened = yield* back.openFile(sealedFile, { type: 'image/png' });
      expect(opened.type).toBe('image/png');
      expect(new Uint8Array(yield* Effect.promise(() => opened.arrayBuffer()))).toEqual(
        new Uint8Array(yield* Effect.promise(() => file.arrayBuffer())),
      );

      // The next page load still has it; signing out drops it.
      expect(yield* b.load().status).toEqual({ state: 'unlocked' });
      b.serverSays({ user: null });
      expect(yield* b.load().status).toEqual({ state: 'signed-out' });
      expect(b.records.has('key')).toBe(false);
      b.serverSays({ user: 'u1' });
      expect(yield* b.load().status).toEqual({ state: 'locked' });
    }),
  );

  it.effect('drops a key held for another user, and keeps one offline', () =>
    Effect.gen(function* () {
      const b = browser({ user: 'u1' });
      const { back } = yield* vaultAnswers(yield* unlockOnce(b.load(), b.page), newRootKey());
      expect(yield* (yield* b.arrive(back)).status).toEqual({ state: 'unlocked' });

      b.serverSays('offline');
      const offline = b.load();
      expect(yield* offline.status).toEqual({ state: 'unlocked' });
      expect((yield* offline.seal(Title, 'cached')).envelope).toMatch(/^sealed1\./);

      b.serverSays({ user: 'u2' });
      expect(yield* b.load().status).toEqual({ state: 'locked' });
      expect(b.records.has('key')).toBe(false);
    }),
  );

  it.effect('reports a trip to the vault that came back without the key', () =>
    Effect.gen(function* () {
      const b = browser({ user: 'u1' });
      const request = new URL(yield* unlockOnce(b.load(), b.page, '/notes/n1?tab=2#photos'));
      // The fragment is the vault's to use.
      const to = request.searchParams.get('to')!;
      expect(to).toBe(`${ORIGIN}/notes/n1?tab=2`);
      const state = request.searchParams.get('state')!;
      const back = yield* b.arrive(handoffReturnUrl(to, { error: 'cancelled', state }));
      expect(b.page.href).toBe(`${ORIGIN}/notes/n1?tab=2`);
      expect(yield* back.status).toEqual({ state: 'locked', lastAttempt: 'cancelled' });
    }),
  );

  it.effect('ignores an answer it never asked for', () =>
    Effect.gen(function* () {
      const b = browser({ user: 'u1' });
      const root = newRootKey();
      const { back } = yield* vaultAnswers(yield* unlockOnce(b.load(), b.page), root);
      // A second request replaces the first: the first's answer no longer opens anything.
      yield* unlockOnce(b.load(`${ORIGIN}/notes`), b.page);
      const stale = yield* b.arrive(back);
      expect(yield* stale.status).toEqual({ state: 'locked' });
      expect(b.records.has('key')).toBe(false);

      // Someone else's browser sent here with an answer: no pending request, nothing taken.
      const other = browser({ user: 'u1' });
      expect(yield* (yield* other.arrive(back)).status).toEqual({ state: 'locked' });
      expect(other.records.has('key')).toBe(false);
    }),
  );

  it.effect('says why it can’t, and unlock stays on this origin', () =>
    Effect.gen(function* () {
      const off = browser('off').load();
      expect(yield* off.status).toEqual({ state: 'off' });
      expect(yield* Effect.flip(off.seal(Title, 'x'))).toMatchObject({ state: 'off' });

      const out = browser({ user: null }).load();
      expect(yield* out.status).toEqual({ state: 'signed-out' });
      expect(yield* Effect.flip(out.unlock())).toMatchObject({ state: 'signed-out' });

      const b = browser({ user: 'u1' });
      const exit = yield* Effect.exit(b.load().unlock({ returnTo: 'https://evil.example/x' }));
      expect(Exit.isFailure(exit) && String(exit.cause)).toMatch(/returnTo must be a path on this origin/);
      expect(b.page.assigned).toEqual([]);
    }),
  );

  it.effect('forget locks this device', () =>
    Effect.gen(function* () {
      const b = browser({ user: 'u1' });
      const { back } = yield* vaultAnswers(yield* unlockOnce(b.load(), b.page), newRootKey());
      const client = yield* b.arrive(back);
      expect(yield* client.status).toEqual({ state: 'unlocked' });
      yield* client.forget();
      expect(yield* client.status).toEqual({ state: 'locked' });
      expect(yield* Effect.flip(client.seal(Title, 'x'))).toMatchObject({ state: 'locked' });
      expect(yield* b.load().status).toEqual({ state: 'locked' });
    }),
  );
});

describe('PlatformTest.seal', () => {
  it.effect('seals per user, as the browser does', () =>
    Effect.gen(function* () {
      const sealed = yield* PlatformTest.seal(Title, 'Buy milk', { user: 'u1', bind: 'n1' });
      expect((yield* Schema.decodeEffect(Sealed(Title))(sealed.envelope)).envelope).toBe(sealed.envelope);
      expect(yield* PlatformTest.open(sealed, { user: 'u1', bind: 'n1' })).toBe('Buy milk');
      expect(yield* Effect.flip(PlatformTest.open(sealed, { user: 'u2', bind: 'n1' }))).toMatchObject({
        reason: 'other-key',
      });
    }),
  );
});

describe('GET /__platform/vault', () => {
  const app = async () => new Response('app');
  const alice = { id: 'u-alice', email: 'alice@example.com', groups: [] };

  it.effect('names the vault and who is signed in, when e2ee is on', () =>
    Effect.gen(function* () {
      const { sessions } = memoryAuth([alice]);
      const { fetch } = yield* PlatformTest.fetch(app, { bindings: { e2ee: { vault: VAULT } }, sessions });
      const get = (headers: Record<string, string> = {}) =>
        Effect.promise(async () => {
          const res = await fetch(new Request(`${ORIGIN}${VAULT_CONFIG_PATH}`, { headers }));
          return { status: res.status, cache: res.headers.get('cache-control'), body: await res.json() };
        });
      expect(yield* get()).toEqual({ status: 200, cache: 'no-store', body: { vault: VAULT, user: null } });
      expect(yield* get({ authorization: `Bearer ${alice.id}` })).toMatchObject({
        body: { vault: VAULT, user: alice.id },
      });

      const plain = yield* PlatformTest.fetch(app, { sessions });
      const res = yield* Effect.promise(() => plain.fetch(new Request(`${ORIGIN}${VAULT_CONFIG_PATH}`)));
      expect(res.status).toBe(404);
    }),
  );

  it.effect('serves the return page, which goes on only to a path on its own origin', () =>
    Effect.gen(function* () {
      const { sessions } = memoryAuth([alice]);
      const { fetch } = yield* PlatformTest.fetch(app, { bindings: { e2ee: { vault: VAULT } }, sessions });
      const html = yield* Effect.promise(() => fetch(new Request(`${ORIGIN}${VAULT_RETURN_PATH}?next=%2F`)));
      expect(html.headers.get('content-type')).toMatch(/^text\/html/);
      expect(html.headers.get('cache-control')).toBe('no-store');
      expect(yield* Effect.promise(() => html.text())).toContain(
        `<script src="${VAULT_RETURN_SCRIPT_PATH}"></script>`,
      );
      const js = yield* Effect.promise(() => fetch(new Request(`${ORIGIN}${VAULT_RETURN_SCRIPT_PATH}`)));
      expect(js.headers.get('content-type')).toMatch(/^text\/javascript/);

      const session = new Map<string, string>();
      const go = (next: string) =>
        runReturnPage(
          `${ORIGIN}${VAULT_RETURN_PATH}?next=${encodeURIComponent(next)}#plat-vault=v1.x`,
          session,
        );
      expect(yield* go('/notes/n1?tab=2')).toBe(`${ORIGIN}/notes/n1?tab=2`);
      expect(session.get(VAULT_ANSWER_STORAGE_KEY)).toBe('plat-vault=v1.x');
      for (const away of [
        '//evil.example/x',
        '/\\evil.example/x',
        '/\t/evil.example/x',
        'https://evil.example/x',
      ])
        expect(yield* go(away)).toBe(`${ORIGIN}/`);
    }),
  );
});
