/**
 * How a collection's documents are read: which key, the values and conditions on it, and the
 * filters after. In the address as `f`, in the query bar, in the plan line, and as the code an app
 * would write for the same read.
 */
import {
  type CollectionDefinition,
  type DataFilter,
  DataQueryRequest,
  type SortCondition,
} from '@ericminassian/platform-core';
import { absurd, Schema, Struct } from 'effect';
import { type Document, type Field, fromIdPart } from './documents.ts';
import { fmtCount } from './format.ts';
import { editText, readText, type Shape } from './shapes.ts';
import { isIdentifier, literal, property } from './typeText.ts';

export const DataQuery = Schema.Struct(
  Struct.omit(DataQueryRequest.fields, ['collection', 'cursor', 'limit']),
);
export type DataQuery = typeof DataQuery.Type;

export type KeyValue = string | number;
export type SortOp = SortCondition['op'];
export type FilterOp = DataFilter['op'];

/** A key documents are found by: the collection's own, or an index's. */
export interface KeyPath {
  /** The index's name; none for the collection's own key. */
  readonly index?: string | undefined;
  readonly partition: ReadonlyArray<string>;
  readonly sort: ReadonlyArray<string>;
}

/** The collection's own key, then its indexes'. */
export const pathsOf = (definition: CollectionDefinition | undefined): ReadonlyArray<KeyPath> =>
  definition === undefined
    ? // Its fields aren't known, so its partition goes by its value whole.
      [{ partition: ['pk'], sort: [] }]
    : [
        { partition: definition.partition, sort: definition.sort },
        ...definition.indexes.map((i) => ({ index: i.name, partition: i.partition, sort: i.sort })),
      ];

/** The key a query reads by; undefined for a scan, and for an index the collection hasn't. */
export const pathOf = (query: DataQuery, definition: CollectionDefinition | undefined): KeyPath | undefined =>
  query.index === undefined && query.partition === undefined
    ? undefined
    : pathsOf(definition).find((p) => p.index === query.index);

/** The first partition field without a value: until it has one there's nothing to read. */
export const unanswered = (query: DataQuery, path: KeyPath | undefined): string | undefined =>
  path?.partition.find((f) => query.partition?.[f] === undefined || query.partition[f] === '');

/** One document at most: the collection's own key, whole. */
export const isGet = (query: DataQuery, path: KeyPath | undefined): boolean =>
  path !== undefined &&
  path.index === undefined &&
  path.partition[0] !== 'pk' &&
  (path.sort.length === 0 || query.sort?.op === 'eq');

export const SORT_OPS: ReadonlyArray<{ readonly op: SortOp; readonly sign: string; readonly words: string }> =
  [
    { op: 'eq', sign: '=', words: 'is' },
    { op: 'lt', sign: '<', words: 'is under' },
    { op: 'lte', sign: '≤', words: 'is at most' },
    { op: 'gte', sign: '≥', words: 'is at least' },
    { op: 'gt', sign: '>', words: 'is over' },
    { op: 'between', sign: 'between', words: 'is between' },
    { op: 'begins_with', sign: 'begins with', words: 'begins with' },
  ];

const FILTER_SIGNS: Readonly<Record<FilterOp, string>> = {
  eq: '=',
  ne: '≠',
  lt: '<',
  lte: '≤',
  gt: '>',
  gte: '≥',
  contains: 'contains',
  begins_with: 'begins with',
  exists: 'is set',
  missing: 'is not set',
};
export const filterSign = (op: FilterOp): string => FILTER_SIGNS[op];
export const takesValue = (op: FilterOp): boolean => op !== 'exists' && op !== 'missing';

/** The conditions that make sense on a field, the likeliest first. */
export function filterOps(shape: Shape): ReadonlyArray<FilterOp> {
  switch (shape.kind) {
    case 'number':
    case 'epoch':
    case 'datetime':
      return ['gte', 'lte', 'eq', 'ne', 'gt', 'lt', 'exists', 'missing'];
    case 'enum':
    case 'boolean':
      return ['eq', 'ne', 'exists', 'missing'];
    case 'list':
      return ['contains', 'exists', 'missing'];
    case 'object':
      return ['exists', 'missing'];
    case 'string':
    case 'url':
    case 'union':
    case 'any':
      return ['eq', 'contains', 'begins_with', 'ne', 'exists', 'missing'];
    default:
      return absurd<never>(shape.kind);
  }
}

/** A key's or a filter's value as it reads on the bar: a moment in UTC, midnight as its day alone. */
export function valueWords(shape: Shape | undefined, value: unknown): string {
  if (value === undefined || value === null) return '';
  const text =
    shape !== undefined ? editText(shape, value) : typeof value === 'string' ? value : JSON.stringify(value);
  return shape?.kind === 'datetime' || shape?.kind === 'epoch' ? text.replace(/ 00:00:00$/, '') : text;
}

/** `2026-12-01` as `Dec 1`, where the bar is too narrow for all of it. */
export const shortWords = (words: string): string => {
  const day = /^\d{4}-\d{2}-\d{2}(?= |$)/.exec(words)?.[0];
  return day === undefined
    ? words
    : new Date(`${day}T00:00Z`).toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        timeZone: 'UTC',
      });
};

/** What a typed key value stands for: a number where the field holds numbers, a moment as it's stored. */
export function readKeyValue(
  field: Field | undefined,
  typed: string,
  op: SortOp | 'partition' = 'eq',
): { readonly value: KeyValue } | { readonly problem: string } {
  const text = typed.trim();
  if (text === '') return { problem: 'Enter a value' };
  // The start of a value isn't one: `2026-12` begins every moment of that month.
  if (field === undefined || op === 'begins_with') return { value: text };
  const read = readText(field.shape, text, { required: true });
  // A key that isn't what its schema says can still be there to look for.
  if (read.problem !== undefined)
    return field.shape.kind === 'number' || field.shape.kind === 'epoch' || field.shape.kind === 'datetime'
      ? { problem: read.problem }
      : { value: text };
  return { value: typeof read.value === 'number' ? read.value : String(read.value) };
}

/** What a typed filter value stands for: as the documents hold it, so it compares with theirs. */
export function readFilterValue(
  shape: Shape,
  op: FilterOp,
  typed: string,
): { readonly value: unknown } | { readonly problem: string } {
  if (typed === '') return { problem: 'Enter a value' };
  if (op === 'begins_with' || (op === 'contains' && shape.kind !== 'list')) return { value: typed };
  if (shape.kind === 'list') {
    const items = shape.schema['items'];
    const numeric = typeof items === 'object' && items !== null && 'type' in items && items.type === 'number';
    return numeric && Number.isFinite(Number(typed)) ? { value: Number(typed) } : { value: typed };
  }
  if (shape.kind === 'any' || shape.kind === 'union') {
    const number = Number(typed);
    return { value: typed.trim() !== '' && Number.isFinite(number) ? number : typed };
  }
  const read = readText(shape, typed, { required: true });
  return read.problem !== undefined
    ? // Text that isn't a URL still compares with one.
      shape.kind === 'url'
      ? { value: typed }
      : { problem: read.problem }
    : { value: read.value };
}

/**
 * The query that finds a document again, by the collection's own key; undefined when a key field is missing.
 */
export function queryFor(document: Document, path: KeyPath): DataQuery | undefined {
  const values = path.partition.map((f) => [f, document[f]] as const);
  return values.every((v): v is readonly [string, KeyValue] => ['string', 'number'].includes(typeof v[1]))
    ? { ...(path.index === undefined ? {} : { index: path.index }), partition: Object.fromEntries(values) }
    : undefined;
}

/**
 * The query that finds the document an address names, by the collection's own key: its id
 * (`documentId`), or its name as a change says what it was made to (`documentName`), which has every
 * key field apart. Undefined when that isn't a whole key.
 */
export function queryForId(id: string, definition: CollectionDefinition | undefined): DataQuery | undefined {
  const [own] = pathsOf(definition);
  if (own === undefined) return undefined;
  const parts = id.split('/');
  if (definition === undefined) {
    const pk = fromIdPart(parts[0]!);
    return pk === '' ? undefined : { partition: { pk } };
  }
  const [fields, sorts] = [own.partition.length, own.sort.length];
  const [values, sort] = ((): readonly [ReadonlyArray<string>, string] => {
    if (parts.length === (sorts === 0 ? 1 : 2)) {
      const [pk = '', sk = ''] = parts.map(fromIdPart);
      return [fields === 1 ? [pk] : pk.split('#'), sk];
    }
    if (parts.length === fields + sorts) return [parts.slice(0, fields), parts.slice(fields).join('#')];
    // A name with a value that has a `/` itself: the sort key's, a URL say, where there is one.
    return sorts === 0 ? [[id], ''] : [parts.slice(0, 1), parts.slice(1).join('/')];
  })();
  if (values.length !== fields || values.includes('') || (sorts > 0 && sort === '')) return undefined;
  return {
    partition: Object.fromEntries(own.partition.map((f, i) => [f, values[i]!])),
    ...(sorts === 0 ? {} : { sort: { op: 'eq', values: [sort] } }),
  };
}

// ---------------------------------------------------------------------------
// What a read costs
// ---------------------------------------------------------------------------

/** An eventually consistent read unit's bytes, and what a million of them cost on demand. */
export const UNIT_BYTES = 8_192;
const USD_PER_UNIT = 0.125e-6;
/** What a scan gets through in a second, a megabyte at a time. */
const SCAN_BYTES_PER_SECOND = 15e6;

export interface Cost {
  readonly units: number;
  readonly usd: number;
  readonly seconds: number;
}
export const scanCost = (bytes: number): Cost => {
  const units = Math.max(0.5, bytes / UNIT_BYTES);
  return { units, usd: units * USD_PER_UNIT, seconds: bytes / SCAN_BYTES_PER_SECOND };
};

/** Two figures of an estimate: `7,500`, `~14`. */
export const roughly = (n: number): string => {
  if (n < 10) return String(Math.max(1, Math.round(n)));
  const step = 10 ** (Math.floor(Math.log10(n)) - 1);
  return fmtCount(Math.round(n / step) * step);
};
/** Fractions of a cent, which a scan costs. */
export const smallUsd = (usd: number): string =>
  usd < 0.001 ? 'under $0.001' : `$${usd.toFixed(usd < 1 ? 3 : 2)}`;
export const spanWords = (seconds: number): string =>
  seconds < 1
    ? 'under a second'
    : seconds < 90
      ? `about ${Math.round(seconds)} s`
      : `about ${Math.round(seconds / 60)} min`;
/** Read units come in halves, and small reads add up to few. */
export const unitWords = (units: number): string => {
  const n = units < 10 ? Math.round(units * 10) / 10 : Math.round(units);
  return `${fmtCount(n)} read ${n === 1 ? 'unit' : 'units'}`;
};

/** A scan reads the whole table, every collection's documents: past this many it asks first. */
export const SCAN_ASKS = 5_000;

// ---------------------------------------------------------------------------
// As code
// ---------------------------------------------------------------------------

const objectOf = (entries: ReadonlyArray<readonly [string, string]>) =>
  `{ ${entries.map(([k, v]) => `${property(k)}: ${v}`).join(', ')} }`;

const SORT_OPTION = { gt: 'gt', gte: 'gte', lt: 'lt', lte: 'lte', begins_with: 'beginsWith' } as const;

const filterCode = ({ field, op, value }: DataFilter): string => {
  const at = field
    .split('.')
    .reduce((path, f) => (isIdentifier(f) ? `${path}.${f}` : `${path}[${literal(f)}]`), 'd');
  switch (op) {
    case 'eq':
      return `${at} === ${literal(value)}`;
    case 'ne':
      return `${at} !== ${literal(value)}`;
    case 'contains':
      return `${at}.includes(${literal(value)})`;
    case 'begins_with':
      return `${at}.startsWith(${literal(value)})`;
    case 'exists':
      return `${at} !== undefined`;
    case 'missing':
      return `${at} === undefined`;
    case 'lt':
      return `${at} < ${literal(value)}`;
    case 'lte':
      return `${at} <= ${literal(value)}`;
    case 'gt':
      return `${at} > ${literal(value)}`;
    case 'gte':
      return `${at} >= ${literal(value)}`;
    default:
      return absurd<never>(op);
  }
};

/** The same read with the SDK. A scan has none: apps don't read whole tables. */
export function codeOf(
  collection: string,
  query: DataQuery,
  definition: CollectionDefinition | undefined,
  limit: number,
): string | undefined {
  const path = pathOf(query, definition);
  if (definition === undefined || path === undefined || unanswered(query, path) !== undefined)
    return undefined;
  const name = isIdentifier(collection) ? collection : 'collection';
  const partition = path.partition.map((f) => [f, literal(query.partition![f])] as const);
  const { sort } = query;
  if (isGet(query, path)) {
    const values = sort === undefined ? [] : path.sort.map((f) => [f, literal(sort.values[0])] as const);
    // A sort key of several fields is one value on the bar, which `get` takes field by field.
    if (values.length < 2) return `await ${name}.get(${objectOf([...partition, ...values])})`;
  }
  const options: Array<readonly [string, string]> = [];
  if (path.index !== undefined) options.push(['index', literal(path.index)]);
  if (sort !== undefined) {
    if (sort.op === 'between') options.push(['between', `[${sort.values.map(literal).join(', ')}]`]);
    else if (sort.op === 'eq')
      options.push(['between', `[${literal(sort.values[0])}, ${literal(sort.values[0])}]`]);
    else options.push([SORT_OPTION[sort.op], literal(sort.values[0])]);
  }
  if (query.reverse === true) options.push(['reverse', 'true']);
  options.push(['limit', String(limit)]);
  const read = `await ${name}.query(${objectOf(partition)}, ${objectOf(options)})`;
  return query.filters?.length
    ? `(${read}).items.filter((d) => ${query.filters.map(filterCode).join(' && ')})`
    : read;
}
