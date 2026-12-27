/**
 * Who gets a flag on a stage: its switch, the users pinned to a value of their own, and how much of
 * everyone else is rolled out to, in the order they're decided. A running experiment sets the rollout
 * itself, so only the pins can be changed until it's stopped. On production a change waits for its
 * review, and each part that would change says what it was.
 */
import {
  FlagSummary,
  flagVariants,
  isFlagUser,
  MAX_FLAG_USERS,
  PROD_STAGE,
  UpdateFlagRequest,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { absurd, Schema } from 'effect';
import { Command, UiSchema, type View } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { WorkKey } from '../../shell/WorkKey.ts';
import { HoldsHeights } from '../../ui/held.ts';
import { HelpTip } from '../../ui/HelpTip.ts';
import { Icon } from '../../ui/Icon.ts';
import { Button, Section } from '../../ui/parts.ts';
import { SelectField } from '../../ui/SelectField.ts';
import { askFor, changedOffer, controlId, flagAnswers, flagNow, refusedToast } from './changes.ts';
import {
  defaultOf,
  differences,
  isOn,
  servedOf,
  share,
  splitText,
  switched,
  variantLabel,
} from './settings.ts';

/** The slider's marks, each a press away. */
const MARKS = [0, 25, 50, 75, 100];

const PinInput = Html.ref('FlagPinInput', 'input');

const RulesMessage = UiSchema.TaggedEnum({
  Switched: {},
  /** The slider moved, before it's let go. */
  Dragged: { rollout: Schema.String },
  SetRollout: { rollout: Schema.String },
  PickedServed: { variant: Schema.String },
  TypedPin: { value: Schema.String },
  PickedPinned: { variant: Schema.String },
  SubmittedPin: {},
  Unpinned: { who: Schema.String },
  ...flagAnswers,
});
type RulesMessage = typeof RulesMessage.Type;

/** What someone's pinned to unless said otherwise: what the flag is for. */
const pinnedTo = (flag: FlagSummary) => servedOf({ ...flag.state, serve: undefined });

/** Whose rules' heights are kept, for the page to hold their room while the flag is read. */
export const rulesHeld = (app: string, stage: string, flag: string): string =>
  `flag-rules:${app}/${stage}/${flag}`;

export const FlagRules = Html.component({
  name: 'FlagRules',
  props: Schema.Struct({ app: AppName, stage: StageName, flag: FlagSummary }),
  model: Schema.Struct({
    /** A preview's change on its way: the controls show it at once. */
    asked: Schema.NullOr(UpdateFlagRequest),
    /** Where the slider is while it's dragged. */
    dragged: Schema.NullOr(Schema.Finite),
    pin: Schema.String,
    /** The variant to pin them to; null for the usual one. */
    to: Schema.NullOr(Schema.String),
    problem: Schema.NullOr(Schema.String),
  }),
  message: RulesMessage,
  reads: { work: { owner: WorkKey, optional: true } },
  restore: (model) => ({ ...model, asked: null, dragged: null }),
}).make({
  init: () => ({ asked: null, dragged: null, pin: '', to: null, problem: null }),
  update: ($, message) => {
    const { model } = $;
    const places = $.reads.work?.places;
    const { state: now } = flagNow($.props, places, model.asked);
    const pins = now.users ?? {};
    const ask = (change: UpdateFlagRequest) => {
      const still = $.evolve({ dragged: null });
      const { queued, sent } = askFor($.props, places, model.asked, change);
      if (queued !== undefined) return still.send(WorkKey, queued);
      return sent === undefined ? still : still.evolve({ asked: sent.asked }).run(sent.update);
    };
    switch (message._tag) {
      case 'Switched':
        return ask(switched(now, !isOn(now)));
      case 'Dragged':
        return $.evolve({ dragged: Number(message.rollout) });
      case 'SetRollout':
        return ask({ rollout: Number(message.rollout) });
      case 'PickedServed':
        return ask({ serve: message.variant });
      case 'TypedPin':
        return $.evolve({ pin: message.value, problem: null });
      case 'PickedPinned':
        return $.evolve({ to: message.variant });
      case 'SubmittedPin': {
        const who = model.pin.trim().toLowerCase();
        const problem =
          who === ''
            ? 'Type an email or a user hash'
            : !isFlagUser(who)
              ? 'That’s neither an email nor a user hash'
              : pins[who] === undefined && Object.keys(pins).length >= MAX_FLAG_USERS
                ? `A flag pins at most ${MAX_FLAG_USERS} users`
                : null;
        const field = HtmlCommand.Focus.make({ ref: PinInput }).pipe(Command.asNoop);
        return problem !== null
          ? $.evolve({ problem }).run(field)
          : ask({ users: { ...pins, [who]: model.to ?? pinnedTo($.props.flag) } })
              .evolve({ pin: '', to: null, problem: null })
              .run(field);
      }
      case 'Unpinned':
        return ask({
          users: Object.fromEntries(Object.entries(pins).filter(([who]) => who !== message.who)),
        }).run(HtmlCommand.Focus.make({ ref: PinInput }).pipe(Command.asNoop));
      case 'Changed':
        return $.evolve({ asked: null }).send(WorkKey, changedOffer($.props, message));
      case 'Refused':
        return $.evolve({ asked: null }).send(ToastProvider, refusedToast($.props, message));
      default:
        return absurd<never>(message);
    }
  },
  view: (h, model) => {
    const { app, stage, flag } = h.props;
    const { queued, state: now } = flagNow(h.props, h.reads.work?.places, model.asked);
    const held = flag.state.experiment !== undefined;
    // Rules nothing reads any more aren't changed, only deleted.
    const fixed = !flag.declared;
    const on = isOn(now);
    const said = (variant: string) => variantLabel(now, variant);
    const usual = pinnedTo(flag);
    const pins = Object.entries(now.users ?? {});
    const same = pins.every(([, variant]) => variant === usual);
    const rollout = model.dragged ?? now.rollout;
    const waiting = queued === undefined ? [] : differences(flag.state, queued);
    return Section(h, {
      title: `Who gets it on ${stage}`,
      beside: [
        HelpTip(h, {
          key: 'help',
          props: {
            label: 'How a flag decides',
            text: `The first rule that matches decides. ${stage === PROD_STAGE ? 'Changes on prod are reviewed before they apply.' : `Changes on ${stage} apply at once.`} Either way a server or a browser has them within 30 seconds.`,
          },
        }),
      ],
      end: held
        ? [h.span.class('flag-master').children('On for its experiment')]
        : fixed
          ? [h.span.class('flag-master').children('Not read')]
          : [
              h.span
                .class('flag-master')
                .id(controlId(stage, flag.name))
                .children(
                  h.span.attr('aria-hidden', 'true').children(on ? 'On' : 'Off'),
                  h.button
                    .class('toggle')
                    .attrs({
                      type: 'button',
                      role: 'switch',
                      'aria-checked': on ? 'true' : 'false',
                      'aria-label': `${flag.name} on ${stage}`,
                      'aria-busy': model.asked === null ? undefined : 'true',
                    })
                    .on('click', RulesMessage.Switched()),
                ),
            ],
      children: [
        h.ol
          .class('flag-rules')
          .onMount(HoldsHeights({ key: rulesHeld(app, stage, flag.name), parts: ':scope > li' }))
          // With no switch over them, its controls are the pins'.
          .attr('id', held || fixed ? controlId(stage, flag.name) : undefined)
          .children(
            rule(h, 1, [
              h.div
                .class('flag-rule-head')
                .children(
                  h.b.children('Pinned users'),
                  h.span
                    .class('t-secondary')
                    .children(
                      !on && !held
                        ? 'get theirs only while the flag is on'
                        : same
                          ? now.variants === undefined
                            ? 'always get it on'
                            : `always get ${said(usual)}`
                          : 'always get what they’re pinned to',
                    ),
                ),
              h.div.class('flag-pins').children(
                pins.length === 0 && fixed ? h.span.class('t-secondary').children('Nobody pinned') : null,
                ...pins.map(([who, variant]) =>
                  h.span
                    .key(`pin:${who}`)
                    .class('flag-pin')
                    .children(
                      h.span.class('mono truncate').attr('title', who).children(who),
                      variant === usual ? null : h.span.class('flag-pin-to').children(said(variant)),
                      fixed
                        ? null
                        : h.button
                            .attrs({
                              type: 'button',
                              'aria-label': `Unpin ${who}`,
                              title: `Unpin ${who}`,
                              'data-hit': '',
                            })
                            .on('click', RulesMessage.Unpinned({ who }))
                            .children(Icon(h, 'x', 's')),
                    ),
                ),
                fixed ? null : pinForm(h, { model, variants: flagVariants(now), usual, said }),
              ),
              model.problem === null
                ? null
                : h.p.class('flag-pin-problem').attr('role', 'alert').children(model.problem),
            ]),
            rule(h, 2, [
              h.div.class('flag-rule-head').children(
                h.b.children(on || held ? 'Everyone else' : 'Everyone'),
                ...(held
                  ? [
                      h.span
                        .class('t-secondary')
                        .children(
                          `split ${splitText(flag.state)}${now.rollout >= 100 ? '' : `, ${share(now.rollout)} of them; the rest get ${said(defaultOf(now))}`}`,
                        ),
                    ]
                  : !on
                    ? [
                        h.span
                          .class('t-secondary')
                          .children(
                            now.variants === undefined
                              ? `gets it off: the flag is off on ${stage}`
                              : `gets ${defaultOf(now)}: the flag is off on ${stage}`,
                          ),
                      ]
                    : now.variants === undefined
                      ? [h.span.class('t-secondary').children('gets it on at')]
                      : [
                          h.span.class('t-secondary').children('gets'),
                          fixed
                            ? h.span.class('mono').children(servedOf(now))
                            : SelectField(h, {
                                key: 'served',
                                props: {
                                  label: `Variant on ${stage}`,
                                  size: 's',
                                  value: servedOf(now),
                                  options: flagVariants(now).map((variant) => ({
                                    value: variant,
                                    label: variant,
                                  })),
                                },
                                onEmit: {
                                  Picked: ({ value }) => RulesMessage.PickedServed({ variant: value }),
                                },
                              }),
                          h.span
                            .class('t-secondary')
                            .children(servedOf(now) === defaultOf(now) ? 'whatever the rollout' : 'at'),
                        ]),
                held
                  ? null
                  : HelpTip(h, {
                      key: 'buckets',
                      props: {
                        label: 'How the rollout picks people',
                        text: `Each user keeps their place, so the ones who have it still do as it grows. Visitors who aren’t signed in are picked by session.${now.variants === undefined ? '' : ` Whoever isn’t in it gets ${defaultOf(now)}.`}`,
                      },
                    }),
                on && !held
                  ? h.span
                      .class('flag-share-big tabular')
                      .attr('aria-hidden', 'true')
                      .children(share(rollout))
                  : null,
              ),
              held ? null : slider(h, { flag, stage, rollout, off: !on || fixed }),
            ]),
          ),
        waiting.length === 0
          ? null
          : h.div
              .key('waiting')
              .class('flag-waiting')
              .children(
                waiting.map(({ field, was, now: next }) =>
                  h.span
                    .key(`${field}:${next ?? was}`)
                    .children(
                      h.span.class('t-secondary').children(next === undefined ? 'unpinned' : field),
                      next === undefined
                        ? h.b.children(was)
                        : h.span.children(was === undefined ? null : `${was} → `, h.b.children(next)),
                    ),
                ),
                h.span.class('t-secondary t-small').children('Not applied yet'),
              ),
      ],
    });
  },
});

const rule = <C extends View.Children<RulesMessage>>(h: Html.H<RulesMessage>, n: number, children: C) =>
  h.li
    .key(String(n))
    .class('flag-rule')
    .children(
      h.span.class('flag-rule-n').attr('aria-hidden', 'true').children(String(n)),
      h.div.class('flag-rule-body').children(children),
    );

/** Who to pin and, once there's someone, to which variant. */
const pinForm = (
  h: Html.H<RulesMessage>,
  options: {
    readonly model: { readonly pin: string; readonly to: string | null; readonly problem: string | null };
    readonly variants: ReadonlyArray<string>;
    readonly usual: string;
    readonly said: (variant: string) => string;
  },
) => {
  const { model, variants, usual, said } = options;
  return h.form
    .key('pin')
    .class('flag-pin-form')
    .attr('novalidate', '')
    .on('submit', RulesMessage.SubmittedPin())
    .children(
      h.label.class('flag-pin-field').children(
        Icon(h, 'plus', 's'),
        h.input
          .ref(PinInput)
          .attrs({
            type: 'text',
            placeholder: 'Email or user hash',
            'aria-label': 'Pin a user',
            'aria-invalid': model.problem === null ? undefined : 'true',
            autocomplete: 'off',
            autocapitalize: 'off',
            spellcheck: 'false',
          })
          .value(model.pin)
          .on('input', ({ value }) => RulesMessage.TypedPin({ value })),
      ),
      model.pin.trim() === ''
        ? null
        : h.span.class('flag-pin-add').children(
            h.span.class('t-secondary').children('gets'),
            SelectField(h, {
              key: 'pinned-to',
              props: {
                label: 'What they get',
                size: 's',
                value: model.to ?? usual,
                options: variants.map((variant) => ({ value: variant, label: said(variant) })),
              },
              onEmit: { Picked: ({ value }) => RulesMessage.PickedPinned({ variant: value }) },
            }),
            Button(h, { size: 's' }).attr('type', 'submit').children('Pin'),
          ),
    );
};

/** The share of everyone else, dragged or typed with the arrow keys, its marks a press away. */
const slider = (
  h: Html.H<RulesMessage>,
  options: {
    readonly flag: FlagSummary;
    readonly stage: string;
    readonly rollout: number;
    readonly off: boolean;
  },
) => {
  const { flag, stage, rollout, off } = options;
  const at = off ? 0 : rollout;
  return h.div
    .key('slider')
    .class('flag-slider')
    .attr('data-off', off ? '' : undefined)
    .style({ '--at': `${at}%` })
    .children(
      h.input
        .class('flag-range')
        .attrs({
          type: 'range',
          min: '0',
          max: '100',
          // In fives, unless it's somewhere between already.
          step: flag.state.rollout % 5 === 0 ? '5' : flag.state.rollout % 1 === 0 ? '1' : '0.1',
          'aria-label': `Rollout on ${stage}`,
          'aria-valuetext': share(at),
        })
        .disabled(off)
        .value(String(at))
        .on('input', ({ value }) => RulesMessage.Dragged({ rollout: value }))
        .on('change', ({ value }) => RulesMessage.SetRollout({ rollout: value })),
      h.div.class('flag-marks').children(
        MARKS.map((mark) =>
          h.button
            .key(String(mark))
            .attrs({
              type: 'button',
              'aria-label': `Set the rollout to ${mark}%`,
              'aria-disabled': off ? 'true' : undefined,
            })
            .style({ left: `${mark}%` })
            .on('click', () => (off ? undefined : RulesMessage.SetRollout({ rollout: String(mark) })))
            .children(`${mark}%`),
        ),
      ),
    );
};
