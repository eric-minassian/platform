/** One field set to the same value on every document selected, queued like any other edit. */
import { CollectionDefinition } from '@ericminassian/platform-core';
import { absurd, Schema } from 'effect';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { AnyStructure, type Field, isCode, isStray, problemsIn, type Structure } from '#domain/documents';
import { notIn } from '#domain/shapes';
import { FormDialog } from '../../ui/FormDialog.ts';
import { SelectField } from '../../ui/SelectField.ts';
import { formAfter, formField, FormMessage, formOf } from '../form/form.ts';
import { FormState } from '../form/state.ts';
import { fieldWords } from './grid.ts';

const BulkMessage = UiSchema.TaggedEnum({
  PickedField: { field: Schema.String },
  ChangedForm: { change: FormMessage },
  Submitted: {},
  RequestedClose: {},
});

export const BulkEditEvents = UiSchema.TaggedEnum({
  /** `value` for `field` in each; none takes the field away. */
  Applied: { field: Schema.String, value: Schema.optional(Schema.Unknown) },
  Closed: {},
});

/** The fields that can hold the same value in several documents: not what tells them apart. */
const editable = (structure: Structure): ReadonlyArray<Field> =>
  structure.fields.filter((f) => f.role === undefined && !f.sealed && f.name !== 'id');

export const BulkEdit = Html.component({
  name: 'BulkEdit',
  props: Schema.Struct({
    open: Schema.Boolean,
    count: Schema.Finite,
    definition: Schema.optional(CollectionDefinition),
    structure: AnyStructure,
    /** What takes focus once it closes. */
    returnTo: Schema.String,
  }),
  model: Schema.Struct({ field: Schema.NullOr(Schema.String), form: FormState }),
  message: BulkMessage,
  events: BulkEditEvents,
  restore: false,
}).make({
  init: () => ({ field: null, form: formOf({}) }),
  update: ($, message) => {
    switch (message._tag) {
      case 'PickedField':
        return $.evolve({ field: message.field, form: formOf({}) });
      case 'ChangedForm':
        return $.evolve({ form: formAfter($.model.form, message.change) });
      case 'Submitted': {
        const { field, form } = $.model;
        if (field === null) return $.model;
        const value = form.value[field];
        return $.evolve({ field: null, form: formOf({}) }).emit(
          BulkEditEvents.Applied({ field, ...(value === undefined ? {} : { value }) }),
        );
      }
      case 'RequestedClose':
        return $.evolve({ field: null, form: formOf({}) }).emit(BulkEditEvents.Closed());
      default:
        return absurd<never>(message);
    }
  },
  view: (h, model) => {
    const { count, structure, definition } = h.props;
    const fields = editable(structure);
    const field = fields.find((f) => f.name === model.field);
    const value = field === undefined ? undefined : model.form.value[field.name];
    const typing = Object.keys(model.form.bad).length > 0;
    // The rest of a document isn't here to be checked: what's wrong with this field is what counts.
    const problems =
      field === undefined || value === undefined
        ? []
        : problemsIn(model.form.value, structure).filter((p) => p.path[0] === field.name);
    const clears = field !== undefined && value === undefined && !typing;
    return FormDialog(h, {
      key: 'bulk',
      open: h.props.open,
      title: `Edit ${count} documents`,
      description: 'Sets one field to the same value in each. The changes are queued until you review them.',
      submitLabel: clears && !field.required ? `Clear it on ${count}` : `Queue ${count} changes`,
      ready: field !== undefined && !typing && problems.length === 0 && !(clears && field.required),
      returnTo: h.props.returnTo,
      body: [
        h.div.class('field').children(
          h.span.class('field-label').children('Field'),
          SelectField(h, {
            key: 'field',
            props: {
              label: 'Field',
              options: fields.map((f) => ({ value: f.name, label: f.name })),
              value: model.field ?? '',
              placeholder: 'Choose a field',
            },
            onEmit: { Picked: (event) => BulkMessage.PickedField({ field: event.value }) },
          }),
        ),
        field === undefined
          ? null
          : formField(
              h,
              {
                root: definition?.schema,
                schemaName: structure.schemaName,
                state: model.form,
                before: {},
                problems,
                on: (change) => BulkMessage.ChangedForm({ change }),
              },
              {
                path: [field.name],
                name: field.name,
                shape: field.shape,
                required: field.required,
                code: isCode(field),
                ...(isStray(field, structure)
                  ? { note: notIn(structure.schemaName), unnamed: true }
                  : { note: fieldWords(field).split(', ').slice(1).join(', ') }),
              },
            ),
      ],
      onSubmit: BulkMessage.Submitted(),
      onClose: BulkMessage.RequestedClose(),
    });
  },
});
