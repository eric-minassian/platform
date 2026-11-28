/**
 * What the ingest's core needs from the world. The foundation's function
 * implements these over AWS (`aws.ts`); `plat dev` over the AWS Emulator with
 * the same adapters; tests in memory.
 */
import type { Channel, FlagsDocument, TelemetryEvent } from '@ericminassian/platform-core';

/** A visitor's session row (`telemetryKeys.session`). */
export interface SessionRow {
  sid: string;
  /** Epoch ms of its first view, and of its latest. */
  start: number;
  last: number;
  /** Views so far. */
  n: number;
  /** Its first view's route, and the channel it came from. */
  entry: string;
  ch: Channel;
  /** Sample bucket (`SAMPLE_BUCKETS`). */
  sb: number;
  /** The deployment of its latest view: replay chunks carry no `rev` of their own. */
  rev: string;
  /** Its bounce was taken back. */
  eng?: boolean;
  /** Recorded for replay (decided when it started). */
  rp?: boolean;
}

export interface SessionKey {
  app: string;
  stage: string;
  visitor: string;
}

/** The rows the ingest keeps in the telemetry table. Every write is conditional, so racing ingests agree. */
export interface IngestStore {
  /**
   * The visitor salt of a UTC day. With `generate`, a missing one is created
   * (the first writer wins, and everyone reads the winner's).
   */
  salt(day: string, generate?: () => string): Promise<string | undefined>;
  getSession(key: SessionKey): Promise<SessionRow | undefined>;
  /** Write a new session if the row is still `expected` (same `sid` and `last`), or still absent. */
  putSession(key: SessionKey, row: SessionRow, expected: SessionRow | undefined): Promise<boolean>;
  /**
   * One more view of `expected`, if the row is still it (same `sid`, `last`
   * and `eng`): `n` + 1, `last`, `rev`, and `eng`.
   */
  continueSession(
    key: SessionKey,
    expected: SessionRow,
    view: { last: number; rev: string },
  ): Promise<boolean>;
  /**
   * Take back `sid`'s bounce, once: the row when this call did it, `already`
   * when it was done before, `missing` when the row isn't `sid`'s.
   */
  engage(key: SessionKey, sid: string): Promise<{ row: SessionRow } | 'already' | 'missing'>;
  /** Records `user` as seen on the stage that day: whether it's the first time. */
  firstUserOfDay(app: string, stage: string, day: string, user: string): Promise<boolean>;
  /** One more session recorded that day, unless `cap` already are: whether it fits. */
  countReplay(app: string, stage: string, day: string, cap: number): Promise<boolean>;
  /**
   * One more replay chunk of `sid`'s session, of `bytes`, counted on its row
   * (`rb`, `rc`) unless that would pass `limits`: whether it fits.
   */
  addReplayChunk(
    key: SessionKey,
    sid: string,
    bytes: number,
    limits: { bytes: number; chunks: number },
  ): Promise<boolean>;
  /** The stage's flags (`telemetryKeys.flags`), as the control plane wrote them. */
  flags(app: string, stage: string): Promise<FlagsDocument | undefined>;
}

/** Writes lines to a log group; nothing when the group doesn't exist (analytics was never on). */
export interface LogSink {
  write(group: string, lines: readonly TelemetryEvent[]): Promise<void>;
}

/** Stores a replay chunk, once: `exists` when the key was written before (and is left as it was). */
export interface ReplaySink {
  put(key: string, body: Uint8Array, opts: { gzip: boolean }): Promise<'stored' | 'exists'>;
}

/**
 * A signed-in user's id token, verified; undefined when it isn't valid. An
 * expired one is still valid within limits, marked `expired`: it attributes
 * data and nothing else.
 */
export interface TokenVerifier {
  verify(token: string): Promise<{ sub: string; email?: string; expired?: boolean } | undefined>;
}
