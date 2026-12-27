import {
  type CallTally,
  FLAG_EVALUATION,
  MAX_CALL_TALLIES,
  MAX_FLAGS,
  OTHER_HOSTS,
  usesOf,
} from '@ericminassian/platform-core';

/**
 * What a request or job called and how it went, counted as its spans end whether or not they're
 * written, and the flags it evaluated (core's `uses.ts`): its `req` or `job` line's `uses`.
 */

/** A call that ended. */
export interface Call {
  readonly op: string;
  readonly name?: string | undefined;
  readonly ms: number;
  /** It got no answer, or one that is an error. */
  readonly failed: boolean;
  /** What a `fetch` was answered with, which counts its failed answers instead. */
  readonly status?: number | undefined;
}

interface Tally {
  readonly op: string;
  readonly name: string | undefined;
  n: number;
  ms: number;
  err: number;
  st: Record<string, number> | undefined;
}

/** By op and name. */
export type Tallies = Map<string, Tally>;

/** Things kept apart while a request or job runs, so one that calls a thousand hosts holds few of them. */
const MAX_KEPT = 200;

export function tally(tallies: Tallies, call: Call): void {
  let key = `${call.op} ${call.name ?? ''}`;
  let t = tallies.get(key);
  if (!t) {
    // An app's own span, a read of the flags' rules: nothing the stage's map draws.
    if (usesOf({ op: call.op, ...(call.name === undefined ? {} : { name: call.name }) }).length === 0) return;
    let name = call.name;
    if (tallies.size >= MAX_KEPT) {
      if (call.op !== 'fetch') return;
      name = OTHER_HOSTS;
      key = `fetch ${OTHER_HOSTS}`;
      t = tallies.get(key);
    }
    if (!t) tallies.set(key, (t = { op: call.op, name, n: 0, ms: 0, err: 0, st: undefined }));
  }
  add(t, {
    n: 1,
    ms: call.ms,
    err: call.failed ? 1 : 0,
    st: call.status !== undefined && call.status >= 400 ? { [call.status]: 1 } : undefined,
  });
}

function add(t: Tally, more: Pick<Tally, 'n' | 'ms' | 'err' | 'st'>): void {
  t.n += more.n;
  t.ms += more.ms;
  t.err += more.err;
  for (const [status, n] of Object.entries(more.st ?? {})) {
    t.st ??= {};
    t.st[status] = (t.st[status] ?? 0) + n;
  }
}

/** How often each flag was evaluated. They're kept apart from the calls, which they never take a place of. */
export type Evaluations = Map<string, number>;

export function evaluated(flags: Evaluations, flag: string): void {
  const n = flags.get(flag);
  if (n !== undefined || flags.size < MAX_FLAGS) flags.set(flag, (n ?? 0) + 1);
}

/**
 * The tallies as a line has them: the calls, `MAX_CALL_TALLIES` at most, then the flags. Undefined
 * when nothing was called or evaluated.
 */
export function callTallies(tallies: Tallies, flags: Evaluations): CallTally[] | undefined {
  if (tallies.size === 0 && flags.size === 0) return undefined;
  // The stage's parts, the hosts, then the hosts already counted together.
  const rank = (t: Tally) => (t.op !== 'fetch' ? 0 : t.name !== OTHER_HOSTS ? 1 : 2);
  const all = [...tallies.values()].toSorted((a, b) => rank(a) - rank(b) || b.n - a.n);
  const kept = all.slice(0, MAX_CALL_TALLIES);
  const cut = all.slice(MAX_CALL_TALLIES).filter((t) => t.op === 'fetch');
  if (cut.length > 0) {
    const others: Tally = { op: 'fetch', name: OTHER_HOSTS, n: 0, ms: 0, err: 0, st: undefined };
    // The last one kept gives its place to the rest, and is one of them unless it's part of the stage.
    const last = kept.pop();
    for (const t of last?.op === 'fetch' ? [last, ...cut] : cut) add(others, t);
    kept.push(others);
  }
  return [
    ...kept.map((t) => ({
      op: t.op,
      ...(t.name === undefined ? {} : { name: t.name }),
      n: t.n,
      ms: Math.round(t.ms * 10) / 10,
      ...(t.err > 0 ? { err: t.err } : {}),
      ...(t.st ? { st: t.st } : {}),
    })),
    ...[...flags].map(([name, n]) => ({ op: FLAG_EVALUATION, name, n, ms: 0 })),
  ];
}
