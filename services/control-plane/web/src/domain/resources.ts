/**
 * What a stage is made of, a row each: what `plat.config.ts` declares (the collections its code
 * defines among it), how much each holds, and its last 24 hours of use. A figure still being read
 * is undefined, one that couldn't be is null, so neither is ever drawn as zero.
 */
import {
  type AnalyticsResponse,
  type DataCollections,
  type DeadLettersResponse,
  type FlagsResponse,
  type Issue,
  type JobsResponse,
  type LimitStats,
  nodeId,
  type ResolvedManifest,
  type StorageUsageResponse,
  type UsesResponse,
  type VitalsResponse,
} from '@ericminassian/platform-core';
import type { IconName } from '#ui/icons';
import type { Said } from './activity.ts';
import { fmtVital } from './analytics.ts';
import { flagValue } from './compare.ts';
import { counted, fmtBytes, fmtMs, fmtNum, fmtPct, plural } from './format.ts';
import { nodeWords } from './nodes.ts';
import { runsAhead } from './schedule.ts';

/** What was read: undefined while it's being, null when it couldn't be. */
export type ReadOr<A> = A | undefined | null;

export interface ResourceReads {
  readonly manifest: ResolvedManifest;
  readonly collections: ReadOr<DataCollections>;
  readonly storage: ReadOr<StorageUsageResponse>;
  readonly uses: ReadOr<UsesResponse>;
  readonly jobs: ReadOr<JobsResponse>;
  readonly letters: ReadOr<DeadLettersResponse>;
  readonly flags: ReadOr<FlagsResponse>;
  readonly limits: ReadOr<ReadonlyArray<LimitStats>>;
  readonly visitors: ReadOr<AnalyticsResponse>;
  readonly vitals: ReadOr<VitalsResponse>;
  /** The app's open issues: a part an alert is firing about says so. */
  readonly issues: ReadonlyArray<Issue>;
  readonly now: number;
  /** A moment as a clock, in the reader's zone. */
  readonly clock: (at: number) => string;
}

export type ResourceGroup = 'Data' | 'Jobs' | 'Messaging' | 'Product';

export interface Resource {
  /** Its node on the map (`uses.ts`), or the page's own name for what isn't one: `flags`, `analytics`. */
  readonly id: string;
  readonly icon: IconName;
  readonly name: string;
  /** Its name is a word, not an identifier. */
  readonly plain?: true;
  readonly kind: string;
  /** What it holds, or did: "48,210 documents · 61.4 MB". */
  readonly figure: ReadOr<ReadonlyArray<Said>>;
  /** How it was used: "2.04M reads · 95.1K writes". Empty for a part whose figure says it all. */
  readonly use: ReadOr<string>;
  /** A document without a field its collection requires. */
  readonly incomplete?: { readonly document: string; readonly field: string } | undefined;
  readonly firing: boolean;
}

const joined = (...words: ReadonlyArray<string | undefined>) =>
  words.filter((word) => word !== undefined && word !== '').join(' · ');

/** `of(value)` once it's read; what's still being read, or couldn't be, stays so. */
const read = <A, B>(value: ReadOr<A>, of: (value: A) => B): ReadOr<B> => {
  if (value === undefined) return undefined;
  return value === null ? null : of(value);
};

/** What was asked of a part over the day, by what the call did. */
const callsTo = (uses: UsesResponse, id: string) => {
  const calls = { read: 0, write: 0, send: 0 };
  for (const use of uses.uses)
    if (use.to === id && (use.mode === 'read' || use.mode === 'write' || use.mode === 'send'))
      calls[use.mode] += use.calls;
  return calls;
};

/** An SDK from before calls were counted leaves no tally, which isn't none. */
const NOT_COUNTED = 'Not counted';

const readsAndWrites = (uses: UsesResponse, id: string): string => {
  if (!uses.sdk.counts) return NOT_COUNTED;
  const calls = callsTo(uses, id);
  return (
    joined(
      calls.read === 0 ? undefined : plural(calls.read, 'read'),
      calls.write === 0 ? undefined : plural(calls.write, 'write'),
    ) || 'Not used'
  );
};

/** When a cron next runs; undefined for `rate(…)`, which counts from when it was made. */
export const nextRun = (schedule: string, timezone: string | undefined, now: number): number | undefined =>
  runsAhead(schedule, timezone, now, 1)[0];

const data = (reads: ResourceReads): ReadonlyArray<Resource> => {
  const { collections, storage, uses, manifest } = reads;
  const about = (id: string) => ({ id, icon: nodeWords(id).icon, firing: isFiring(reads.issues, id) });
  return [
    ...(collections?.collections ?? []).map((c): Resource => {
      const id = nodeId('collection', c.name);
      const size = c.size ?? { documents: c.sampled, bytes: undefined, exact: true };
      const field = c.incomplete?.fields[0];
      return {
        ...about(id),
        name: c.name,
        kind: 'collection',
        figure: [
          joined(
            `${size.exact ? '' : '~'}${counted(size.documents, 'document')}`,
            size.bytes === undefined ? undefined : `${size.exact ? '' : '~'}${fmtBytes(size.bytes)}`,
          ),
        ],
        use: read(uses, (all) => readsAndWrites(all, id)),
        incomplete:
          c.incomplete === undefined || field === undefined
            ? undefined
            : { document: c.incomplete.name, field },
      };
    }),
    ...manifest.storage.map((name): Resource => {
      const id = nodeId('store', name);
      const open = manifest.storageOptions[name]?.public === true;
      return {
        ...about(id),
        name,
        kind: `store · ${open ? 'public' : 'private'}`,
        figure: read(storage, ({ stores }) => {
          const total = stores.find((s) => s.store === name)?.total;
          return total === undefined || total.files === 0
            ? ['No files yet']
            : [`${total.exact ? '' : 'over '}${counted(total.files, 'file')} · ${fmtBytes(total.bytes)}`];
        }),
        use: read(uses, (all) => {
          // The edge answers for a public store's files, so what's read of it is told there.
          const edge = open ? all.edge.stores.find((s) => s.store === name) : undefined;
          return edge === undefined || edge.requests === 0
            ? readsAndWrites(all, id)
            : `${plural(edge.requests, 'read')} · ${fmtPct(edge.hits / edge.requests, 0)} cached`;
        }),
      };
    }),
  ];
};

const jobs = (reads: ResourceReads): ReadonlyArray<Resource> => {
  const { manifest, jobs: stats, letters, issues, now, clock } = reads;
  const declared = [
    ...Object.keys(manifest.queues).map((name) => ({ kind: 'queue' as const, name })),
    ...manifest.events.map((name) => ({ kind: 'event' as const, name })),
    ...Object.keys(manifest.crons).map((name) => ({ kind: 'cron' as const, name })),
  ];
  return declared.map(({ kind, name }): Resource => {
    const id = nodeId(kind, name);
    const cron = kind === 'cron' ? manifest.crons[name] : undefined;
    const next = cron === undefined ? undefined : nextRun(cron.schedule, cron.timezone, now);
    const job = stats?.jobs.find((each) => each.kind === kind && each.name === name);
    // Dead letters are an extra on the line: it needn't wait for them, nor go without.
    const dead = letters?.items.filter((each) => each.kind === kind && each.name === name).length ?? 0;
    return {
      id,
      icon: nodeWords(id).icon,
      name,
      kind: cron === undefined ? kind : `cron · ${cron.schedule}`,
      firing: isFiring(issues, id),
      figure: read(stats, () => {
        const runs = job === undefined ? 0 : job.ok + job.error;
        return [
          joined(
            runs === 0 && cron !== undefined ? undefined : plural(runs, 'run'),
            runs === 0 || (cron !== undefined && job?.error === 0)
              ? undefined
              : `${fmtNum(job?.error ?? 0)} failed`,
            dead === 0 ? undefined : plural(dead, 'dead letter'),
            next === undefined ? undefined : `next at ${clock(next)}`,
          ) || 'No runs',
        ];
      }),
      use: read(stats, () => (job?.p95 == null ? '' : `p95 ${fmtMs(job.p95)}`)),
    };
  });
};

const messaging = ({ manifest, uses, issues }: ResourceReads): ReadonlyArray<Resource> => [
  ...(manifest.email === undefined
    ? []
    : [
        {
          id: nodeId('email', ''),
          icon: 'mail' as const,
          name: 'Email',
          plain: true as const,
          kind: `up to ${fmtNum(manifest.email.dailyLimit)} a day`,
          figure: read(uses, (all) => [
            all.sdk.counts ? `${fmtNum(callsTo(all, nodeId('email', '')).send)} sent` : NOT_COUNTED,
          ]),
          use: '',
          firing: isFiring(issues, nodeId('email', '')),
        },
      ]),
  ...(manifest.realtime?.channels ?? []).map((name): Resource => {
    const id = nodeId('channel', name);
    return {
      id,
      icon: nodeWords(id).icon,
      name,
      kind: 'channel',
      figure: read(uses, (all) => [all.sdk.counts ? plural(callsTo(all, id).send, 'message') : NOT_COUNTED]),
      use: '',
      firing: isFiring(issues, id),
    };
  }),
];

const product = (reads: ResourceReads): ReadonlyArray<Resource> => {
  const { manifest, flags, limits, visitors, vitals } = reads;
  const names = Object.keys(manifest.flags);
  return [
    ...(names.length === 0
      ? []
      : [
          {
            id: 'flags',
            icon: 'flag' as const,
            name: 'Flags',
            plain: true as const,
            kind: `${names.length} declared`,
            figure: read(flags, (all) =>
              names.flatMap((name, i): ReadonlyArray<Said> => {
                const state = all.flags.find((flag) => flag.name === name)?.state;
                const value = state === undefined ? 'off' : flagValue(state);
                return [...(i === 0 ? [] : [' · ']), { id: name }, ` ${value}`];
              }),
            ),
            use: '',
            firing: false,
          },
        ]),
    // A limit is declared where the code checks it, so the ones there are have been checked.
    ...(limits ?? []).map((limit) => ({
      id: `limit:${limit.name}`,
      icon: 'gauge' as const,
      name: limit.name,
      kind: 'rate limit',
      figure: [`${fmtNum(limit.allowed)} allowed · ${fmtNum(limit.denied)} denied`],
      use: '',
      firing: false,
    })),
    ...(manifest.analytics === undefined
      ? []
      : [
          {
            id: 'analytics',
            icon: 'chart-column' as const,
            name: 'Analytics',
            plain: true as const,
            kind: 'browser',
            figure: read(visitors, (seen) => {
              const lcp = vitals?.vitals.find((each) => each.vital === 'lcp')?.p75;
              return [
                joined(
                  plural(seen.totals.visitors, 'visitor'),
                  lcp == null ? undefined : `LCP ${fmtVital('lcp', lcp)} at p75`,
                ),
              ];
            }),
            use: '',
            firing: false,
          },
        ]),
  ];
};

const isFiring = (issues: ReadonlyArray<Issue>, id: string): boolean =>
  issues.some((issue) => issue.status === 'firing' && issue.where === id);

/** The parts by what they're for, in the order the navigation lists their pages. */
export const resourcesOf = (
  reads: ResourceReads,
): ReadonlyArray<{ readonly group: ResourceGroup; readonly rows: ReadonlyArray<Resource> }> =>
  [
    { group: 'Data' as const, rows: data(reads) },
    { group: 'Jobs' as const, rows: jobs(reads) },
    { group: 'Messaging' as const, rows: messaging(reads) },
    { group: 'Product' as const, rows: product(reads) },
  ].filter(({ rows }) => rows.length > 0);
