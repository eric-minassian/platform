/**
 * A flag's rules, as a draft: how much of the stage is rolled out, the
 * variant the rollout gets, and the users it pins whatever the rollout. Saving
 * asks first, saying what changes. While a running experiment sets the
 * rollout and split, only the pinned users change; a flag the live deployment
 * dropped shows its kept rules in the same controls, off, and says why.
 *
 * The owner keys it by the flag's state, so a saved change (or anyone else's)
 * starts the draft again from what the stage now serves.
 */
import { type FlagState, FlagSummary, type UpdateFlagRequest } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema, Stream } from 'effect';
import { Command, Subscription, UiSchema, type View } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { failureMessage } from '#domain/errors';
import { fmtNum } from '#domain/format';
import { ConfirmDialog } from '../../ui/Confirm.ts';
import { Icon } from '../../ui/Icon.ts';
import { Button, Ghost, IconButton, Skeleton, SkeletonText } from '../../ui/parts.ts';
import { SelectField } from '../../ui/SelectField.ts';
import { UpdateFlag } from './commands.ts';
import { rulesText, servedOf, splitOf, variantsOf } from './parts.ts';

const Draft = Schema.Struct({
  rollout: Schema.Finite,
  serve: Schema.String,
  users: Schema.Record(Schema.String, Schema.String),
});
type Draft = typeof Draft.Type;

const draftOf = (s: FlagState): Draft => ({ rollout: s.rollout, serve: servedOf(s), users: s.users ?? {} });

/**
 * How a flag's rules can change: by hand; only the pinned users while a running experiment sets the
 * rollout and split; not at all while the live deployment doesn't declare the flag.
 */
const modeOf = (flag: FlagSummary) =>
  !flag.declared ? 'kept' : flag.state.experiment !== undefined ? 'experiment' : 'edit';

/**
 * The footer's words in each mode. A kept flag's are short enough to share a phone's line with
 * Save, as an editable one's do: the card is as tall either way, so a flag read on a first visit
 * (drawn editable) lands without moving what's under it.
 */
const FOOTER = {
  experiment: 'Until it stops, only pinned users change.',
  edit: 'Changes apply without a deploy.',
  kept: 'Kept until you delete them.',
} as const;

/**
 * The line under Rules: who gets what, which for a kept flag is everyone its default; while an
 * experiment holds it, that it does (its split is the first thing under it).
 */
const summaryOf = (flag: FlagSummary) => {
  const mode = modeOf(flag);
  return mode === 'kept'
    ? `Not served: everyone gets ${variantsOf(flag)[0] ?? 'false'}.`
    : mode === 'experiment'
      ? 'Set by its running experiment'
      : rulesText(flag.state);
};

/**
 * "Split 50/50 between `list` and `cards`", each variant in code, as `words` and `mono` draw them
 * (the words themselves, or their shimmers while the flag is read).
 */
const splitLine = <W, C>(
  split: Readonly<Record<string, number>>,
  words: (text: string) => W,
  mono: (text: string) => C,
): Array<W | C | null> => {
  const { shares, variants } = splitOf(split);
  return [
    words(`Split ${shares} between `),
    ...variants.flatMap((v, i) => [
      i === 0 ? null : words(i === variants.length - 1 ? ' and ' : ', '),
      mono(v),
    ]),
  ];
};

/**
 * The on-or-off flag's Rollout field a page draws while it doesn't know the flag (a link with
 * nothing to go on), as its loading card has it. A running experiment's lines lie on its room
 * (`experimentRollout`), however the page got there.
 */
const rolloutRoom = <M>(h: Html.H<M>, fallback: string) =>
  h.div
    .class('field')
    .children(
      h.span.class('field-label').children('Rollout'),
      h.span
        .class('flex items-center gap-2')
        .children(
          Skeleton(h, 'h-(--control-height) w-28 rounded-(--radius-control)'),
          h.span.class('t-secondary').children('%'),
        ),
      h.span
        .class('field-hint')
        .children(
          SkeletonText(h, 'Share of users and sessions in the rollout; the rest get '),
          h.code.class('mono').children(SkeletonText(h, fallback)),
          SkeletonText(h, '.'),
        ),
    );

/**
 * A running experiment's rollout, in lines where the controls go: how it splits the stage, and who
 * gets the fallback when it doesn't hold everyone, with View experiment beside the heading. Its goal,
 * who started it and how many it holds are the Experiments card's subtitle, just under: not said
 * twice. Laid on `rolloutRoom`'s room: a page that drew that field before it knew the flag, and one
 * that came from the list knowing, are as tall, with the pinned users under them (on a phone) at one
 * place. `words` and `mono` draw the words, or their shimmers while the flag is read.
 */
const experimentRollout = <
  M,
  W extends View.Content<M> | string,
  C extends View.Content<M> | string,
  V extends View.Input<M>,
>(
  h: Html.H<M>,
  options: {
    readonly state: FlagState;
    readonly fallback: string;
    readonly words: (text: string) => W;
    readonly mono: (text: string) => C;
    readonly view: V;
  },
) => {
  const { state: s, fallback, words, mono } = options;
  return h.div.class('grid content-start *:col-start-1 *:row-start-1').children(
    h.div.class('held invisible').attr('aria-hidden', 'true').children(rolloutRoom(h, fallback)),
    h.section
      .class('flex min-w-0 flex-col gap-1')
      .attr('aria-label', 'Rollout')
      .children(
        h.div
          .class('flex min-w-0 items-baseline justify-between gap-3')
          .children(h.h3.class('t-heading-xs').children('Rollout'), options.view),
        h.p
          .key('split')
          .children(s.split === undefined ? words(rulesText(s)) : splitLine(s.split, words, mono)),
        s.rollout >= 100
          ? null
          : h.p
              .key('rest')
              .class('t-small t-secondary')
              .children(words(`The other ${fmtNum(100 - s.rollout)}% get `), mono(fallback)),
      ),
  );
};

/** Why a kept flag's rules can't change, on Save. */
const KEPT_WHY = "The live deployment doesn't declare this flag, so its rules can't change.";

/** What the stage serves of a flag, as a key: the draft starts again from it when it changes. */
const servedKey = (flag: FlagSummary) => `${flag.updatedAt ?? ''}:${JSON.stringify(flag.state)}`;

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
/** Each pin's Unpin, by user: focus goes to the one beside a pin taken off. */
const UnpinButton = Html.ref('FlagUnpin', 'button');

const RulesMessage = UiSchema.TaggedEnum({
  ChangedServed: { served: Schema.String },
  EditedRollout: { value: Schema.String },
  PickedServe: { variant: Schema.String },
  EditedWho: { value: Schema.String },
  PickedPinVariant: { variant: Schema.String },
  SubmittedPin: {},
  PickedUserVariant: { user: Schema.String, variant: Schema.String },
  ClickedUnpin: { user: Schema.String },
  ClickedViewExperiment: {},
  ClickedDiscard: {},
  ClickedSave: {},
  ClickedConfirm: {},
  RequestedClose: {},
  Succeeded: {},
  Failed: { reason: Schema.String },
});
type RulesMessage = typeof RulesMessage.Type;

export const RulesEvents = UiSchema.TaggedEnum({
  /** View experiment, on a running experiment's rollout: its card is the page's to show. */
  ViewedExperiment: {},
});

export const Rules = Html.component({
  name: 'FlagRules',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    flag: FlagSummary,
  }),
  model: Schema.Struct({
    draft: Draft,
    /** The pin field's email or user hash, and the variant it pins. */
    who: Schema.String,
    pinVariant: Schema.String,
    /** `servedKey` of the flag the draft started from. */
    served: Schema.String,
    confirming: Schema.Boolean,
    /** The changes the confirmation names, as they were asked: its words while it fades out. */
    asked: Schema.String,
    saving: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
  }),
  message: RulesMessage,
  events: RulesEvents,
  restore: (model) => ({ ...model, confirming: false, saving: false, error: null }),
}).make({
  init: ($) => {
    const variants = variantsOf($.props.flag);
    return {
      draft: draftOf($.props.flag.state),
      who: '',
      pinVariant: variants[1] ?? variants[0]!,
      served: servedKey($.props.flag),
      confirming: false,
      asked: '',
      saving: false,
      error: null,
    };
  },
  // A saved change (or anyone else's) starts the draft again from what the stage now serves. The
  // card stays, so a confirmation that saved it fades out in place and gives focus back to Save.
  subscriptions: ({ props }) => [
    Subscription.make('served', servedKey(props.flag), (served) =>
      Stream.succeed(RulesMessage.ChangedServed({ served })),
    ),
  ],
  update: ($, message) => {
    const { app, stage, flag } = $.props;
    const m = $.model;
    const changes = changesOf(flag.state, m.draft);
    // A kept flag's controls are off; its buttons still take a press, to explain themselves.
    if (modeOf(flag) === 'kept' && message._tag !== 'ChangedServed') return $.model;
    return RulesMessage.match(message, {
      // A change from elsewhere while one is asked about ends the question: it was about the old rules.
      ChangedServed: ({ served }) =>
        served === m.served
          ? $.model
          : $.evolve({
              served,
              draft: draftOf(flag.state),
              confirming: m.saving && m.confirming,
            }),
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
      ClickedUnpin: (msg) => {
        // The Unpin pressed goes with its row: focus goes on to the pin beside it, or the field.
        const pinned = Object.keys(m.draft.users);
        const at = pinned.indexOf(msg.user);
        const beside = pinned[at + 1] ?? pinned[at - 1];
        return $.evolve({
          draft: (d) => ({
            ...d,
            users: Object.fromEntries(Object.entries(d.users).filter(([u]) => u !== msg.user)),
          }),
        }).run(
          HtmlCommand.Focus.make({
            ref: at === -1 || beside === undefined ? PinInput : UnpinButton.at(beside),
          }).pipe(Command.asNoop),
        );
      },
      ClickedViewExperiment: () => $.emit(RulesEvents.ViewedExperiment()),
      ClickedDiscard: () => $.evolve({ draft: draftOf(flag.state) }),
      ClickedSave: () =>
        Object.keys(changes).length === 0 || m.saving
          ? $.model
          : $.evolve({ confirming: true, asked: describeChanges(flag.state, changes), error: null }),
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
          toast: { id: `rules:${flag.name}`, title: 'Rules saved', type: 'success' },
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
    const mode = modeOf(flag);
    const kept = mode === 'kept';
    const variantOptions = variants.map((v) => ({ value: v, label: v, mono: true }));
    return h.section
      .class('panel')
      .attr('aria-labelledby', h.id('title'))
      .children(
        h.header
          .class('panel-header')
          .children(
            h.div
              .class('panel-heading')
              .children(
                h.h2.id(h.id('title')).class('panel-title').children('Rules'),
                h.p.class('panel-description').children(summaryOf(flag)),
              ),
          ),
        h.div.class('panel-body').children(
          // Who's rolled out beside who's pinned, once the page has room for both.
          h.div.class('flag-rules').children(
            mode !== 'experiment'
              ? h.div.class('flex flex-col gap-5').children(
                  h.label.class('field').children(
                    h.span.class('field-label').children('Rollout'),
                    h.span.class('flex items-center gap-2').children(
                      h.input
                        .class('ctl w-28')
                        .attrs({
                          type: 'number',
                          min: '0',
                          max: '100',
                          step: '5',
                          'aria-label': 'Rollout',
                          disabled: kept ? '' : undefined,
                        })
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
                            disabled: kept,
                          },
                          onEmit: { Picked: ({ value }) => RulesMessage.PickedServe({ variant: value }) },
                        }),
                      ),
                )
              : experimentRollout(h, {
                  state: s,
                  fallback: variants[0] ?? 'false',
                  words: (text) => text,
                  mono: (v) => h.code.class('mono').children(v),
                  view: h.button
                    .class('link t-small shrink-0')
                    .attr('type', 'button')
                    .on('click', RulesMessage.ClickedViewExperiment())
                    .children('View experiment'),
                }),
            overrides(h, {
              variants,
              users: model.draft.users,
              locked: kept,
              who: model.who,
              pinVariant: model.pinVariant,
            }),
          ),
        ),
        h.footer.class('panel-footer flex flex-wrap items-center gap-2').children(
          h.span.key('note').class('t-small t-secondary mr-auto').children(FOOTER[mode]),
          // Keyed, so Save stays the same button (and keeps focus) as Discard comes and goes.
          changed
            ? Button(h, { size: 's', variant: 'link' })
                .key('discard')
                .on('click', RulesMessage.ClickedDiscard())
                .children('Discard')
            : null,
          Button(h, { size: 's', variant: 'primary', disabled: kept || !changed || model.saving })
            .key('save')
            .attr('title', kept ? KEPT_WHY : undefined)
            .on('click', RulesMessage.ClickedSave())
            .children(model.saving ? 'Saving…' : 'Save rules'),
        ),
        ConfirmDialog(h, {
          key: 'confirm',
          open: model.confirming,
          title: `Change the rules for ${flag.name} on ${stage}?`,
          description: model.asked,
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
    /** Kept rules: in the same controls, off. */
    readonly locked: boolean;
    readonly who: string;
    readonly pinVariant: string;
  },
) => {
  const { variants, users, locked } = options;
  const entries = Object.entries(users);
  const variantOptions = variants.map((v) => ({ value: v, label: v, mono: true }));
  const pinnable = pinKey(options.who) !== '';
  const list = entries.map(([u, v]) =>
    h.li
      .key(u)
      .class('pin-row')
      .children(
        h.span.class('mono min-w-0 flex-1 truncate').attr('title', u).children(u),
        SelectField(h, {
          key: `variant:${u}`,
          props: {
            label: `Variant for ${u}`,
            options: variantOptions,
            value: v,
            size: 's',
            disabled: locked,
          },
          onEmit: {
            Picked: ({ value }) => RulesMessage.PickedUserVariant({ user: u, variant: value }),
          },
        }),
        IconButton(h, { icon: 'close', label: `Unpin ${u}`, size: 's', disabled: locked })
          .ref(UnpinButton.at(u))
          .on('click', RulesMessage.ClickedUnpin({ user: u })),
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
          .children('They get their variant whatever the rollout, by email or by user hash.'),
      ),
      h.form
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
              disabled: locked ? '' : undefined,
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
              disabled: locked,
            },
            onEmit: { Picked: ({ value }) => RulesMessage.PickedPinVariant({ variant: value }) },
          }),
          Button(h, { size: 's', icon: 'add-plus', type: 'submit', disabled: locked || !pinnable }).children(
            'Pin',
          ),
        ),
      // None pinned keeps a row's room in the list's frame: the likeliest flags have none or one, so
      // a first visit drawn without knowing which is right for both.
      entries.length === 0
        ? h.p.key('no-pins').class('pin-list pin-none').children('No users pinned')
        : h.ul.key('pins').class('pin-list').children(list),
    );
};

/** A select's trigger, unseen under a shimmer of its size: its value sets its width. */
const pickerGhost = <M>(h: Html.H<M>, value: string, size?: 's') =>
  Ghost(h, 'rounded-(--radius-control)', [
    h.span
      .class('picker select-field')
      .attr('data-size', size)
      .children(
        h.span.class('picker-value').children(h.span.class('mono select-field-mono').children(value)),
        h.span.class('select-field-icon').children(Icon(h, 'angle-down', 's')),
      ),
  ]);

/**
 * The rules' card while the flag is read, in the shape this browser last saw it in (`flag`): its
 * mode's controls or lines, the words they held and each pinned user's row, so it lands without
 * moving what's under it. Without one seen, an on-or-off flag's (the likeliest kind): the rollout's
 * field beside the pinned users' (under it on a phone).
 */
export const RulesLoading = <M>(h: Html.H<M>, flag?: FlagSummary) => {
  const s = flag?.state;
  const variants = variantsOf(flag ?? {});
  const mode = flag === undefined ? 'edit' : modeOf(flag);
  const users = Object.entries(s?.users ?? {});
  const words = (text: string) => SkeletonText(h, text);
  const mono = (text: string) => h.code.class('mono').children(SkeletonText(h, text));
  return h.section
    .class('panel')
    .attrs({ 'aria-label': 'Rules', 'aria-busy': 'true' })
    .children(
      h.header
        .class('panel-header')
        .children(
          h.div
            .class('panel-heading')
            .children(
              h.h2.class('panel-title').children('Rules'),
              h.p
                .class('panel-description')
                .children(words(flag === undefined ? '50% get true' : summaryOf(flag))),
            ),
        ),
      h.div.class('panel-body').children(
        h.div
          .class('flag-rules')
          .attr('aria-hidden', 'true')
          .children(
            mode !== 'experiment' || s === undefined
              ? h.div
                  .class('flex flex-col gap-5')
                  .children(
                    rolloutRoom(h, variants[0] ?? 'false'),
                    flag?.variants === undefined || s === undefined
                      ? null
                      : h.div
                          .class('field')
                          .children(
                            h.span.class('field-label').children('The rollout gets'),
                            pickerGhost(h, servedOf(s)),
                          ),
                  )
              : experimentRollout(h, {
                  state: s,
                  fallback: variants[0] ?? 'false',
                  words,
                  mono,
                  view: h.span.class('t-small shrink-0').children(words('View experiment')),
                }),
            h.div.class('flex min-w-0 flex-col gap-2').children(
              h.div.children(
                h.h3.class('t-heading-xs').children('Pinned users'),
                h.p
                  .class('t-small t-secondary')
                  .children('They get their variant whatever the rollout, by email or by user hash.'),
              ),
              // The pin's field, its variant and Pin: they wrap on a phone as the form's controls do.
              h.div
                .class('flex flex-wrap items-center gap-2')
                .children(
                  Skeleton(h, 'h-(--control-height-s) min-w-48 flex-1 rounded-(--radius-control)'),
                  pickerGhost(h, variants[1] ?? variants[0] ?? 'true', 's'),
                  Ghost(h, 'rounded-(--radius-control)', [
                    Button(h, { size: 's', icon: 'add-plus' }).attr('tabindex', '-1').children('Pin'),
                  ]),
                ),
              users.length === 0
                ? h.p.class('pin-list pin-none').children(words('No users pinned'))
                : h.ul.class('pin-list').children(
                    users.map(([u, v]) =>
                      h.li
                        .key(u)
                        .class('pin-row')
                        .children(
                          h.span.class('mono min-w-0 flex-1 truncate').children(words(u)),
                          pickerGhost(h, v, 's'),
                          Ghost(h, 'rounded-(--radius-control)', [
                            IconButton(h, { icon: 'close', label: '', size: 's' }).attr('tabindex', '-1'),
                          ]),
                        ),
                    ),
                  ),
            ),
          ),
      ),
      h.footer
        .class('panel-footer flex flex-wrap items-center gap-2')
        .children(
          h.span.class('t-small t-secondary mr-auto').children(FOOTER[mode]),
          Button(h, { size: 's', variant: 'primary', disabled: true }).children('Save rules'),
        ),
    );
};
