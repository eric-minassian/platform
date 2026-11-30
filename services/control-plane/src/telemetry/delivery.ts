/**
 * What the log subscriptions deliver (pure): CloudWatch Logs subscription payloads, one straight
 * from a Lambda delivery or many in a buffer Firehose wrote to the telemetry bucket.
 */
import { gunzipSync } from 'node:zlib';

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

const isEvent = (e: unknown): e is LogsPayloadEvent =>
  typeof e === 'object' &&
  e !== null &&
  typeof (e as LogsPayloadEvent).id === 'string' &&
  typeof (e as LogsPayloadEvent).timestamp === 'number' &&
  typeof (e as LogsPayloadEvent).message === 'string';

/**
 * A decoded subscription payload as `LogsPayload`; undefined for a control message (CloudWatch
 * Logs checks a destination with one) and anything that isn't a payload.
 */
export function logsPayload(value: unknown): LogsPayload | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const v = value as Record<string, unknown>;
  if (v.messageType !== 'DATA_MESSAGE' || typeof v.logGroup !== 'string') return undefined;
  return {
    logGroup: v.logGroup,
    logStream: typeof v.logStream === 'string' ? v.logStream : '',
    logEvents: Array.isArray(v.logEvents) ? v.logEvents.filter(isEvent) : [],
  };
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
      let parsed: unknown;
      try {
        parsed = JSON.parse(bytes.toString('utf8', start, end));
      } catch {
        continue;
      }
      const payload = logsPayload(parsed);
      if (payload) yield payload;
    }
  })();
}
