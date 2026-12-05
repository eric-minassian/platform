/**
 * What the flags pages share: a flag's on/off switch and its delete (both ask
 * first: they change what a stage's users get at once), how its rules read,
 * and its last day's exposures by variant.
 */
import { BOOLEAN_VARIANTS, FlagState, FlagSummary } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { Command, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { countOf } from '#domain/analytics';
import { failureMessage } from '#domain/errors';
import { fmtNum } from '#domain/format';
import { CATEGORICAL } from '#domain/series';
import { stageMemory } from '../../queries/remembered.ts';
import { onUndo, undoId, undoToast } from '../../shell/Toasts.ts';
import { ConfirmDialog } from '../../ui/Confirm.ts';
import { MenuButton } from '../../ui/MenuButton.ts';
import { Button } from '../../ui/parts.ts';
import { RowControls } from '../../ui/rows.ts';
import { RemoveFlag, UpdateFlag } from './commands.ts';

/**
 * The flags a stage had when last read, kept in this browser by `app/stage`: the list holds as many
 * rows, and a flag's page opened by link draws the flag in its shape from the first paint (whether
 * the live deployment still declares it, its kind and rules), or, one the stage didn't have, no flag.
 */
export const listedMemory = stageMemory('flags', Schema.Array(FlagSummary));

export const RememberListed = Command.make(
  'RememberFlagsListed',
  { args: { key: Schema.String, flags: Schema.Array(FlagSummary) } },
  ({ key, flags }) => listedMemory.write(key, flags),
);

/** What of a flag shapes its page, as its links carry it (the Flag route's search): only what isn't the usual. */
export interface FlagShape {
  readonly variants?: string | undefined;
  readonly held?: string | undefined;
  readonly declared?: boolean | undefined;
  readonly pins?: number | undefined;
  readonly exposed?: boolean | undefined;
}

export const flagShapeOf = (f: FlagSummary): FlagShape => {
  const pins = Object.keys(f.state.users ?? {}).length;
  return {
    variants: f.variants?.join(','),
    held: f.state.experiment?.id,
    declared: f.declared ? undefined : false,
    pins: pins === 0 ? undefined : pins,
    exposed: Object.values(f.exposures).some((n) => n > 0) ? undefined : false,
  };
};

/**
 * A flag drawn from its link's shape until it's read: its kind, whether an experiment holds it or
 * the code dropped it, its pins' rows, whether anything read it. Its words are stand-ins (unseen
 * under the shimmer) of a usual length. Nothing when the link says nothing.
 */
export const flagFromShape = (name: string, shape: FlagShape): FlagSummary | undefined => {
  const { held, declared, pins, exposed } = shape;
  if (
    shape.variants === undefined &&
    held === undefined &&
    declared === undefined &&
    pins === undefined &&
    exposed === undefined
  ) {
    return undefined;
  }
  const variants = shape.variants?.split(',').filter((v) => v !== '');
  const names = variants ?? BOOLEAN_VARIANTS;
  const even = Math.round(100 / names.length);
  return {
    name,
    ...(variants === undefined ? {} : { variants }),
    declared: declared ?? true,
    state: {
      ...(variants === undefined ? {} : { variants }),
      enabled: true,
      rollout: held === undefined ? 50 : 100,
      salt: '',
      ...(held === undefined
        ? {}
        : {
            experiment: { id: held, goal: { kind: 'event' as const, name: 'item.saved' }, startedAt: 0 },
            split: Object.fromEntries(names.map((v) => [v, even])),
          }),
      ...(pins === undefined || pins === 0
        ? {}
        : {
            users: Object.fromEntries(
              Array.from({ length: pins }, (_, i) => [`user${i + 1}@example.com`, names[1] ?? names[0]]),
            ),
          }),
    },
    exposures: exposed === false ? {} : Object.fromEntries(names.map((v) => [v, 1000])),
  };
};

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

/**
 * An experiment's split, to say as `Split 50/50 between list and cards`: its shares of 100 and the
 * variants they go to, in order. An experiment has no name of its own, only an id (a ULID when it
 * was started here), so the split says what it is.
 */
export const splitOf = (
  split: Readonly<Record<string, number>>,
): { readonly shares: string; readonly variants: ReadonlyArray<string> } => {
  const weighted = Object.entries(split).filter(([, w]) => w > 0);
  const total = weighted.reduce((a, [, w]) => a + w, 0);
  return {
    shares: weighted.map(([, w]) => Math.round((w / total) * 100)).join('/'),
    variants: weighted.map(([v]) => v),
  };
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
  /** `rollout`: what it was, when switching on rolled it out to everyone. */
  Succeeded: { on: Schema.Boolean, rollout: Schema.NullOr(Schema.Finite) },
  Failed: { reason: Schema.String },
});

/** What a switch's toast id starts with; `FlagUndo` hears its Undo. */
const SWITCHED = 'flag-switch:';

/**
 * The id of a switch's toast, which carries what Undo puts back: the stage, on or off, the
 * rollout when switching on changed it, and then the flag (stage and state hold no colon).
 */
const switchedId = (stage: string, name: string, back: { on: boolean; rollout: number | null }) =>
  `${SWITCHED}${stage}:${back.on ? 'on' : 'off'}:${back.rollout ?? ''}:${name}`;

const switchedOf = (id: string) => {
  const [stage = '', state, rollout = '', ...name] = id.slice(SWITCHED.length).split(':');
  return {
    stage,
    on: state === 'on',
    rollout: rollout === '' ? null : Number(rollout),
    name: name.join(':'),
  };
};

/** Why a flag can't be switched: an undeclared flag's rules aren't served; an experiment holds it on. */
export const heldOf = (flag: FlagSummary): string | undefined =>
  !flag.declared
    ? 'Not served'
    : flag.state.experiment !== undefined
      ? 'Held on by its experiment'
      : undefined;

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
    /**
     * The state the confirmation asks to switch to, and the flag's as it was asked. It's kept while
     * the question closes (`open` false), so it fades out with the words it had.
     */
    asking: Schema.NullOr(Schema.Struct({ on: Schema.Boolean, state: FlagState, open: Schema.Boolean })),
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
    const closed = $.model.asking === null ? null : { ...$.model.asking, open: false };
    return FlagSwitchMessage.match(message, {
      ChangedSwitch: (msg) => $.evolve({ asking: { on: msg.on, state: s, open: true }, error: null }),
      RequestedClose: () => ($.model.saving ? $.model : $.evolve({ asking: closed, error: null })),
      ClickedConfirm: () => {
        if ($.model.asking === null || !$.model.asking.open || $.model.saving) return $.model;
        const on = $.model.asking.on;
        const everyone = on && s.rollout <= 0;
        return $.evolve({ saving: true, error: null }).run(
          UpdateFlag.make({
            app,
            stage,
            flag: flag.name,
            change: everyone ? { enabled: true, rollout: 100 } : { enabled: on },
          }).pipe(
            Command.match({
              onSuccess: () => FlagSwitchMessage.Succeeded({ on, rollout: everyone ? s.rollout : null }),
              onFailure: (failure) => FlagSwitchMessage.Failed({ reason: failureMessage(failure) }),
            }),
          ),
        );
      },
      Succeeded: (msg) =>
        $.evolve({ asking: closed, saving: false }).send(
          ToastProvider,
          undoToast(
            switchedId(stage, flag.name, { on: !msg.on, rollout: msg.rollout }),
            `${flag.name} is ${msg.on ? 'on' : 'off'} on ${stage}`,
          ),
        ),
      Failed: (msg) => $.evolve({ saving: false, error: msg.reason }),
    });
  },
  view: (h, model) => {
    const { flag, stage, stacked } = h.props;
    const s = flag.state;
    const held = heldOf(flag);
    const why = h.id('why');
    const on = model.asking?.on ?? false;
    // The question's words are the flag's as it was asked, until it's gone.
    const asked = model.asking?.state ?? s;
    const everyone = on && asked.rollout <= 0;
    // In a list's row, the switch and its question keep their clicks and keys (`RowControls`); the
    // words beside it are the row's, which opens from them as from the rest of it.
    return h.span
      .class('flag-switch')
      .attr('data-stacked', stacked ? '' : undefined)
      .children(
        RowControls(h, [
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
        ]),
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
        RowControls(h, [
          ConfirmDialog(h, {
            key: 'confirm',
            open: model.asking?.open === true,
            title: `Turn ${flag.name} ${on ? 'on' : 'off'} on ${stage}?`,
            description: on
              ? everyone
                ? `Every user and session gets ${servedOf(asked)}, within 30 seconds.`
                : `${fmtNum(asked.rollout)}% of users and sessions get ${servedOf(asked)}, the rest ${variantsOf(asked)[0]}, within 30 seconds.`
              : `Everyone gets ${variantsOf(asked)[0]} within 30 seconds. Its rollout and overrides are kept.`,
            confirmLabel: on ? `Turn ${flag.name} on` : `Turn ${flag.name} off`,
            danger: !on,
            running: model.saving,
            error: model.error,
            onConfirm: FlagSwitchMessage.ClickedConfirm(),
            onClose: FlagSwitchMessage.RequestedClose(),
          }),
        ]),
      );
  },
});

const FlagUndoMessage = UiSchema.TaggedEnum({
  PressedUndo: { id: Schema.String },
  SucceededUndo: { id: Schema.String },
  FailedUndo: { id: Schema.String, reason: Schema.String },
});

/**
 * Puts a flag back when its switch's toast's Undo is pressed, without asking again (the toast
 * said what changed). The page draws it: it outlives the row whose switch posted the toast.
 */
export const FlagUndo = Html.component({
  name: 'FlagUndo',
  props: Schema.Struct({ app: AppName }),
  model: Schema.Null,
  message: FlagUndoMessage,
}).make({
  init: () => null,
  subscriptions: () => [onUndo(SWITCHED, (id) => FlagUndoMessage.PressedUndo({ id }))],
  update: ($, message) =>
    FlagUndoMessage.match(message, {
      PressedUndo: ({ id }) => {
        const back = switchedOf(id);
        return $.run(
          UpdateFlag.make({
            app: $.props.app,
            stage: StageName.make(back.stage),
            flag: back.name,
            change:
              back.rollout === null ? { enabled: back.on } : { enabled: back.on, rollout: back.rollout },
          }).pipe(
            Command.match({
              onSuccess: () => FlagUndoMessage.SucceededUndo({ id }),
              onFailure: (failure) => FlagUndoMessage.FailedUndo({ id, reason: failureMessage(failure) }),
            }),
          ),
        );
      },
      // The spent toast goes, and a plain one says where the flag is now.
      SucceededUndo: ({ id }) => {
        const back = switchedOf(id);
        return $.send(ToastProvider, { _tag: 'RequestedClose', id: undoId(id) }).send(
          ToastProvider,
          toast(`flag:${back.name}`, `Turned ${back.name} back ${back.on ? 'on' : 'off'}`, 'success'),
        );
      },
      FailedUndo: ({ id, reason }) => {
        const back = switchedOf(id);
        return $.send(ToastProvider, { _tag: 'RequestedClose', id: undoId(id) }).send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: {
            id: `flag:${back.name}`,
            title: `Couldn't turn ${back.name} back ${back.on ? 'on' : 'off'}`,
            description: reason,
            type: 'error',
          },
        });
      },
    }),
  view: (h) => h.span.attr('hidden', ''),
});

// ---------------------------------------------------------------------------
// Delete
// ---------------------------------------------------------------------------

const DeleteFlagDialogMessage = UiSchema.TaggedEnum({
  ClickedConfirm: {},
  RequestedClose: {},
  Succeeded: {},
  Failed: { reason: Schema.String },
});

export const DeleteFlagDialogEvents = UiSchema.TaggedEnum({ Closed: {}, Deleted: {} });

/**
 * "Delete the rules for x?": the question before deleting the kept rules of a flag the live
 * deployment no longer declares, and the delete once a person agrees. It stays open while the delete
 * runs and if it fails. Its owner keeps whether it's open, and keeps it while it closes: in a list,
 * that's the page, as the row that asked goes with the rules.
 */
export const DeleteFlagDialog = Html.component({
  name: 'DeleteFlagDialog',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    name: Schema.String,
    open: Schema.Boolean,
    /** The id of the ··· menu that asked: the entry picked went with the menu, so focus goes back to it. */
    menuId: Schema.optional(Schema.String),
    /** The id of what takes focus once the rules are gone, and the row with them. */
    after: Schema.optional(Schema.String),
  }),
  model: Schema.Struct({
    /** The delete is in flight: another confirm issues nothing. */
    deleting: Schema.Boolean,
    deleted: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
  }),
  message: DeleteFlagDialogMessage,
  events: DeleteFlagDialogEvents,
  restore: () => ({ deleting: false, deleted: false, error: null }),
}).make({
  init: () => ({ deleting: false, deleted: false, error: null }),
  update: ($, message) => {
    const { app, stage, name } = $.props;
    return DeleteFlagDialogMessage.match(message, {
      RequestedClose: () =>
        $.model.deleting ? $.model : $.evolve({ error: null }).emit(DeleteFlagDialogEvents.Closed()),
      ClickedConfirm: () => {
        if ($.model.deleting || $.model.deleted || !$.props.open) return $.model;
        return $.evolve({ deleting: true, error: null }).run(
          RemoveFlag.make({ app, stage, flag: name }).pipe(
            Command.match({
              onSuccess: () => DeleteFlagDialogMessage.Succeeded(),
              onFailure: (failure) => DeleteFlagDialogMessage.Failed({ reason: failureMessage(failure) }),
            }),
          ),
        );
      },
      Succeeded: () =>
        $.evolve({ deleting: false, deleted: true })
          .send(ToastProvider, toast(`flag-delete:${name}`, `Deleted the rules for ${name}`, 'success'))
          .emit(DeleteFlagDialogEvents.Deleted()),
      Failed: (msg) => $.evolve({ deleting: false, error: msg.reason }),
    });
  },
  view: (h, model) => {
    const { name, stage, menuId, after } = h.props;
    // Focus goes back to the menu's button; once the rules are deleted (or going), on to `after`, as
    // the button goes with its row.
    const returnTo = after !== undefined && (model.deleting || model.deleted) ? after : menuId;
    return ConfirmDialog(h, {
      key: 'confirm',
      open: h.props.open,
      title: `Delete the rules for ${name} on ${stage}?`,
      description:
        'The live deployment no longer declares it. Declaring it again starts it off, with new rules.',
      confirmLabel: 'Delete rules',
      danger: true,
      running: model.deleting,
      error: model.error,
      ...(returnTo === undefined ? {} : { returnTo }),
      onConfirm: DeleteFlagDialogMessage.ClickedConfirm(),
      onClose: DeleteFlagDialogMessage.RequestedClose(),
    });
  },
});

/** A dropped flag's ··· menu in a list's row, holding the delete of its rules; the page asks. */
export const flagMenu = <M>(
  h: Html.H<M>,
  options: { readonly name: string; readonly id: string; readonly onDelete: M },
) =>
  MenuButton(h, {
    key: `menu:${options.name}`,
    props: {
      entries: [{ value: 'delete', label: 'Delete rules…', icon: 'remove', danger: true }],
      look: 'icon',
      icon: 'ellipsis',
      label: `Actions for ${options.name}`,
      align: 'end',
      size: 's',
      id: options.id,
    },
    onEmit: { Picked: ({ value }) => (value === 'delete' ? options.onDelete : undefined) },
  });

const DeleteFlagMessage = UiSchema.TaggedEnum({ ClickedDelete: {}, Closed: {}, Deleted: {} });

export const DeleteFlagEvents = UiSchema.TaggedEnum({ Deleted: {} });

/**
 * Deletes the kept rules of a flag the live deployment no longer declares, after asking: the
 * "Delete rules…" button on the flag's page. A list's row holds it in a ··· menu instead
 * (`flagMenu`), as a button at rest in every dropped row would read as an alarm.
 */
export const DeleteFlag = Html.component({
  name: 'DeleteFlag',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    name: Schema.String,
    size: Schema.optional(Schema.Literals(['s'])),
  }),
  model: Schema.Struct({ confirming: Schema.Boolean }),
  message: DeleteFlagMessage,
  events: DeleteFlagEvents,
  restore: () => ({ confirming: false }),
}).make({
  init: () => ({ confirming: false }),
  update: ($, message) =>
    DeleteFlagMessage.match(message, {
      ClickedDelete: () => $.evolve({ confirming: true }),
      Closed: () => $.evolve({ confirming: false }),
      Deleted: () => $.evolve({ confirming: false }).emit(DeleteFlagEvents.Deleted()),
    }),
  view: (h, model) => {
    const { app, stage, name } = h.props;
    return h.span.class('contents').children(
      Button(h, { size: h.props.size, icon: 'remove' })
        .attr('aria-label', `Delete rules for ${name}`)
        .on('click', DeleteFlagMessage.ClickedDelete())
        .children('Delete rules…'),
      DeleteFlagDialog(h, {
        key: 'confirm',
        props: { app, stage, name, open: model.confirming },
        onEmit: {
          Closed: () => DeleteFlagMessage.Closed(),
          Deleted: () => DeleteFlagMessage.Deleted(),
        },
      }),
    );
  },
});
