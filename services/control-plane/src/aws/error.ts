/**
 * What a rejected AWS SDK call becomes, and the one retry every call gets.
 *
 * The SDK's clients are built with `maxAttempts: 1` (clients.ts): retries
 * happen here, once, on the Effect clock, so an interrupted request stops
 * retrying with it and a caller's own retry can't multiply the SDK's.
 */
import { isServerError, isThrottlingError, isTransientError } from '@smithy/core/retry';
import { Effect, Predicate, Schedule, Schema } from 'effect';

/** A rejected AWS SDK call. `code` is the service's error name, e.g. `ParameterNotFound`. */
export class AwsError extends Schema.TaggedError<AwsError, { readonly brand: unique symbol }>()('AwsError', {
  code: Schema.String,
  message: Schema.String,
  /** Throttling, a 5xx or a transient network failure: the same call may succeed later. */
  retryable: Schema.Boolean,
  cause: Schema.Defect(),
}) {
  /** Matches errors with one of `codes`, for `Effect.catchIf`. */
  static readonly is =
    (...codes: ReadonlyArray<string>) =>
    (error: AwsError): boolean =>
      codes.includes(error.code);
}

type Classified = Parameters<typeof isTransientError>[0];

/** The `AwsError` for what an AWS SDK call threw or rejected with, classified as the SDK would. */
export const toAwsError = (cause: unknown): AwsError => {
  const named = Predicate.isObject(cause) ? (cause as unknown as Classified) : undefined;
  return new AwsError({
    code: Predicate.hasProperty(cause, 'name') ? String(cause.name) : 'Error',
    message: Predicate.hasProperty(cause, 'message') ? String(cause.message) : String(cause),
    retryable:
      named !== undefined && (isThrottlingError(named) || isTransientError(named) || isServerError(named)),
    cause,
  });
};

/**
 * SDK work that isn't a client's `send` (presigning, reading a response
 * body), with the fiber's abort signal and its rejection as an `AwsError`.
 */
export const tryAws = <A>(run: (signal: AbortSignal) => Promise<A>): Effect.Effect<A, AwsError> =>
  Effect.tryPromise({ try: run, catch: toAwsError });

/**
 * A DynamoDB write's `ConditionExpression` didn't hold. Only a put, update or
 * delete that has one can fail with it.
 */
export class ConditionFailed extends Schema.TaggedError<ConditionFailed, { readonly brand: unique symbol }>()(
  'ConditionFailed',
  {},
) {}

/**
 * A DynamoDB transaction was cancelled. `reasons` holds each item's
 * cancellation code, in the transaction's order (`None` for items that were
 * fine, `ConditionalCheckFailed` for a condition that didn't hold).
 */
export class TransactionCancelled extends Schema.TaggedError<
  TransactionCancelled,
  { readonly brand: unique symbol }
>()('TransactionCancelled', { reasons: Schema.Array(Schema.String) }) {
  /** Whether a condition (or the condition of the item at `index`) cancelled it. */
  byCondition(index?: number): boolean {
    return index === undefined
      ? this.reasons.includes('ConditionalCheckFailed')
      : this.reasons[index] === 'ConditionalCheckFailed';
  }
}

/**
 * The retry every AWS call gets: exponential from 100 ms with jitter, each
 * wait at most 5 s, up to `times` retries, and only while the failure is
 * `retryable`. DynamoDB gets 7 (the telemetry table is provisioned: a burst
 * past its units is throttled, and waiting it out beats failing a telemetry
 * batch whose retry comes a minute later); other services 2, the SDK's own
 * default of 3 attempts.
 */
export const retryAws = (times: number) =>
  Schedule.min([Schedule.exponential('100 millis'), Schedule.spaced('5 seconds')]).pipe(
    Schedule.jittered,
    Schedule.upTo({ times }),
    Schedule.setInputType<AwsError>(),
    Schedule.while(({ input }) => input.retryable),
  );
