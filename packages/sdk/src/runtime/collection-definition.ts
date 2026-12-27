import {
  COLLECTION_SCHEMA_MAX_CHARS,
  type CollectionDefinition,
  documentJsonSchema,
  type KeyMapperOptions,
} from '@ericminassian/platform-core';
import type { DocumentSchema } from '../db.ts';
import { isSealedSchema } from '../sealed.ts';

/** `CollectionOptions` of any schema. */
export interface AnyCollectionOptions extends KeyMapperOptions<Record<string, unknown>> {
  readonly schema: DocumentSchema;
}

/**
 * A collection as its `coll` line says it (core's `collections.ts`). In a module of its own, which
 * `Db` imports once a collection is used: only this needs effect's JSON Schema compiler.
 */
export function collectionDefinition(name: string, options: AnyCollectionOptions): CollectionDefinition {
  const fields = (of: string | ReadonlyArray<string> | undefined) => (of === undefined ? [] : [of].flat());
  const schema = documentJsonSchema(options.schema);
  const sealed = Object.entries(options.schema.fields).flatMap(([field, s]) =>
    isSealedSchema(s) ? [field] : [],
  );
  return {
    name,
    partition: fields(options.partition),
    sort: fields(options.sort),
    indexes: Object.entries(options.indexes ?? {}).map(([index, { slot, partition, sort }]) => ({
      name: index,
      slot,
      partition: fields(partition),
      sort: fields(sort),
    })),
    ...(options.ttl === undefined ? {} : { ttl: options.ttl }),
    ...(schema && JSON.stringify(schema).length <= COLLECTION_SCHEMA_MAX_CHARS ? { schema } : {}),
    ...(sealed.length > 0 ? { sealed } : {}),
  };
}
