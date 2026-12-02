/**
 * How the engine fails. An AWS call that fails is an `AwsError`, classified
 * once at the `send` boundary (aws.ts) so drivers match on a reason instead
 * of on name strings; input the engine refuses before changing anything is
 * `DeployRejected`; a resource that ends up failed, or never settles, is
 * `ResourceFailed`. Anything else is a bug, and stays a defect.
 */
import { isThrottlingError } from '@smithy/core/retry';
import { Effect, Predicate, Schema } from 'effect';

/** The resource (or its parent) doesn't exist. */
export class NotFound extends Schema.TaggedError<NotFound, { readonly brand: unique symbol }>()(
  'NotFound',
  {},
) {}
/** A create found it already there. */
export class AlreadyExists extends Schema.TaggedError<AlreadyExists, { readonly brand: unique symbol }>()(
  'AlreadyExists',
  {},
) {}
/**
 * The request conflicts with the resource as it is now: another update in
 * progress (Lambda's `ResourceConflictException`), a stale ETag, a statement
 * already present.
 */
export class Conflict extends Schema.TaggedError<Conflict, { readonly brand: unique symbol }>()(
  'Conflict',
  {},
) {}
/** A role created moments ago isn't assumable yet: IAM is eventually consistent. */
export class RolePropagation extends Schema.TaggedError<RolePropagation, { readonly brand: unique symbol }>()(
  'RolePropagation',
  {},
) {}
/** The operation isn't served (the AWS Emulator lacks some). */
export class NotImplemented extends Schema.TaggedError<NotImplemented, { readonly brand: unique symbol }>()(
  'NotImplemented',
  {},
) {}
/** Throttled past the SDK's own retries (`maxAttempts`). */
export class Throttled extends Schema.TaggedError<Throttled, { readonly brand: unique symbol }>()(
  'Throttled',
  {},
) {}
export class Other extends Schema.TaggedError<Other, { readonly brand: unique symbol }>()('Other', {}) {}

export const AwsErrorReason = Schema.Union([
  NotFound,
  AlreadyExists,
  Conflict,
  RolePropagation,
  NotImplemented,
  Throttled,
  Other,
]);
export type AwsErrorReason = typeof AwsErrorReason.Type;

/** A failed AWS SDK call. `message` is the service's own, which deploy logs and records show. */
export class AwsError extends Schema.TaggedError<AwsError, { readonly brand: unique symbol }>()('AwsError', {
  /** The SDK command, without `Command`: `GetFunctionConfiguration`. */
  operation: Schema.String,
  /** The service's error name (`ResourceNotFoundException`), or the client's (`TimeoutError`). */
  code: Schema.String,
  message: Schema.String,
  status: Schema.optional(Schema.Int),
  reason: AwsErrorReason,
  cause: Schema.optional(Schema.Defect()),
}) {
  /** The error `command` failed with, classified. */
  static classify(command: object, cause: unknown): AwsError {
    const code = errorCode(cause);
    const message = Predicate.isError(cause) ? cause.message : String(cause);
    const status = httpStatus(cause);
    return new AwsError({
      operation: command.constructor.name.replace(/Command$/, ''),
      code,
      message,
      ...(status !== undefined ? { status } : {}),
      reason: classify(code, message, status, cause),
      cause,
    });
  }
}

/** Input the engine refuses before it changes anything; `message` says what to change. */
export class DeployRejected extends Schema.TaggedError<DeployRejected, { readonly brand: unique symbol }>()(
  'DeployRejected',
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/** A resource the engine drives failed, or didn't settle in time. */
export class ResourceFailed extends Schema.TaggedError<ResourceFailed, { readonly brand: unique symbol }>()(
  'ResourceFailed',
  {
    message: Schema.String,
  },
) {}

export type EngineError = AwsError | DeployRejected | ResourceFailed;

/** Not-found errors become `undefined` (for deletes and probes). */
export const ignoreNotFound = <A, E, R>(
  self: Effect.Effect<A, E | AwsError, R>,
): Effect.Effect<A | undefined, E | AwsError, R> =>
  Effect.catchReason(self, 'AwsError', 'NotFound', () => Effect.undefined);

/** Whether `e` failed for `reason`. */
export const isReason =
  (...reasons: ReadonlyArray<AwsErrorReason['_tag']>) =>
  (e: AwsError): boolean =>
    reasons.includes(e.reason._tag);

// ------------------------------------------------------------------ the tables

function errorCode(e: unknown): string {
  const err = e as { name?: string; Code?: string; code?: string; __type?: string } | undefined;
  return err?.name ?? err?.Code ?? err?.code ?? err?.__type ?? '';
}

function httpStatus(e: unknown): number | undefined {
  return (e as { $metadata?: { httpStatusCode?: number } } | undefined)?.$metadata?.httpStatusCode;
}

const NOT_FOUND = new Set([
  'ResourceNotFoundException',
  'ResourceNotFound',
  'NoSuchEntity',
  'NoSuchEntityException',
  'NotFoundException',
  'NotFound',
  'NoSuchBucket',
  'NoSuchKey',
  'ParameterNotFound',
  'QueueDoesNotExist',
  'AWS.SimpleQueueService.NonExistentQueue',
  'NoSuchHostedZone',
  'NoSuchFunctionExists',
  'NoSuchOriginAccessControl',
  'NoSuchCachePolicy',
  'NoSuchDistribution',
  'EntityNotFound',
]);

function classify(code: string, message: string, status: number | undefined, cause: unknown): AwsErrorReason {
  if (NOT_FOUND.has(code) || (status === 404 && !code.includes('Conflict'))) return new NotFound();
  // The emulator answers `NotImplemented`, or a message saying so; the tagging API may not be
  // served at all there.
  if (code === 'NotImplemented' || code === 'UnknownOperationException' || /not implemented/i.test(message))
    return new NotImplemented();
  if (
    // Lambda: "The role defined for the function cannot be assumed by Lambda."
    (code === 'InvalidParameterValueException' && /role|assume/i.test(message)) ||
    // Lambda Web Functions answer a role they can't assume yet with a validation error.
    (code.includes('Validation') && /role|assume/i.test(message)) ||
    // EventBridge Scheduler: "… is not authorized to assume the role" / "… execution role …".
    /assume the role|execution role/i.test(message)
  )
    return new RolePropagation();
  if (code.includes('AlreadyExists')) return new AlreadyExists();
  if (/Conflict|PreconditionFailed/.test(code)) return new Conflict();
  // The SDK's own classification, which its retries (`maxAttempts`) already used up.
  if (Predicate.isError(cause) && isThrottlingError(cause as Parameters<typeof isThrottlingError>[0]))
    return new Throttled();
  return new Other();
}
