/**
 * `plat dev`'s stand-in for the platform's vault, for an `e2ee` app: the
 * stage's bindings name it (`e2ee.vault`, the engine's `LOCAL_VAULT_PATH` on
 * the app's own origin), and the router answers its unlock page. No passkeys
 * and no sign-in: it hands the app the key of whichever user the request
 * names. Each user's root key is random, made on first use and kept in the
 * project's `.plat`, so what a run sealed stays readable in the next.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import {
  answerHandoff,
  HandoffRequest,
  handoffReturnUrl,
  LOCAL_STAGE,
  newRootKey,
  VAULT_UNLOCK_PATH,
} from '@ericminassian/platform-core';
import { LOCAL_VAULT_PATH } from '@ericminassian/platform-engine';
import { Effect, Option, Result, Schema } from 'effect';

/** The path of the stand-in's unlock page (`HandoffRequest` in the query). */
export const LOCAL_UNLOCK_PATH = `${LOCAL_VAULT_PATH}${VAULT_UNLOCK_PATH}`;

/** Where `plat dev` keeps its users' root keys: `.plat/local/vault.json`. */
export const localVaultFile = (root: string) => join(root, '.plat', LOCAL_STAGE, 'vault.json');

/** The file: each user id's root key, base64url. */
const VaultFile = Schema.Struct({
  v: Schema.Literal(1),
  roots: Schema.Record(Schema.String, Schema.String),
});
type VaultFile = typeof VaultFile.Type;
const decodeFile = Schema.decodeUnknownOption(Schema.fromJsonString(VaultFile));
const decodeRequest = Schema.decodeUnknownOption(HandoffRequest);

/** A request the stand-in won't answer with a key: shown as a page, never redirected. */
export class LocalVaultRefused extends Schema.TaggedError<
  LocalVaultRefused,
  { readonly brand: unique symbol }
>()('LocalVaultRefused', {
  status: Schema.Literals([400, 405, 500]),
  message: Schema.String,
}) {}

/**
 * The user's root key from `file`, made and written on first use. Refuses
 * a file it can't read rather than replace it: that would lose every key in it.
 */
const rootKey = Effect.fnUntraced(function* (file: string, user: string) {
  let stored: VaultFile = { v: 1, roots: {} };
  if (existsSync(file)) {
    const read = decodeFile(readFileSync(file, 'utf8'));
    if (Option.isNone(read))
      return yield* new LocalVaultRefused({
        status: 500,
        message: `${file} isn't a vault file plat dev can read. Fix it, or delete it to start over (what was sealed with its keys stays sealed).`,
      });
    stored = read.value;
  }
  const existing = stored.roots[user];
  if (existing !== undefined) return new Uint8Array(Buffer.from(existing, 'base64url'));
  const root = newRootKey();
  mkdirSync(dirname(file), { recursive: true });
  const next: VaultFile = {
    v: 1,
    roots: { ...stored.roots, [user]: Buffer.from(root).toString('base64url') },
  };
  writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  // writeFileSync applies `mode` only when it creates the file.
  chmodSync(file, 0o600);
  return root;
});

/**
 * The answer to an unlock request: the platform's return page on the app's
 * origin with the app's key in its fragment (`answerHandoff`, for app `app`,
 * stage `local`), going on to the request's page, when that is a page of one
 * of `origins` (the app's own).
 */
export const answerLocalUnlock = Effect.fnUntraced(function* (opts: {
  readonly file: string;
  readonly app: string;
  readonly origins: readonly string[];
  readonly method: string;
  readonly query: URLSearchParams;
}) {
  if (opts.method !== 'GET') return yield* new LocalVaultRefused({ status: 405, message: 'Use GET.' });
  const decoded = decodeRequest(Object.fromEntries(opts.query));
  const missing = ['to', 'key', 'user', 'state'].filter((k) => !opts.query.get(k));
  if (Option.isNone(decoded) || missing.length)
    return yield* new LocalVaultRefused({
      status: 400,
      message: `The request is missing ${missing.join(', ') || 'what an unlock request takes'}.`,
    });
  const request = decoded.value;
  const to = URL.canParse(request.to) ? new URL(request.to) : undefined;
  if (!to || !opts.origins.includes(to.origin))
    return yield* new LocalVaultRefused({
      status: 400,
      message: `The key goes only to ${opts.app}'s own pages (${opts.origins.join(', ')}), not to ${request.to}.`,
    });
  const root = yield* rootKey(opts.file, request.user);
  const answer = yield* answerHandoff({
    root,
    target: { origin: to.origin, app: opts.app, stage: LOCAL_STAGE },
    appPublicKey: request.key,
    state: request.state,
  }).pipe(
    Effect.ensuring(Effect.sync(() => root.fill(0))),
    Effect.mapError((e) => new LocalVaultRefused({ status: 400, message: `${e.message}.` })),
  );
  return { location: handoffReturnUrl(to.href, { answer }), user: request.user };
});

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const STYLE =
  ':root{color-scheme:light dark}body{margin:0;padding:48px 24px;font:14px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}main{max-width:560px;margin:0 auto}h1{font-size:18px;font-weight:600;margin:0 0 8px}p{margin:0;overflow-wrap:anywhere}.app{opacity:.6;margin-bottom:16px}';

function refusalPage(res: ServerResponse, app: string, e: LocalVaultRefused): void {
  res.writeHead(e.status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    ...(e.status === 405 ? { allow: 'GET' } : {}),
  });
  res.end(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Vault · ${esc(app)} (local)</title><style>${STYLE}</style></head><body><main><div class="app">${esc(app)} · local vault</div><h1>No key for this request</h1><p>${esc(e.message)}</p></main></body></html>`,
  );
}

export interface LocalVault {
  /** Answers `LOCAL_UNLOCK_PATH`; false for any other path. */
  handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
}

/**
 * The stand-in for `app` under `plat dev` on `port`: it answers pages of the
 * app's own origins (`http://<app>.localhost:<port>`, `http://localhost:<port>`)
 * and calls `onHandoff` with each user it hands a key for.
 */
export function localVault(opts: {
  root: string;
  app: string;
  port: number;
  onHandoff?: (user: string) => void;
}): LocalVault {
  const origins = [`http://${opts.app}.localhost:${opts.port}`, `http://localhost:${opts.port}`];
  const file = localVaultFile(opts.root);
  return {
    async handle(req, res, url) {
      if (url.pathname !== LOCAL_UNLOCK_PATH) return false;
      const answered = await Effect.runPromise(
        Effect.result(
          answerLocalUnlock({
            file,
            app: opts.app,
            origins,
            method: req.method ?? 'GET',
            query: url.searchParams,
          }),
        ),
      );
      if (Result.isFailure(answered)) {
        refusalPage(res, opts.app, answered.failure);
        return true;
      }
      res.writeHead(302, {
        location: answered.success.location,
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      });
      res.end();
      opts.onHandoff?.(answered.success.user);
      return true;
    },
  };
}
