/**
 * What the cost figure computes, with the platform's own code: core's
 * `simulateWebCompute` (what the daily compute chooser prices a prod stage's
 * traffic with), its switching rule `nextComputeStreak`, and the `web`
 * defaults from core's manifest parser. Only the traffic is made up here: a
 * day of minute rollups for a given number of requests.
 */
import {
  COMPUTE_SWITCH_RULE,
  DEFAULT_INIT_MS,
  INSTANCE_DEFAULT_MEMORY_MB,
  type MinuteTraffic,
  nextComputeStreak,
  parseManifest,
  simulateWebCompute,
  type WebCompute,
  type WebComputeEstimate,
} from '@ericminassian/platform-core';

const MINUTE = 60_000;
const DAY = 86_400_000;
/** The synthetic day starts here (a Monday, UTC). */
const FROM = Date.UTC(2026, 10, 23);

/** `web` as a deploy resolves it when plat.config.ts gives only `memoryMb`. */
export const webDefaults = (memoryMb?: number) =>
  parseManifest({ name: 'todo', web: { server: 'src/server.ts', ...(memoryMb ? { memoryMb } : {}) } }).web!;

/** mulberry32: the same "random" day every time, so the curve doesn't flicker as the sliders move. */
function random(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * Per minute of the day: its share of the day's requests (busiest mid-afternoon
 * UTC, a fifth as busy before dawn), and fixed draws for how many arrive.
 */
const MINUTES = (() => {
  const next = random(20_261_123);
  const weights = Array.from(
    { length: 1440 },
    (_, m) => 0.6 + 0.4 * Math.cos((2 * Math.PI * (m - 15 * 60)) / 1440),
  );
  const total = weights.reduce((a, b) => a + b, 0);
  return weights.map((w) => {
    const u = next();
    // A standard normal draw (Box–Muller) for busy minutes.
    const z = Math.sqrt(-2 * Math.log(Math.max(next(), 1e-12))) * Math.cos(2 * Math.PI * next());
    return { share: w / total, u, z };
  });
})();

/** How many of a Poisson(λ) arrivals the minute's fixed draw gives. */
function arrivals(lambda: number, u: number, z: number): number {
  if (lambda >= 30) return Math.max(0, Math.round(lambda + Math.sqrt(lambda) * z));
  let k = 0;
  let p = Math.exp(-lambda);
  let cdf = p;
  while (u > cdf && k < 200) {
    k += 1;
    p *= lambda / k;
    cdf += p;
  }
  return k;
}

/** A day of the whole-stage minute rollup for `perDay` requests that each take `handlingMs`. */
export function syntheticDay(perDay: number, handlingMs: number): MinuteTraffic[] {
  return MINUTES.flatMap(({ share, u, z }, m) => {
    const req = arrivals(perDay * share, u, z);
    return req > 0 ? [{ ts: FROM + m * MINUTE, req, durMs: req * handlingMs }] : [];
  });
}

export interface Inputs {
  readonly perDay: number;
  readonly handlingMs: number;
  readonly memoryMb: number;
}

/** Both modes' monthly cost, as the chooser prices it. */
export function estimate({ perDay, handlingMs, memoryMb }: Inputs): WebComputeEstimate {
  const web = webDefaults(memoryMb);
  return simulateWebCompute({
    minutes: syntheticDay(perDay, handlingMs),
    from: FROM,
    to: FROM + DAY,
    requestMemoryMb: web.memoryMb,
    instanceMemoryMb: INSTANCE_DEFAULT_MEMORY_MB,
    maxConcurrencyPerEnvironment: web.concurrency,
    initMs: DEFAULT_INIT_MS,
  });
}

const DAYS = Array.from({ length: COMPUTE_SWITCH_RULE.days }, (_, i) =>
  new Date(FROM + (i + 1) * DAY).toISOString().slice(0, 10),
);

/** Where the chooser takes a prod stage on `auto` that starts in `from`, given the same estimate every day. */
export function chooserFrom(from: WebCompute, e: WebComputeEstimate): WebCompute {
  let streak;
  for (const day of DAYS) {
    const step = nextComputeStreak({ current: from, estimate: e, streak, day });
    if (step.switchTo) return step.switchTo;
    streak = step.streak;
  }
  return from;
}

/** Requests a day the curve is sampled at: eight a decade. */
export const SAMPLES = Array.from({ length: 41 }, (_, i) => Math.round(10 ** (2 + i / 8)));

export interface Point {
  readonly perDay: number;
  readonly request: number;
  readonly instance: number;
}

export function curve(handlingMs: number, memoryMb: number): Point[] {
  return SAMPLES.map((perDay) => {
    const e = estimate({ perDay, handlingMs, memoryMb });
    return { perDay, request: e.request.monthlyUsd, instance: e.instance.monthlyUsd };
  });
}

/** Requests a day where the two modes cost the same (log-interpolated between samples), if they do. */
export function crossing(points: readonly Point[]): number | undefined {
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const da = Math.log(a.request) - Math.log(a.instance);
    const db = Math.log(b.request) - Math.log(b.instance);
    if (da === 0) return a.perDay;
    if (Math.sign(da) !== Math.sign(db)) {
      const t = da / (da - db);
      return Math.round(10 ** (Math.log10(a.perDay) + t * (Math.log10(b.perDay) - Math.log10(a.perDay))));
    }
  }
  return undefined;
}

/** The fewest sampled requests a day at which the chooser moves a stage on request mode to instance mode. */
export function switchPoint(handlingMs: number, memoryMb: number): number | undefined {
  return SAMPLES.find(
    (perDay) => chooserFrom('request', estimate({ perDay, handlingMs, memoryMb })) === 'instance',
  );
}
