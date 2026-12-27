/**
 * A part of a stage by its id (`nodeId` in core's `uses.ts`): a route, a job,
 * a collection, a store, a channel, a host it calls. How the console names
 * one, and what kind of thing it says it is beside the name.
 */
import { CONSOLE_WRITER, parseNodeId } from '@ericminassian/platform-core';
import type { IconName } from '#ui/icons';

export interface NodeWords {
  /** The part's own name, an identifier unless `plain`. */
  readonly name: string;
  /** What it is, after the name: "queue", "collection". A route's method and path say it themselves. */
  readonly what: string | undefined;
  readonly icon: IconName;
  readonly plain?: true;
}

const KIND = {
  route: { what: undefined, icon: 'route' },
  queue: { what: 'queue', icon: 'list-checks' },
  event: { what: 'event', icon: 'radio' },
  cron: { what: 'cron', icon: 'calendar-clock' },
  invoke: { what: 'job', icon: 'circle-play' },
  collection: { what: 'collection', icon: 'database' },
  store: { what: 'store', icon: 'hard-drive' },
  channel: { what: 'channel', icon: 'radio-tower' },
  host: { what: 'external', icon: 'cloud' },
  email: { what: undefined, icon: 'mail' },
} as const satisfies Record<string, { readonly what: string | undefined; readonly icon: IconName }>;

/** The parts of the map every stage has, and the row of the routes past those drawn. */
const OWN: Record<string, { readonly name: string; readonly icon: IconName }> = {
  visitors: { name: 'Visitors', icon: 'users' },
  edge: { name: 'Edge', icon: 'globe' },
  server: { name: 'Server', icon: 'server' },
  routes: { name: 'Other routes', icon: 'server' },
};

/** What the map calls the parts a stage doesn't declare: `new:<part>` in its address. */
export const UNDECLARED = {
  db: 'Database',
  storage: 'Storage',
  jobs: 'Jobs',
  email: 'Email',
  realtime: 'Realtime',
  flags: 'Flags',
} as const;

/** What's picked on the map (`item` in its address), by name: a part, or the calls between two. */
export const pickedOnMap = (
  item: string,
): { readonly name: string; readonly mono: boolean; readonly icon?: IconName } => {
  const ends = item.split('>');
  if (ends.length === 2)
    return { name: ends.map((end) => pickedOnMap(end).name).join(' → '), mono: false, icon: 'route' };
  if (item.startsWith('new:'))
    return { name: UNDECLARED[item.slice(4) as keyof typeof UNDECLARED] ?? item.slice(4), mono: false };
  const own = OWN[item];
  if (own !== undefined) return { ...own, mono: false };
  const { name, icon, plain } = nodeWords(item);
  return { name, icon, mono: plain !== true };
};

/** Whether a declared channel covers one published to: `board/*` covers `board/12`, and itself. */
export const channelCovers = (declared: string, channel: string): boolean =>
  declared === channel || (declared.endsWith('/*') && channel.startsWith(declared.slice(0, -1)));

/**
 * A node's words, or a page's (`page:<path>`, where a browser error happens), or what someone did
 * in the console, which wrote a file (`writtenBy`).
 */
export const nodeWords = (id: string): NodeWords => {
  if (id === CONSOLE_WRITER) return { name: 'Console', what: undefined, icon: 'app-window', plain: true };
  if (id.startsWith('page:')) return { name: id.slice(5), what: 'in the browser', icon: 'app-window' };
  const node = parseNodeId(id);
  if (node === undefined) return { name: id, what: undefined, icon: 'server' };
  const { what, icon } = KIND[node.kind];
  if (node.name === '')
    return node.kind === 'email'
      ? { name: 'Email', what: undefined, icon, plain: true }
      : { name: 'Server', what: undefined, icon: 'server', plain: true };
  // Calls to the hosts past the few a caller's are kept apart for (`MAX_HOSTS_PER_CALLER`).
  if (node.kind === 'host' && node.name === '*') return { name: 'Other hosts', what, icon, plain: true };
  return { name: node.name, what, icon };
};
