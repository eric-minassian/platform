/**
 * Search params as the console has always written them, so links agents and
 * bookmarks hold keep working. The router before this one wrote each value as
 * JSON where it parsed as JSON: objects and arrays as JSON text, numbers and
 * booleans bare, and a string bare unless it would read back as something
 * else (`"123"`, `"true"`, a string that is itself quoted), which it quoted.
 * These codecs read and write the same text.
 *
 * Every field is optional where a route declares it, and a value that doesn't
 * decode is dropped (the Router rewrites the URL without it), never an error page.
 */
import { Schema, SchemaGetter } from 'effect';

const parseJson = (text: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } => {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
};

/** A string as written: bare, or JSON-quoted when bare it would read as another JSON value. */
export const UrlString = Schema.String.pipe(
  Schema.decodeTo(Schema.String, {
    decode: SchemaGetter.transform((text: string) => {
      const parsed = parseJson(text);
      return parsed.ok && typeof parsed.value === 'string' ? parsed.value : text;
    }),
    encode: SchemaGetter.transform((value: string) => (parseJson(value).ok ? JSON.stringify(value) : value)),
  }),
);

/** A number written bare (also read when it was quoted, as hand-written links sometimes are). */
export const UrlNumber = Schema.String.pipe(
  Schema.decodeTo(Schema.Finite, {
    decode: SchemaGetter.transform((text: string) => {
      const parsed = parseJson(text);
      return parsed.ok && (typeof parsed.value === 'number' || typeof parsed.value === 'string')
        ? Number(parsed.value)
        : Number.NaN;
    }),
    encode: SchemaGetter.transform((value: number) => String(value)),
  }),
);

/** `true` or `false`. */
export const UrlBoolean = Schema.Literals(['true', 'false']).pipe(
  Schema.decodeTo(Schema.Boolean, {
    decode: SchemaGetter.transform((text: 'true' | 'false') => text === 'true'),
    encode: SchemaGetter.transform((value: boolean) => (value ? 'true' : 'false')),
  }),
);

/** An object or array as JSON text. */
export const UrlJson = <
  S extends Schema.Top & { readonly DecodingServices: never; readonly EncodingServices: never },
>(
  schema: S,
) => Schema.fromJsonString(schema);
