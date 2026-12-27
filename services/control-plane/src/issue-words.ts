/**
 * What the platform knows about an issue, as the line its row says it in: what a rule measured, the
 * app's own frame an error was thrown in, the call that fails where a job does. Facts only: none of
 * them claims to be the cause.
 */
import {
  type AlertRule,
  describeQuery,
  type SeriesQuery,
  seriesUnit,
  type Use,
} from '@ericminassian/platform-core';
import { formatAlertValue, UNIT_SUFFIX } from './alerts/evaluator.ts';

/** `failed runs`, or `failed run` of one. */
const agreeing = (n: number, many: string) => (n === 1 ? many.replace(/s$/, '') : many);

/** A query as its rule's name and place already say what it's of: `5xx rate`, not `5xx rate of GET /`. */
const bare = ({ filter, ...query }: SeriesQuery): SeriesQuery => {
  const { routes: _routes, jobs: _jobs, ...rest } = filter ?? {};
  return { ...query, filter: rest };
};

/**
 * What a rule that counts something counts (`failed runs`); undefined for one that measures a share or a
 * time.
 */
export function countedBy(query: SeriesQuery): string | undefined {
  if (query.stat !== 'count') return undefined;
  if (query.metric === 'jobs')
    return query.filter?.outcome === undefined
      ? 'runs'
      : `${query.filter.outcome === 'error' ? 'failed' : 'successful'} runs`;
  if (query.metric === 'requests')
    return query.filter?.status?.length ? `${query.filter.status.join(' and ')} responses` : 'requests';
  return describeQuery(bare(query));
}

/** `8 failed runs in 15 min, above 3`, `5xx rate 7.5% over 5 min, above 2%` (pure). */
export function measuredBy({ query, condition, value }: Pick<AlertRule, 'query' | 'condition' | 'value'>) {
  if (typeof value !== 'number') return undefined;
  const { op, threshold, minutes } = condition;
  const unit = UNIT_SUFFIX[seriesUnit(query)] ?? '';
  const said = `${formatAlertValue(value)}${unit}`;
  const counted = countedBy(query);
  return `${
    counted === undefined
      ? `${describeQuery(bare(query))} ${said} over`
      : `${said} ${agreeing(value, counted)} in`
  } ${minutes} min, ${op} ${formatAlertValue(threshold)}${unit}`;
}

/** A rule's day as a count of what it counts, and what that is; nothing for one that doesn't count. */
export function countOf(query: SeriesQuery, trend: ReadonlyArray<number>) {
  const counted = countedBy(query);
  if (counted === undefined) return {};
  const count = trend.reduce((n, v) => n + v, 0);
  return { count, noun: agreeing(count, counted) };
}

/** The first frame of a stack that is the app's own code: `rank (src/search/rank.ts:61:9)`. */
export const ownFrame = (stack: string | undefined): string | undefined =>
  stack
    ?.split('\n')
    .map((line) => /^\s*at (?<frame>.+)$/.exec(line)?.groups?.frame)
    .find((frame) => frame !== undefined && !/node:|node_modules|<anonymous>/.test(frame));

/** `host:api.example.com` as `api.example.com`; the ones a line had no room to name are `*`. */
const nameOf = (id: string) => {
  const name = id.slice(id.indexOf(':') + 1);
  return name === '*' ? 'other hosts' : name;
};

const DONE = { read: 'reads of', write: 'writes to', send: 'sends to', call: 'calls to' } as const;

/**
 * The calls `where` makes that fail the most, over the day (pure): `news.example.org answered 429 to
 * 28 of 61 calls`, `4 of 9 writes to carts failed`. Undefined when none does.
 */
export function failingCall(where: string, uses: ReadonlyArray<Use>): string | undefined {
  const [worst] = uses
    .filter((u) => u.from === where && u.errors > 0)
    .toSorted((a, b) => b.errors - a.errors);
  if (!worst) return undefined;
  const [answer] = Object.entries(worst.status ?? {}).toSorted(([, a], [, b]) => b - a);
  return answer
    ? `${nameOf(worst.to)} answered ${answer[0]} to ${answer[1]} of ${worst.calls} calls`
    : `${worst.errors} of ${worst.calls} ${DONE[worst.mode]} ${nameOf(worst.to)} failed`;
}
