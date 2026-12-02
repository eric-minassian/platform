/**
 * What the console's reads are doing, for the toolbar: whether any is in
 * flight (the refresh button turns), and whether the API stopped answering
 * (one notice with Retry, instead of every panel shouting its own error).
 * The API client reports each read here (`ConsoleClient.ts`).
 */
import { Clock, Context, Effect, Layer, Schema, Stream, SubscriptionRef } from 'effect';

/** Why reads fail, when it isn't the request's own fault: nothing answered, or the API answered with a 5xx. */
export const Failing = Schema.Literals(['offline', 'server']);
export type Failing = typeof Failing.Type;

export const ApiStatus = Schema.Struct({
  /** Reads are in flight, retries included. */
  busy: Schema.Boolean,
  failing: Schema.NullOr(Failing),
  /**
   * While reads fail: when the failing ones last answered (epoch ms, the oldest), so how old what's
   * on screen is; null when one of them never answered (that part shows its own error).
   */
  dataFrom: Schema.NullOr(Schema.Finite),
});
export type ApiStatus = typeof ApiStatus.Type;

export const IDLE_STATUS: ApiStatus = { busy: false, failing: null, dataFrom: null };

/**
 * `refused` is a 4xx, the request's own problem (not found, not allowed): the API is answering.
 * `cancelled` (the reader went away) says nothing either way.
 */
export type Outcome = 'ok' | 'offline' | 'server' | 'refused' | 'cancelled';

interface State {
  readonly loading: number;
  /** When each read (by URL) last answered. */
  readonly answered: ReadonlyMap<string, number>;
  /** The reads failing now, by URL, and how. */
  readonly failures: ReadonlyMap<string, Failing>;
}

/** The notice's state from the failing reads: nothing answered beats a 5xx, and the oldest data wins. */
const statusOf = (state: State): ApiStatus => {
  if (state.failures.size === 0) return { busy: state.loading > 0, failing: null, dataFrom: null };
  const kinds = [...state.failures.values()];
  const last = [...state.failures.keys()].map((key) => state.answered.get(key));
  return {
    busy: state.loading > 0,
    failing: kinds.includes('offline') ? 'offline' : 'server',
    dataFrom: last.every((at) => at !== undefined) ? Math.min(...last) : null,
  };
};

const sameStatus = (a: ApiStatus, b: ApiStatus) =>
  a.busy === b.busy && a.failing === b.failing && a.dataFrom === b.dataFrom;

export class ApiActivity extends Context.Service<
  ApiActivity,
  {
    /** A read of `key` (its URL) started. */
    readonly started: (key: string) => Effect.Effect<void>;
    /**
     * A read settled. A read's failure lasts until that read answers, so the notice doesn't hang on
     * which read settled last; any answer, though, shows the network is back.
     */
    readonly settled: (key: string, outcome: Outcome) => Effect.Effect<void>;
    /**
     * Another page is drawn: the last page's failed reads aren't read again there, so they no longer
     * speak for what's on screen (the new page's reads report their own).
     */
    readonly forget: Effect.Effect<void>;
    /** The status now, then each change. */
    readonly changes: Stream.Stream<ApiStatus>;
  }
>()('console/api/ApiActivity') {
  static readonly layer = Layer.effect(
    ApiActivity,
    Effect.gen(function* () {
      const ref = yield* SubscriptionRef.make<State>({
        loading: 0,
        answered: new Map(),
        failures: new Map(),
      });
      const settled = Effect.fnUntraced(function* (key: string, outcome: Outcome) {
        const now = yield* Clock.currentTimeMillis;
        yield* SubscriptionRef.update(ref, (state) => {
          const loading = Math.max(0, state.loading - 1);
          if (outcome === 'cancelled') return { ...state, loading };
          if (outcome === 'ok' || outcome === 'refused') {
            const answered = new Map(state.answered).set(key, now);
            const failures = new Map(
              [...state.failures].filter(([k, kind]) => k !== key && kind !== 'offline'),
            );
            return { loading, answered, failures };
          }
          return { ...state, loading, failures: new Map(state.failures).set(key, outcome) };
        });
      });
      return ApiActivity.of({
        started: () => SubscriptionRef.update(ref, (state) => ({ ...state, loading: state.loading + 1 })),
        settled,
        forget: SubscriptionRef.update(ref, (state) =>
          state.failures.size === 0 ? state : { ...state, failures: new Map() },
        ),
        changes: SubscriptionRef.changes(ref).pipe(Stream.map(statusOf), Stream.changesWith(sameStatus)),
      });
    }),
  );
}
