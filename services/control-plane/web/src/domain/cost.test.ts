import { describe, expect, it } from 'vitest';
import {
  costByNode,
  monthCost,
  movedMost,
  OTHER_COLOR,
  serviceColors,
  serviceWords,
  workOf,
} from './cost.ts';
import { costFormat } from './format.ts';

const NOW = Date.UTC(2026, 11, 11, 9);
const DAY = 86_400_000;
/** A cost a day from `from` to the day of `NOW`. */
const daysFrom = (from: number, usd: (t: number) => number) => {
  const days: Array<{ date: string; usd: number }> = [];
  for (let t = from; t <= NOW; t += DAY)
    days.push({ date: new Date(t).toISOString().slice(0, 10), usd: usd(t) });
  return days;
};

describe('monthCost', () => {
  it('forecasts the month from its whole days and the rate of the last week', () => {
    const days = daysFrom(Date.UTC(2026, 10, 1), (t) => (t < Date.UTC(2026, 11, 1) ? 0.2 : 0.1));
    // The day being counted is only a part of one.
    days[days.length - 1] = { date: '2026-12-11', usd: 0.01 };
    const month = monthCost(days, NOW);
    expect(month).toMatchObject({ name: 'December', days: 31, counted: 11 });
    expect(month.spent).toBeCloseTo(1.01);
    expect(month.rate).toBeCloseTo(0.1);
    expect(month.forecast).toBeCloseTo(3.1);
    expect(month.before).toMatchObject({ name: 'November', since: '2026-11-01', whole: true });
    expect(month.before?.usd).toBeCloseTo(6);
  });

  it('says when the month before began part way through', () => {
    const month = monthCost(
      daysFrom(Date.UTC(2026, 10, 20), () => 1),
      NOW,
    );
    expect(month.before).toMatchObject({ usd: 11, since: '2026-11-20', whole: false });
  });

  it('has no rate, forecast or month before on an app’s first day', () => {
    const month = monthCost([{ date: '2026-12-11', usd: 0.02 }], NOW);
    expect(month).toMatchObject({ spent: 0.02, rate: undefined, forecast: undefined, before: undefined });
    expect(monthCost([], NOW)).toMatchObject({ spent: 0, counted: 0, forecast: undefined });
  });

  it('reads January against December', () => {
    const days = [
      { date: '2026-12-31', usd: 1 },
      { date: '2027-01-01', usd: 2 },
    ];
    const month = monthCost(days, Date.UTC(2027, 0, 1, 12));
    expect(month).toMatchObject({ name: 'January', spent: 2, before: { name: 'December', usd: 1 } });
  });
});

describe('movedMost', () => {
  const days = daysFrom(Date.UTC(2026, 10, 1), () => 0);
  const split = Date.UTC(2026, 11, 1);
  const costOf = (dynamo: (t: number) => number, lambda: (t: number) => number) => {
    const at = days.map((d) => Date.parse(d.date));
    return {
      days: days.map((d, i) => ({ ...d, usd: dynamo(at[i]!) + lambda(at[i]!) })),
      services: [
        { service: 'AWS Lambda', usd: at.map(lambda), monthToDateUsd: 0 },
        { service: 'Amazon DynamoDB', usd: at.map(dynamo), monthToDateUsd: 0 },
      ],
    };
  };

  it('names the service that made most of the change', () => {
    const moved = movedMost(
      costOf(
        (t) => (t < split ? 0.05 : 0.01),
        () => 0.03,
      ),
      NOW,
    );
    expect(moved?.service).toBe('Amazon DynamoDB');
    expect(moved?.before).toBeCloseTo(0.05);
    expect(moved?.now).toBeCloseTo(0.01);
  });

  it('says nothing when the cost held, or no one service moved it', () => {
    expect(
      movedMost(
        costOf(
          () => 0.05,
          () => 0.03,
        ),
        NOW,
      ),
    ).toBeUndefined();
    const both = (t: number) => (t < split ? 0.05 : 0.01);
    expect(movedMost(costOf(both, both), NOW)).toBeUndefined();
  });
});

describe('serviceColors', () => {
  it('gives the database one colour in every app, and the rest greys, the largest first', () => {
    const [lambda, dynamo, s3] = serviceColors(['Lambda', 'DynamoDB', 'S3']);
    expect(serviceColors(['DynamoDB', 'S3'])[0]).toBe(dynamo);
    expect(serviceColors(['S3', 'DynamoDB'])).toEqual([lambda, dynamo]);
    expect(new Set([lambda, dynamo, s3, OTHER_COLOR]).size).toBe(4);
  });
});

describe('costByNode', () => {
  const work = workOf({
    routes: [
      { method: 'GET', route: '/a', req: 100, p50: 20, p95: 90 },
      { method: 'GET', route: '/b', req: 100, p50: 60, p95: 90 },
    ],
    jobs: [{ kind: 'queue', name: 'refresh', ok: 9, error: 1, p95: 900 }],
    typical: new Map([['queue:refresh', 200]]),
    uses: [
      { to: 'collection:items', mode: 'read', calls: 50 },
      { to: 'collection:items', mode: 'write', calls: 10 },
      { to: 'collection:users', mode: 'read', calls: 100 },
      { to: 'host:api.example.com', mode: 'call', calls: 100 },
    ],
    stores: [{ store: 'covers', bytes: 2e9 }],
  });

  it('shares each service by what its nodes did, and adds up to the bill', () => {
    const services = [
      { service: 'AWS Lambda', usd: 1 },
      { service: 'Amazon DynamoDB', usd: 0.4 },
      { service: 'Amazon Simple Storage Service', usd: 0.2 },
      { service: 'Amazon Simple Queue Service', usd: 0.1 },
      { service: 'AmazonCloudWatch', usd: 0.05 },
      { service: 'AWS AppSync', usd: 0.03 },
      { service: 'Amazon Bedrock', usd: 0.02 },
    ];
    const { nodes, rest } = costByNode(services, work);
    const usd = Object.fromEntries(nodes.map((n) => [n.id, n.usd]));
    // 2000, 6000 and 2000 ms of server time.
    expect(usd['route:GET /a']).toBeCloseTo(0.2);
    expect(usd['route:GET /b']).toBeCloseTo(0.6);
    expect(usd['queue:refresh']).toBeCloseTo(0.2 + 0.1);
    // A write counts as five reads.
    expect(usd['collection:items']).toBeCloseTo(0.2);
    expect(usd['collection:users']).toBeCloseTo(0.2);
    expect(usd['store:covers']).toBeCloseTo(0.2);
    expect(usd['telemetry']).toBeCloseTo(0.05);
    expect(usd['host:api.example.com']).toBeUndefined();
    // No channel was sent to, and the map has no node for the other.
    expect(rest).toEqual([
      { id: 'AWS AppSync', usd: 0.03 },
      { id: 'Amazon Bedrock', usd: 0.02 },
    ]);
    const all = [...nodes, ...rest].reduce((n, x) => n + x.usd, 0);
    expect(all).toBeCloseTo(services.reduce((n, s) => n + s.usd, 0));
  });
});

it('service names lose their vendor, known or not', () => {
  expect(serviceWords('Amazon Simple Storage Service').name).toBe('S3');
  expect(serviceWords('Amazon Bedrock')).toEqual({ name: 'Bedrock', what: undefined });
});

it('a column of costs keeps one precision', () => {
  expect([0.0641, 0.5, 0, 0.0002].map(costFormat(0.6))).toEqual(['$0.064', '$0.500', '$0.000', '<$0.001']);
  expect([41.7, 0.001].map(costFormat(60))).toEqual(['$41.70', '<$0.01']);
});
