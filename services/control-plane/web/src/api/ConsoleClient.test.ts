import { describe, expect, it } from '@effect/vitest';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Console, Deferred, Effect, Fiber, Layer } from 'effect';
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';
import type { ApiFailure } from '#domain/errors';
import { consoleAt, resetDemo } from '../testing/console.ts';
import { ApiActivity } from './ApiActivity.ts';
import { ConsoleClient, isUnreadable } from './ConsoleClient.ts';

const client = ConsoleClient.layer.pipe(Layer.provide(ApiActivity.layer), Layer.provide(consoleAt('/apps')));

/** How a call to the demo API failed, as the console has it. */
const failure = <A, E>(call: (client: ConsoleClient['Service']) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    resetDemo();
    const console = yield* ConsoleClient;
    return yield* Effect.flip(console.call(call(console)));
  }).pipe(Effect.provide(client)) as Effect.Effect<ApiFailure>;

describe('console API client', () => {
  it.live("a declared error decodes with its code and the server's words", () =>
    Effect.gen(function* () {
      const refused = yield* failure(({ api }) =>
        api.stages.rollback({
          params: { app: AppName.make('atlas'), stage: StageName.make('pr-41') },
          payload: { deploymentId: 'd01m7ras0r0wrn4mh56zspn24ag' },
        }),
      );
      expect(refused).toMatchObject({
        kind: 'refused',
        code: 'rollback_failed',
        status: 409,
        message: 'deployment d01m7ras0r0wrn4mh56zspn24ag has no recorded route (it never went live)',
      });
      const missing = yield* failure(({ api }) => api.apps.get({ params: { app: AppName.make('nope') } }));
      expect(missing).toMatchObject({ kind: 'not_found', code: 'not_found', status: 404 });
    }),
  );

  it.live(
    "a status the endpoint doesn't declare reads as the server explained it, never a decoder's words",
    () =>
      Effect.gen(function* () {
        // Signing the CLI in declares no 409; the demo answers one.
        const refused = yield* failure(({ api }) =>
          api.session.cliLogin({ payload: { githubToken: 'gho_x' } }),
        );
        expect(refused).toMatchObject({
          kind: 'refused',
          status: 409,
          message: "The demo API doesn't sign in the CLI.",
        });
        expect(refused.message).not.toMatch(/undeclared|Decode/);
      }),
  );
  it.live(
    "an answer that doesn't fit the contract reads as one plain sentence; the decoder's words go to the browser's console",
    () =>
      Effect.gen(function* () {
        const logged: Array<ReadonlyArray<unknown>> = [];
        // A server out of step with this console: a 200 in a shape the contract doesn't have.
        const outOfStep = HttpClient.make((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ apps: 'none' }))),
        ).pipe(HttpClient.mapRequest(HttpClientRequest.prependUrl('http://console.test')));
        const failed = yield* Effect.gen(function* () {
          const { api, call } = yield* ConsoleClient;
          return yield* Effect.flip(call(api.apps.get({ params: { app: AppName.make('atlas') } })));
        }).pipe(
          Effect.provide(
            ConsoleClient.layer.pipe(
              Layer.provide(ApiActivity.layer),
              Layer.provide(Layer.succeed(HttpClient.HttpClient, outOfStep)),
              Layer.provide(consoleAt('/apps')),
            ),
          ),
          Effect.provideService(
            Console.Console,
            Object.assign(Object.create(console), {
              error: (...args: ReadonlyArray<unknown>) => logged.push(args),
            }),
          ),
        );
        expect(failed).toMatchObject({
          kind: 'invalid',
          code: 'unreadable',
          message: 'Unexpected response from the platform. Reload the console.',
        });
        expect(isUnreadable(failed)).toBe(true);
        expect(logged).toHaveLength(1);
        expect(String(logged[0]![1])).toMatch(/Missing key/);
      }),
  );

  it.live("an app's other reads stop once its lookup answers 404, and go out again once it answers", () =>
    Effect.gen(function* () {
      const sent: Array<string> = [];
      const aborted: Array<string> = [];
      const answer = yield* Deferred.make<void>();
      let exists = false;
      // Holds the app's lookup until told to answer; leaves a missing app's reads unanswered.
      const platform = HttpClient.make((request, url, signal) => {
        sent.push(url.pathname);
        signal.addEventListener('abort', () => aborted.push(url.pathname));
        const answered = (status: number) =>
          HttpClientResponse.fromWeb(request, new Response('{}', { status }));
        if (url.pathname === '/v1/apps/nope')
          return Deferred.await(answer).pipe(Effect.map(() => answered(exists ? 200 : 404)));
        return exists ? Effect.succeed(answered(200)) : Effect.never;
      }).pipe(HttpClient.mapRequest(HttpClientRequest.prependUrl('http://console.test')));
      yield* Effect.gen(function* () {
        const { http } = yield* ConsoleClient;
        const statusOf = (path: string) =>
          http.get(path).pipe(
            Effect.map((response) => response.status),
            Effect.catch((error) =>
              Effect.succeed(
                error.reason._tag === 'StatusCodeError' ? error.reason.response.status : error.reason._tag,
              ),
            ),
          );
        // A page's read starts alongside the lookup.
        const read = yield* Effect.forkChild(statusOf('/v1/apps/nope/alerts'));
        const lookup = yield* Effect.forkChild(statusOf('/v1/apps/nope'));
        while (sent.length < 2) yield* Effect.yieldNow;
        yield* Deferred.succeed(answer, undefined);
        expect(yield* Fiber.join(lookup)).toBe(404);
        // The one in flight ends with the lookup, its fetch aborted.
        expect(yield* Fiber.join(read)).toBe(404);
        expect(aborted).toEqual(['/v1/apps/nope/alerts']);
        // One asked for after fails without a request.
        expect(yield* statusOf('/v1/apps/nope/routes')).toBe(404);
        expect(sent).toHaveLength(2);
        // Once the app is there, its lookup asked again lets its reads through.
        exists = true;
        expect(yield* statusOf('/v1/apps/nope')).toBe(200);
        expect(yield* statusOf('/v1/apps/nope/routes')).toBe(200);
        expect(sent).toEqual([
          '/v1/apps/nope/alerts',
          '/v1/apps/nope',
          '/v1/apps/nope',
          '/v1/apps/nope/routes',
        ]);
      }).pipe(
        Effect.provide(
          ConsoleClient.layer.pipe(
            Layer.provide(ApiActivity.layer),
            Layer.provide(Layer.succeed(HttpClient.HttpClient, platform)),
            Layer.provide(consoleAt('/apps/nope')),
          ),
        ),
      );
    }),
  );
});
