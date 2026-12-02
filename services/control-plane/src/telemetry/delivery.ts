/**
 * What the log subscriptions deliver (pure): CloudWatch Logs subscription payloads, one straight
 * from a Lambda delivery or many in a buffer Firehose wrote to the telemetry bucket.
 */
import { gunzipSync } from 'node:zlib';
import { Option, Predicate, Schema } from 'effect';

/** A subscription payload's data (`DATA_MESSAGE`): one log stream's events. */
export interface LogsPayload {
  readonly logGroup: string;
  readonly logStream: string;
  readonly logEvents: ReadonlyArray<LogsPayloadEvent>;
}

export interface LogsPayloadEvent {
  readonly id: string;
  readonly timestamp: number;
  readonly message: string;
}

const OPEN = 0x7b;
const CLOSE = 0x7d;
const QUOTE = 0x22;
const BACKSLASH = 0x5c;

/**
 * The byte ranges of the JSON objects laid end to end in `bytes`, with or without whitespace
 * between them. JSON's structural characters are ASCII, and no byte of a multi-byte UTF-8
 * character is, so braces and quotes can be read off the bytes.
 */
export function* jsonObjects(bytes: Uint8Array): Generator<readonly [start: number, end: number]> {
  let depth = 0;
  let start = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === BACKSLASH) escaped = true;
      else if (c === QUOTE) inString = false;
    } else if (c === QUOTE) {
      inString = depth > 0;
    } else if (c === OPEN) {
      if (depth++ === 0) start = i;
    } else if (c === CLOSE && depth > 0) {
      if (--depth === 0) yield [start, i + 1];
    }
  }
}

const LogEvent = Schema.Struct({ id: Schema.String, timestamp: Schema.Finite, message: Schema.String });

/**
 * A subscription's data message, as far as the processor reads it. An event that isn't one is
 * dropped rather than the payload: the rest of its lines still count.
 */
const DataMessage = Schema.Struct({
  messageType: Schema.Literal('DATA_MESSAGE'),
  logGroup: Schema.String,
  logStream: Schema.optional(Schema.Unknown),
  logEvents: Schema.optional(Schema.Array(Schema.Unknown)),
});
const decodeDataMessage = Schema.decodeUnknownOption(DataMessage);
const decodeDataMessageJson = Schema.decodeUnknownOption(Schema.fromJsonString(DataMessage));
const isEvent = Schema.is(LogEvent);

const toPayload = (m: typeof DataMessage.Type): LogsPayload => ({
  logGroup: m.logGroup,
  logStream: Predicate.isString(m.logStream) ? m.logStream : '',
  logEvents: (m.logEvents ?? []).filter(isEvent),
});

/**
 * A decoded subscription payload as `LogsPayload`; undefined for a control message (CloudWatch
 * Logs checks a destination with one) and anything that isn't a payload.
 */
export function logsPayload(value: unknown): LogsPayload | undefined {
  return Option.getOrUndefined(Option.map(decodeDataMessage(value), toPayload));
}

/**
 * The payloads in an object Firehose wrote: its records end to end, each one payload as CloudWatch
 * Logs puts it (gzipped JSON, nothing between records). Gzip members laid end to end are one gzip
 * stream, so a single gunzip gives the JSON documents end to end. An object of plain JSON (Firehose
 * set to decompress, which may put newlines between them) reads too. A document that doesn't parse
 * is skipped; corrupt gzip throws (it fails the batch, which is retried and then dead-lettered
 * rather than dropped).
 */
export function deliveredPayloads(body: Uint8Array): Iterable<LogsPayload> {
  // Decompressed up front, so corrupt gzip throws here rather than partway through the batch.
  const bytes =
    body[0] === 0x1f && body[1] === 0x8b
      ? gunzipSync(body)
      : Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  return (function* () {
    for (const [start, end] of jsonObjects(bytes)) {
      const message = decodeDataMessageJson(bytes.toString('utf8', start, end));
      if (Option.isSome(message)) yield toPayload(message.value);
    }
  })();
}
