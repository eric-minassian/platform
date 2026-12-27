/**
 * A collection's documents as the console edits them: which fields they have and how each reads,
 * the changes queued on them, and what those become when they're saved. The fields come from the
 * collection's schema; without one, from the documents themselves.
 */
import {
  type CollectionDefinition,
  type DocumentKey,
  documentMapper,
  documentName,
  documentShape,
  type DataWrite,
  isEnvelope,
} from '@ericminassian/platform-core';
import { absurd, Equal, Schema } from 'effect';
import type { Change, Update } from './change.ts';
import {
  blankOf,
  type Check,
  checkOf,
  isMoment,
  isRecord,
  momentText,
  type Path,
  type Problem,
  propertiesOf,
  type Shape,
  shapeOf,
  shapeOfValue,
  unnamedIn,
} from './shapes.ts';

export type Document = Readonly<Record<string, unknown>>;

/** A field of a collection's documents: one column, one input. */
export interface Field {
  readonly name: string;
  readonly shape: Shape;
  /** Part of the collection's own key, which a document keeps for life. */
  readonly role?: 'partition' | 'sort' | undefined;
  /** What it's part of in each index: `byTag partition`. */
  readonly indexed: ReadonlyArray<string>;
  /** Its time is when DynamoDB deletes the document. */
  readonly ttl: boolean;
  readonly required: boolean;
  /** The schema has it. A field found only in documents isn't. */
  readonly declared: boolean;
  /** Only its reader's browser can open it (`Sealed`). */
  readonly sealed: boolean;
}

/** What's known of a collection's documents: how they're keyed, their fields, and the check they pass. */
export interface Structure {
  readonly definition: CollectionDefinition | undefined;
  /** The schema's name in the app's code: `Source`. */
  readonly schemaName: string | undefined;
  readonly fields: ReadonlyArray<Field>;
  readonly check: Check | undefined;
}

/** A structure as a component's prop: it's handed on as it is, since functions of its schema are among it. */
export const AnyStructure: Schema.Codec<Structure> = Schema.Any;

const checks = new WeakMap<object, Check | undefined>();
const checkFor = (definition: CollectionDefinition): Check | undefined => {
  if (!checks.has(definition)) checks.set(definition, checkOf(definition.schema));
  return checks.get(definition);
};

/** Its kind among the documents read: what its values that aren't empty agree on. */
function shapeFound(values: ReadonlyArray<unknown>): Shape {
  let found: Shape | undefined;
  for (const value of values) {
    if (value === undefined || value === null) continue;
    const shape = shapeOfValue(value);
    if (found === undefined) found = shape;
    else if (found.kind !== shape.kind || found.label !== shape.label) {
      const text = (s: Shape) => s.kind === 'string' || s.kind === 'url' || s.kind === 'datetime';
      if (!text(found) || !text(shape)) return shapeOfValue(undefined);
      found = shapeOfValue('');
    }
  }
  return found ?? shapeOfValue(undefined);
}

/** The keys first, as the table orders documents by them, then the rest in the schema's order. */
export function structureOf(
  definition: CollectionDefinition | undefined,
  documents: ReadonlyArray<Document>,
): Structure {
  const shape = definition && documentShape(definition);
  const root = definition?.schema;
  const names = new Set<string>([
    ...(definition?.partition ?? []),
    ...(definition?.sort ?? []),
    ...Object.keys(shape?.properties ?? {}),
    ...(shape ? [] : (definition?.indexes.flatMap((i) => [...i.partition, ...i.sort]) ?? [])),
    ...(definition?.ttl === undefined ? [] : [definition.ttl]),
  ]);
  for (const document of documents) for (const name of Object.keys(document)) names.add(name);
  const fields = [...names].map((name): Field => {
    const declared = shape !== undefined && Object.hasOwn(shape.properties, name);
    const read = declared ? shapeOf(shape.properties[name], root) : shapeFound(documents.map((d) => d[name]));
    const ttl = definition?.ttl === name;
    return {
      name,
      shape:
        ttl && (read.kind === 'number' || read.kind === 'any')
          ? { ...read, kind: 'epoch' }
          : // The schema says it's text; its documents, that it's a moment.
            read.kind === 'string' && declared && momentsIn(documents, name)
            ? { ...read, kind: 'datetime' }
            : read,
      role: definition?.partition.includes(name)
        ? 'partition'
        : definition?.sort.includes(name)
          ? 'sort'
          : undefined,
      indexed: (definition?.indexes ?? []).flatMap((index) => [
        ...(index.partition.includes(name) ? [`${index.name} partition`] : []),
        ...(index.sort.includes(name) ? [`${index.name} sort`] : []),
      ]),
      ttl,
      required: declared
        ? shape.required.includes(name)
        : definition !== undefined && (definition.partition.includes(name) || definition.sort.includes(name)),
      declared,
      sealed: definition?.sealed?.includes(name) === true,
    };
  });
  return {
    definition,
    schemaName: shape?.name,
    fields,
    check: definition && checkFor(definition),
  };
}

/** A field its documents have and its schema doesn't. Without a schema, none is out of place. */
export const isStray = (field: Field, structure: Structure): boolean =>
  !field.declared && field.role === undefined && !field.ttl && structure.fields.some((f) => f.declared);

/** Where a document has what its schema doesn't name: it can be saved, and is marked. */
export function straysIn(document: Document, structure: Structure): ReadonlyArray<Path> {
  const { definition } = structure;
  const root = definition?.schema;
  if (definition === undefined || root === undefined) return [];
  const shape = shapeOf(root, root);
  if (shape.kind === 'object' && propertiesOf(shape, root).length === 0) return [];
  const known = new Set([...definition.partition, ...definition.sort, definition.ttl]);
  return unnamedIn(shape, root, document).filter(([name]) => !known.has(String(name)));
}

const momentsIn = (documents: ReadonlyArray<Document>, name: string): boolean => {
  const values = documents.map((d) => d[name]).filter((v) => typeof v === 'string');
  return values.length > 0 && values.every(isMoment);
};

/**
 * Why the console only reads a collection; undefined when it can edit it. `outdated`: what's known of
 * it is another deployment's than the live one, whose indexes and keys may differ, so the control
 * plane refuses a write.
 */
export const readOnlyWhy = (
  definition: CollectionDefinition | undefined,
  outdated = false,
): 'undeclared' | 'sealed' | 'outdated' | undefined =>
  definition === undefined
    ? 'undeclared'
    : definition.sealed?.length
      ? 'sealed'
      : outdated
        ? 'outdated'
        : undefined;

// ---------------------------------------------------------------------------
// Which document
// ---------------------------------------------------------------------------

/** A key's part in a document's id, where `/` ends the first of the two. */
const idPart = (s: string) => s.replaceAll('%', '%25').replaceAll('/', '%2F');
export const fromIdPart = (s: string) => s.replaceAll('%2F', '/').replaceAll('%25', '%');

/**
 * A document in the address and in this page's state: its key without the collection's own name,
 * `src_hn/2026-12-01T10:00:00.000Z`, or `src_19` without a sort key.
 */
export const documentId = (collection: string, key: DocumentKey): string => {
  const pk = key.pk.startsWith(`${collection}#`) ? key.pk.slice(collection.length + 1) : key.pk;
  return key.sk === '#' ? idPart(pk) : `${idPart(pk)}/${idPart(key.sk)}`;
};

/** What a document is called: its `id`, else its key. */
export const nameOf = (
  document: Document,
  definition: CollectionDefinition | undefined,
  id: string,
): string =>
  definition === undefined
    ? typeof document['id'] === 'string' && document['id'] !== ''
      ? document['id']
      : fromIdPart(id)
    : documentName(document, definition) || fromIdPart(id);

const HEADINGS = ['title', 'name', 'subject', 'label', 'login', 'headline'];
/** The field that says what a document is in words, when it has one. */
export const headingField = (fields: ReadonlyArray<Field>): Field | undefined =>
  HEADINGS.map((name) => fields.find((f) => f.name === name && f.shape.kind === 'string' && !f.sealed)).find(
    (f) => f !== undefined,
  );

// ---------------------------------------------------------------------------
// Cells
// ---------------------------------------------------------------------------

/** How a cell reads: `key` and `raw` in code type, `heading` in full ink, `quiet` a step down. */
export type CellLook =
  | 'key'
  | 'raw'
  | 'number'
  | 'moment'
  | 'quiet'
  | 'heading'
  | 'text'
  | 'missing'
  | 'none'
  | 'sealed';

const IDENTIFIER = /(^|_)(id|key|slug)$|Id$|Key$/;
const RAW =
  /(^|_)(etag|hash|sha|token|digest|checksum|cursor)$|(Hash|Token|Etag|ETag|Sha|Digest|Checksum|Cursor)$/;

/** A field's values are identifiers or raw data, read letter by letter, not words. */
export const isCode = (field: Field): boolean =>
  field.role !== undefined && field.shape.kind !== 'datetime'
    ? true
    : IDENTIFIER.test(field.name) || RAW.test(field.name) || ['object', 'any'].includes(field.shape.kind);

/** As many of a value's characters as a cell draws: the rest would only be hidden, and megabytes of it. */
const CELL_CHARS = 300;
const cut = (text: string) => (text.length > CELL_CHARS ? `${text.slice(0, CELL_CHARS)}…` : text);

/** A moment to the second: its editor and the document have the rest. */
const toSecond = (ms: number) => momentText(ms).replace(/\.\d+$/, '');

/** A value as its cell shows it, and how it reads. */
export function cellOf(field: Field, value: unknown): { readonly text: string; readonly look: CellLook } {
  if (value === undefined)
    return field.required ? { text: 'missing', look: 'missing' } : { text: '—', look: 'none' };
  if (value === null) return { text: field.required && !field.shape.nullable ? 'null' : '—', look: 'none' };
  if (field.sealed || (typeof value === 'string' && isEnvelope(value)))
    return { text: 'Sealed', look: 'sealed' };
  if (value === '') return { text: '""', look: 'none' };
  const { kind } = field.shape;
  if (kind === 'epoch' && typeof value === 'number') return { text: toSecond(value * 1000), look: 'moment' };
  if (typeof value === 'string') {
    if (kind === 'datetime' && isMoment(value))
      return { text: toSecond(Date.parse(value)), look: field.role === undefined ? 'moment' : 'key' };
    if (field.role !== undefined || IDENTIFIER.test(field.name)) return { text: cut(value), look: 'key' };
    if (RAW.test(field.name)) return { text: cut(value), look: 'raw' };
    if (kind === 'url') return { text: cut(value.replace(/^https?:\/\//, '')), look: 'quiet' };
    return { text: cut(value), look: HEADINGS.includes(field.name) ? 'heading' : 'text' };
  }
  if (typeof value === 'number') return { text: numberText(value), look: 'number' };
  if (typeof value === 'boolean') return { text: String(value), look: 'text' };
  if (Array.isArray(value) && value.every((v) => typeof v !== 'object')) {
    return value.length === 0
      ? { text: '[]', look: 'none' }
      : { text: cut(value.slice(0, 50).join(', ')), look: 'quiet' };
  }
  return { text: summaryOf(value), look: 'raw' };
}

/** With thousands apart, and as many decimals as it has. */
const numberText = (value: number): string =>
  Math.abs(value) < 1e15 ? value.toLocaleString('en-US', { maximumFractionDigits: 20 }) : String(value);

/** A nested value in a line: `digest: "daily", tags: ["rust"]`. */
const summaryOf = (value: unknown): string =>
  Array.isArray(value)
    ? cut(JSON.stringify(value.slice(0, 20)) ?? '')
    : isRecord(value)
      ? cut(
          Object.entries(value)
            .slice(0, 20)
            .map(([k, v]) => `${k}: ${cut(JSON.stringify(v) ?? '')}`)
            .join(', '),
        )
      : String(value);

/** A value whole, as a review and a tooltip write it. */
export function valueText(value: unknown): string {
  return JSON.stringify(value) ?? 'missing';
}

const OK = new Set([
  'ok',
  'active',
  'healthy',
  'enabled',
  'live',
  'succeeded',
  'success',
  'delivered',
  'paid',
]);
const BAD = new Set(['failing', 'failed', 'error', 'down', 'bounced', 'rejected', 'broken', 'dead']);
/** The dot before a status; undefined for a field that isn't one. */
export const statusTone = (field: Field, value: unknown): 'ok' | 'bad' | 'muted' | undefined =>
  field.shape.kind === 'enum' && typeof value === 'string' && /^(status|state|health)$/i.test(field.name)
    ? OK.has(value)
      ? 'ok'
      : BAD.has(value)
        ? 'bad'
        : 'muted'
    : undefined;

/** The width a column starts at, by what its values are. */
export function widthOf(field: Field): number {
  if (HEADINGS.includes(field.name)) return 260;
  switch (field.shape.kind) {
    case 'number':
      return Math.max(88, Math.min(160, field.name.length * 8 + 44));
    case 'boolean':
    case 'enum':
      return Math.max(110, Math.min(180, field.name.length * 8 + 44));
    case 'datetime':
    case 'epoch':
      return 176;
    case 'url':
      return 260;
    case 'list':
      return 180;
    case 'object':
    case 'union':
    case 'any':
      return 240;
    case 'string':
      return IDENTIFIER.test(field.name) || field.role !== undefined ? 150 : 200;
    default:
      return absurd<never>(field.shape.kind);
  }
}

// ---------------------------------------------------------------------------
// Changes
// ---------------------------------------------------------------------------

/** The document a change leaves. */
export function changed(change: Change, now: Document): Document {
  if (change.kind === 'insert') return change.document;
  if (change.kind === 'delete') return now;
  const after: Record<string, unknown> = { ...now, ...change.set };
  for (const field of change.remove) delete after[field];
  return after;
}

/** The fields that differ, as an update's `set` and `remove`. */
export function differences(before: Document, after: Document): Pick<Update, 'set' | 'remove'> {
  return {
    set: Object.fromEntries(
      Object.entries(after).filter(
        ([name, value]) => value !== undefined && !Equal.equals(value, before[name]),
      ),
    ),
    remove: Object.keys(before).filter((name) => before[name] !== undefined && after[name] === undefined),
  };
}

/** The fields an update sets or takes away. */
export const touched = (change: Update): ReadonlyArray<string> => [
  ...Object.keys(change.set),
  ...change.remove,
];

/** What turns a stored document into `after`: nothing, when they're the same. */
export function updateTo(source: Pick<Update, 'id' | 'key' | 'base'>, after: Document): Update | undefined {
  const { set, remove } = differences(source.base, after);
  return Object.keys(set).length + remove.length === 0
    ? undefined
    : { kind: 'update', id: source.id, key: source.key, base: source.base, set, remove };
}

/**
 * The update that leaves a stored document as `after`, on top of what's queued on it already. What
 * was changed before is held to what it replaced then; the rest, to what the document holds now.
 */
export function revised(
  source: { readonly id: string; readonly key: DocumentKey; readonly document: Document },
  change: Change | undefined,
  after: Document,
): Update | undefined {
  const base: Record<string, unknown> = { ...source.document };
  if (change?.kind === 'update')
    for (const field of touched(change)) {
      if (change.base[field] === undefined) delete base[field];
      else base[field] = change.base[field];
    }
  return updateTo({ id: source.id, key: source.key, base }, after);
}

/** The changes as the control plane takes them, one for one. */
export const writesOf = (changes: ReadonlyArray<Change>): ReadonlyArray<DataWrite> =>
  changes.map((change): DataWrite => {
    switch (change.kind) {
      case 'insert':
        return { op: 'insert', document: change.document };
      case 'delete':
        return { op: 'delete', key: change.key, expect: change.base };
      case 'update':
        return {
          op: 'update',
          key: change.key,
          ...(Object.keys(change.set).length ? { set: change.set } : {}),
          ...(change.remove.length ? { remove: change.remove } : {}),
          expect: Object.fromEntries(touched(change).map((f) => [f, change.base[f] ?? null])),
        };
      default:
        return absurd<never>(change);
    }
  });

/**
 * A change on a document that changed since (`current`, or none when it's gone), once someone said
 * to go ahead with theirs anyway: it's held to what's there now. Undefined when there's nothing left
 * to do.
 */
export function carriedOver(
  change: Change,
  current: { readonly id: string; readonly key: DocumentKey; readonly document: Document } | undefined,
): Change | undefined {
  if (current === undefined)
    return change.kind === 'update'
      ? { kind: 'insert', id: change.id, document: changed(change, change.base) }
      : change.kind === 'insert'
        ? change
        : undefined;
  const { id, key, document: base } = current;
  switch (change.kind) {
    case 'delete':
      return { ...change, base };
    case 'update':
      return updateTo({ id, key, base }, changed(change, base));
    case 'insert':
      return updateTo({ id, key, base }, change.document);
    default:
      return absurd<never>(change);
  }
}

/** Why the document a change leaves can't be saved. */
export const problemsOf = (change: Change, structure: Structure): ReadonlyArray<Problem> =>
  change.kind === 'delete'
    ? []
    : problemsIn(change.kind === 'insert' ? change.document : changed(change, change.base), structure);

/** Why `document` doesn't fit. */
export function problemsIn(document: Document, structure: Structure): ReadonlyArray<Problem> {
  const { definition, check } = structure;
  const keys = [...(definition?.partition ?? []), ...(definition?.sort ?? [])]
    .filter((f) => document[f] === undefined || document[f] === null || document[f] === '')
    .map((f): Problem => ({ path: [f], message: 'Required', missing: true }));
  const found = (check?.(document) ?? []).filter((p) => !keys.some((k) => p.path[0] === k.path[0]));
  return [...keys, ...found];
}

/** What's wrong in a few words, for the change bar: `src_43 needs feedUrl`. */
export function problemWords(name: string, problems: ReadonlyArray<Problem>): string {
  const missing = problems.filter((p) => p.missing).map((p) => p.path.join('.'));
  if (missing.length > 0) return `${name} needs ${missing.join(', ')}`;
  const first = problems[0]!;
  return `${name}: ${first.path.join('.')} ${first.message.charAt(0).toLowerCase()}${first.message.slice(1)}`;
}

/** Whether a new document's key is whole, and the one it would be stored under. */
export function keyOf(document: Document, definition: CollectionDefinition): DocumentKey | undefined {
  try {
    const { pk, sk } = documentMapper(definition).primaryKey(document);
    return { pk, sk };
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// New documents
// ---------------------------------------------------------------------------

/** What a new document needs that isn't in the collection: the time, and something nobody else has. */
export interface Seed {
  readonly now: number;
  /** Random, in [0, 1). */
  readonly random: ReadonlyArray<number>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * An id like those there: the next number (`src_43`), or another random one of the same prefix,
 * length and letters. Undefined when they follow neither, and the person writes it.
 */
export function nextId(existing: ReadonlyArray<unknown>, seed: Seed, skip = 0): string | undefined {
  const ids = existing.filter((v): v is string => typeof v === 'string' && v !== '');
  if (ids.length === 0) return undefined;
  const pick = (letters: string, i: number) =>
    letters[Math.floor((seed.random[(i + skip * 7) % seed.random.length] ?? 0) * letters.length)]!;
  if (ids.every((id) => UUID.test(id)))
    return '00000000-0000-4000-8000-000000000000'.replace(/0/g, (_, at: number) =>
      pick('0123456789abcdef', at),
    );
  const parts = ids.map((id) => /^(.*?)([A-Za-z0-9]+)$/.exec(id));
  const prefix = parts[0]?.[1];
  if (prefix === undefined || parts.some((p) => p?.[1] !== prefix)) return undefined;
  const tails = parts.map((p) => p![2]!);
  const numbers = tails.filter((t) => /^\d{1,9}$/.test(t));
  if (numbers.length >= tails.length / 2) return `${prefix}${Math.max(...numbers.map(Number)) + 1 + skip}`;
  const length = tails[0]!.length;
  if (length < 6 || tails.some((t) => t.length !== length)) return undefined;
  const letters = [...new Set(tails.join(''))].toSorted().join('');
  return `${prefix}${Array.from({ length }, (_, i) => pick(letters, i)).join('')}`;
}

/** The fields that tell one document from the next: its key's, and its `id`. */
const naming = (structure: Structure): ReadonlyArray<Field> =>
  structure.fields.filter((f) => f.role !== undefined || f.name === 'id');

/** The naming fields of a new document, filled in as far as `documents` show how they're made. */
function fresh(
  structure: Structure,
  documents: ReadonlyArray<Document>,
  seed: Seed,
  skip: number,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of naming(structure)) {
    if (field.shape.kind === 'datetime') out[field.name] = new Date(seed.now + skip).toISOString();
    else if (field.shape.kind === 'epoch') out[field.name] = Math.floor(seed.now / 1000) + skip;
    else if (field.role !== 'partition' || naming(structure).length === 1 || field.name === 'id') {
      const id = nextId(
        documents.map((d) => d[field.name]),
        seed,
        skip,
      );
      if (id !== undefined) out[field.name] = id;
    }
  }
  return out;
}

/**
 * A new document with what can be known filled in: required fields at their plainest, ids like the others'.
 */
export function blankDocument(
  structure: Structure,
  documents: ReadonlyArray<Document>,
  seed: Seed,
  /** The partition shown, whose values it shares. */
  partition: Document = {},
): Document {
  const root = structure.definition?.schema;
  const out: Record<string, unknown> = {};
  for (const field of structure.fields) {
    if (!field.required && !field.declared) continue;
    const value = field.required ? blankOf(field.shape, root) : undefined;
    if (value !== undefined) out[field.name] = value;
  }
  return { ...out, ...fresh(structure, documents, seed, 0), ...partition };
}

/** A copy that can stand beside the original: its key is new where the others show how. */
export function duplicateOf(
  document: Document,
  structure: Structure,
  documents: ReadonlyArray<Document>,
  seed: Seed,
  skip = 0,
): Document {
  const copy: Record<string, unknown> = { ...document };
  const renewed = fresh(structure, documents, seed, skip);
  for (const [name, value] of Object.entries(renewed)) copy[name] = value;
  // One naming field has to differ. When none could be made up, the person writes the last.
  if (Object.keys(renewed).length === 0) {
    const last = naming(structure).findLast((f) => f.role !== undefined);
    if (last !== undefined) delete copy[last.name];
  }
  return copy;
}

/** Documents as a spreadsheet reads them: a header, then a row each; nested values as JSON. */
export function csvOf(names: ReadonlyArray<string>, documents: ReadonlyArray<Document>): string {
  const cell = (value: unknown) => {
    const text =
      value === undefined || value === null ? '' : typeof value === 'string' ? value : JSON.stringify(value);
    // A spreadsheet would run a value that starts like a formula.
    const safe = typeof value === 'string' && /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
    return /[",\n\r]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
  };
  return `${[names, ...documents.map((d) => names.map((n) => d[n]))].map((row) => row.map(cell).join(',')).join('\r\n')}\r\n`;
}
