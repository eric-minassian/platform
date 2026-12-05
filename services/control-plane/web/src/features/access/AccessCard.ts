/**
 * Who may open the app's stages: which ones are protected, and who gets in
 * beside its org's members and platform admins: other platform members, who
 * sign in with GitHub, and anyone else by email address or domain. Saved on
 * its own, as one setting. The console's own app keeps the platform's
 * sign-in, so it isn't set here.
 */
import { ACCESS_EMAIL_PATTERN, AppAccess, type PlatformMember } from '@ericminassian/platform-core';
import { AppName } from '@ericminassian/platform-core/platform-api';
import { Duration, Effect, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Subscription, UiSchema, type View } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { type ApiFailure, failureMessage, failureOf } from '#domain/errors';
import { sameLogin } from '#domain/orgs';
import { ListMembers } from '../../queries/orgs.ts';
import { stageMemory } from '../../queries/remembered.ts';
import { SetAccess } from '../../queries/settings.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { MemberName } from '../../ui/members.ts';
import { Button, IconButton, SkeletonText } from '../../ui/parts.ts';
import { SearchSelect } from '../../ui/SearchSelect.ts';
import { SettingCard } from '../../ui/SettingCard.ts';

const Protect = AppAccess.fields.protect;
type Protect = typeof Protect.Type;

export const PROTECT_CHOICES: ReadonlyArray<{
  readonly value: Protect;
  readonly label: string;
  readonly detail: string;
}> = [
  { value: 'none', label: 'Public', detail: 'Anyone can open every stage.' },
  {
    value: 'previews',
    label: 'Previews protected',
    detail: 'Only the people let in can open previews. Prod stays public.',
  },
  {
    value: 'all',
    label: 'All stages protected',
    detail: 'Only the people let in can open any stage, prod included.',
  },
];

/** How long typing rests on what isn't an address before the field says so. */
const ENTRY_PAUSE = Duration.millis(1200);

/**
 * Where focus goes once a person or address is taken off its list, with the button pressed: the
 * button of the one listed after it (else before it), or, none left, the field that adds to it (the
 * members' picker, or the group when it can't be used; the address field).
 */
const RemoveButton = Html.ref('AccessRemove', 'button');
const MembersField = Html.ref('AccessMembers', 'div');
const EmailInput = Html.ref('AccessEmail', 'input');

/** The entry beside `value` in `list`: the one after it, else the one before. */
const besideIn = (list: ReadonlyArray<string>, value: string): string | undefined => {
  const at = list.indexOf(value);
  return at === -1 ? undefined : (list[at + 1] ?? list[at - 1]);
};

const sameList = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * Whether an app's card had no one left to add from the platform's members last time, kept in this
 * browser by app: its next load draws that line from the start, rather than the picker it replaces.
 */
const noneMemory = stageMemory('access-none-to-add', Schema.Boolean);

const RememberNone = Command.make(
  'RememberAccessNone',
  { args: { app: Schema.String, none: Schema.Boolean } },
  ({ app, none }) => noneMemory.write(app, none),
);

/** The platform's members the app could let in beside the ones it does: not admins, not its org's. */
const candidatesOf = (
  platform: ReadonlyArray<PlatformMember>,
  owners: ReadonlyArray<string>,
  members: ReadonlyArray<string>,
) =>
  platform
    .filter(
      (m) =>
        m.role !== 'admin' &&
        !owners.some((o) => sameLogin(o, m.github)) &&
        !members.some((x) => sameLogin(x, m.github)),
    )
    .toSorted((a, b) => a.github.localeCompare(b.github));

const AccessCardMessage = UiSchema.TaggedEnum({
  PickedProtect: { protect: Protect },
  PickedMember: { github: Schema.String },
  RemovedMember: { github: Schema.String },
  EditedEntry: { value: Schema.String },
  PausedEntry: { typed: Schema.String },
  LeftEntry: {},
  AddedEntry: {},
  RemovedEmail: { email: Schema.String },
  SubmittedAccess: {},
  DiscardedAccess: {},
  SavedAccess: {},
  FailedSave: { reason: Schema.String },
  /** The platform's members answered: whether anyone's left to add is remembered. */
  ReadPlatform: {},
});
type Msg = typeof AccessCardMessage.Type;

/** The drafts as one value: the saved access where a draft is untouched. */
interface Draft {
  readonly protect: Protect;
  readonly members: ReadonlyArray<string>;
  readonly emails: ReadonlyArray<string>;
  /** The address field's text, trimmed and lowercased. */
  readonly entry: string;
  readonly entryOk: boolean;
  /** What a save sends: an address typed but not added yet goes with the rest, as it's plainly meant to. */
  readonly nextEmails: ReadonlyArray<string>;
}

const draftOf = (
  saved: AppAccess,
  model: {
    readonly protect: Protect | null;
    readonly members: ReadonlyArray<string> | null;
    readonly emails: ReadonlyArray<string> | null;
    readonly typed: string;
  },
): Draft => {
  const protect = model.protect ?? saved.protect;
  const emails = model.emails ?? saved.emails;
  const entry = model.typed.trim().toLowerCase();
  const entryOk = ACCESS_EMAIL_PATTERN.test(entry);
  return {
    protect,
    members: model.members ?? saved.members,
    emails,
    entry,
    entryOk,
    nextEmails: protect !== 'none' && entryOk && !emails.includes(entry) ? [...emails, entry] : emails,
  };
};

export const AccessCard = Html.component({
  name: 'AccessCard',
  props: Schema.Struct({
    app: AppName,
    org: Schema.String,
    /** Its org's members, who always get in. */
    owners: Schema.Array(Schema.String),
    access: AppAccess,
    /** The console's own app: its sign-in is the platform's, not set here. */
    fixed: Schema.Boolean,
  }),
  model: Schema.Struct({
    /** Drafts; null is the saved value. */
    protect: Schema.NullOr(Protect),
    members: Schema.NullOr(Schema.Array(Schema.String)),
    emails: Schema.NullOr(Schema.Array(Schema.String)),
    typed: Schema.String,
    /**
     * The address field says what's wrong once an entry was tried (added, saved or left) or typing
     * rests on it, not at every key.
     */
    tried: Schema.Boolean,
    /** Bumped when the last member let in goes, so the picker takes focus (`SearchSelect.focus`). */
    focusPicker: Schema.NullOr(Schema.Finite),
    /** No one was left to add last time (null: not known), so that line holds the picker's place. */
    none: Schema.NullOr(Schema.Boolean),
  }),
  message: AccessCardMessage,
  queries: {
    platform: { query: ListMembers, args: () => ({}), onChange: () => AccessCardMessage.ReadPlatform() },
  },
}).make({
  init: ({ props }) => ({
    protect: null,
    members: null,
    emails: null,
    typed: '',
    tried: false,
    focusPicker: null,
    none: noneMemory.read(props.app),
  }),
  subscriptions: ({ model }) => {
    const entry = model.typed.trim().toLowerCase();
    return model.tried || entry === '' || ACCESS_EMAIL_PATTERN.test(entry)
      ? []
      : [
          // Restarted by every key: it fires once typing rests.
          Subscription.make('pause', model.typed, (typed) =>
            Stream.fromEffect(Effect.sleep(ENTRY_PAUSE)).pipe(
              Stream.map(() => AccessCardMessage.PausedEntry({ typed })),
            ),
          ),
        ];
  },
  update: {
    PickedProtect: ($, { protect }) => $.evolve({ protect }),
    // Picking adds to the list above; the picker itself stays empty, ready for the next.
    PickedMember: ($, { github }) => {
      const members = $.model.members ?? $.props.access.members;
      return members.some((m) => sameLogin(m, github))
        ? $.model
        : $.evolve({ members: [...members, github], focusPicker: null });
    },
    RemovedMember: ($, { github }) => {
      const members = $.model.members ?? $.props.access.members;
      const beside = besideIn(members, github);
      const rest = members.filter((m) => m !== github);
      // The last one gone: on to the picker that adds them, as the address list's last goes to its
      // field. The picker is the field's own, so it moves focus itself; a picker that can't be used
      // yet (members still read) leaves it on the field's group.
      if (beside === undefined && !$.props.fixed && AsyncResult.isSuccess($.queries.platform)) {
        return $.evolve({ members: rest, focusPicker: ($.model.focusPicker ?? 0) + 1 });
      }
      return $.evolve({ members: rest, focusPicker: null }).run(
        HtmlCommand.Focus.make({
          ref: beside === undefined ? MembersField : RemoveButton.at(`member:${beside}`),
        }).pipe(Command.asNoop),
      );
    },
    EditedEntry: ($, { value }) => $.evolve({ typed: value }),
    PausedEntry: ($, { typed }) => (typed === $.model.typed ? $.evolve({ tried: true }) : $.model),
    LeftEntry: ($) => $.evolve({ tried: $.model.typed.trim() !== '' }),
    AddedEntry: ($) => {
      const d = draftOf($.props.access, $.model);
      if (d.entry === '') return $.model;
      if (!d.entryOk) return $.evolve({ tried: true });
      return $.evolve({
        emails: d.emails.includes(d.entry) ? d.emails : [...d.emails, d.entry],
        typed: '',
        tried: false,
      });
    },
    RemovedEmail: ($, { email }) => {
      const emails = $.model.emails ?? $.props.access.emails;
      const beside = besideIn(emails, email);
      return $.evolve({ emails: emails.filter((e) => e !== email) }).run(
        HtmlCommand.Focus.make({
          ref: beside === undefined ? EmailInput : RemoveButton.at(`email:${beside}`),
        }).pipe(Command.asNoop),
      );
    },
    SubmittedAccess: ($) => {
      const d = draftOf($.props.access, $.model);
      // An address that isn't one stops the save, and says why.
      if (d.protect !== 'none' && d.entry !== '' && !d.entryOk) return $.evolve({ tried: true });
      return $.run(
        SetAccess.make({
          app: $.props.app,
          payload: { protect: d.protect, members: d.members, emails: d.nextEmails },
        }).pipe(
          Command.match({
            onSuccess: () => AccessCardMessage.SavedAccess(),
            onFailure: (failure) => AccessCardMessage.FailedSave({ reason: failureMessage(failure) }),
          }),
          // The drafts go back to the record once it's read again, so the card doesn't show the old access meanwhile.
          Command.afterRefetch('5 seconds'),
        ),
      );
    },
    DiscardedAccess: ($) => $.evolve({ protect: null, members: null, emails: null, typed: '', tried: false }),
    SavedAccess: ($) =>
      $.evolve({ protect: null, members: null, emails: null, typed: '', tried: false }).send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: { id: `access:${$.props.app}`, title: 'Access saved', type: 'success' },
      }),
    FailedSave: ($, { reason }) =>
      $.send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: { id: `access-failed:${reason}`, title: reason, type: 'error' },
      }),
    // As the card first draws it: the saved members, before any picked here.
    ReadPlatform: ($) => {
      const platform = $.queries.platform;
      if (!AsyncResult.isSuccess(platform)) return $.model;
      const none = candidatesOf(platform.value, $.props.owners, $.props.access.members).length === 0;
      return none === $.model.none
        ? $.model
        : $.evolve({ none }).run(RememberNone.make({ app: $.props.app, none }).pipe(Command.asNoop));
    },
  },
  view: (h, model) => {
    const { access, org, fixed } = h.props;
    const d = draftOf(access, model);
    const open = d.protect === 'none';
    const changed =
      d.protect !== access.protect ||
      !sameList(d.members, access.members) ||
      !sameList(d.nextEmails, access.emails);
    const showError = model.tried && d.entry !== '' && !d.entryOk;
    const platform = AsyncResult.isSuccess(h.queries.platform) ? h.queries.platform.value : undefined;
    const radios = h.id('protect');
    return SettingCard(h, {
      title: 'Access',
      description: `Which of the app's stages only some people can open. Members of ${org} and platform admins always get in.`,
      note: [
        fixed
          ? "The console is the platform's own app: only platform members sign in to it."
          : 'Saving signs everyone out of protected stages until they sign in again.',
      ],
      changed,
      invalid: false,
      saving: h.isRunning(SetAccess),
      onSave: AccessCardMessage.SubmittedAccess(),
      onDiscard: AccessCardMessage.DiscardedAccess(),
      children: [
        h.div.class('grid gap-6').children(
          h.div
            .class('grid gap-3')
            .attrs({ role: 'radiogroup', 'aria-label': 'Access' })
            .children(
              PROTECT_CHOICES.map((c) =>
                h.div
                  .key(c.value)
                  .class('grid gap-0.5')
                  .children(
                    h.label.class('choice').children(
                      h.input
                        .class('check')
                        .attrs({
                          type: 'radio',
                          name: radios,
                          value: c.value,
                          'aria-describedby': `${radios}-${c.value}`,
                        })
                        .disabled(fixed)
                        .checked(d.protect === c.value)
                        .on('change', AccessCardMessage.PickedProtect({ protect: c.value })),
                      c.label,
                    ),
                    h.p
                      .id(`${radios}-${c.value}`)
                      .class('t-small t-secondary pl-6 text-pretty')
                      .children(c.detail),
                  ),
              ),
            ),
          // Public hides the lists; they're kept for when a stage is protected again.
          open
            ? null
            : [
                membersField(h, {
                  org: h.props.org,
                  owners: h.props.owners,
                  members: d.members,
                  platform,
                  failure: failureOf(h.queries.platform),
                  fixed,
                  focusPicker: model.focusPicker,
                  none: model.none === true,
                }),
                emailsField(h, model.typed, d.emails, d.entryOk, showError, fixed),
              ],
        ),
      ],
    });
  },
});

/**
 * Platform members the app lets in beside its org's, and a pick of the others: not its org's
 * members or platform admins, who always get in.
 */
const membersField = (
  h: Html.H<Msg>,
  options: {
    readonly org: string;
    readonly owners: ReadonlyArray<string>;
    readonly members: ReadonlyArray<string>;
    readonly platform: ReadonlyArray<PlatformMember> | undefined;
    /** Why the platform's members couldn't be read. */
    readonly failure: ApiFailure | undefined;
    readonly fixed: boolean;
    readonly focusPicker: number | null;
    /** No one was left to add last time: while the members are read, that line holds the place. */
    readonly none: boolean;
  },
) => {
  const { org, owners, members, platform, fixed, focusPicker } = options;
  const candidates = candidatesOf(platform ?? [], owners, members);
  // Someone let in who has since joined the org, or left the platform (the API refuses a list with them).
  const hintOf = (github: string) =>
    platform !== undefined && !platform.some((m) => sameLogin(m.github, github))
      ? h.span.class('text-[var(--warn)]').children('not a platform member')
      : owners.some((o) => sameLogin(o, github))
        ? `in ${org}`
        : null;
  const hintId = h.id('members-hint');
  const labelId = h.id('members-label');
  // A group focus can land on once the last member let in is taken off the list.
  return h.div
    .key('members')
    .ref(MembersField)
    .class('field max-w-xl')
    .attrs({ role: 'group', 'aria-labelledby': labelId, tabindex: '-1' })
    .children(
      h.span.id(labelId).class('field-label').children('Platform members'),
      h.p.id(hintId).class('field-hint').children(`Beside the members of ${org}, signing in with GitHub.`),
      members.length === 0
        ? null
        : h.ul
            .class('access-list')
            .attr('aria-label', 'Platform members let in')
            .children(
              members.map((m) =>
                accessRow(
                  h,
                  m,
                  [MemberName(h, m)],
                  [hintOf(m)],
                  fixed,
                  AccessCardMessage.RemovedMember({ github: m }),
                  RemoveButton.at(`member:${m}`),
                ),
              ),
            ),
      // The picker only when there's someone to pick; else a line says there isn't, in the picker's
      // height, so what's under it stays put whichever it turns out to be. A read that failed says
      // so in the same place, and at that height.
      platform === undefined && options.failure !== undefined
        ? h.div.class('mt-1 flex min-h-(--control-height) items-center').children(
            ErrorState(h, {
              key: 'members-error',
              props: {
                title: "Couldn't load the platform's members",
                inline: true,
                flush: true,
                failure: options.failure,
              },
            }),
          )
        : (platform !== undefined && candidates.length === 0) || (platform === undefined && options.none)
          ? h.p
              .class('t-small t-secondary mt-1 flex min-h-(--control-height) items-center')
              .children(platform === undefined ? SkeletonText(h, NONE_TO_ADD) : NONE_TO_ADD)
          : // The org page's Add member picker: one way to find a platform member, by search.
            // A grid, so the picker is as wide as the list it adds to.
            h.div.class('mt-1 grid').children(
              SearchSelect(h, {
                key: 'member-picker',
                props: {
                  label: 'Platform members',
                  hideLabel: true,
                  name: 'Platform members',
                  options: candidates.map((m) => ({ value: m.github, label: m.github, avatar: m.github })),
                  value: null,
                  placeholder: platform === undefined ? 'Loading members…' : 'Add a platform member',
                  disabled: fixed,
                  loading: platform === undefined,
                  describedBy: hintId,
                  focus: focusPicker,
                },
                onEmit: { Picked: ({ value }) => AccessCardMessage.PickedMember({ github: value }) },
              }),
            ),
    );
};

const NONE_TO_ADD = 'No other platform members to add.';

/** Anyone else, by address or by domain. Enter adds what's typed to the list rather than saving the card. */
const emailsField = (
  h: Html.H<Msg>,
  typed: string,
  emails: ReadonlyArray<string>,
  entryOk: boolean,
  showError: boolean,
  fixed: boolean,
) => {
  const id = h.id('emails');
  return h.div
    .key('emails')
    .class('field max-w-xl')
    .children(
      h.label.class('field-label').attr('for', id).children('Email addresses'),
      h.p
        .id(`${id}-hint`)
        .class('field-hint')
        .children(
          'Anyone else, signing in with that address. ',
          h.code.class('mono').children('@example.com'),
          ' lets in every address at a domain.',
        ),
      emails.length === 0
        ? null
        : h.ul
            .class('access-list')
            .attr('aria-label', 'Email addresses let in')
            .children(
              emails.map((e) =>
                accessRow(
                  h,
                  e,
                  [h.span.class('mono truncate').children(e)],
                  [e.startsWith('@') ? `every address at ${e.slice(1)}` : null],
                  fixed,
                  AccessCardMessage.RemovedEmail({ email: e }),
                  RemoveButton.at(`email:${e}`),
                ),
              ),
            ),
      // As wide as the list above it, which it adds to.
      h.div.class('mt-1 flex items-center gap-2').children(
        h.input
          .id(id)
          .ref(EmailInput)
          .class('ctl mono min-w-0 flex-1')
          .attrs({
            autocomplete: 'off',
            spellcheck: 'false',
            placeholder: 'name@example.com or @example.com',
            'aria-describedby': showError ? `${id}-hint ${id}-error` : `${id}-hint`,
            'aria-invalid': showError ? 'true' : undefined,
          })
          .disabled(fixed)
          .value(typed)
          .on('input', ({ value }) => AccessCardMessage.EditedEntry({ value }))
          .on('blur', AccessCardMessage.LeftEntry())
          .on('keydown', ({ key }) => (key === 'Enter' ? AccessCardMessage.AddedEntry() : undefined), {
            preventDefault: true,
          }),
        // Disabled until what's typed is an address; pressed anyway, it says what's wrong.
        Button(h, { size: 's', disabled: fixed || !entryOk })
          .attr('aria-label', 'Add address')
          .attr('aria-describedby', showError ? `${id}-error` : undefined)
          .on('click', AccessCardMessage.AddedEntry())
          .children('Add'),
      ),
      showError
        ? h.p
            .id(`${id}-error`)
            .class('field-error')
            .children('Enter an address like name@example.com, or a domain like @example.com.')
        : null,
    );
};

/** One person or address let in: who, a note on them, and a button that takes them off the list. */
const accessRow = <L extends View.Children<Msg>, T extends View.Children<Msg>>(
  h: Html.H<Msg>,
  name: string,
  label: L,
  hint: T,
  fixed: boolean,
  onRemove: Msg,
  ref: ReturnType<typeof RemoveButton.at>,
) =>
  h.li
    .key(name)
    .class('access-row')
    .children(
      // The person or address keeps its width; the note takes what's left, and is cut first.
      h.span.class('flex min-w-0 flex-initial items-center').children(label),
      h.span.class('t-small t-secondary min-w-0 flex-1 truncate').children(hint),
      IconButton(h, { icon: 'close', label: `Remove ${name}`, size: 's', disabled: fixed })
        .ref(ref)
        .on('click', onRemove),
    );
