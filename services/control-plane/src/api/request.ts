/** What the routes outside `PlatformApi` (sign-in, the access gate) read of a request. */
import { Effect } from 'effect';
import { HttpServerRequest } from 'effect/http';

/** The query parameter `name` (the first, if repeated). */
export const queryParam = (name: string) =>
  Effect.map(HttpServerRequest.ParsedSearchParams, (params) => {
    const value = params[name];
    return Array.isArray(value) ? value[0] : value;
  });
