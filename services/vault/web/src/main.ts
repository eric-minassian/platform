/**
 * The browser entry: mounts the vault with what only a browser has, the
 * Router over its history and `fetch`. Domain Layers are the root's (`App.ts`).
 */
import './index.css';
import { Effect, Layer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { Router } from 'effect/ui';
import { BrowserHost, BrowserRouter } from 'effect/ui/html';
import { App } from './App.ts';
import { VaultRoute } from './routes.ts';

const Main = Layer.suspend(() =>
  BrowserHost.mount(App, Router.props(VaultRoute), document.getElementById('app')!),
).pipe(
  Layer.provide([
    // The Router's route announcements are a live region with a `style` attribute, which the
    // vault's CSP (`style-src 'self'`) refuses. Its pages are reached by full loads, not in-page
    // navigation, and each names itself in the document title.
    BrowserRouter.layer({ routes: VaultRoute, announce: false }),
    FetchHttpClient.layer,
  ]),
);

Layer.launch(Main).pipe(Effect.runFork);
