/**
 * A flag's rules, as a draft: how much of the stage is rolled out, the
 * variant the rollout gets, and the users it pins whatever the rollout. Saving
 * asks first, saying what changes. While a running experiment sets the
 * rollout and split, only the pinned users change; a flag the live deployment
 * dropped shows its kept rules with nothing to change.
 *
 * The owner keys it by the flag's state, so a saved change (or anyone else's)
 * starts the draft again from what the stage now serves.
 */
import { type FlagState, FlagSummary, type UpdateFlagRequest } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { Command, UiSchema } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { failureMessage } from '#domain/errors';
import { fmtNum } from '#domain/format';
import { ConfirmDialog } from '../../ui/Confirm.ts';
import { Button, IconButton } from '../../ui/parts.ts';
import { SelectField } from '../../ui/SelectField.ts';
import { UpdateFlag } from './commands.ts';
import { rulesText, servedOf, sharesText, variantsOf } from './parts.ts';

const Draft = Schema.Struct({
  rollout: Schema.Finite,
  serve: Schema.String,
  users: Schema.Record(Schema.String, Schema.String),
});
type Draft = typeof Draft.Type;

const draftOf = (s: FlagState): Draft => ({ rollout: s.rollout, serve: servedOf(s), users: s.users ?? {} });

/** The fields of a draft that differ from the rules, as the API's change. */
export const changesOf = (s: FlagState, d: Draft): UpdateFlagRequest => {
  const was = draftOf(s);
  return {
    ...(d.rollout !== was.rollout ? { rollout: d.rollout } : {}),
    ...(d.serve !== was.serve ? { serve: d.serve } : {}),
    ...(JSON.stringify(d.users) !== JSON.stringify(was.users) ? { users: { ...d.users } } : {}),
  };
};

/** The change in words, for the confirmation. */
export const describeChanges = (s: FlagState, c: UpdateFlagRequest): string => {
  const parts: string[] = [];
  if (c.rollout !== undefined) parts.push(`rollout ${fmtNum(s.rollout)}% → ${fmtNum(c.rollout)}%`);
  if (c.serve !== undefined) parts.push(`the rollout gets ${c.serve}`);
  if (c.users !== undefined) {
    const n = Object.keys(c.users).length;
    parts.push(n ? `${n} ${n === 1 ? 'user' : 'users'} pinned` : 'no users pinned');
  }
  const text = parts.join(', ');
  return `${text[0]?.toUpperCase() ?? ''}${text.slice(1)}. It applies within 30 seconds${s.enabled ? '' : ', once the flag is on'}.`;
};

/** An email is matched lowercased; a user hash as it is. */
const pinKey = (who: string) => (who.trim().includes('@') ? who.trim().toLowerCase() : who.trim());

const PinInput = Html.ref('FlagPin', 'input');

const RulesMessage = UiSchema.TaggedEnum({
  EditedRollout: { value: Schema.String },
  PickedServe: { variant: Schema.String },
  EditedWho: { value: Schema.String },
  PickedPinVariant: { variant: Schema.String },
  SubmittedPin: {},
  PickedUserVariant: { user: Schema.String, variant: Schema.String },
  ClickedUnpin: { user: Schema.String },
  ClickedDiscard: {},
  ClickedSave: {},
  ClickedConfirm: {},
  RequestedClose: {},
  Succeeded: {},
  Failed: { reason: Schema.String },
});
type RulesMessage = typeof RulesMessage.Type;

export const Rules = Html.component({
  name: 'FlagRules',
  props: Schema.Struct({ app: AppName, stage: StageName, flag: FlagSummary }),
  model: Schema.Struct({
    draft: Draft,
    /** The pin field's email or user hash, and the variant it pins. */
    who: Schema.String,
    pinVariant: Schema.String,
    confirming: Schema.Boolean,
    saving: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
  }),
  message: RulesMessage,
  restore: (model) => ({ ...model, confirming: false, saving: false, error: null }),
}).make({
  init: ($) => {
    const variants = variantsOf($.props.flag);
    return {
      draft: draftOf($.props.flag.state),
      who: '',
      pinVariant: variants[1] ?? variants[0]!,
      confirming: false,
      saving: false,
      error: null,
    };
  },
  update: ($, message) => {
    const { app, stage, flag } = $.props;
    const m = $.model;
    const changes = changesOf(flag.state, m.draft);
    return RulesMessage.match(message, {
      EditedRollout: (msg) => {
        const n = Number(msg.value);
        // A field emptied while typing keeps the last good number.
        return msg.value.trim() === '' || !Number.isFinite(n)
          ? $.model
          : $.evolve({ draft: (d) => ({ ...d, rollout: Math.max(0, Math.min(100, n)) }) });
      },
      PickedServe: (msg) => $.evolve({ draft: (d) => ({ ...d, serve: msg.variant }) }),
      EditedWho: (msg) => $.evolve({ who: msg.value }),
      PickedPinVariant: (msg) => $.evolve({ pinVariant: msg.variant }),
      SubmittedPin: () => {
        const key = pinKey(m.who);
        if (key === '') return $.model;
        // Emptied, the field disables Pin: focus goes back to it for the next one, not to the page.
        return $.evolve({
          who: '',
          draft: (d) => ({ ...d, users: { ...d.users, [key]: m.pinVariant } }),
        }).run(HtmlCommand.Focus.make({ ref: PinInput }).pipe(Command.asNoop));
      },
      PickedUserVariant: (msg) =>
        $.evolve({ draft: (d) => ({ ...d, users: { ...d.users, [msg.user]: msg.variant } }) }),
      ClickedUnpin: (msg) =>
        $.evolve({
          draft: (d) => ({
            ...d,
            users: Object.fromEntries(Object.entries(d.users).filter(([u]) => u !== msg.user)),
          }),
        }),
      ClickedDiscard: () => $.evolve({ draft: draftOf(flag.state) }),
      ClickedSave: () =>
        Object.keys(changes).length === 0 || m.saving ? $.model : $.evolve({ confirming: true, error: null }),
      RequestedClose: () => (m.saving ? $.model : $.evolve({ confirming: false, error: null })),
      ClickedConfirm: () => {
        if (m.saving || Object.keys(changes).length === 0) return $.model;
        return $.evolve({ saving: true, error: null }).run(
          UpdateFlag.make({ app, stage, flag: flag.name, change: changes }).pipe(
            Command.match({
              onSuccess: () => RulesMessage.Succeeded(),
              onFailure: (failure) => RulesMessage.Failed({ reason: failureMessage(failure) }),
            }),
          ),
        );
      },
      Succeeded: () =>
        $.evolve({ confirming: false, saving: false }).send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: { id: `rules:${flag.name}`, title: `Saved ${flag.name}’s rules`, type: 'success' },
        }),
      Failed: (msg) => $.evolve({ saving: false, error: msg.reason }),
    });
  },
  view: (h, model) => {
    const { flag, stage } = h.props;
    const s = flag.state;
    const variants = variantsOf(flag);
    const changes = changesOf(s, model.draft);
    const changed = Object.keys(changes).length > 0;
    // How the rules can change: by hand; only the pinned users while a running experiment sets the
    // rollout and split; not at all while the live deployment doesn't declare the flag.
    const mode = !flag.declared ? 'kept' : s.experiment !== undefined ? 'experiment' : 'edit';
    const variantOptions = variants.map((v) => ({ value: v, label: v, mono: true }));
    return h.section
      .class('panel')
      .attr('aria-labelledby', h.id('title'))
      .children(
        h.header.class('panel-header').children(
          h.div.class('panel-heading').children(
            h.h2.id(h.id('title')).class('panel-title').children('Rules'),
            // Without controls, the line under Rollout says who gets what.
            mode === 'edit' ? h.p.class('panel-description').children(rulesText(s)) : null,
          ),
        ),
        h.div.class('panel-body').children(
          // Who's rolled out beside who's pinned, once the page has room for both.
          h.div.class('flag-rules').children(
            mode === 'edit'
              ? h.div.class('flex flex-col gap-5').children(
                  h.label.class('field').children(
                    h.span.class('field-label').children('Rollout'),
                    h.span.class('flex items-center gap-2').children(
                      h.input
                        .class('ctl w-28')
                        .attrs({ type: 'number', min: '0', max: '100', step: '5', 'aria-label': 'Rollout' })
                        .value(String(model.draft.rollout))
                        .on('input', ({ value }) => RulesMessage.EditedRollout({ value })),
                      h.span.class('t-secondary').children('%'),
                    ),
                    h.span
                      .class('field-hint')
                      .children(
                        'Share of users and sessions in the rollout; the rest get ',
                        h.code.class('mono').children(variants[0] ?? 'false'),
                        '.',
                      ),
                  ),
                  flag.variants === undefined
                    ? null
                    : h.div.class('field').children(
                        h.span.class('field-label').attr('aria-hidden', 'true').children('The rollout gets'),
                        SelectField(h, {
                          key: 'serve',
                          props: {
                            label: 'The rollout gets',
                            options: variantOptions,
                            value: model.draft.serve,
                          },
                          onEmit: { Picked: ({ value }) => RulesMessage.PickedServe({ variant: value }) },
                        }),
                      ),
                )
              : // One line in place of the controls: what the experiment (or the kept rules) serve.
                h.section
                  .class('flex min-w-0 flex-col gap-1')
                  .attr('aria-label', 'Rollout')
                  .children(
                    h.h3.class('t-heading-xs').children('Rollout'),
                    mode === 'experiment' && s.experiment !== undefined && s.split !== undefined
                      ? [
                          h.p
                            .key('split')
                            .children(
                              'Split by ',
                              h.code.class('mono').children(s.experiment.id),
                              `: ${sharesText(s.split)}`,
                            ),
                          s.rollout < 100
                            ? h.p
                                .key('rest')
                                .class('t-secondary')
                                .children(
                                  `${fmtNum(s.rollout)}% of users and sessions are in it; the rest get `,
                                  h.code.class('mono').children(variants[0] ?? 'false'),
                                  '.',
                                )
                            : null,
                        ]
                      : h.p.children(rulesText(s)),
                  ),
            overrides(h, {
              variants,
              users: model.draft.users,
              readOnly: mode === 'kept',
              who: model.who,
              pinVariant: model.pinVariant,
            }),
          ),
        ),
        mode === 'kept'
          ? null
          : h.footer.class('panel-footer flex flex-wrap items-center gap-2').children(
              h.span
                .class('t-small t-secondary mr-auto')
                .children(
                  mode === 'experiment'
                    ? 'Its running experiment sets the rollout and split until it stops.'
                    : 'Changes apply without a deploy.',
                ),
              changed
                ? Button(h, { size: 's', variant: 'link' })
                    .on('click', RulesMessage.ClickedDiscard())
                    .children('Discard')
                : null,
              Button(h, { size: 's', variant: 'primary', disabled: !changed || model.saving })
                .on('click', RulesMessage.ClickedSave())
                .children(model.saving ? 'Saving…' : 'Save rules'),
            ),
        ConfirmDialog(h, {
          key: 'confirm',
          open: model.confirming,
          title: `Change ${flag.name}’s rules on ${stage}?`,
          description: changed ? describeChanges(s, changes) : '',
          confirmLabel: 'Save rules',
          running: model.saving,
          error: model.error,
          onConfirm: RulesMessage.ClickedConfirm(),
          onClose: RulesMessage.RequestedClose(),
        }),
      );
  },
});

/** The users it pins: an email or user hash and its variant, added above the list so nothing under the pointer moves. */
const overrides = (
  h: Html.H<RulesMessage>,
  options: {
    readonly variants: ReadonlyArray<string>;
    readonly users: Readonly<Record<string, string>>;
    /** Kept rules: listed as they are, with nothing to change. */
    readonly readOnly: boolean;
    readonly who: string;
    readonly pinVariant: string;
  },
) => {
  const { variants, users, readOnly } = options;
  const entries = Object.entries(users);
  const variantOptions = variants.map((v) => ({ value: v, label: v, mono: true }));
  const pinnable = pinKey(options.who) !== '';
  const list = entries.map(([u, v]) =>
    h.li
      .key(u)
      .class('pin-row')
      .children(
        h.span.class('mono min-w-0 flex-1 truncate').attr('title', u).children(u),
        readOnly
          ? h.span.class('mono t-secondary').children(v)
          : h.span.class('contents').children(
              SelectField(h, {
                key: `variant:${u}`,
                props: { label: `Variant for ${u}`, options: variantOptions, value: v, size: 's' },
                onEmit: {
                  Picked: ({ value }) => RulesMessage.PickedUserVariant({ user: u, variant: value }),
                },
              }),
              IconButton(h, { icon: 'close', label: `Unpin ${u}`, size: 's' }).on(
                'click',
                RulesMessage.ClickedUnpin({ user: u }),
              ),
            ),
      ),
  );
  return h.section
    .class('flex min-w-0 flex-col gap-2')
    .attr('aria-label', 'Pinned users')
    .children(
      h.div.children(
        h.h3.class('t-heading-xs').children('Pinned users'),
        h.p
          .class('t-small t-secondary')
          .children(
            readOnly && entries.length === 0
              ? 'None'
              : 'They get their variant whatever the rollout, by email or by user hash.',
          ),
      ),
      readOnly
        ? null
        : h.form
            .class('flex flex-wrap items-center gap-2')
            .on('submit', RulesMessage.SubmittedPin())
            .children(
              h.input
                .ref(PinInput)
                .class('ctl mono pin-who')
                .attrs({
                  type: 'text',
                  'aria-label': 'Email or user hash',
                  placeholder: 'Email or user hash',
                  autocomplete: 'off',
                  spellcheck: 'false',
                })
                .value(options.who)
                .on('input', ({ value }) => RulesMessage.EditedWho({ value })),
              SelectField(h, {
                key: 'pin-variant',
                props: {
                  label: 'Variant to pin',
                  options: variantOptions,
                  value: options.pinVariant,
                  size: 's',
                },
                onEmit: { Picked: ({ value }) => RulesMessage.PickedPinVariant({ variant: value }) },
              }),
              Button(h, { size: 's', icon: 'add-plus', type: 'submit', disabled: !pinnable }).children('Pin'),
            ),
      entries.length === 0 ? null : h.ul.class('pin-list').children(list),
    );
};
