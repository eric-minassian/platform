/**
 * What the flags pages share: a flag's on/off switch and its delete (both ask
 * first: they change what a stage's users get at once), how its rules read,
 * and its last day's exposures by variant.
 */
import { BOOLEAN_VARIANTS, type FlagState, FlagSummary } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { Command, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { countOf } from '#domain/analytics';
import { failureMessage } from '#domain/errors';
import { fmtNum } from '#domain/format';
import { CATEGORICAL } from '#domain/series';
import { ConfirmDialog } from '../../ui/Confirm.ts';
import { Button } from '../../ui/parts.ts';
import { RemoveFlag, UpdateFlag } from './commands.ts';

/** A flag's variants, the default first: `false`, `true` for an on/off flag. */
export const variantsOf = (f: Pick<FlagState, 'variants'>): ReadonlyArray<string> =>
  f.variants ?? BOOLEAN_VARIANTS;

/** What a unit in the rollout gets without a split: `serve`, else `true` or the second variant. */
export const servedOf = (s: FlagState): string => {
  const variants = variantsOf(s);
  return s.serve !== undefined && variants.includes(s.serve) ? s.serve : (variants[1] ?? variants[0]!);
};

/** `100% get cards`, `50/50 split`, or who gets the default when it's off. */
export const rulesText = (s: FlagState): string => {
  const fallback = variantsOf(s)[0]!;
  if (!s.enabled) return `Everyone gets ${fallback}`;
  const split = s.split === undefined ? [] : Object.entries(s.split).filter(([, w]) => w > 0);
  if (split.length > 0) {
    const total = split.reduce((a, [, w]) => a + w, 0);
    const shares = split.map(([v, w]) => `${v} ${Math.round((w / total) * 100)}`).join(' · ');
    return `${s.rollout < 100 ? `${fmtNum(s.rollout)}% split ` : 'Split '}${shares}`;
  }
  if (s.rollout <= 0) return `Nobody in the rollout: everyone gets ${fallback}`;
  return `${fmtNum(s.rollout)}% get ${servedOf(s)}`;
};

/** `2 users pinned`, the overrides a flag pins. */
export const overridesText = (s: FlagState): string => {
  const n = Object.keys(s.users ?? {}).length;
  return n ? countOf(n, 'user pinned', 'users pinned') : 'No users pinned';
};

/** An experiment's split as shares of 100: `list 50 · cards 50`. */
export const sharesText = (split: Readonly<Record<string, number>>): string => {
  const weighted = Object.entries(split).filter(([, w]) => w > 0);
  const total = weighted.reduce((a, [, w]) => a + w, 0);
  return weighted.map(([v, w]) => `${v} ${Math.round((w / total) * 100)}`).join(' · ');
};

/** A variant's colour: by its place in the flag's variants, so it's the same everywhere. */
export const variantColor = (variants: ReadonlyArray<string>, variant: string): string =>
  CATEGORICAL[Math.max(0, variants.indexOf(variant)) % CATEGORICAL.length]!;

/** The flag's variants and any other read in the last day (one it no longer declares). */
export const exposedVariants = (
  variants: ReadonlyArray<string>,
  exposures: Readonly<Record<string, number>>,
) => [...variants, ...Object.keys(exposures).filter((v) => !variants.includes(v))];

/** The last day's exposures as one bar split by variant, with each one's count. */
export const Exposures = <M>(
  h: Html.H<M>,
  options: {
    readonly variants: ReadonlyArray<string>;
    readonly exposures: Readonly<Record<string, number>>;
    readonly legend?: boolean | undefined;
  },
) => {
  const { exposures } = options;
  const known = exposedVariants(options.variants, exposures);
  const total = known.reduce((a, v) => a + (exposures[v] ?? 0), 0);
  if (total === 0) return h.span.class('t-small t-secondary').children('None in 24 hours');
  return h.div.class('exposures').children(
    h.span.class('sr-only').children(known.map((v) => `${v} ${fmtNum(exposures[v] ?? 0)}`).join(', ')),
    h.div
      .class('exposures-bar')
      .attr('aria-hidden', 'true')
      .children(
        known.map((v) =>
          exposures[v]
            ? h.span
                .key(v)
                .style({ width: `${(exposures[v] / total) * 100}%`, background: variantColor(known, v) })
            : null,
        ),
      ),
    options.legend === false
      ? null
      : h.ul
          .class('exposures-legend')
          .attr('aria-hidden', 'true')
          .children(
            known.map((v) =>
              h.li
                .key(v)
                .class('flex items-center gap-1.5')
                .children(
                  h.span.class('legend-swatch').style({ background: variantColor(known, v) }),
                  h.span.class('mono text-[var(--text)]').children(v),
                  h.span.class('tabular').children(fmtNum(exposures[v] ?? 0)),
                ),
            ),
          ),
  );
};

const toast = (id: string, title: string, type: 'success' | 'error') => ({
  _tag: 'RequestedAdd' as const,
  toast: { id, title, type },
});

// ---------------------------------------------------------------------------
// The switch
// ---------------------------------------------------------------------------

const FlagSwitchMessage = UiSchema.TaggedEnum({
  ChangedSwitch: { on: Schema.Boolean },
  ClickedConfirm: {},
  RequestedClose: {},
  Succeeded: { on: Schema.Boolean },
  Failed: { reason: Schema.String },
});

/**
 * Turns a flag on or off after asking; switching on a flag nobody is rolled out to rolls it out to
 * everyone. When it can't be switched, it says why beside it (under it, `stacked`, in a table).
 */
export const FlagSwitch = Html.component({
  name: 'FlagSwitch',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    flag: FlagSummary,
    stacked: Schema.optional(Schema.Boolean),
  }),
  model: Schema.Struct({
    /** The state the confirmation asks to switch to. */
    asking: Schema.NullOr(Schema.Boolean),
    /** The change is in flight: another confirm issues nothing. */
    saving: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
  }),
  message: FlagSwitchMessage,
  restore: (model) => ({ ...model, asking: null, saving: false, error: null }),
}).make({
  init: () => ({ asking: null, saving: false, error: null }),
  update: ($, message) => {
    const { app, stage, flag } = $.props;
    const s = flag.state;
    return FlagSwitchMessage.match(message, {
      ChangedSwitch: (msg) => $.evolve({ asking: msg.on, error: null }),
      RequestedClose: () => ($.model.saving ? $.model : $.evolve({ asking: null, error: null })),
      ClickedConfirm: () => {
        const on = $.model.asking;
        if (on === null || $.model.saving) return $.model;
        const everyone = on && s.rollout <= 0;
        return $.evolve({ saving: true, error: null }).run(
          UpdateFlag.make({
            app,
            stage,
            flag: flag.name,
            change: everyone ? { enabled: true, rollout: 100 } : { enabled: on },
          }).pipe(
            Command.match({
              onSuccess: () => FlagSwitchMessage.Succeeded({ on }),
              onFailure: (failure) => FlagSwitchMessage.Failed({ reason: failureMessage(failure) }),
            }),
          ),
        );
      },
      Succeeded: (msg) =>
        $.evolve({ asking: null, saving: false }).send(
          ToastProvider,
          toast(`flag:${flag.name}`, `${flag.name} is ${msg.on ? 'on' : 'off'} on ${stage}`, 'success'),
        ),
      Failed: (msg) => $.evolve({ saving: false, error: msg.reason }),
    });
  },
  view: (h, model) => {
    const { flag, stage, stacked } = h.props;
    const s = flag.state;
    // Why it can't be switched: an undeclared flag's rules aren't served; an experiment holds it on.
    const held = !flag.declared
      ? 'Not served'
      : s.experiment !== undefined
        ? 'Held on by its experiment'
        : undefined;
    const why = h.id('why');
    const on = model.asking ?? false;
    const everyone = on && s.rollout <= 0;
    return h.span
      .class('flag-switch')
      .attr('data-stacked', stacked ? '' : undefined)
      .children(
        h.input
          .class('toggle')
          .attrs({
            type: 'checkbox',
            role: 'switch',
            'aria-label': `${flag.name} on`,
            'aria-describedby': held === undefined ? undefined : why,
            disabled: held === undefined ? undefined : '',
            'data-disabled': held === undefined ? undefined : '',
          })
          .checked(s.enabled)
          .on('change', ({ checked }) => FlagSwitchMessage.ChangedSwitch({ on: checked })),
        // A switch that can't be used reads as quietly as it looks.
        h.span
          .class('t-small whitespace-nowrap', s.enabled && held === undefined ? '' : 't-secondary')
          .children(
            s.enabled ? 'On' : 'Off',
            held !== undefined && !stacked ? h.span.id(why).children(` · ${held}`) : null,
          ),
        held !== undefined && stacked
          ? h.span.id(why).class('flag-switch-held t-small t-secondary whitespace-nowrap').children(held)
          : null,
        ConfirmDialog(h, {
          key: 'confirm',
          open: model.asking !== null,
          title: `Turn ${flag.name} ${on ? 'on' : 'off'} on ${stage}?`,
          description: on
            ? everyone
              ? `Every user and session gets ${servedOf(s)}, within 30 seconds.`
              : `${fmtNum(s.rollout)}% of users and sessions get ${servedOf(s)}, the rest ${variantsOf(s)[0]}, within 30 seconds.`
            : `Everyone gets ${variantsOf(s)[0]} within 30 seconds. Its rollout and overrides are kept.`,
          confirmLabel: on ? `Turn ${flag.name} on` : `Turn ${flag.name} off`,
          danger: !on,
          running: model.saving,
          error: model.error,
          onConfirm: FlagSwitchMessage.ClickedConfirm(),
          onClose: FlagSwitchMessage.RequestedClose(),
        }),
      );
  },
});

// ---------------------------------------------------------------------------
// Delete
// ---------------------------------------------------------------------------

const DeleteFlagMessage = UiSchema.TaggedEnum({
  ClickedDelete: {},
  ClickedConfirm: {},
  RequestedClose: {},
  Succeeded: {},
  Failed: { reason: Schema.String },
});

export const DeleteFlagEvents = UiSchema.TaggedEnum({ Deleted: {} });

/** Deletes the kept rules of a flag the live deployment no longer declares, after asking. */
export const DeleteFlag = Html.component({
  name: 'DeleteFlag',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    name: Schema.String,
    size: Schema.optional(Schema.Literals(['s'])),
  }),
  model: Schema.Struct({
    confirming: Schema.Boolean,
    /** The delete is in flight: another confirm issues nothing. */
    deleting: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
  }),
  message: DeleteFlagMessage,
  events: DeleteFlagEvents,
  restore: (model) => ({ ...model, confirming: false, deleting: false, error: null }),
}).make({
  init: () => ({ confirming: false, deleting: false, error: null }),
  update: ($, message) => {
    const { app, stage, name } = $.props;
    return DeleteFlagMessage.match(message, {
      ClickedDelete: () => $.evolve({ confirming: true, error: null }),
      RequestedClose: () => ($.model.deleting ? $.model : $.evolve({ confirming: false, error: null })),
      ClickedConfirm: () => {
        if ($.model.deleting) return $.model;
        return $.evolve({ deleting: true, error: null }).run(
          RemoveFlag.make({ app, stage, flag: name }).pipe(
            Command.match({
              onSuccess: () => DeleteFlagMessage.Succeeded(),
              onFailure: (failure) => DeleteFlagMessage.Failed({ reason: failureMessage(failure) }),
            }),
          ),
        );
      },
      Succeeded: () =>
        $.evolve({ confirming: false, deleting: false })
          .send(ToastProvider, toast(`flag-delete:${name}`, `Deleted ${name}’s rules`, 'success'))
          .emit(DeleteFlagEvents.Deleted()),
      Failed: (msg) => $.evolve({ deleting: false, error: msg.reason }),
    });
  },
  view: (h, model) => {
    const { name, stage } = h.props;
    return h.span.class('contents').children(
      Button(h, { size: h.props.size, icon: 'remove' })
        .attr('aria-label', `Delete ${name}`)
        .on('click', DeleteFlagMessage.ClickedDelete())
        .children('Delete'),
      ConfirmDialog(h, {
        key: 'confirm',
        open: model.confirming,
        title: `Delete ${name}’s rules on ${stage}?`,
        description:
          'The live deployment no longer declares it. Declaring it again starts it off, with new rules.',
        confirmLabel: 'Delete rules',
        danger: true,
        running: model.deleting,
        error: model.error,
        onConfirm: DeleteFlagMessage.ClickedConfirm(),
        onClose: DeleteFlagMessage.RequestedClose(),
      }),
    );
  },
});
