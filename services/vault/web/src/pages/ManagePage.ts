/**
 * `/`: the signed-in user's vault. Changing it (a passkey added or removed,
 * a new recovery key) needs its root key, so the page asks to unlock this
 * device first. Resetting doesn't: it's the way out when every passkey and
 * the recovery key are lost, behind a typed confirmation.
 */
import { absurd, DateTime, Effect, Redacted, Schema } from 'effect';
import { Command, Head, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Me, type PasskeySummary, VaultSummary, VaultUser } from '../../../src/domain.ts';
import { AddPasskey } from '../features/AddPasskey.ts';
import { MakeRecoveryKey, RecoveryKeyCard } from '../features/RecoveryKeyCard.ts';
import { SetupFlow } from '../features/SetupFlow.ts';
import { UnlockPanel } from '../features/UnlockPanel.ts';
import { Button, CardHead, Flash, Page, ServerLink, signInHref } from '../ui/parts.ts';
import { Keys } from '../vault/Keys.ts';

const RESET_WORD = 'reset';

const State = UiSchema.TaggedEnum({
  Loading: {},
  Unavailable: { problem: Schema.String },
  SignedOut: {},
  NoVault: { user: VaultUser },
  /** `held`: this device holds the vault's root key. */
  Vault: { user: VaultUser, vault: VaultSummary, held: Schema.Boolean },
});

const Flow = Schema.Literals(['none', 'add', 'recovery', 'confirm-reset', 'reset']);

const ManageMessage = UiSchema.TaggedEnum({
  Loaded: { me: Me, held: Schema.Boolean },
  Unavailable: { problem: Schema.String },
  ClickedRetry: {},
  Unlocked: {},
  ClickedAdd: {},
  ClosedAdd: {},
  Added: {},
  ClickedRemove: { id: Schema.String },
  ClickedConfirmRemove: {},
  ClickedCancelRemove: {},
  Removed: {},
  ClickedNewRecovery: {},
  MadeRecoveryKey: { recovery: Schema.Redacted(Schema.String) },
  ConfirmedRecovery: {},
  ReplacedRecovery: {},
  ClickedLock: {},
  Locked: {},
  ClickedReset: {},
  EditedResetWord: { value: Schema.String },
  ClickedConfirmReset: {},
  SetUp: {},
  ClickedCancel: {},
  Failed: { problem: Schema.String },
});

const failed = (e: { readonly message: string }) => ManageMessage.Failed({ problem: e.message });

class Load extends Command.Service<Load>()('vault/manage/Load', { success: ManageMessage }) {
  static readonly layer = this.toLayer(
    Effect.map(
      Keys,
      (keys) => () =>
        keys.me.pipe(
          Effect.flatMap((me) =>
            (me.user === null ? Effect.succeed(false) : keys.held(me.user.id)).pipe(
              Effect.map((held) => ManageMessage.Loaded({ me, held })),
            ),
          ),
          Effect.catch((e) => Effect.succeed(ManageMessage.Unavailable({ problem: e.message }))),
        ),
    ),
  );
}

class Remove extends Command.Service<Remove>()('vault/manage/Remove', {
  args: { user: Schema.String, id: Schema.String },
  success: ManageMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Keys,
      (keys) =>
        ({ user, id }) =>
          keys
            .removePasskey(user, id)
            .pipe(Effect.match({ onSuccess: () => ManageMessage.Removed(), onFailure: failed })),
    ),
  );
}

class ReplaceRecovery extends Command.Service<ReplaceRecovery>()('vault/manage/ReplaceRecovery', {
  args: { user: Schema.String, recovery: Schema.Redacted(Schema.String) },
  success: ManageMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Keys,
      (keys) =>
        ({ user, recovery }) =>
          keys
            .replaceRecovery(user, Redacted.value(recovery))
            .pipe(Effect.match({ onSuccess: () => ManageMessage.ReplacedRecovery(), onFailure: failed })),
    ),
  );
}

class Lock extends Command.Service<Lock>()('vault/manage/Lock', { success: ManageMessage }) {
  static readonly layer = this.toLayer(
    Effect.map(
      Keys,
      (keys) => () =>
        keys.lock.pipe(Effect.match({ onSuccess: () => ManageMessage.Locked(), onFailure: failed })),
    ),
  );
}

export const ManagePageLive = [Load.layer, Remove.layer, ReplaceRecovery.layer, Lock.layer] as const;

const ManageModel = Schema.Struct({
  state: State,
  flow: Flow,
  /** A new recovery key, shown until it's saved or the person cancels. */
  recovery: Schema.NullOr(Schema.Redacted(Schema.String)),
  resetWord: Schema.String,
  /** The passkey whose removal is being confirmed. */
  removing: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  notice: Schema.NullOr(Schema.String),
});
type ManageModel = typeof ManageModel.Type;

const dates = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const day = (d: DateTime.Utc) => dates.format(DateTime.toEpochMillis(d));

export const ManagePage = Html.component({
  name: 'ManagePage',
  model: ManageModel,
  message: ManageMessage,
}).make({
  init: ($) =>
    $.set({
      state: State.Loading(),
      flow: 'none',
      recovery: null,
      resetWord: '',
      removing: null,
      error: null,
      notice: null,
    }).run(Load.make()),
  update: ($, message) => {
    const reload = (notice: string | null) =>
      $.evolve({ flow: 'none', recovery: null, resetWord: '', removing: null, error: null, notice }).run(
        Load.make(),
      );
    const { state } = $.model;
    const user = state._tag === 'Vault' ? state.user.id : null;
    switch (message._tag) {
      case 'Loaded': {
        const { me, held } = message;
        if (me.user === null) return $.evolve({ state: State.SignedOut() });
        if (me.vault === null) return $.evolve({ state: State.NoVault({ user: me.user }) });
        return $.evolve({ state: State.Vault({ user: me.user, vault: me.vault, held }) });
      }
      case 'Unavailable':
        return $.evolve({ state: State.Unavailable({ problem: message.problem }) });
      case 'ClickedRetry':
        return $.evolve({ state: State.Loading() }).run(Load.make());
      case 'Unlocked':
        return reload(null);
      case 'ClickedAdd':
        return $.evolve({ flow: 'add', removing: null, error: null, notice: null });
      case 'ClosedAdd':
      case 'ClickedCancel':
        return $.evolve({ flow: 'none', recovery: null, resetWord: '', error: null });
      case 'Added':
        return reload('Passkey added.');
      case 'ClickedRemove':
        return $.evolve({ removing: message.id, flow: 'none', error: null, notice: null });
      case 'ClickedCancelRemove':
        return $.evolve({ removing: null });
      case 'ClickedConfirmRemove':
        return user === null || $.model.removing === null
          ? $.model
          : $.run(Remove.make({ user, id: $.model.removing }));
      case 'Removed':
        return reload('Passkey removed.');
      case 'ClickedNewRecovery':
        return $.evolve({ error: null, notice: null, removing: null }).run(
          Command.map(MakeRecoveryKey.make(), (recovery) => ManageMessage.MadeRecoveryKey({ recovery })),
        );
      case 'MadeRecoveryKey':
        return $.evolve({ flow: 'recovery', recovery: message.recovery });
      case 'ConfirmedRecovery':
        return user === null || $.model.recovery === null
          ? $.model
          : $.evolve({ error: null }).run(ReplaceRecovery.make({ user, recovery: $.model.recovery }));
      case 'ReplacedRecovery':
        return reload('Recovery key replaced. The old one no longer opens your vault.');
      case 'ClickedLock':
        return $.evolve({ error: null, notice: null }).run(Lock.make());
      case 'Locked':
        return reload('This device is locked.');
      case 'ClickedReset':
        return $.evolve({ flow: 'confirm-reset', resetWord: '', removing: null, error: null, notice: null });
      case 'EditedResetWord':
        return $.evolve({ resetWord: message.value });
      case 'ClickedConfirmReset':
        return $.model.resetWord.trim().toLowerCase() === RESET_WORD ? $.evolve({ flow: 'reset' }) : $.model;
      case 'SetUp':
        return reload(state._tag === 'NoVault' ? 'Your vault is set up.' : 'Encryption reset.');
      case 'Failed':
        return $.evolve({ error: message.problem, removing: null });
      default:
        return absurd<never>(message);
    }
  },
  head: () => [Head.title('Vault')],
  view: (h, model) => {
    const { state } = model;
    const banner = [
      model.notice === null ? null : Flash(h, { tone: 'ok', children: [model.notice] }),
      model.error === null ? null : Flash(h, { tone: 'bad', alert: true, children: [model.error] }),
    ];
    const header = (user: VaultUser) =>
      h.header
        .class('flex items-end justify-between gap-3 px-1')
        .children(
          h.div
            .class('grid min-w-0 gap-1')
            .children(
              h.h1.class('t-heading-l').children('Vault'),
              h.p.class('t-small t-secondary truncate').children(user.email ?? user.id),
            ),
          h.a
            .class('link t-small')
            .attrs({ href: '/__platform/auth/logout?redirect=%2F', rel: 'external' })
            .children('Sign out'),
        );

    switch (state._tag) {
      case 'Loading':
        return Page(h, [h.p.class('t-secondary text-center').attrs({ role: 'status' }).children('Loading…')]);
      case 'Unavailable':
        return Page(h, [
          h.section
            .class('panel card')
            .children(
              CardHead(h, { icon: 'lock', title: 'Vault' }),
              Flash(h, { tone: 'bad', alert: true, children: [state.problem] }),
              Button(h, { size: 'l' }).on('click', ManageMessage.ClickedRetry()).children('Try again'),
            ),
        ]);
      case 'SignedOut':
        return Page(h, [
          h.section.class('panel card').children(
            CardHead(h, {
              icon: 'lock',
              title: 'Vault',
              lead: 'Your vault keeps the keys apps encrypt your data with. Sign in to manage it.',
            }),
            ServerLink(h, signInHref('/'), 'primary').children('Sign in'),
          ),
        ]);
      case 'NoVault':
        return Page(h, [
          header(state.user),
          ...banner,
          SetupFlow(h, {
            key: 'setup',
            props: { user: state.user, replace: false, forget: [], host: null },
            onEmit: { Saved: () => ManageMessage.SetUp() },
          }),
        ]);
      case 'Vault': {
        const { user, vault, held } = state;
        const reset = resetPanel(h, model, user, vault);
        if (!held)
          return Page(
            h,
            [
              header(user),
              ...banner,
              h.section.class('panel card').children(
                CardHead(h, {
                  icon: 'lock',
                  title: 'Unlock your vault',
                  lead: 'Unlock it on this device to manage its passkeys and recovery key.',
                }),
                UnlockPanel(h, {
                  key: 'unlock',
                  props: { expected: user.id, session: user, back: '/', recovery: false },
                  onEmit: { Unlocked: () => ManageMessage.Unlocked(), OpenedOther: () => undefined },
                }),
              ),
              reset,
            ],
            true,
          );
        return Page(
          h,
          [
            header(user),
            ...banner,
            h.section.class('panel').children(
              passkeysSection(h, model, user, vault.passkeys),
              recoverySection(h, model, user, vault),
              h.div.class('section').children(
                h.div.class('section-head').children(
                  h.h2.class('t-heading-s').children('This device'),
                  Button(h, { size: 's', icon: 'lock', busy: h.isRunning(Lock) })
                    .on('click', () => (h.isRunning(Lock) ? undefined : ManageMessage.ClickedLock()))
                    .children('Lock this device'),
                ),
                h.p
                  .class('t-small t-secondary text-pretty')
                  .children(
                    'This device holds your vault’s key, so apps you use here unlock without asking. Locking it asks for a passkey or your recovery key again.',
                  ),
              ),
            ),
            reset,
          ],
          true,
        );
      }
      default:
        return absurd<never>(state);
    }
  },
});

type ManageH = Html.H<typeof ManageMessage.Type>;

const passkeysSection = (
  h: ManageH,
  model: ManageModel,
  user: VaultUser,
  passkeys: ReadonlyArray<PasskeySummary>,
) => {
  const removing = h.isRunning(Remove);
  const row = (p: PasskeySummary) => {
    const confirming = model.removing === p.id;
    return h.div.class('row').children(
      h.div
        .class('row-main')
        .children(
          h.div
            .class('flex items-center gap-2')
            .children(
              h.span.class('font-medium text-[var(--heading)]').children('Passkey'),
              p.backedUp
                ? h.span.class('badge').children('Synced')
                : h.span.class('badge').children('This device only'),
            ),
          h.span
            .class('t-small t-secondary')
            .children(
              `Added ${day(p.createdAt)} · ${p.lastUsedAt === null ? 'Not used yet' : `Last used ${day(p.lastUsedAt)}`}`,
            ),
          confirming && passkeys.length === 1
            ? h.span
                .class('t-small text-[var(--warn)]')
                .children('It’s your only passkey: your vault will open with the recovery key alone.')
            : null,
        ),
      confirming
        ? h.div.class('flex shrink-0 gap-2').children(
            Button(h, { size: 's', variant: 'danger', busy: removing })
              .on('click', () => (removing ? undefined : ManageMessage.ClickedConfirmRemove()))
              .children(removing ? 'Removing…' : 'Remove'),
            Button(h, { size: 's', disabled: removing })
              .on('click', () => (removing ? undefined : ManageMessage.ClickedCancelRemove()))
              .children('Cancel'),
          )
        : Button(h, { size: 's', variant: 'link', disabled: removing })
            .attrs({ 'aria-label': `Remove passkey added ${day(p.createdAt)}` })
            .on('click', () => (removing ? undefined : ManageMessage.ClickedRemove({ id: p.id })))
            .children('Remove'),
    );
  };
  return h.div.class('section').children(
    h.div
      .class('section-head')
      .children(
        h.h2.class('t-heading-s').children('Passkeys'),
        model.flow === 'add'
          ? null
          : Button(h, { size: 's', icon: 'plus' })
              .on('click', ManageMessage.ClickedAdd())
              .children('Add passkey'),
      ),
    model.flow === 'add'
      ? AddPasskey(h, {
          key: 'add',
          props: { user: user.id },
          onEmit: { Added: () => ManageMessage.Added(), Cancelled: () => ManageMessage.ClosedAdd() },
        })
      : null,
    passkeys.length === 0
      ? h.p
          .class('t-small t-secondary')
          .children('No passkeys. Your vault opens with the recovery key alone.')
      : h.div.class('rows -mx-4').children(...passkeys.map(row)),
  );
};

const recoverySection = (h: ManageH, model: ManageModel, user: VaultUser, vault: VaultSummary) =>
  h.div.class('section').children(
    h.div.class('section-head').children(
      h.h2.class('t-heading-s').children('Recovery key'),
      model.flow === 'recovery'
        ? Button(h, { size: 's', disabled: h.isRunning(ReplaceRecovery) })
            .on('click', () => (h.isRunning(ReplaceRecovery) ? undefined : ManageMessage.ClickedCancel()))
            .children('Cancel')
        : Button(h, { size: 's' }).on('click', ManageMessage.ClickedNewRecovery()).children('Replace'),
    ),
    model.flow === 'recovery' && model.recovery !== null
      ? h.div.class('grid gap-4').children(
          h.p
            .class('t-small t-secondary text-pretty')
            .children(
              'Save this key. Once it replaces your current one, the current one no longer opens your vault.',
            ),
          RecoveryKeyCard(h, {
            key: 'recovery',
            props: {
              recovery: model.recovery,
              account: user.email ?? user.id,
              action: 'Replace recovery key',
              busy: h.isRunning(ReplaceRecovery),
              error: null,
            },
            onEmit: { Confirmed: () => ManageMessage.ConfirmedRecovery() },
          }),
        )
      : h.p.class('t-small t-secondary').children(`Created ${day(vault.recoveryUpdatedAt)}`),
  );

const resetPanel = (h: ManageH, model: ManageModel, user: VaultUser, vault: VaultSummary) => {
  const fieldId = h.id('reset-word');
  return h.section.class('panel').children(
    h.div.class('section').children(
      h.div
        .class('section-head')
        .children(
          h.h2.class('t-heading-s').children('Reset encryption'),
          model.flow === 'none' || model.flow === 'add' || model.flow === 'recovery'
            ? Button(h, { size: 's', variant: 'danger' })
                .on('click', ManageMessage.ClickedReset())
                .children('Reset')
            : model.flow === 'confirm-reset'
              ? Button(h, { size: 's' }).on('click', ManageMessage.ClickedCancel()).children('Cancel')
              : null,
        ),
      h.p
        .class('t-small t-secondary text-pretty')
        .children(
          'For when every passkey and the recovery key are lost. Your vault gets a new key, and anything apps encrypted with the current one can’t be read again.',
        ),
      model.flow === 'confirm-reset'
        ? h.form
            .class('grid gap-3')
            .attrs({ novalidate: '' })
            .on('submit', () => ManageMessage.ClickedConfirmReset())
            .children(
              h.div.class('field').children(
                h.label
                  .class('field-label')
                  .attr('for', fieldId)
                  .children('Type ', h.span.class('mono').children(RESET_WORD), ' to confirm'),
                h.input
                  .id(fieldId)
                  .class('ctl mono')
                  .attrs({ autocomplete: 'off', spellcheck: 'false' })
                  .value(model.resetWord)
                  .on('input', ({ value }) => ManageMessage.EditedResetWord({ value })),
              ),
              Button(h, {
                variant: 'danger',
                type: 'submit',
                disabled: model.resetWord.trim().toLowerCase() !== RESET_WORD,
              }).children('Continue'),
            )
        : null,
      model.flow === 'reset'
        ? SetupFlow(h, {
            key: 'reset',
            props: { user, replace: true, forget: vault.passkeys.map((p) => p.id), host: null },
            onEmit: { Saved: () => ManageMessage.SetUp() },
          })
        : null,
    ),
  );
};
