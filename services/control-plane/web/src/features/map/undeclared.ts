/**
 * What the live config doesn't declare. The map names each part once beside its lenses rather than
 * drawing empty boxes; picked, it shows where the part would go, what to add to the config, and
 * what that adds.
 */
import type { ResolvedManifest } from '@ericminassian/platform-core';
import { UNDECLARED } from '#domain/nodes';
import type { IconName } from '#ui/icons';
import type { Lane } from './graph.ts';
import type { MapLayout, PlacedMap } from './layout.ts';

export interface Undeclared {
  /** `item` in the address. */
  readonly id: string;
  readonly name: string;
  /** In a sentence: "atlas doesn't declare email". */
  readonly noun: string;
  readonly icon: IconName;
  /** The config's key for it. */
  readonly key: string;
  readonly lane: Lane;
  readonly config: string;
  readonly adds: string;
}

const PARTS: ReadonlyArray<Undeclared & { readonly declared: (manifest: ResolvedManifest) => boolean }> = [
  {
    id: 'new:db',
    name: UNDECLARED.db,
    noun: 'a database',
    icon: 'database',
    key: 'db',
    lane: 'data',
    config: 'db: true,',
    adds: 'A DynamoDB table per stage, holding any number of collections. The console lists their documents, and who reads and writes them.',
    declared: (m) => m.db,
  },
  {
    id: 'new:storage',
    name: UNDECLARED.storage,
    noun: 'storage',
    icon: 'hard-drive',
    key: 'storage',
    lane: 'data',
    config: 'storage: {\n  images: { public: true },\n},',
    adds: 'File stores of the stage’s own. The edge serves a public store’s files to anyone; a private store’s are read through signed links.',
    declared: (m) => m.storage.length > 0,
  },
  {
    id: 'new:jobs',
    name: UNDECLARED.jobs,
    noun: 'jobs',
    icon: 'list-checks',
    key: 'queues, events, crons',
    lane: 'jobs',
    config: "crons: {\n  cleanup: '0 3 * * *',\n},",
    adds: 'Queues, events and crons run by a worker of their own, each run traced, and retried when it fails.',
    declared: (m) =>
      Object.keys(m.queues).length > 0 || m.events.length > 0 || Object.keys(m.crons).length > 0,
  },
  {
    id: 'new:email',
    name: UNDECLARED.email,
    noun: 'email',
    icon: 'mail',
    key: 'email',
    lane: 'data',
    config: 'email: true,',
    adds: 'Sending from the app’s own address, with what was delivered, and what bounced or was marked as spam.',
    declared: (m) => m.email !== undefined,
  },
  {
    id: 'new:realtime',
    name: UNDECLARED.realtime,
    noun: 'realtime',
    icon: 'radio-tower',
    key: 'realtime',
    lane: 'data',
    config: "realtime: {\n  channels: { 'board/*': {} },\n},",
    adds: 'Channels the browser subscribes to and the app’s routes and jobs publish to.',
    declared: (m) => m.realtime !== undefined,
  },
  {
    id: 'new:flags',
    name: UNDECLARED.flags,
    noun: 'flags',
    icon: 'flag',
    key: 'flags',
    lane: 'server',
    config: "flags: {\n  'new-search': flag(),\n},",
    adds: 'Switches turned on per stage, or for a share of visitors, without a deploy.',
    declared: (m) => Object.keys(m.flags).length > 0,
  },
];

export const undeclaredOf = (manifest: ResolvedManifest | undefined): ReadonlyArray<Undeclared> =>
  manifest === undefined ? [] : PARTS.filter((part) => !part.declared(manifest));

export const undeclaredPart = (id: string): Undeclared | undefined => PARTS.find((part) => part.id === id);

const GHOST_H = 52;
const GAP = 12;

/**
 * Where an undeclared part would stand: the first gap in its lane, clear of its parts and of the wires
 * through it, else under them. A lane the map doesn't have is the last one's place.
 */
export const ghostNode = (
  id: string,
  layout: MapLayout,
  placed: PlacedMap,
):
  | {
      readonly part: Undeclared;
      readonly x: number;
      readonly y: number;
      readonly w: number;
      readonly h: number;
    }
  | undefined => {
  const part = undeclaredPart(id);
  const at = layout.lanes.findIndex((lane) => lane.key === part?.lane);
  const index = at === -1 ? layout.lanes.length - 1 : at;
  const lane = placed.lanes[index];
  if (part === undefined || lane === undefined) return undefined;
  const right = lane.x + lane.width;
  const taken = [
    ...[...layout.boxes.values()]
      .filter((box) => box.lane === index)
      .map((box) => [box.y, box.y + box.h] as const),
    ...[...placed.wires.values()].flatMap((points) =>
      points.flatMap(([x, y], i) => {
        const next = points[i + 1];
        return next !== undefined &&
          next[1] === y &&
          Math.min(x, next[0]) < right &&
          Math.max(x, next[0]) > lane.x
          ? [[y, y] as const]
          : [];
      }),
    ),
  ].toSorted((a, b) => a[0] - b[0]);
  let y = 40;
  for (const [from, to] of taken) if (from < y + GHOST_H + GAP && to > y - GAP) y = to + GAP;
  return { part, x: lane.x, y, w: lane.width, h: GHOST_H };
};
