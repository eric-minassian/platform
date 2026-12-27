/**
 * What the map draws: the parts a stage's live deployment declares and those its calls name, in
 * five lanes (visitors, the edge, the server and its routes, jobs, data), and the calls between them
 * as wires, added up by pair. Pure: the page hands it what it read.
 */
import { nodeId, parseNodeId, type ResolvedManifest, type Use } from '@ericminassian/platform-core';
import { channelCovers, nodeWords } from '#domain/nodes';
import type { IconName } from '#ui/icons';

export const LANES = ['visitors', 'edge', 'server', 'jobs', 'data'] as const;
export type Lane = (typeof LANES)[number];

export const VISITORS = 'visitors';
export const EDGE = 'edge';
export const SERVER = 'server';
/** The row that stands for the routes past those drawn. */
export const MORE_ROUTES = 'routes';
/** The node that stands for the hosts past those drawn, as a line's tally folds those it has no room for. */
export const OTHER_HOSTS = 'host:*';

/** The routes drawn before the rest fold into a row, and the hosts before they fold into a node. */
const ROUTES_DRAWN = 12;
const HOSTS_DRAWN = 6;

export type NodeType =
  | 'visitors'
  | 'edge'
  | 'server'
  | 'route'
  | 'job'
  | 'collection'
  | 'store'
  | 'channel'
  | 'email'
  | 'host';

export interface MapNode {
  readonly id: string;
  readonly lane: Lane;
  readonly type: NodeType;
  readonly name: string;
  /** An identifier, set in mono in the inspector. */
  readonly mono: boolean;
  /** What it says it is beside its name: "queue", "public store". */
  readonly what: string | undefined;
  readonly icon: IconName;
  /** Named by calls alone: the live config doesn't declare it. */
  readonly undeclared?: true;
}

/** Calls from one part to another, every mode of them together. */
export interface MapWire {
  /** `from>to`, as `item` in the address names two parts. */
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly calls: number;
  readonly errors: number;
  /** Ms the calls took, summed; undefined where nobody times them (visitors to the edge). */
  readonly ms: number | undefined;
  /** By mode, the most called first. */
  readonly uses: ReadonlyArray<Use>;
  /** For a public store: of its requests at the edge, those its cache answered. */
  readonly hits?: number;
}

export interface MapGraph {
  readonly lanes: ReadonlyArray<Lane>;
  /** Everything but the routes, which are rows of the server. */
  readonly nodes: ReadonlyArray<MapNode>;
  readonly routes: ReadonlyArray<MapNode>;
  /** The routes and hosts folded into one row, or one node. */
  readonly foldedRoutes: ReadonlyArray<string>;
  readonly foldedHosts: ReadonlyArray<string>;
  readonly wires: ReadonlyArray<MapWire>;
}

export interface GraphInput {
  /** Undefined for a stage with nothing live, or a deployment too old to have kept its config. */
  readonly manifest: ResolvedManifest | undefined;
  readonly routes: ReadonlyArray<{
    readonly method: string;
    readonly route: string;
    readonly req: number;
    readonly s5xx: number;
  }>;
  readonly jobs: ReadonlyArray<{ readonly kind: string; readonly name: string }>;
  /** Collections with documents, which no config lists. */
  readonly collections: ReadonlyArray<string>;
  readonly uses: ReadonlyArray<Use>;
  readonly edge: {
    readonly requests: number;
    readonly stores: ReadonlyArray<{
      readonly store: string;
      readonly requests: number;
      readonly hits: number;
    }>;
  };
  /** Parts in the order they were first drawn: they keep it as their figures change (`orderOf`). */
  readonly order?: ReadonlyArray<string> | undefined;
}

const JOBS = new Set(['queue', 'event', 'cron', 'invoke']);

/** As ordered before, then by `figure`, the most first, then by id: the same input, the same order. */
const keptOrder = (order: ReadonlyArray<string> | undefined, figure: (id: string) => number) => {
  const at = new Map(order?.map((id, i) => [id, i]));
  return (a: string, b: string) =>
    (at.get(a) ?? Number.POSITIVE_INFINITY) === (at.get(b) ?? Number.POSITIVE_INFINITY)
      ? figure(b) - figure(a) || (a < b ? -1 : 1)
      : (at.get(a) ?? Number.POSITIVE_INFINITY) - (at.get(b) ?? Number.POSITIVE_INFINITY);
};

const partNode = (id: string, input: GraphInput, declared: boolean): MapNode | undefined => {
  const node = parseNodeId(id);
  if (node === undefined) return undefined;
  const words = nodeWords(id);
  const base = {
    id,
    name: words.name,
    mono: words.plain === undefined,
    what: words.what,
    icon: words.icon,
    ...(declared ? {} : { undeclared: true as const }),
  };
  switch (node.kind) {
    case 'queue':
    case 'event':
    case 'cron':
    case 'invoke':
      return { ...base, lane: 'jobs', type: 'job' };
    case 'store': {
      const options = input.manifest?.storageOptions[node.name];
      return {
        ...base,
        lane: 'data',
        type: 'store',
        what: options === undefined ? 'store' : options.public ? 'public store' : 'private store',
      };
    }
    case 'collection':
    case 'channel':
      return { ...base, lane: 'data', type: node.kind };
    case 'email':
      return { ...base, lane: 'data', type: 'email' };
    case 'host':
      return {
        ...base,
        lane: 'data',
        type: 'host',
        icon: 'cloud',
        ...(id === OTHER_HOSTS ? { name: 'Other hosts', mono: false } : {}),
      };
    case 'route':
      return { ...base, lane: 'server', type: 'route', what: undefined };
    default:
      return undefined;
  }
};

export function mapGraph(input: GraphInput): MapGraph {
  const { manifest, uses, order } = input;
  const channels = manifest?.realtime?.channels ?? [];
  /** The part a call was made to, as the map draws it: a channel's declared pattern, a host's own name. */
  const drawnAs = (id: string): string => {
    const node = parseNodeId(id);
    const pattern =
      node?.kind === 'channel' ? channels.find((each) => channelCovers(each, node.name)) : undefined;
    return pattern === undefined ? id : nodeId('channel', pattern);
  };

  // Routes: those with requests and those whose calls name them.
  const requests = new Map(input.routes.map((r) => [nodeId('route', `${r.method} ${r.route}`), r.req]));
  for (const use of uses)
    if (parseNodeId(use.from)?.kind === 'route' && !requests.has(use.from)) requests.set(use.from, 0);
  const routeIds = [...requests.keys()].toSorted(keptOrder(order, (id) => requests.get(id) ?? 0));
  // One past the limit isn't worth a row that says "1 more".
  const cut = routeIds.length <= ROUTES_DRAWN + 1 ? routeIds.length : ROUTES_DRAWN;
  const foldedRoutes = routeIds.slice(cut);

  const calls = new Map<string, number>();
  for (const use of uses) calls.set(use.to, (calls.get(use.to) ?? 0) + use.calls);
  const hostIds = [...calls.keys()]
    .filter((id) => parseNodeId(id)?.kind === 'host' && id !== OTHER_HOSTS)
    .toSorted(keptOrder(order, (id) => calls.get(id) ?? 0));
  const foldedHosts = hostIds.length <= HOSTS_DRAWN + 1 ? [] : hostIds.slice(HOSTS_DRAWN);

  const stands = new Map<string, string>([
    ...foldedRoutes.map((id) => [id, MORE_ROUTES] as const),
    ...foldedHosts.map((id) => [id, OTHER_HOSTS] as const),
  ]);
  const drawn = (id: string) => stands.get(id) ?? drawnAs(id);

  const declared = new Set<string>(
    manifest === undefined
      ? []
      : [
          ...Object.keys(manifest.queues).map((name) => nodeId('queue', name)),
          ...manifest.events.map((name) => nodeId('event', name)),
          ...Object.keys(manifest.crons).map((name) => nodeId('cron', name)),
          ...manifest.storage.map((name) => nodeId('store', name)),
          ...channels.map((name) => nodeId('channel', name)),
          ...(manifest.email === undefined ? [] : [nodeId('email')]),
        ],
  );
  const seen = new Set<string>([
    ...declared,
    ...input.jobs.map((job) => `${job.kind}:${job.name}`),
    ...input.collections.map((name) => nodeId('collection', name)),
    ...uses.flatMap((use) => [drawn(use.from), drawn(use.to)]),
    ...input.edge.stores.map((s) => nodeId('store', s.store)),
  ]);
  const parts = [...seen].toSorted().flatMap((id) => {
    const node = partNode(id, input, declared.has(id) || JOBS.has(id) || !needsDeclaring(id, manifest));
    return node === undefined || node.type === 'route' ? [] : [node];
  });

  const routes: ReadonlyArray<MapNode> = [
    ...routeIds.slice(0, cut).flatMap((id) => partNode(id, input, true) ?? []),
    ...(foldedRoutes.length === 0
      ? []
      : [
          {
            id: MORE_ROUTES,
            lane: 'server',
            type: 'route',
            name: `${foldedRoutes.length} more routes`,
            mono: false,
            what: undefined,
            icon: 'server',
          } as const,
        ]),
  ];
  const served =
    routes.length > 0 ||
    manifest?.web !== undefined ||
    input.edge.requests > 0 ||
    input.edge.stores.length > 0;
  const server = routes.length > 0 || manifest?.web?.server !== undefined;
  const stage = (id: 'visitors' | 'edge' | 'server', name: string, icon: IconName): MapNode => ({
    id,
    lane: id,
    type: id,
    name,
    mono: false,
    what: undefined,
    icon,
  });
  const nodes = [
    ...(served ? [stage(VISITORS, 'Visitors', 'users'), stage(EDGE, 'Edge', 'globe')] : []),
    ...(server ? [stage(SERVER, 'Server', 'server')] : []),
    ...parts,
  ];

  const total = input.routes.reduce((n, r) => n + r.req, 0);
  const failed = input.routes.reduce((n, r) => n + r.s5xx, 0);
  const wire = (from: string, to: string, rest: Partial<MapWire> & { readonly calls: number }): MapWire => ({
    id: `${from}>${to}`,
    from,
    to,
    errors: 0,
    ms: undefined,
    uses: [],
    ...rest,
  });
  const pairs = new Map<string, Use[]>();
  for (const use of uses) {
    const id = `${drawn(use.from)}>${drawn(use.to)}`;
    const pair = pairs.get(id);
    if (pair === undefined) pairs.set(id, [use]);
    else pair.push(use);
  }
  const known = new Set([...nodes, ...routes].map((node) => node.id));
  const between = [...pairs].flatMap(([id, of]) => {
    const [from, to] = [drawn(of[0]!.from), drawn(of[0]!.to)];
    if (!known.has(from) || !known.has(to)) return [];
    const sum = (figure: (use: Use) => number) => of.reduce((n, use) => n + figure(use), 0);
    return [
      {
        id,
        from,
        to,
        calls: sum((u) => u.calls),
        errors: sum((u) => u.errors),
        ms: sum((u) => u.ms),
        uses: of.toSorted((a, b) => b.calls - a.calls),
      } satisfies MapWire,
    ];
  });
  const wires = [
    ...(served ? [wire(VISITORS, EDGE, { calls: Math.max(input.edge.requests, total) })] : []),
    ...(server ? [wire(EDGE, SERVER, { calls: total, errors: failed })] : []),
    ...input.edge.stores
      .filter((s) => s.requests > 0)
      .map((s) => wire(EDGE, nodeId('store', s.store), { calls: s.requests, hits: s.hits })),
    ...between,
  ].toSorted((a, b) => (a.id < b.id ? -1 : 1));

  const lanes = LANES.filter((lane) => nodes.some((node) => node.lane === lane));
  return { lanes, nodes, routes, foldedRoutes, foldedHosts, wires };
}

/**
 * A queue, event, cron, store or channel runs because the config says so; the rest is there once it's used.
 */
const needsDeclaring = (id: string, manifest: ResolvedManifest | undefined): boolean => {
  const kind = parseNodeId(id)?.kind;
  return (
    manifest !== undefined &&
    (kind === 'queue' || kind === 'event' || kind === 'cron' || kind === 'store' || kind === 'email')
  );
};

/**
 * Whether calls are tallied under this part's own id: not the visitors' and the edge's
 * requests, nor what's drawn as the row or the node that stands for several.
 */
export const isTallied = (id: string): boolean => parseNodeId(id) !== undefined && id !== OTHER_HOSTS;

/**
 * Whether the calls read over time for a wire's two ends are its own: those to a channel are drawn at the
 * pattern that covers it, and tallied under its own name.
 */
export const isOwnCalls = ({ from, to, uses }: MapWire): boolean =>
  isTallied(from) &&
  isTallied(to) &&
  uses.length > 0 &&
  uses.every((use) => use.from === from && use.to === to);

/** Calls that fail often enough to say so in red: one in a hundred, or more. */
export const isFailing = (wire: MapWire): boolean => wire.errors > 0 && wire.errors / wire.calls >= 0.01;

/**
 * What stands out with a part: the calls it makes and those made to it, with the parts at their other
 * ends. For a wire (`from>to`), the wire and its two ends.
 */
export function traceOf(
  graph: MapGraph,
  id: string,
): { readonly nodes: ReadonlySet<string>; readonly wires: ReadonlySet<string> } {
  const routes = new Set(graph.routes.map((route) => route.id));
  // The server's own calls are its routes'.
  const own = graph.wires.filter(
    (wire) =>
      wire.id === id || wire.from === id || wire.to === id || (id === SERVER && routes.has(wire.from)),
  );
  const nodes = new Set(own.flatMap((wire) => [wire.from, wire.to]));
  if (!own.some((wire) => wire.id === id)) nodes.add(id);
  if (nodes.has(SERVER)) for (const route of routes) nodes.add(route);
  else if ([...nodes].some((node) => routes.has(node))) nodes.add(SERVER);
  return { nodes, wires: new Set(own.map((wire) => wire.id)) };
}
