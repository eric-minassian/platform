/**
 * What each part of the map says of itself, by lens: a line or two under its name, and a figure on
 * its wires. Pure words from what the page read; a figure still being read, or that couldn't be, is
 * left out rather than drawn as zero.
 */
import type { Issue, JobStats, RouteStats, UsesResponse } from '@ericminassian/platform-core';
import { parseNodeId } from '@ericminassian/platform-core';
import { fmtBytes, fmtCount, fmtMs, fmtNum, fmtPct, plural } from '#domain/format';
import { isFailing, type MapNode, type MapWire, MORE_ROUTES } from './graph.ts';

export const LENSES = ['traffic', 'errors', 'latency', 'cost'] as const;
export type Lens = (typeof LENSES)[number];

/** Words in a line: plain, a figure, or an identifier. */
export type Bit = string | { readonly strong: string } | { readonly code: string };
export interface Line {
  readonly bits: ReadonlyArray<Bit>;
  readonly tone?: 'bad' | 'warn' | undefined;
  /** A cost's part of the month's, drawn as a bar. */
  readonly share?: number | undefined;
  /** Still read: its words are only as long as what will be there. */
  readonly reading?: true;
}

/** What the page read, by part. Undefined where it's still being read, or couldn't be. */
export interface MapFigures {
  /** How long the window is. */
  readonly minutes: number;
  /** How long the calls' tallies cover: the window's whole minutes or, for a long one, hours. */
  readonly tallied: number;
  readonly routes: ReadonlyMap<string, RouteStats>;
  readonly jobs: ReadonlyMap<string, JobStats> | undefined;
  readonly schedules: ReadonlyMap<string, string>;
  readonly requests: number;
  readonly failed: number;
  readonly latency:
    | { readonly p50: number | null; readonly p95: number | null; readonly p99: number | null }
    | undefined;
  readonly collections:
    | ReadonlyMap<string, { readonly documents: number; readonly bytes: number; readonly exact: boolean }>
    | undefined;
  readonly stores: ReadonlyMap<string, { readonly files: number; readonly bytes: number }> | undefined;
  readonly edge: UsesResponse['edge'] | undefined;
  readonly visitors: { readonly visitors: number; readonly live: number } | undefined;
  /** Who visited has been asked for and isn't answered yet. */
  readonly visiting: boolean;
  /** JavaScript errors its pages threw in the window, as Traffic counts them, and the page with the most. */
  readonly pageErrors: { readonly events: number; readonly page: string | undefined } | undefined;
  /** The uptime checks are still read. */
  readonly checking: boolean;
  readonly lcp: number | undefined;
  /** The share of checks, or of minutes with traffic, the stage answered. */
  readonly uptime: number | undefined;
  readonly denied: number | undefined;
  readonly cost: { readonly nodes: ReadonlyMap<string, number>; readonly total: number } | undefined;
  /** Open issues by the part they're about. */
  readonly issues: ReadonlyMap<string, ReadonlyArray<Issue>>;
  /** Documents without a field their collection requires. */
  readonly incomplete: ReadonlyMap<
    string,
    { readonly documents: number; readonly name: string; readonly fields: ReadonlyArray<string> }
  >;
  readonly wires: ReadonlyArray<MapWire>;
}

const strong = (text: string): Bit => ({ strong: text });
const line = (...bits: ReadonlyArray<Bit>): Line => ({ bits });
const some = (value: Line | undefined): ReadonlyArray<Line> => (value === undefined ? [] : [value]);

/** `14/min`, `0.4/min`, `12/day`: a count over the window as a rate a person can picture. */
export const rateWords = (calls: number, minutes: number): string => {
  const rate = minutes === 0 ? 0 : calls / minutes;
  if (rate === 0) return '0/min';
  if (rate < 0.1) {
    const day = rate * 1440;
    return day < 1 ? `<1/day` : `${Math.round(day)}/day`;
  }
  return `${rate >= 1000 ? fmtNum(Math.round(rate)) : rate >= 10 ? Math.round(rate) : Number(rate.toFixed(1))}/min`;
};

/** One precision for every cost on the map: most parts cost thousandths of a dollar. */
export const mapUsd = (usd: number): string => (usd > 0 && usd < 0.001 ? '<$0.001' : `$${usd.toFixed(3)}`);
/** 99.95% isn't 100%. */
export const uptimeWords = (share: number): string => fmtPct(share, share === 1 ? 0 : 2);
const costShare = (usd: number, total: number) => (total === 0 ? 0 : usd / total);

/** `0 7 * * *` is "Daily at 07:00"; what isn't once a day stays as it's written. */
export const scheduleLine = (schedule: string): Line => {
  const daily = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(schedule.trim());
  return daily === null
    ? line({ code: schedule })
    : line('Daily at', strong(`${daily[2]!.padStart(2, '0')}:${daily[1]!.padStart(2, '0')}`));
};

/** A host's answers of 400 and up: "429 × 49", or how many got none. */
export const statusWords = (wires: ReadonlyArray<MapWire>): string | undefined => {
  const counts = new Map<string, number>();
  let failed = 0;
  for (const wire of wires) {
    failed += wire.errors;
    for (const use of wire.uses)
      for (const [status, n] of Object.entries(use.status ?? {}))
        counts.set(status, (counts.get(status) ?? 0) + n);
  }
  const [first, ...rest] = [...counts].toSorted((a, b) => b[1] - a[1]);
  if (first === undefined) return failed === 0 ? undefined : `${fmtNum(failed)} failed`;
  return `${first[0]} × ${fmtNum(first[1])}${rest.length === 0 ? '' : `, ${rest.length} more`}`;
};

/** An error's name, without what it said: `TypeError`. */
const nameOf = (issue: Issue): string => issue.title.split(':', 1)[0]!;

/**
 * What's wrong with a part, in the words of its first issue; its own documents' when it has none. An
 * issue counts since it began, not over the map's window, so an error is only named here.
 */
export const troubleOf = (id: string, figures: MapFigures): Line | undefined => {
  const issue = figures.issues.get(id)?.find((each) => each.kind !== 'alert');
  if (issue !== undefined) {
    if (issue.kind === 'dead') return { bits: [plural(issue.count ?? 1, 'dead letter')], tone: 'bad' };
    return { bits: [nameOf(issue)], tone: 'warn' };
  }
  const incomplete = figures.incomplete.get(id);
  return incomplete === undefined
    ? undefined
    : {
        bits: [{ code: incomplete.name }, 'has no', { code: incomplete.fields[0] ?? '' }],
        tone: 'warn',
      };
};

/** Whether an alert rule about it is firing. */
export const isFiring = (id: string, figures: MapFigures): boolean =>
  figures.issues.get(id)?.some((issue) => issue.status === 'firing') === true;

/** The lines under a part's name. */
export const linesOf = (node: MapNode, lens: Lens, figures: MapFigures): ReadonlyArray<Line> => {
  const into = figures.wires.filter((wire) => wire.to === node.id);
  const calls = into.reduce((n, wire) => n + wire.calls, 0);
  if (lens === 'cost') {
    if (node.type === 'host') return [line('Not on this bill')];
    if (figures.cost === undefined) return [];
    // Visitors cost what the edge does, which says it.
    if (node.type === 'visitors') return [];
    const usd = figures.cost.nodes.get(node.id) ?? 0;
    return [{ bits: [strong(mapUsd(usd))], share: costShare(usd, figures.cost.total) }];
  }
  switch (node.type) {
    case 'visitors': {
      const events = figures.pageErrors?.events ?? 0;
      const page = figures.pageErrors?.page;
      if (lens === 'errors')
        return figures.pageErrors === undefined
          ? []
          : [
              { bits: [strong(fmtNum(events)), events === 1 ? 'JS error' : 'JS errors'] },
              ...some(page === undefined ? undefined : line('on', { code: page })),
            ];
      if (lens === 'latency')
        return some(figures.lcp === undefined ? undefined : line('LCP', strong(fmtMs(figures.lcp))));
      return [
        ...(figures.visiting
          ? [
              { ...line('000 visitors'), reading: true as const },
              { ...line('0 online'), reading: true as const },
            ]
          : figures.visitors === undefined
            ? some(
                figures.edge === undefined
                  ? undefined
                  : line(strong(fmtNum(figures.edge.requests)), 'requests'),
              )
            : [
                line(strong(fmtNum(figures.visitors.visitors)), 'visitors'),
                line(strong(fmtNum(figures.visitors.live)), 'online'),
              ]),
        ...some(events === 0 ? undefined : { bits: [plural(events, 'JS error')], tone: 'warn' }),
      ];
    }
    case 'edge': {
      const { edge } = figures;
      const hit = edge === undefined || edge.requests === 0 ? undefined : edge.hits / edge.requests;
      const cached = hit === undefined ? undefined : line('Cache hit', strong(fmtPct(hit)));
      if (lens === 'errors')
        return [
          ...some(
            figures.requests === 0
              ? undefined
              : line('5xx', strong(fmtPct(figures.failed / figures.requests))),
          ),
          ...some(
            figures.denied === undefined ? undefined : line(strong(fmtNum(figures.denied)), 'rate-limited'),
          ),
        ];
      if (lens === 'latency') return some(cached);
      return [
        ...some(
          figures.checking
            ? { ...line('Uptime', '100%'), reading: true as const }
            : figures.uptime === undefined
              ? undefined
              : line('Uptime', strong(uptimeWords(figures.uptime))),
        ),
        ...some(cached),
      ];
    }
    case 'job': {
      const { kind, name } = parseNodeId(node.id)!;
      const job = figures.jobs?.get(node.id);
      const runs = job === undefined ? 0 : job.ok + job.error;
      if (figures.jobs === undefined) return [];
      if (lens === 'latency')
        return [job?.p95 == null ? line('No runs') : line('p95', strong(fmtMs(job.p95)))];
      if (lens === 'errors')
        return [line(strong(fmtNum(job?.error ?? 0)), runs === 0 ? 'failed' : `failed of ${fmtNum(runs)}`)];
      const schedule = kind === 'cron' ? figures.schedules.get(name) : undefined;
      if (schedule !== undefined) return [scheduleLine(schedule)];
      return [
        line(
          strong(fmtNum(runs)),
          `${runs === 1 ? 'run' : 'runs'}${job?.error ? ` · ${fmtNum(job.error)} failed` : ''}`,
        ),
      ];
    }
    case 'host': {
      const said = statusWords(into);
      const failing = said !== undefined && into.some(isFailing);
      if (lens === 'latency') return some(averageLine(into));
      return failing || (lens === 'errors' && said !== undefined)
        ? [{ bits: [said, `of ${fmtNum(calls)}`], tone: failing ? 'bad' : undefined }]
        : lens === 'errors'
          ? [line(strong('0'), 'errors')]
          : [line(strong(fmtNum(calls)), calls === 1 ? 'call' : 'calls')];
    }
    case 'collection':
    case 'store':
    case 'channel':
    case 'email': {
      if (lens === 'latency') return some(averageLine(into));
      if (lens === 'errors') {
        const errors = into.reduce((n, wire) => n + wire.errors, 0);
        return [line(strong(fmtNum(errors)), errors === 1 ? 'error' : 'errors')];
      }
      const { name } = parseNodeId(node.id)!;
      if (node.type === 'collection') {
        const size = figures.collections?.get(name);
        return some(
          size === undefined
            ? undefined
            : line(
                strong(`${size.exact ? '' : '~'}${fmtCount(size.documents)}`),
                `${size.documents === 1 ? 'doc' : 'docs'} · ${size.exact ? '' : '~'}${fmtBytes(size.bytes)}`,
              ),
        );
      }
      if (node.type === 'store') {
        const size = figures.stores?.get(name);
        return some(
          size === undefined
            ? undefined
            : line(
                strong(size.files.toLocaleString('en')),
                `${size.files === 1 ? 'file' : 'files'} · ${fmtBytes(size.bytes)}`,
              ),
        );
      }
      return [line(strong(fmtNum(calls)), node.type === 'email' ? 'sent' : 'published')];
    }
    case 'server':
    case 'route':
    default:
      return [];
  }
};

/** What a call to it took, on average: tallies keep how long calls took in all, not each one. */
export const averageOf = (wires: ReadonlyArray<MapWire>): number | undefined => {
  const timed = wires.filter((wire) => wire.ms !== undefined);
  const calls = timed.reduce((n, wire) => n + wire.calls, 0);
  return calls === 0 ? undefined : timed.reduce((n, wire) => n + (wire.ms ?? 0), 0) / calls;
};
const averageLine = (wires: ReadonlyArray<MapWire>): Line => {
  const average = averageOf(wires);
  return average === undefined ? line('No calls') : line(strong(fmtMs(average)), 'a call');
};

/** The server's three figures. A failing one has its dot beside its label. */
export const serverFigures = (
  lens: Lens,
  figures: MapFigures,
): ReadonlyArray<{ readonly label: string; readonly value: string; readonly tone?: 'bad' | undefined }> => {
  const { requests, failed, latency, cost } = figures;
  const rate = requests === 0 ? 0 : failed / requests;
  const none = '—';
  switch (lens) {
    case 'errors': {
      const failing = [...figures.routes.values()].filter((r) => r.s5xx > 0).length;
      return [
        { label: '5xx', value: fmtPct(rate), tone: rate >= 0.01 ? 'bad' : undefined },
        { label: 'Errors', value: fmtNum(failed) },
        { label: 'With errors', value: plural(failing, 'route') },
      ];
    }
    case 'latency':
      return (['p50', 'p95', 'p99'] as const).map((p) => ({
        label: p,
        value: latency?.[p] == null ? none : fmtMs(latency[p]),
      }));
    case 'cost': {
      const usd = cost === undefined ? undefined : serverCost(cost.nodes);
      return [
        { label: 'Month', value: usd === undefined ? none : mapUsd(usd) },
        { label: 'Requests', value: fmtNum(requests) },
        {
          label: 'Share',
          value: usd === undefined || cost === undefined ? none : fmtPct(costShare(usd, cost.total), 0),
        },
      ];
    }
    case 'traffic':
    default:
      return [
        { label: 'Requests', value: fmtNum(requests) },
        { label: 'Rate', value: rateWords(requests, figures.minutes) },
        { label: '5xx', value: fmtPct(rate), tone: rate >= 0.01 ? 'bad' : undefined },
      ];
  }
};
export const serverCost = (nodes: ReadonlyMap<string, number>): number =>
  [...nodes].reduce((n, [id, usd]) => (id.startsWith('route:') ? n + usd : n), 0);

/** A route's figure at the end of its row. */
export const routeFigure = (
  route: MapNode,
  folded: ReadonlyArray<string>,
  lens: Lens,
  figures: MapFigures,
): { readonly text: string; readonly tone?: 'bad' | 'warn' | undefined; readonly dot?: true } => {
  const ids = route.id === MORE_ROUTES ? folded : [route.id];
  const stats = ids.flatMap((id) => figures.routes.get(id) ?? []);
  const req = stats.reduce((n, r) => n + r.req, 0);
  const s5xx = stats.reduce((n, r) => n + r.s5xx, 0);
  const failing = req > 0 && s5xx / req >= 0.01;
  switch (lens) {
    case 'errors': {
      // Errors a route caught, or that ended no request with a 5xx.
      const errors = ids
        .flatMap((id) => figures.issues.get(id) ?? [])
        .filter((issue) => issue.kind === 'error');
      if (s5xx === 0 && errors.length > 0)
        return {
          text: errors.length === 1 ? nameOf(errors[0]!) : `${errors.length} open errors`,
          tone: 'warn',
        };
      return s5xx === 0
        ? { text: '0' }
        : { text: `${fmtPct(s5xx / req)} 5xx`, tone: failing ? 'bad' : undefined };
    }
    case 'latency': {
      if (route.id === MORE_ROUTES) return { text: '' };
      const p95 = stats[0]?.p95 ?? null;
      return { text: fmtMs(p95), tone: p95 !== null && p95 >= 1000 ? 'warn' : undefined };
    }
    case 'cost':
      return figures.cost === undefined
        ? { text: '' }
        : { text: mapUsd(ids.reduce((n, id) => n + (figures.cost?.nodes.get(id) ?? 0), 0)) };
    case 'traffic':
    default:
      return { text: rateWords(req, figures.minutes), ...(failing ? { dot: true } : {}) };
  }
};

const VERB = { read: 'read', write: 'write', send: 'send', call: 'fetch' } as const;

/** What a wire says along it; nothing in the cost lens, where a call has no price of its own. */
export const wireWords = (
  wire: MapWire,
  lens: Lens,
  figures: Pick<MapFigures, 'minutes' | 'tallied'>,
): string | undefined => {
  if (lens === 'cost') return undefined;
  const said = wire.errors > 0 ? statusWords([wire]) : undefined;
  if (isFailing(wire) && wire.uses.length > 0) return said;
  if (lens === 'errors') return said;
  if (lens === 'latency') {
    const average = averageOf([wire]);
    return average === undefined ? undefined : `${fmtMs(average)} a call`;
  }
  if (wire.hits !== undefined) return `${fmtPct(wire.hits / wire.calls)} from cache`;
  const verbs = [...new Set(wire.uses.map((use) => VERB[use.mode]))].join(', ');
  return `${verbs === '' ? '' : `${verbs} `}${callRate(wire, figures)}`;
};

/** A wire's calls as a rate: what's tallied over its own time, requests over the window. */
export const callRate = (wire: MapWire, figures: Pick<MapFigures, 'minutes' | 'tallied'>): string =>
  rateWords(wire.calls, wire.uses.length > 0 || wire.hits !== undefined ? figures.tallied : figures.minutes);

/**
 * A wire's width in the traffic lens: its calls, 1px to 6px by their square root, so area grows with them.
 */
export const wireWidth = (wire: MapWire, lens: Lens, most: number): number =>
  lens === 'traffic' && most > 0 ? 1 + 5 * Math.sqrt(wire.calls / most) : 1.5;
