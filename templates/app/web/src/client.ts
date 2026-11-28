import { Layer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { AtomHttpApi } from 'effect/reactivity';
import { Api } from '../../src/api.ts';

// `fetch` looked up per call: the platform's analytics agent loads `async` and wraps it (to put
// calls in the page view's trace and session), maybe after the first request, and the client's
// default would keep the `fetch` it saw first.
const pageFetch = Layer.succeed(FetchHttpClient.Fetch)((input, init) => globalThis.fetch(input, init));

/**
 * The API client, generated from `src/api.ts`: paths, payloads, responses and
 * errors are checked against the server's definition. `query` and `mutation`
 * give atoms for `@effect/atom-react`. Requests carry the platform's session
 * cookie (same origin).
 */
// AtomHttpApi's method types carry a conditional that resolves to `never`, which this rule misreads.
// @effect-diagnostics-next-line leakingRequirements:off
export class ApiClient extends AtomHttpApi.Service<ApiClient>()('template-app/web/ApiClient', {
  api: Api,
  httpClient: FetchHttpClient.layer.pipe(Layer.provide(pageFetch)),
  baseUrl: window.location.origin,
}) {}
