/**
 * What the console's reads are doing, for the toolbar: whether any is in
 * flight (the refresh button turns), and whether the API stopped answering
 * and which reads it didn't answer (one notice with Retry, instead of every
 * panel shouting its own error). The API client reports each read here
 * (`ConsoleClient.ts`).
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
  /**
   * Some read has answered since the console loaded: the platform is there, and the page may be
   * showing what it said (the shell then reports a session it couldn't read in place).
   */
  reached: Schema.Boolean,
  /** The failing reads by name ("Traffic", "Deployments") and why, each once, the first to fail first. */
  reads: Schema.Array(Schema.Struct({ name: Schema.String, why: Failing })),
});
export type ApiStatus = typeof ApiStatus.Type;

export const IDLE_STATUS: ApiStatus = {
  busy: false,
  failing: null,
  dataFrom: null,
  reached: false,
  reads: [],
};

/**
 * What each read is called where it shows (the card that says "Couldn't load the traffic"), by
 * its path under `/v1`, the API's: the one place a request is named for a person.
 */
const READ_NAMES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^\/me$/, 'Your account'],
  [/^\/apps$/, 'Apps'],
  [/^\/apps\/[^/]+$/, 'App'],
  [/^\/members$/, 'Members'],
  [/^\/orgs$/, 'Orgs'],
  [/^\/orgs\/[^/]+$/, 'Org'],
  [/^\/admin\/overview$/, 'Platform overview'],
  [/^\/admin\/edge$/, 'Edge floor'],
  [/^\/deployments\/[^/]+$/, 'Live deployment'],
  [/^\/deployments\/[^/]+\/impact$/, 'Deployment impact'],
  [/^\/demo\/replay\//, 'Recording'],
];

/** The same, for an app's reads: the path after `/apps/:app`. */
const APP_READ_NAMES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^stages$/, 'Stages'],
  [/^domains$/, 'Domains'],
  [/^activity$/, 'Activity'],
  [/^issues$/, 'Issues'],
  [/^issues\/[^/]+$/, 'Issue'],
  [/^uses$/, 'Resource calls'],
  [/^board$/, 'Metrics board'],
  [/^deployments$/, 'Deployments'],
  [/^metrics$/, 'Traffic'],
  [/^routes$/, 'Routes'],
  [/^series$/, 'Metrics'],
  [/^custom-metrics$/, 'Custom metrics'],
  [/^jobs$/, 'Jobs'],
  [/^queues$/, 'Queues'],
  [/^dead-letters$/, 'Dead letters'],
  [/^realtime$/, 'Realtime'],
  [/^realtime\/tail$/, 'Channel messages'],
  [/^email$/, 'Email'],
  [/^email\/messages$/, 'Email messages'],
  [/^email\/messages\/[^/]+\/body$/, 'Email message'],
  [/^email\/suppressed$/, 'Suppressed addresses'],
  [/^limits$/, 'Rate limits'],
  [/^errors$/, 'Errors'],
  [/^errors\/(.+\/)?occurrences$/, 'Error occurrences'],
  [/^uptime$/, 'Uptime checks'],
  [/^cost$/, 'Cost'],
  [/^logs$/, 'Logs'],
  [/^logs\/tail$/, 'Live logs'],
  [/^logs\/stats$/, 'Log volume'],
  [/^logs\/context$/, 'Log context'],
  [/^traces$/, 'Traces'],
  [/^traces\/[^/]+$/, 'Trace'],
  [/^alerts$/, 'Alert rules'],
  [/^alerts\/history$/, 'Alert history'],
  [/^data\/collections$/, 'Collections'],
  [/^data\/items$/, 'Items'],
  [/^storage$/, 'Storage'],
  [/^storage\/url$/, 'File link'],
  [/^storage\/object$/, 'File'],
  [/^storage\/usage$/, 'Storage use'],
  [/^secrets$/, 'Secrets'],
  [/^analytics$/, 'Visitors'],
  [/^analytics\/breakdown$/, 'Visitor breakdown'],
  [/^vitals$/, 'Vitals'],
  [/^vitals\/elements$/, 'Slow elements'],
  [/^events$/, 'Events'],
  [/^events\/[^/]+\/(props|prop-names)$/, 'Event properties'],
  [/^retention$/, 'Retention'],
  [/^sessions$/, 'Sessions'],
  [/^sessions\/[^/]+$/, 'Session'],
  [/^sessions\/[^/]+\/replay$/, 'Recording'],
  [/^flags$/, 'Flags'],
  [/^experiments$/, 'Experiments'],
  [/^experiments\/[^/]+$/, 'Experiment'],
];

/** A read's name for a person, from its URL: "Traffic" for `/v1/apps/atlas/metrics?…`. */
export const readName = (url: string): string => {
  const path = new URL(url, 'http://console').pathname.replace(/^\/v1(?=\/)/, '').replace(/\/$/, '');
  const app = /^\/apps\/[^/]+\/(.+)$/.exec(path)?.[1];
  const names = app === undefined ? READ_NAMES : APP_READ_NAMES;
  const found = names.find(([pattern]) => pattern.test(app ?? path));
  if (found !== undefined) return found[1];
  // A read this table doesn't know yet: its last word, as a name.
  const last = decodeURIComponent(path.split('/').at(-1) ?? '').replaceAll('-', ' ');
  return last === '' ? 'Platform' : last.charAt(0).toUpperCase() + last.slice(1);
};

/**
 * `refused` is a 4xx, the request's own problem (not found, not allowed): the API is answering.
 * `cancelled` (the reader went away) says nothing either way.
 */
export type Outcome = 'ok' | 'offline' | 'server' | 'refused' | 'cancelled';

interface State {
  readonly loading: number;
  readonly reached: boolean;
  /** The reads failing now, by URL: how, and when each last answered. */
  readonly failures: ReadonlyMap<string, { readonly why: Failing; readonly answered: number | undefined }>;
}

/** The reads whose last answer is remembered, the newest: more than any page makes. */
const REMEMBERED = 200;

/** The notice's state from the failing reads: nothing answered beats a 5xx, and the oldest data wins. */
const statusOf = (state: State): ApiStatus => {
  const { reached } = state;
  if (state.failures.size === 0) {
    return { busy: state.loading > 0, failing: null, dataFrom: null, reached, reads: [] };
  }
  const kinds = [...state.failures.values()].map(({ why }) => why);
  const last = [...state.failures.values()].map(({ answered }) => answered);
  return {
    busy: state.loading > 0,
    failing: kinds.includes('offline') ? 'offline' : 'server',
    dataFrom: last.every((at) => at !== undefined) ? Math.min(...last) : null,
    reached,
    reads: [...new Map([...state.failures].map(([url, { why }]) => [readName(url), why]))].map(
      ([name, why]) => ({
        name,
        why,
      }),
    ),
  };
};

const sameStatus = (a: ApiStatus, b: ApiStatus) =>
  a.busy === b.busy &&
  a.failing === b.failing &&
  a.dataFrom === b.dataFrom &&
  a.reached === b.reached &&
  a.reads.length === b.reads.length &&
  a.reads.every(({ name, why }, i) => name === b.reads[i]?.name && why === b.reads[i]?.why);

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
        reached: false,
        failures: new Map(),
      });
      /** When each read (by URL) last answered, the latest to answer last. */
      const answered = new Map<string, number>();
      const remember = (key: string, now: number) => {
        answered.delete(key);
        answered.set(key, now);
        const [oldest] = answered.keys();
        if (answered.size > REMEMBERED && oldest !== undefined) answered.delete(oldest);
      };
      const settled = Effect.fnUntraced(function* (key: string, outcome: Outcome) {
        const answers = outcome === 'ok' || outcome === 'refused';
        if (answers) remember(key, yield* Clock.currentTimeMillis);
        yield* SubscriptionRef.update(ref, (state) => {
          const loading = Math.max(0, state.loading - 1);
          if (outcome === 'cancelled') return { ...state, loading };
          if (outcome === 'ok' || outcome === 'refused') {
            const failures = new Map(
              [...state.failures].filter(([k, { why }]) => k !== key && why !== 'offline'),
            );
            return { loading, reached: true, failures };
          }
          const failure = { why: outcome, answered: answered.get(key) };
          return { ...state, loading, failures: new Map(state.failures).set(key, failure) };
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
