/**
 * The browser entry: mounts the console with what only a browser has, the
 * Router over its history and `fetch`, and the viewer's saved preferences.
 * Domain Layers are the components' own (`App.ts`).
 */
import './index.css';
import { Effect, Layer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { Router } from 'effect/ui';
import { BrowserHost, BrowserRouter } from 'effect/ui/html';
import { COLOR_SCHEME_KEY, PREFS_KEY, prefsFrom } from '#domain/prefs';
import { App } from './App.ts';
import { AppRoute } from './routes.ts';
import { readRememberedPages } from './shell/stagePages.ts';
import { viewportFrom } from './shell/viewport.ts';

const saved = (key: string): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};

const parsed = (text: string | null): unknown => {
  try {
    return text === null ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
};

// A chunk the browser failed to fetch stays failed in its module map: a reload recovers.
window.addEventListener('vite:preloadError', () => location.reload());

const Main = Layer.suspend(() =>
  BrowserHost.mount(
    App,
    Effect.map(Router.props(AppRoute), ({ route }) => ({
      route,
      prefs: prefsFrom(saved(COLOR_SCHEME_KEY), parsed(saved(PREFS_KEY))),
      pages: readRememberedPages(),
      viewport: viewportFrom((query) => window.matchMedia(query).matches),
    })),
    document.getElementById('app')!,
  ),
).pipe(Layer.provide([BrowserRouter.layer({ routes: AppRoute }), FetchHttpClient.layer]));

Layer.launch(Main).pipe(Effect.runFork);
