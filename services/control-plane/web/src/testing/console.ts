/**
 * The console under test as a person or an agent uses it: the whole app on
 * Effect UI's test host, at a URL (`Router.memory`), over the demo API in this
 * process. A test acts by role and accessible name, as an agent does.
 */
import { resolve } from 'node:path';
import type { ActivityGroup } from '@ericminassian/platform-core';
import { Duration, Effect, Layer, Option, Schedule } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';
import { Router } from 'effect/ui';
import { HtmlSubscription } from 'effect/ui/html';
import { HtmlLocator, HtmlPlay, TestFiles } from 'effect/ui/html/testing';
import { Locator, TestHost } from 'effect/ui/testing';
import { DEFAULT_PREFS, type Prefs } from '#domain/prefs';
import { RetryAfter } from '../api/ConsoleClient.ts';
import { App } from '../App.ts';
import { CutOff, PutFile } from '../features/storage/uploads.ts';
import { AppRoute } from '../routes.ts';
import { endSession } from '../shell/session.ts';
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
/** The platform's back: reads that failed (`ConsoleOptions.failing`) answer from here on. */
export const stopFailing = (): void => {
  failing = undefined;
};

/** The one request that fails, though the platform is well: the `nth` from here on that `of` matches. */
let failingOnce: { readonly of: RegExp; readonly nth: number } | undefined;
export const failOnce = (of: RegExp, nth = 1): void => {
  failingOnce = { of, nth };
};
const failsOnce = (asked: string): boolean => {
  if (failingOnce?.of.test(asked) !== true) return false;
  const { of, nth } = failingOnce;
  failingOnce = nth === 1 ? undefined : { of, nth: nth - 1 };
  return nth === 1;
};

/** Reads whose path and query this matches answer once they're let through: a page before it has them. */
let holding: { readonly of: RegExp; readonly until: Promise<void> } | undefined;
let letGo: () => void = () => {};
/** From here on, reads that `of` matches get no answer until `answerHeld`. */
export const holdAnswers = (of: RegExp): void => {
  holding = { of, until: new Promise((done) => (letGo = done)) };
};
/** Answers what `holdAnswers` held, and every read from here on. */
export const answerHeld = (): void => {
  holding = undefined;
  letGo();
};

/** An answer the demo doesn't give (a preview whose destroy failed), made of the one it does. */
interface Amended {
  /** The reads it's for, by their path and query. */
  readonly of: RegExp;
  readonly as: (answer: unknown) => unknown;
}
let amended: Amended | undefined;

/** Where a page of changes stops, as the API says it: at a change made then. */
const cursorAt = (at: number) =>
  btoa(
    JSON.stringify({
      a: `${new Date(at).toISOString()}#${at.toString(36).padStart(9, '0')}${'0'.repeat(16)}`,
      d: null,
    }),
  );

/** An activity whose newest page has none of a kind of change, and more after it. */
export const emptyFirstPage = (group: ActivityGroup): Amended => ({
  of: new RegExp(`/activity\\?(?=.*group=${group})(?!.*cursor=)`),
  as: () => ({ events: [], cursor: cursorAt(Date.now()) }),
});

/** An app whose `stage` has nothing live: its first deployment is still going, or didn't make it. */
export const nothingLive = (stage: string): Amended => ({
  of: /\/v1\/apps\/[^/]+$/,
  as: (answer) => {
    const { stages, ...rest } = answer as { readonly stages: ReadonlyArray<{ readonly stage: string }> };
    return {
      ...rest,
      stages: stages.map((each) => (each.stage === stage ? { ...each, currentDeployment: undefined } : each)),
    };
  },
});

const amend = async (response: Response, { as }: Amended): Promise<Response> =>
  Response.json(as(await response.json()), { status: response.status });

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
      const fails = failing?.test(pathname + search) === true || failsOnce(pathname + search);
      // One that's held is made at once and only let through later: a step after `answerHeld` has it.
      const made = fails ? Promise.resolve(Response.json({}, { status: 500 })) : demo.demoFetch(request);
      const answer = holding?.of.test(pathname + search) === true ? holding.until.then(() => made) : made;
      const now =
        !fails && request.method === 'GET' && amended?.of.test(pathname + search) ? amended : undefined;
      return now === undefined ? answer : answer.then((response) => amend(response, now));
    }),
  ),
);

/**
 * How many of the next uploads hear nothing back: the connection drops, before or after the file `arrives`.
 */
let cutting = { times: 0, arrives: false };
export const cutOffUploads = (times: number, { arrives }: { readonly arrives: boolean }): void => {
  cutting = { times, arrives };
};

/** An upload's PUT, to the demo's bucket: the browser's own way to send one (XHR) isn't on this host. */
const DemoPut = Layer.succeed(PutFile, ({ url, headers, file, onSent }) =>
  Effect.suspend(() => {
    const { times, arrives } = cutting;
    const cut = times > 0;
    if (cut) cutting = { times: times - 1, arrives };
    if (cut && !arrives) return Effect.fail(new CutOff());
    return Effect.promise(() =>
      demo.demoFetch(new Request(new URL(url, ORIGIN), { method: 'PUT', headers, body: file })),
    ).pipe(
      Effect.flatMap((response) => (cut ? Effect.fail(new CutOff()) : Effect.succeed(response.status))),
      Effect.tap(() => Effect.sync(() => onSent(file.size))),
    );
  }),
);

/** The demo API in place of the platform's, and of its buckets; what fails is tried again at once. */
export const DemoLive = Layer.mergeAll(DemoHttp, DemoPut, Layer.succeed(RetryAfter, Duration.zero));

/**
 * What the entry provides at `url`: the Router, the HTTP client and what pages share, on the test
 * host. `TestFiles` stands in for the person's own files: `choose` picks some, `downloads` lists what
 * the console saved.
 */
export const consoleAt = (url: string) =>
  Layer.mergeAll(Router.memory({ routes: AppRoute, url }), DemoLive, TestFiles.layer).pipe(
    Layer.provideMerge(TestHost.layer()),
  );

export interface ConsoleOptions {
  /** The viewer's preferences, over the defaults. */
  readonly prefs?: Partial<Prefs> | undefined;
  /** Another demo member to be (`jo-marsh`, `sam-ferris`); the demo's admin when absent. */
  readonly as?: string | undefined;
  /** Reads that fail with a 500: those whose path and query this matches. */
  readonly failing?: RegExp | undefined;
  readonly amended?: Amended | undefined;
  /** Reads that wait for `answerHeld` from the start, as `holdAnswers` has them wait. */
  readonly held?: RegExp | undefined;
  /** The same tab again, as after a reload: the demo, and what this tab kept, are as they were left. */
  readonly again?: boolean | undefined;
}

/** The demo, and what this tab kept, as a test starts with them. */
export const startDemo = (options: ConsoleOptions): void => {
  if (options.again !== true) {
    resetDemo();
    endSession();
  }
  if (options.as !== undefined) signInAs(options.as);
  requested.length = 0;
  answerHeld();
  cutOffUploads(0, { arrives: false });
  if (options.held !== undefined) holdAnswers(options.held);
  failing = options.failing;
  failingOnce = undefined;
  amended = options.amended;
};

/**
 * Mounts the console as the entry does, with the viewer's preferences and no remembered pages, once
 * the demo is back at its start.
 */
export const mountConsole = (options: ConsoleOptions = {}) =>
  Effect.suspend(() => {
    startDemo(options);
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

/**
 * Waits for what goes on by itself, whatever the page does (an upload): `check` is made again until it
 * holds. How long that takes is the machine's own affair, so the limit is far past any.
 */
export const eventually = <A, E, R>(check: Effect.Effect<A, E, R>) =>
  // What a test expects fails it as a defect, which is retried here as well.
  Effect.sandbox(check).pipe(
    Effect.retry({ schedule: Schedule.spaced('10 millis'), times: 1_000 }),
    Effect.catch(Effect.failCause),
  );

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
