/**
 * What the forms that set a secret share: its value, masked as it's typed
 * with a button that shows it, where the value applies, and the rules a name
 * and a value follow. A value stays `Redacted` from the input to the API.
 */
import { ENV_NAME_PATTERN } from '@ericminassian/platform-core';
import { Redacted, Schema } from 'effect';
import { Validation } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import type { SecretScope } from '../../queries/secrets.ts';
import { IconButton } from '../../ui/parts.ts';

export const SecretValue = Schema.Redacted(Schema.String);

/** Secret values are limited to 4 KB. */
const fits = (value: Redacted.Redacted) => new TextEncoder().encode(Redacted.value(value)).length <= 4096;

const VALUE_RULE = [fits, 'Secret values are limited to 4 KB.'] as const;

/** The add form: a name by the env-var rules, and a value. Each says what's wrong once it's edited. */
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

/** The dialog that sets a named secret: only its value. */
export const SetSecretValidation = Validation.make(
  { value: { value: SecretValue, rules: [VALUE_RULE] } },
  { mode: 'onChange' },
);

export const EMPTY_VALUE = Redacted.make('');

export const scopeLabel = (scope: SecretScope, stage: string) =>
  scope === 'shared' ? 'All stages' : `Only ${stage}`;

/** A secret's value: masked as it's typed, with a button that shows it. */
export const ValueField = <M>(
  h: Html.H<M>,
  options: {
    readonly id: string;
    readonly value: Redacted.Redacted;
    readonly shown: boolean;
    readonly error: string | undefined;
    readonly disabled: boolean;
    readonly onInput: (value: Redacted.Redacted) => M;
    readonly onToggle: M;
  },
) =>
  h.div.class('field').children(
    h.label.class('field-label').attr('for', options.id).children('Value'),
    h.div.class('ctl-wrap secret-value').children(
      // Unwrapped only to fill the input; what's typed is wrapped again before it leaves the view.
      h.input
        .id(options.id)
        .class('ctl mono')
        .attrs({
          type: options.shown ? 'text' : 'password',
          autocomplete: 'new-password',
          spellcheck: 'false',
          'aria-invalid': options.error === undefined ? undefined : 'true',
          'aria-describedby': options.error === undefined ? undefined : `${options.id}-error`,
        })
        .disabled(options.disabled)
        .value(Redacted.value(options.value))
        .on('input', ({ value }) => options.onInput(Redacted.make(value))),
      h.span.class('ctl-end').children(
        IconButton(h, { icon: 'eye', label: options.shown ? 'Hide value' : 'Show value', size: 's' })
          .attr('aria-pressed', options.shown ? 'true' : 'false')
          .on('click', options.onToggle),
      ),
    ),
    options.error === undefined
      ? null
      : h.p.id(`${options.id}-error`).class('field-error').children(options.error),
  );

/** Where a new value applies: every stage, or only the one in view. */
export const ScopeChoice = <M>(
  h: Html.H<M>,
  options: {
    readonly name: string;
    readonly stage: string;
    readonly value: SecretScope;
    readonly disabled: boolean;
    readonly onPick: (scope: SecretScope) => M;
  },
) =>
  h.fieldset
    .class('field')
    .attrs({ role: 'radiogroup', 'aria-label': 'Applies to', 'aria-describedby': `${options.name}-hint` })
    .children(
      h.legend.class('field-label').children('Applies to'),
      h.div.class('flex flex-wrap gap-x-6 gap-y-2 py-1').children(
        (['shared', 'stage'] as const).map((scope) =>
          h.label
            .key(scope)
            .class('choice')
            .children(
              h.input
                .class('check')
                .attrs({ type: 'radio', name: options.name, value: scope })
                .disabled(options.disabled)
                .checked(options.value === scope)
                .on('change', options.onPick(scope)),
              scopeLabel(scope, options.stage),
            ),
        ),
      ),
      h.p
        .id(`${options.name}-hint`)
        .class('field-hint')
        .children(
          'A value for only ',
          h.code.class('mono').children(options.stage),
          ' takes the place of a shared one with the same name.',
        ),
    );
