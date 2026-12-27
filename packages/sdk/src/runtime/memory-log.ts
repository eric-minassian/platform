/**
 * What the in-memory services record, and `PlatformMemory`, which reads it.
 * A module of its own so every service's `layerMemory` can write to it.
 */
import type { DeadLetter, TrackProps } from '@ericminassian/platform-core';
import { Context, Effect, Layer, Option, Ref } from 'effect';
import type { RateLimitCheck } from '../rate-limit.ts';

export interface SentMessage {
  readonly queue: string;
  readonly body: unknown;
  readonly delaySeconds?: number;
}

export interface PublishedEvent {
  readonly type: string;
  readonly detail: unknown;
}

/** A realtime event as subscribers would receive it (after a JSON round trip). */
export interface RealtimePublish {
  readonly channel: string;
  readonly event: unknown;
}

/** A message `Email.send` accepted, with its recipients normalized. */
export interface SentEmail {
  readonly id: string;
  readonly to: ReadonlyArray<string>;
  readonly replyTo: ReadonlyArray<string>;
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
  readonly tag?: string;
}

export interface InvokedJob {
  readonly name: string;
  readonly payload: unknown;
}

export interface RecordedMetric {
  readonly name: string;
  readonly value: number;
  readonly unit?: string;
}

/** An `Analytics.track`, with the signed-in user's id when the request had one. */
export interface TrackedEvent {
  readonly name: string;
  readonly props?: TrackProps;
  readonly userId?: string;
}

/** A flag's first read in a request or job (each read outside one). */
export interface FlagExposure {
  readonly flag: string;
  readonly variant: string;
}

/** A browser's `PUT` to an in-memory `uploadUrl`, answered as S3 answers one to a presigned URL. */
export type MemoryUpload = (
  url: string,
  body: Uint8Array | string,
  options?: { readonly contentType?: string },
) => Effect.Effect<200 | 403>;

/**
 * What the in-memory services record (the ai-docs' test-ref pattern): each
 * service's `layerMemory` provides it, so services built together write to
 * one log, which `PlatformMemory` reads.
 */
export class MemoryLog extends Context.Service<
  MemoryLog,
  {
    readonly sent: Ref.Ref<ReadonlyArray<SentMessage>>;
    readonly published: Ref.Ref<ReadonlyArray<PublishedEvent>>;
    readonly realtime: Ref.Ref<ReadonlyArray<RealtimePublish>>;
    readonly emails: Ref.Ref<ReadonlyArray<SentEmail>>;
    readonly metrics: Ref.Ref<ReadonlyArray<RecordedMetric>>;
    readonly rateLimits: Ref.Ref<ReadonlyArray<RateLimitCheck>>;
    readonly invoked: Ref.Ref<ReadonlyArray<InvokedJob>>;
    readonly deadLetters: Ref.Ref<ReadonlyArray<DeadLetter>>;
    readonly tracked: Ref.Ref<ReadonlyArray<TrackedEvent>>;
    readonly exposures: Ref.Ref<ReadonlyArray<FlagExposure>>;
    /** The in-memory `Storage`'s uploads, once one is built. */
    readonly upload: Ref.Ref<Option.Option<MemoryUpload>>;
  }
>()('@ericminassian/platform/MemoryLog') {
  static readonly layer: Layer.Layer<MemoryLog> = Layer.effect(
    MemoryLog,
    Effect.all({
      sent: Ref.make<ReadonlyArray<SentMessage>>([]),
      published: Ref.make<ReadonlyArray<PublishedEvent>>([]),
      realtime: Ref.make<ReadonlyArray<RealtimePublish>>([]),
      emails: Ref.make<ReadonlyArray<SentEmail>>([]),
      metrics: Ref.make<ReadonlyArray<RecordedMetric>>([]),
      rateLimits: Ref.make<ReadonlyArray<RateLimitCheck>>([]),
      invoked: Ref.make<ReadonlyArray<InvokedJob>>([]),
      deadLetters: Ref.make<ReadonlyArray<DeadLetter>>([]),
      tracked: Ref.make<ReadonlyArray<TrackedEvent>>([]),
      exposures: Ref.make<ReadonlyArray<FlagExposure>>([]),
      upload: Ref.make<Option.Option<MemoryUpload>>(Option.none()),
    }),
  );
}

/** Appends `entry` to one of the log's lists. */
export const appendTo = <A>(list: Ref.Ref<ReadonlyArray<A>>, entry: A): Effect.Effect<void> =>
  Ref.update(list, (all) => [...all, entry]);

/** What the in-memory services recorded (`Platform.Memory`), for assertions in tests. */
export class PlatformMemory extends Context.Service<
  PlatformMemory,
  {
    readonly sent: Effect.Effect<ReadonlyArray<SentMessage>>;
    readonly published: Effect.Effect<ReadonlyArray<PublishedEvent>>;
    readonly realtime: Effect.Effect<ReadonlyArray<RealtimePublish>>;
    /** Messages `Email.send` accepted, oldest first. */
    readonly emails: Effect.Effect<ReadonlyArray<SentEmail>>;
    readonly metrics: Effect.Effect<ReadonlyArray<RecordedMetric>>;
    /** Every `RateLimits` check, oldest first, with the key it counted and whether it fit. */
    readonly rateLimits: Effect.Effect<ReadonlyArray<RateLimitCheck>>;
    /** Jobs invoked with `Jobs.invoke`; nothing runs them. */
    readonly invoked: Effect.Effect<ReadonlyArray<InvokedJob>>;
    /** Jobs a failed run put in the dead-letter queue (`runJob` from the testing module), oldest first. */
    readonly deadLetters: Effect.Effect<ReadonlyArray<DeadLetter>>;
    /** `Analytics.track` events, oldest first. */
    readonly tracked: Effect.Effect<ReadonlyArray<TrackedEvent>>;
    /** Flags read with `Flags.get`, once per request or job and flag. */
    readonly exposures: Effect.Effect<ReadonlyArray<FlagExposure>>;
    /**
     * A browser's `PUT` of `body` to an `uploadUrl`, answered as S3 answers
     * one to a presigned URL: 200 with the file stored, or 403 when its size
     * or `Content-Type` isn't the one the URL was signed for.
     */
    upload: MemoryUpload;
  }
>()('@ericminassian/platform/PlatformMemory') {
  /** The log's reader, over the log itself (provided too, for the services that write to it). */
  static readonly layer: Layer.Layer<PlatformMemory | MemoryLog> = Layer.effect(
    PlatformMemory,
    MemoryLog.useSync((log) =>
      PlatformMemory.of({
        sent: Ref.get(log.sent),
        published: Ref.get(log.published),
        realtime: Ref.get(log.realtime),
        emails: Ref.get(log.emails),
        metrics: Ref.get(log.metrics),
        rateLimits: Ref.get(log.rateLimits),
        invoked: Ref.get(log.invoked),
        deadLetters: Ref.get(log.deadLetters),
        tracked: Ref.get(log.tracked),
        exposures: Ref.get(log.exposures),
        upload: (url, body, options) =>
          Effect.flatMap(Ref.get(log.upload), (upload) =>
            Option.isSome(upload)
              ? upload.value(url, body, options)
              : Effect.die(new Error('No in-memory Storage to upload to: provide Storage.layerMemory')),
          ),
      }),
    ),
  ).pipe(Layer.provideMerge(MemoryLog.layer));
}
