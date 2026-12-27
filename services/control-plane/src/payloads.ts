/**
 * Checking JSON against the JSON Schemas apps report: a queue's messages, an event's detail, a
 * channel's events (the manifest's `schemas`) and a collection's documents (its definition).
 */
import { Effect, Exit, JsonSchema, Option, Predicate, Schema, SchemaRepresentation } from 'effect';
import { describeSchemaIssue } from './api/errors.ts';

/**
 * Why a value doesn't fit, or undefined when it does. A field the schema says nothing of is no
 * reason: the app's own reads take one, and its schema says so (`additionalProperties: true`).
 */
export type PayloadCheck = (value: unknown) => string | undefined;

/**
 * What checks values against `schema` (JSON Schema, draft 2020-12). None for one Effect can't read
 * whole (`dependentSchemas`, a remote reference): the app checks those values itself when it reads
 * them, and refusing every value here would be worse.
 */
export const payloadCheck = (schema: unknown): Effect.Effect<Option.Option<PayloadCheck>> =>
  Effect.gen(function* () {
    if (!Predicate.isObject(schema)) return Option.none<PayloadCheck>();
    const read = yield* Effect.exit(
      Effect.sync(() =>
        SchemaRepresentation.fromJsonSchemaDocument(
          JsonSchema.fromSchemaDraft2020_12(schema as JsonSchema.JsonSchema),
          // The app's own patterns, from its own code.
          { patterns: 'apply' },
        ),
      ),
    );
    if (Exit.isFailure(read)) {
      yield* Effect.logWarning('a JSON Schema could not be read, so values are not checked', read.cause);
      return Option.none<PayloadCheck>();
    }
    const decode = Schema.decodeUnknownExit(read.value as Schema.Codec<unknown>);
    return Option.some<PayloadCheck>((value) => {
      const result = decode(value, { errors: 'all' });
      if (Exit.isSuccess(result)) return undefined;
      const error = Option.getOrUndefined(Exit.findErrorOption(result));
      return error ? describeSchemaIssue(error.issue) : 'it does not fit the schema';
    });
  });
