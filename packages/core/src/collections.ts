/**
 * What an app's code says about its document collections (`db.collection(name, { … })`), as the
 * running app reports it: the SDK writes a `coll` line the first time a process uses a
 * collection, and the control plane keeps the latest per stage. It's how the console knows a
 * collection's key, indexes and fields without the platform ever reading app code, and what lets it
 * write a document the way the app would.
 */
import { Predicate, Schema } from 'effect';

/** A secondary index of a collection, in its slot (`gsi1` to `gsi3`). */
export const CollectionIndex = Schema.Struct({
  name: Schema.String,
  slot: Schema.Literals([1, 2, 3]),
  partition: Schema.Array(Schema.String),
  sort: Schema.Array(Schema.String),
});
export type CollectionIndex = typeof CollectionIndex.Type;

export const CollectionDefinition = Schema.Struct({
  name: Schema.String,
  /** Fields forming the partition key, in order. */
  partition: Schema.Array(Schema.String),
  /** Fields forming the sort key; empty without one. */
  sort: Schema.Array(Schema.String),
  indexes: Schema.Array(CollectionIndex),
  /** The field holding an epoch-seconds expiry. */
  ttl: Schema.optional(Schema.String),
  /**
   * JSON Schema (draft 2020-12, with its `$defs`) of a stored document, from the collection's Effect
   * schema. Absent when it can't be written as one, or is larger than `COLLECTION_SCHEMA_MAX_CHARS`.
   */
  schema: Schema.optional(Schema.Unknown),
  /** Fields only the signed-in user's browser can read (`Sealed`): shown as sealed, never edited. */
  sealed: Schema.optional(Schema.Array(Schema.String)),
});
export type CollectionDefinition = typeof CollectionDefinition.Type;

/** A document schema longer than this (as JSON) is left off its `coll` line. */
export const COLLECTION_SCHEMA_MAX_CHARS = 32_000;

/**
 * A document's name in its collection, as `ActivityEvent.target` has it (`<collection>/<name>`): its
 * `id` when it has one, else the values of its key.
 */
export function documentName(
  document: Readonly<Record<string, unknown>>,
  definition: Pick<CollectionDefinition, 'partition' | 'sort'>,
): string {
  const { id } = document;
  if (typeof id === 'string' && id !== '') return id;
  return [...definition.partition, ...definition.sort]
    .map((field) => {
      const value = document[field];
      return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
    })
    .join('/');
}

/**
 * What a document schema's root says: its name in the app's code (`Source`) where it has one, and its fields.
 */
export interface DocumentShape {
  readonly name?: string | undefined;
  readonly properties: Readonly<Record<string, unknown>>;
  readonly required: ReadonlyArray<string>;
}

const isRecord = (u: unknown): u is Readonly<Record<string, unknown>> => Predicate.isObject(u);

/** A schema with its `$ref` followed (`#/$defs/Source`), and the name it goes by. */
export function resolveRef(
  node: unknown,
  root: unknown,
): { readonly name?: string | undefined; readonly schema: Readonly<Record<string, unknown>> } {
  let schema = isRecord(node) ? node : {};
  let name = Predicate.isString(schema['title']) ? schema['title'] : undefined;
  // A reference to itself would go round for ever.
  for (let hops = 0; hops < 10; hops++) {
    const ref = schema['$ref'];
    const defs = isRecord(root) ? root['$defs'] : undefined;
    if (!Predicate.isString(ref) || !ref.startsWith('#/$defs/') || !isRecord(defs)) break;
    const id = ref.slice('#/$defs/'.length).replaceAll('~1', '/').replaceAll('~0', '~');
    const next = defs[id];
    if (!isRecord(next)) break;
    name = Predicate.isString(next['title']) ? next['title'] : id;
    schema = next;
  }
  return { schema, ...(name === undefined ? {} : { name }) };
}

/** The fields a collection's documents have, by its schema; undefined without one that lists them. */
export function documentShape(definition: Pick<CollectionDefinition, 'schema'>): DocumentShape | undefined {
  const { name, schema } = resolveRef(definition.schema, definition.schema);
  const properties = schema['properties'];
  if (!isRecord(properties)) return undefined;
  const required = schema['required'];
  return {
    ...(name === undefined ? {} : { name }),
    properties,
    required: Array.isArray(required) ? required.filter(Predicate.isString) : [],
  };
}
