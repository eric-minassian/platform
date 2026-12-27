/**
 * The console in a DOM (jsdom), over the demo API: for what the test host has none of, where focus goes
 * and what a page's own listeners do. A test file asks for it with `// @vitest-environment jsdom`.
 * Nothing is laid out there: every element is 0 by 0.
 */
import { Effect, Layer } from 'effect';
import { Router } from 'effect/ui';
import { BrowserHost, BrowserRouter } from 'effect/ui/html';
import { DEFAULT_PREFS } from '#domain/prefs';
import { App } from '../App.ts';
import { AppRoute } from '../routes.ts';
import { viewportFrom } from '../shell/viewport.ts';
import { type ConsoleOptions, DemoLive, startDemo } from './console.ts';

/** What a browser has and jsdom doesn't. A desktop's window, with motion off, so nothing waits for it. */
const stubs = () => {
  class Observes {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  }
  Object.assign(window, {
    matchMedia: (query: string) => ({
      matches: /reduced-motion: reduce/.test(query),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    ResizeObserver: Observes,
    IntersectionObserver: Observes,
  });
  Object.assign(Element.prototype, { scrollIntoView: () => {}, scrollTo: () => {} });
};

/** Waits for `check` to stop throwing: what's on screen comes with the demo's answers. */
export const until = <A>(check: () => A) =>
  Effect.gen(function* () {
    for (let tries = 0; ; tries++) {
      try {
        return check();
      } catch (error) {
        if (tries === 200) throw error;
        yield* Effect.sleep('20 millis');
      }
    }
  });

/** The console at `url`, for `steps` to act on through `document`. */
export const withDom = <A, E, R>(url: string, steps: Effect.Effect<A, E, R>, options: ConsoleOptions = {}) =>
  Effect.gen(function* () {
    stubs();
    startDemo(options);
    window.history.replaceState(null, '', url);
    const root = document.createElement('div');
    document.body.replaceChildren(root);
    yield* Layer.launch(
      BrowserHost.mount(
        App,
        Effect.map(Router.props(AppRoute), ({ route }) => ({
          route,
          prefs: { ...DEFAULT_PREFS, ...options.prefs },
          pages: {},
          viewport: viewportFrom((query) => window.matchMedia(query).matches),
        })),
        root,
      ).pipe(Layer.provide([BrowserRouter.layer({ routes: AppRoute }), DemoLive])),
    ).pipe(Effect.forkScoped);
    return yield* steps;
  }).pipe(Effect.scoped);
