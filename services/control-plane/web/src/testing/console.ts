/**
 * The console under test as a person or an agent uses it: the whole app on
 * Effect UI's test host, at a URL (`Router.memory`), over the demo API in this
 * process. A test acts by role and accessible name, as an agent does.
 */
import { resolve } from 'node:path';
import { Effect, Layer, Option } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';
import { Router } from 'effect/ui';
import { HtmlSubscription } from 'effect/ui/html';
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import { DEFAULT_PREFS, type Prefs } from '#domain/prefs';
import { App } from '../App.ts';
import { AppRoute } from '../routes.ts';
import { viewportFrom } from '../shell/viewport.ts';

// Server code, type-checked with the server's settings: a computed path, so this project doesn't follow it.
const demoModule = resolve(import.meta.dirname, '../../../src/demo/fetch.ts');
const demo = (await import(/* @vite-ignore */ demoModule)) as {
  readonly demoFetch: (request: Request) => Promise<Response>;
  readonly resetDemo: () => void;
  readonly signInAs: (github: string) => void;
};

/** The demo as it starts: what earlier tests' writes changed put back, signed in as its admin. */
export const resetDemo = demo.resetDemo;

/** Signs the demo in as another of its members (it starts as `demo`, an admin), until `resetDemo`. */
export const signInAs = demo.signInAs;

const ORIGIN = 'http://console.test';

/** Every URL the console asked the API for since it mounted, in order: what a page reads, and what it doesn't. */
export const requested: Array<string> = [];

/** Reads whose path and query this matches answer 500, as a platform that ran into a problem does. */
let failing: RegExp | undefined;

/**
 * The entry's HTTP client, answered by the demo API. The console asks for same-origin paths, which
 * resolve against the page's location in a browser; here they get the demo's origin.
 */
const DemoHttp = Layer.effect(
  HttpClient.HttpClient,
  Effect.map(HttpClient.HttpClient, HttpClient.mapRequest(HttpClientRequest.prependUrl(ORIGIN))),
).pipe(
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(
    Layer.succeed(FetchHttpClient.Fetch, (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      requested.push(request.url);
      const { pathname, search } = new URL(request.url);
      return failing?.test(pathname + search) === true
        ? Promise.resolve(Response.json({}, { status: 500 }))
        : demo.demoFetch(request);
    }),
  ),
);

/** What the entry provides at `url`: the Router and the HTTP client, on the test host. */
export const consoleAt = (url: string) =>
  Layer.mergeAll(Router.memory({ routes: AppRoute, url }), DemoHttp).pipe(
    Layer.provideMerge(TestHost.layer()),
  );

export interface ConsoleOptions {
  /** The viewer's preferences, over the defaults. */
  readonly prefs?: Partial<Prefs> | undefined;
  /** Another demo member to be (`jo-marsh`, `sam-ferris`); the demo's admin when absent. */
  readonly as?: string | undefined;
  /** Reads that fail with a 500: those whose path and query this matches. */
  readonly failing?: RegExp | undefined;
}

/**
 * Mounts the console as the entry does, with the viewer's preferences and no remembered pages, once
 * the demo is back at its start.
 */
export const mountConsole = (options: ConsoleOptions = {}) =>
  Effect.suspend(() => {
    resetDemo();
    if (options.as !== undefined) signInAs(options.as);
    requested.length = 0;
    failing = options.failing;
    const prefs = options.prefs ?? {};
    return HtmlPlay.make(
      App,
      Effect.gen(function* () {
        const { route } = yield* Router.props(AppRoute);
        // As the entry reads the window: here `TestMediaQueries` answers, as a test set it before mounting.
        const media = yield* HtmlSubscription.MediaQueries;
        return {
          route,
          prefs: { ...DEFAULT_PREFS, ...prefs },
          pages: {},
          viewport: viewportFrom((query) => media.matches(query)),
        };
      }),
    );
  });

/** The console at `url`, for the test's steps. */
export const withConsole = <A, E, R>(
  url: string,
  steps: (play: Effect.Success<ReturnType<typeof mountConsole>>) => Effect.Effect<A, E, R>,
  options: ConsoleOptions = {},
) => Effect.flatMap(mountConsole(options), steps).pipe(Effect.scoped, Effect.provide(consoleAt(url)));

/** The route the console shows now, read back from its URL as a reload would. */
export const currentRoute = Effect.map(Router.Router, (router) =>
  Option.getOrThrow(AppRoute.parse(router.location().url)),
);

/** Roles a person acts on: each must have an accessible name an agent can find it by. */
const CONTROLS = [
  'button',
  'link',
  'textbox',
  'searchbox',
  'checkbox',
  'radio',
  'combobox',
  'listbox',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'switch',
  'tab',
  'slider',
  'spinbutton',
] as const;

/**
 * The controls on screen without an accessible name, each as its role and tag; none is the goal.
 * A separator counts when it can take focus (a resize handle).
 */
export const unnamedControls = (root: Locator.Node): ReadonlyArray<string> => {
  const unnamed = (role: string, nodes: ReadonlyArray<Locator.Node>) =>
    nodes
      .filter((node) => HtmlLocator.nameOf(root, node).trim() === '')
      .map((node) => `${role} <${node.tag}>`);
  return [
    ...CONTROLS.flatMap((role) => unnamed(role, Locator.all(root, HtmlLocator.role(role)))),
    ...unnamed(
      'separator',
      Locator.all(root, HtmlLocator.role('separator')).filter(
        (node) => node.attrs?.['tabindex'] !== undefined,
      ),
    ),
  ];
};

/**
 * The links on screen the console would follow in the page to Not found, by href: a mistyped page,
 * or a path the server answers without `rel="external"` (`Link`'s `server`), which the router keeps
 * from ever reaching the server. One that opens elsewhere (`target`) the browser loads. None is the goal.
 */
export const linksToNowhere = (root: Locator.Node): ReadonlyArray<string> =>
  Locator.all(root, HtmlLocator.role('link')).flatMap((node) => {
    const { href, rel = '', target = '' } = node.attrs ?? {};
    if (href === undefined || !href.startsWith('/') || href.startsWith('//')) return [];
    if (/(^|\s)external(\s|$)/i.test(rel) || (target !== '' && target.toLowerCase() !== '_self')) return [];
    const route = AppRoute.parse(href);
    return Option.isSome(route) && route.value._tag !== 'NotFound' && route.value._tag !== 'AppNotFound'
      ? []
      : [href];
  });

/**
 * A confirmation's button, as an agent finds it: it carries `data-agent-confirm`, so an agent
 * acting for a person stops there and asks.
 */
export const confirmButton = (name: string | RegExp) =>
  HtmlLocator.role('button', { name }).pipe(Locator.and(Locator.attr('data-agent-confirm')));
