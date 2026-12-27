/** A form being filled in (`form.ts`): apart from how it's drawn, for what keeps one without drawing it. */
import { Schema } from 'effect';

export const FormState = Schema.Struct({
  value: Schema.Record(Schema.String, Schema.Unknown),
  /** What's typed in a field, by its path. */
  texts: Schema.Record(Schema.String, Schema.String),
  /** Why what's typed isn't a value, by its field's path. */
  bad: Schema.Record(Schema.String, Schema.String),
  /** The fields left empty, by their paths: what a new document needs is asked for, not wrong, until then. */
  left: Schema.Array(Schema.String),
});
export type FormState = typeof FormState.Type;
