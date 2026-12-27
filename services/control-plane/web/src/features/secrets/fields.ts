/**
 * What the forms that set a secret share: its value, masked as it's typed
 * with a button that shows it, where the value applies, and the rules a name
 * and a value follow. A value stays `Redacted` from the input to the API.
 */
import { ENV_NAME_PATTERN } from '@ericminassian/platform-core';
import { Redacted, Schema } from 'effect';
import { Validation, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { IconButton } from '../../ui/parts.ts';
import type { FirstField } from '../../ui/Review.ts';

export const SecretValue = Schema.Redacted(Schema.String);

/** A value in the review: as many dots whatever its length, which is no one's to know. */
export const MASKED = '•'.repeat(12);

/** Secret values are limited to 4 KB. */
const fits = (value: Redacted.Redacted) => new TextEncoder().encode(Redacted.value(value)).length <= 4096;

const VALUE_RULE = [fits, 'Secret values are limited to 4 KB.'] as const;

/** Settings' form: a name by the env-var rules, and a value. Each says what's wrong once it's edited. */
export const AddSecretValidation = Validation.make(
  {
    name: {
      rules: [
        [
          (name: string) => ENV_NAME_PATTERN.test(name),
          'Capital letters, digits and underscores, starting with a letter; up to 64.',
        ],
      ],
    },
    value: { value: SecretValue, rules: [VALUE_RULE] },
  },
  { mode: 'onChange' },
);

/** The form that sets a named secret: only its value. */
export const SetSecretValidation = Validation.make(
  { value: { value: SecretValue, rules: [VALUE_RULE] } },
  { mode: 'onChange' },
);

export const EMPTY_VALUE = Redacted.make('');

/** The field itself, for a button elsewhere that starts typing in it. */
export const SecretInput = Html.ref('SecretValue', 'input');

interface ValueOptions<M> {
  readonly id: string;
  readonly placeholder?: string | undefined;
  readonly value: Redacted.Redacted;
  readonly shown: boolean;
  readonly error: string | undefined;
  readonly disabled: boolean;
  /** A dialog's first field, which takes focus as it opens. */
  readonly first?: FirstField | undefined;
  readonly onInput: (value: Redacted.Redacted) => M;
  readonly onToggle: M;
}

/** A secret's value, masked as it's typed, with a button that shows it: the control alone, named `name`. */
export const ValueInput = <M>(
  h: Html.H<M>,
  options: ValueOptions<M> & {
    readonly name?: string | undefined;
    /** What says why the value is wrong. */
    readonly describedBy?: string | undefined;
    /** 28px, on a line with other controls. */
    readonly small?: boolean | undefined;
  },
) => {
  // Unwrapped only to fill the input; what's typed is wrapped again before it leaves the view.
  const input = h.input
    .id(options.id)
    .ref(SecretInput)
    .class('ctl mono')
    .attrs({
      type: options.shown ? 'text' : 'password',
      'data-size': options.small ? 's' : undefined,
      'aria-label': options.name,
      placeholder: options.placeholder,
      autocomplete: 'new-password',
      spellcheck: 'false',
      'aria-invalid': options.error === undefined ? undefined : 'true',
      'aria-describedby': options.error === undefined ? undefined : options.describedBy,
    })
    .disabled(options.disabled)
    .value(Redacted.value(options.value))
    .on('input', ({ value }) => options.onInput(Redacted.make(value)));
  return h.div.class('ctl-wrap secret-value').children(
    options.first === undefined ? input : options.first(input),
    h.span.class('ctl-end').children(
      IconButton(h, {
        icon: 'eye',
        label: options.shown ? 'Hide value' : 'Show value',
        size: options.small ? 'xs' : 's',
      })
        .attr('aria-pressed', options.shown ? 'true' : 'false')
        .on('click', options.onToggle),
    ),
  );
};

/** The same as a field of a form: what it's the value of over it, and what's wrong under it. */
export const ValueField = <M>(
  h: Html.H<M>,
  options: ValueOptions<M> & { readonly label: ReadonlyArray<View.Content<M> | string> },
) =>
  h.div.class('field').children(
    h.label
      .class('field-label')
      .attr('for', options.id)
      .children(...options.label),
    ValueInput(h, { ...options, describedBy: `${options.id}-error` }),
    options.error === undefined
      ? null
      : h.p.id(`${options.id}-error`).class('field-error').children(options.error),
  );
