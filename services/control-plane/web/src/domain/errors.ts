/**
 * How a read or a write of the platform's API failed, as data: queries and
 * Commands carry it in their typed error (it's a Schema, so the message log
 * and history can hold it), and the console says what happened from it.
 */
import { Cause, Option, Schema, SchemaIssue } from 'effect';
import { HttpClient, HttpClientError } from 'effect/http';
import { AsyncResult } from 'effect/reactivity';

export const ApiFailureKind = Schema.Literals([
  /** Nothing answered: offline, DNS, the server down. */
  'unreachable',
  /** The API answered with a 5xx. */
  'server',
  /** The API answered that the thing asked for doesn't exist. */
  'not_found',
  /** The session is gone; the client is already on its way to sign-in. */
  'unauthenticated',
  /** The API refused the request (a 4xx other than those above). */
  'refused',
  /** The request or the answer didn't fit the contract. */
  'invalid',
]);
export type ApiFailureKind = typeof ApiFailureKind.Type;

export class ApiFailure extends Schema.TaggedError<ApiFailure, { readonly brand: unique symbol }>()(
  'ApiFailure',
  {
    kind: ApiFailureKind,
    /** The API's own code (`conflict`, `exists`, `limit`…), when it sent one. */
    code: Schema.optional(Schema.String),
    status: Schema.optional(Schema.Finite),
    message: Schema.String,
  },
) {}

const issues = SchemaIssue.makeFormatterStandardSchemaV1();

interface Coded {
  readonly code: string;
  readonly message: string;
}

const isCoded = (u: unknown): u is Coded & { readonly _tag: string } =>
  typeof u === 'object' &&
  u !== null &&
  typeof (u as { _tag?: unknown })._tag === 'string' &&
  typeof (u as { code?: unknown }).code === 'string' &&
  typeof (u as { message?: unknown }).message === 'string';

const statusOf: Record<string, number> = {
  BadRequest: 400,
  Unauthenticated: 401,
  Forbidden: 403,
  NotFound: 404,
  Conflict: 409,
  InvalidManifest: 422,
  LimitReached: 429,
};

/** What any failure of a call to the API means for the console. */
export function toApiFailure(error: unknown): ApiFailure {
  if (error instanceof ApiFailure) return error;
  if (Cause.isCause(error)) return toApiFailure(Cause.squash(error));
  // The contract's own errors: the server's code and message, as it sent them.
  if (isCoded(error)) {
    const status = statusOf[error._tag];
    return new ApiFailure({
      kind:
        error._tag === 'NotFound'
          ? 'not_found'
          : error._tag === 'Unauthenticated'
            ? 'unauthenticated'
            : 'refused',
      code: error.code,
      ...(status === undefined ? {} : { status }),
      message: error.message,
    });
  }
  // A payload the client refuses to send reads like the server's 400 for it, without the schema path.
  if (Schema.isSchemaError(error)) {
    return new ApiFailure({
      kind: 'invalid',
      message: issues(error.issue)
        .issues.map((issue) => issue.message)
        .join('; '),
    });
  }
  if (HttpClientError.isHttpClientError(error)) {
    const { reason } = error;
    if (reason._tag === 'StatusCodeError') {
      const status = reason.response.status;
      const kind =
        status >= 500
          ? 'server'
          : status === 404
            ? 'not_found'
            : status === 401
              ? 'unauthenticated'
              : 'refused';
      return new ApiFailure({
        kind,
        status,
        // Plain words for a person; the status stays in `status`, for a tooltip.
        message:
          reason.description ??
          (status >= 500
            ? 'The platform ran into a problem. Try again in a moment.'
            : 'The platform refused the request.'),
      });
    }
    // The browser says only "Failed to fetch" (or its own wording) when nothing answered.
    if (reason._tag === 'TransportError') {
      return new ApiFailure({
        kind: 'unreachable',
        message: "Couldn't reach the platform. Check your connection.",
      });
    }
    return new ApiFailure({ kind: 'invalid', message: error.message });
  }
  return new ApiFailure({ kind: 'invalid', message: error instanceof Error ? error.message : String(error) });
}

/** Whether a failure is worth reading again: nothing answered, or the API failed. */
export const isTransient = (error: unknown): boolean => HttpClient.isTransientError(error);

/** The text the console shows for a failure. */
export const failureMessage = (failure: ApiFailure): string =>
  failure.kind === 'unreachable' ? 'Check your connection, then retry.' : failure.message;

/** A read's typed failure, when it failed with one. */
export const failureOf = (result: AsyncResult.AsyncResult<unknown, ApiFailure>): ApiFailure | undefined =>
  Option.getOrUndefined(AsyncResult.error(result));
