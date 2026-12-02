/**
 * Payloads on the wire: a queue's body, an event's detail and a channel's
 * events are JSON of what their declared schema encodes to
 * (`Schema.toCodecJson`). For a schema of plain JSON values that is the value
 * itself, so senders and receivers on older SDKs read each other's messages.
 * Browser-safe: the realtime client decodes with it too.
 */
import type { PayloadSchema } from '@ericminassian/platform-core';
import { Effect, Schema } from 'effect';

const codecs = new WeakMap<PayloadSchema, Schema.Codec<unknown, unknown>>();

/** The JSON codec of a payload schema, derived once. */
export function payloadCodec(schema: PayloadSchema): Schema.Codec<unknown, unknown> {
  let codec = codecs.get(schema);
  if (!codec) {
    codec = Schema.toCodecJson(schema) as Schema.Codec<unknown, unknown>;
    codecs.set(schema, codec);
  }
  return codec;
}

/**
 * `value` as the JSON its schema encodes it to; without a schema, as it is.
 * A value its own schema rejects is a defect naming `what`.
 */
export const encodePayload = (
  schema: PayloadSchema | undefined,
  value: unknown,
  what: string,
): Effect.Effect<unknown> =>
  schema === undefined
    ? Effect.succeed(value)
    : Schema.encodeUnknownEffect(payloadCodec(schema))(value).pipe(
        Effect.catch((error) => Effect.die(new Error(`${what} doesn't match its schema: ${error.message}`))),
      );

/** The JSON a sender wrote, decoded with its schema; without a schema, as it is. */
export const decodePayload = (
  schema: PayloadSchema | undefined,
  json: unknown,
): Effect.Effect<unknown, Schema.SchemaError> =>
  schema === undefined ? Effect.succeed(json) : Schema.decodeUnknownEffect(payloadCodec(schema))(json);
