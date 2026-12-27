/**
 * What a recording says of itself beyond its picture: the site it was made on, where the visitor sat
 * idle, and what they clicked. Clicks and idle time are in no telemetry line, only in the recording,
 * so a session's timeline has them once its recording is read.
 */
import { Predicate, Schema } from 'effect';

/** rrweb's event types and sources, as `@rrweb/record` writes them. */
const FULL_SNAPSHOT = 2;
const INCREMENTAL = 3;
const MUTATION = 0;
const MOUSE_INTERACTION = 2;
const INPUT = 5;
const CLICK = 2;
const ELEMENT = 2;
const TEXT = 3;

/** With nothing done for this long the replayer skips ahead ("Skip idle"), its own threshold. */
const IDLE_MS = 10_000;

/** A recorded text longer than this names nothing: it's what the element holds. */
const NAME_CHARS = 28;

export const Idle = Schema.Struct({ from: Schema.Finite, to: Schema.Finite });
export type Idle = typeof Idle.Type;

export const Click = Schema.Struct({ ts: Schema.Finite, target: Schema.String });
export type Click = typeof Click.Type;

export const Recording = Schema.Struct({
  /** `atlas.example.com`; absent where the recording doesn't say. */
  host: Schema.optional(Schema.String),
  idle: Schema.Array(Idle),
  clicks: Schema.Array(Click),
});
export type Recording = typeof Recording.Type;

interface RecordedEvent {
  readonly type: number;
  readonly timestamp: number;
  readonly data?: unknown;
}

interface Node {
  readonly tag: string | undefined;
  text: string;
  attributes: Readonly<Record<string, unknown>>;
  readonly parent: number | undefined;
  readonly children: number[];
}

const field = (value: unknown, key: string): unknown =>
  Predicate.isObject(value) ? value[key as keyof typeof value] : undefined;
const list = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

/** `events` in time order. */
export const readRecording = (events: ReadonlyArray<RecordedEvent>): Recording => {
  const nodes = new Map<number, Node>();
  const clicks: Click[] = [];
  const idle: Idle[] = [];
  let host: string | undefined;
  let acted = events[0]?.timestamp;

  /** Takes a node out of its parent; it's known still, as a click's target may be. */
  const detach = (id: number): void => {
    const siblings = nodes.get(nodes.get(id)?.parent ?? -1)?.children ?? [];
    const at = siblings.indexOf(id);
    if (at !== -1) siblings.splice(at, 1);
  };

  /** A node and those in it, before the `next` of its siblings, else after them all. */
  const learn = (serialized: unknown, parent: number | undefined, next?: unknown): void => {
    const id = field(serialized, 'id');
    if (!Predicate.isNumber(id)) return;
    const type = field(serialized, 'type');
    const tag = field(serialized, 'tagName');
    const text = field(serialized, 'textContent');
    const attributes = field(serialized, 'attributes');
    detach(id);
    nodes.set(id, {
      tag: type === ELEMENT && Predicate.isString(tag) ? tag : undefined,
      text: type === TEXT && Predicate.isString(text) ? text : '',
      attributes: Predicate.isObject(attributes) ? { ...attributes } : {},
      parent,
      children: [],
    });
    const siblings = parent === undefined ? undefined : nodes.get(parent)?.children;
    const at = Predicate.isNumber(next) ? (siblings?.indexOf(next) ?? -1) : -1;
    if (at === -1) siblings?.push(id);
    else siblings?.splice(at, 0, id);
    for (const child of list(field(serialized, 'childNodes'))) learn(child, id);
  };

  const known = (change: unknown): Node | undefined => {
    const id = field(change, 'id');
    return Predicate.isNumber(id) ? nodes.get(id) : undefined;
  };
  /** A mutation, in the order the replayer applies one: a node that moved is removed, then added. */
  const change = (data: unknown): void => {
    for (const remove of list(field(data, 'removes'))) {
      const id = field(remove, 'id');
      if (Predicate.isNumber(id)) detach(id);
    }
    for (const add of list(field(data, 'adds'))) {
      const parent = field(add, 'parentId');
      learn(field(add, 'node'), Predicate.isNumber(parent) ? parent : undefined, field(add, 'nextId'));
    }
    for (const text of list(field(data, 'texts'))) {
      const node = known(text);
      const value = field(text, 'value');
      if (node !== undefined) node.text = Predicate.isString(value) ? value : '';
    }
    for (const each of list(field(data, 'attributes'))) {
      const node = known(each);
      const attributes = field(each, 'attributes');
      // One taken off is null, which names nothing.
      if (node !== undefined && Predicate.isObject(attributes))
        node.attributes = { ...node.attributes, ...attributes };
    }
  };

  for (const event of events) {
    const { data, timestamp } = event;
    const href = field(data, 'href');
    if (host === undefined && Predicate.isString(href) && URL.canParse(href)) host = new URL(href).host;
    if (event.type === FULL_SNAPSHOT) {
      nodes.clear();
      learn(field(data, 'node'), undefined);
      continue;
    }
    if (event.type !== INCREMENTAL) continue;
    const source = field(data, 'source');
    if (source === MUTATION) {
      change(data);
      continue;
    }
    if (!Predicate.isNumber(source) || source > INPUT) continue;
    if (acted !== undefined && timestamp - acted > IDLE_MS) idle.push({ from: acted, to: timestamp });
    acted = timestamp;
    if (source !== MOUSE_INTERACTION || field(data, 'type') !== CLICK) continue;
    const id = field(data, 'id');
    clicks.push({ ts: timestamp, target: Predicate.isNumber(id) ? targetOf(nodes, id) : 'the page' });
  }
  // From the last thing done to the end of the recording, as between any two.
  const end = events.at(-1)?.timestamp;
  if (acted !== undefined && end !== undefined && end - acted > IDLE_MS) idle.push({ from: acted, to: end });
  return { ...(host === undefined ? {} : { host }), idle, clicks };
};

const textOf = (nodes: ReadonlyMap<number, Node>, id: number): string => {
  const node = nodes.get(id);
  return node === undefined
    ? ''
    : `${node.text}${node.children.map((child) => textOf(nodes, child)).join(' ')}`;
};

/** `button › Refresh now`, `td.health`, or `the page` for what's no element in particular. */
const targetOf = (nodes: ReadonlyMap<number, Node>, id: number): string => {
  let at: number | undefined = id;
  while (at !== undefined && nodes.get(at)?.tag === undefined) at = nodes.get(at)?.parent;
  const node = at === undefined ? undefined : nodes.get(at);
  if (at === undefined || node?.tag === undefined || node.tag === 'html' || node.tag === 'body')
    return 'the page';
  const label = node.attributes['aria-label'];
  const name = (Predicate.isString(label) ? label : textOf(nodes, at)).replaceAll(/\s+/g, ' ').trim();
  // Text the recorder masks is all asterisks: it names nothing.
  if (name !== '' && name.length <= NAME_CHARS && /[^*\s]/.test(name)) return `${node.tag} › ${name}`;
  const { id: own, class: classes } = node.attributes;
  if (Predicate.isString(own) && own !== '') return `${node.tag}#${own}`;
  const first = Predicate.isString(classes) ? classes.trim().split(/\s+/)[0] : undefined;
  return first === undefined || first === '' ? node.tag : `${node.tag}.${first}`;
};
