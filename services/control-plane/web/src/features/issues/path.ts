/**
 * Where an issue happens, as a short path through the stage's map: what calls
 * the place, the place, and the one thing it calls that says most (the call
 * that fails there, else the one the error names, else what it reads most).
 * Made of the call tallies alone (`uses.ts` in core); a page's error starts at
 * the page and follows the call its view made last (`viewCall`).
 */
import {
  type Issue,
  type IssueDetail,
  parseNodeId,
  type TelemetryEvent,
  type Use,
} from '@ericminassian/platform-core';
import { fmtMs, fmtNum } from '#domain/format';
import { countWords } from '#domain/issues';
import { nodeWords } from '#domain/nodes';
import type { IconName } from '#ui/icons';

export interface PathNode {
  readonly key: string;
  readonly icon: IconName;
  readonly name: string;
  /** The name is an identifier. */
  readonly mono: boolean;
  readonly sub?: string | undefined;
  /** What goes wrong there, in red. */
  readonly alert?: string | undefined;
  /** It isn't there: a secret nothing sets. */
  readonly missing?: boolean | undefined;
  /** The node of the map it is, when the map has it. */
  readonly node?: string | undefined;
}

/** From one node to the next: what the call is, red when it's the one that fails. */
export interface PathHop {
  readonly label?: string | undefined;
  readonly bad?: boolean | undefined;
}

export interface PathStep {
  /** How it's reached; none for the first. */
  readonly hop?: PathHop | undefined;
  readonly node: PathNode;
}

/** A call the page that threw had made: a route, and whether it failed. */
export interface ViewCall {
  readonly route: string;
  readonly method: string;
  readonly failed: boolean;
  /** What a failed one said: `502`, `network`. */
  readonly said?: string | undefined;
}

/** The tallies' window (`IssueDetail.uses`), in minutes. */
const DAY_MINUTES = 24 * 60;

const HOP: Readonly<Record<Use['mode'], string>> = {
  read: 'read',
  write: 'write',
  send: 'send',
  call: 'fetch',
};

const perMinute = (calls: number): string => {
  const rate = calls / DAY_MINUTES;
  return rate >= 10
    ? `${fmtNum(Math.round(rate))}/min`
    : rate >= 0.1
      ? `${rate.toFixed(1)}/min`
      : '< 0.1/min';
};

const averageOf = (use: Use): string | undefined =>
  use.calls === 0 ? undefined : `${fmtMs(use.ms / use.calls)} average`;

/** What a failing call failed with: `429 × 26`, or how many of it failed. */
const failedWith = (use: Use): string => {
  const [worst] = Object.entries(use.status ?? {}).toSorted(([, a], [, b]) => b - a);
  return worst === undefined ? `${fmtNum(use.errors)} failed` : `${worst[0]} × ${fmtNum(worst[1])}`;
};

/** The part a use goes to: its name, what it is and how long it takes. */
const calleeOf = (use: Use): PathNode => {
  const words = nodeWords(use.to);
  const { what } = words;
  return {
    key: use.to,
    icon: words.icon,
    name: words.name,
    mono: words.plain !== true && !use.to.startsWith('host:'),
    sub: [what, averageOf(use)].filter((part) => part !== undefined).join(' · '),
    node: use.to,
  };
};

/**
 * The call out of `where` that says most. An alert is about the ones that fail; an error or a dead
 * letter only when it names what it called, as another call failing there isn't its own.
 */
const calledOf = ({ issue, error }: IssueDetail, from: ReadonlyArray<Use>): Use | undefined => {
  // What it said, not where it was thrown: `src/sources/fetch.ts` is no call to `sources`.
  const text = `${issue.title} ${error?.message ?? ''}`;
  const named = from.find((use) => {
    const name = parseNodeId(use.to)?.name ?? '';
    return name !== '' && text.includes(name);
  });
  const failing =
    issue.kind === 'alert'
      ? from.filter((use) => use.errors > 0).toSorted((a, b) => b.errors - a.errors)[0]
      : undefined;
  const read = from.filter((use) => use.mode === 'read').toSorted((a, b) => b.calls - a.calls)[0];
  return failing ?? named ?? read ?? from.toSorted((a, b) => b.calls - a.calls)[0];
};

const out = (issue: Issue, use: Use | undefined): ReadonlyArray<PathStep> => {
  if (use === undefined) return [];
  const mode = HOP[use.mode];
  const bad = use.errors > 0 && issue.status !== 'resolved';
  return [
    {
      hop: { label: bad ? `${mode} · ${failedWith(use)}` : mode, bad },
      node: calleeOf(use),
    },
  ];
};

/** What went wrong at the place, in a few words: `TimeoutError × 6`, `57 failed runs`, `1 dead letter`. */
const wrongAt = (detail: IssueDetail): string | undefined => {
  const { issue, error } = detail;
  if (issue.status === 'resolved') return undefined;
  if (error !== undefined) return `${error.name} × ${fmtNum(error.count)}`;
  return countWords(issue);
};

const edge = (host: string | undefined): PathNode => ({
  key: 'edge',
  icon: 'globe',
  name: 'Edge',
  mono: false,
  sub: host,
});

const place = (id: string, detail: IssueDetail): PathNode => {
  const words = nodeWords(id);
  return {
    key: id,
    icon: words.icon,
    name: words.name,
    mono: words.plain !== true,
    sub: words.what,
    alert: wrongAt(detail),
    node: id,
  };
};

/** What a rule watches that visitors' browsers send. */
const OF_BROWSERS: ReadonlySet<string> = new Set([
  'sessions',
  'browser_views',
  'browser_errors',
  'failed_calls',
  'vitals',
  'events',
]);

export const pathOf = (options: {
  readonly detail: IssueDetail;
  /** What the stage answers on. */
  readonly host: string | undefined;
  /** For a page's error: the call its view made last, and what that route calls. */
  readonly viewCall?: ViewCall | undefined;
  readonly viewUses?: ReadonlyArray<Use> | undefined;
}): ReadonlyArray<PathStep> => {
  const { detail, host, viewCall } = options;
  const { issue, uses, rule } = detail;
  const { where } = issue;
  const server: PathNode = {
    key: 'server',
    icon: 'server',
    name: 'Server',
    mono: false,
    sub: issue.stage,
  };
  if (issue.kind === 'secret')
    return [
      { node: server },
      {
        hop: { label: 'secret', bad: issue.status !== 'resolved' },
        node: {
          key: 'secret',
          icon: 'key-round',
          name: issue.title,
          mono: true,
          missing: issue.status !== 'resolved',
          ...(issue.status === 'resolved'
            ? { sub: `set on ${issue.stage}` }
            : { alert: `not set on ${issue.stage}` }),
        },
      },
    ];
  if (issue.kind === 'down')
    return [
      { node: edge(host) },
      {
        hop: { label: 'GET', bad: issue.status !== 'resolved' },
        node: { ...server, ...(issue.status === 'resolved' ? {} : { alert: 'not answering' }) },
      },
    ];
  // A rule over every request.
  if (where === 'route')
    return [{ node: edge(host) }, { hop: {}, node: { ...server, alert: wrongAt(detail) } }];
  const visitors: PathNode = {
    key: 'visitors',
    icon: 'users',
    name: 'Visitors',
    mono: false,
    sub: where === undefined ? 'browser' : `browser · ${where.slice('page:'.length)}`,
    alert: wrongAt(detail),
  };
  // A rule over what browsers send, or what the app counts itself: no one place in it.
  if (where === undefined)
    return [
      { node: OF_BROWSERS.has(rule?.query.metric ?? '') ? visitors : { ...server, alert: wrongAt(detail) } },
    ];
  if (where.startsWith('page:')) {
    if (viewCall === undefined) return [{ node: visitors }];
    const id = `route:${viewCall.method} ${viewCall.route}`;
    const from = (options.viewUses ?? []).filter((use) => use.from === id);
    return [
      { node: visitors },
      { hop: { label: viewCall.method }, node: edge(host) },
      {
        hop: viewCall.failed ? { label: viewCall.said ?? 'failed', bad: true } : {},
        node: { key: id, icon: 'route', name: `${viewCall.method} ${viewCall.route}`, mono: true, node: id },
      },
      ...out(
        issue,
        from.filter((use) => use.mode === 'read').toSorted((a, b) => b.calls - a.calls)[0] ?? from[0],
      ),
    ];
  }
  const from = uses.filter((use) => use.from === where);
  const [caller] = uses.filter((use) => use.to === where).toSorted((a, b) => b.calls - a.calls);
  const node = parseNodeId(where);
  const before: PathNode | undefined =
    node?.kind === 'route'
      ? edge(host)
      : caller === undefined
        ? undefined
        : (() => {
            const words = nodeWords(caller.from);
            return {
              key: caller.from,
              icon: words.icon,
              name: words.name,
              mono: words.plain !== true,
              sub: perMinute(caller.calls),
              node: caller.from,
            };
          })();
  const method = node?.kind === 'route' ? node.name.split(' ')[0] : undefined;
  return [
    ...(before === undefined ? [] : [{ node: before }]),
    {
      ...(before === undefined
        ? {}
        : { hop: { label: method ?? (caller === undefined ? undefined : HOP[caller.mode]) } }),
      node: place(where, detail),
    },
    ...out(issue, calledOf(detail, from)),
  ];
};

/**
 * The call a page had made when it threw: the last that failed, else the last that answered, of the
 * view the error happened in. Undefined when the page called nothing first.
 */
export const viewCallOf = (
  events: ReadonlyArray<TelemetryEvent>,
  view: string | undefined,
  before: number,
): ViewCall | undefined => {
  const calls = events
    .filter((e) => e.ts <= before && (e.t === 'call' ? view === undefined || e.view === view : e.t === 'req'))
    .toSorted((a, b) => b.ts - a.ts)
    .flatMap((e): ViewCall[] =>
      e.t === 'req'
        ? [
            {
              route: e.route,
              method: e.method,
              failed: e.status >= 500,
              ...(e.status >= 500 ? { said: String(e.status) } : {}),
            },
          ]
        : e.t === 'call'
          ? [
              {
                route: e.route,
                method: e.method,
                failed: true,
                said: e.status >= 400 ? String(e.status) : 'no answer',
              },
            ]
          : [],
    );
  return calls.find((call) => call.failed) ?? calls[0];
};
