/**
 * Who may open the app's stages: which ones are protected, and who gets in
 * beside its org's members and platform admins: other platform members, who
 * sign in with GitHub, and anyone else by email address or domain. Saved on
 * its own, as one setting. The console's own app keeps the platform's
 * sign-in, so it isn't set here.
 */
import { ACCESS_EMAIL_PATTERN, AppAccess, type PlatformMember } from '@ericminassian/platform-core';
import { AppName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { failureMessage } from '#domain/errors';
import { sameLogin } from '#domain/orgs';
import { ListMembers } from '../../queries/orgs.ts';
import { SetAccess } from '../../queries/settings.ts';
import { MemberName } from '../../ui/members.ts';
import { Button, IconButton } from '../../ui/parts.ts';
import { SelectField } from '../../ui/SelectField.ts';
import { SettingCard } from '../../ui/SettingCard.ts';

const Protect = AppAccess.fields.protect;
type Protect = typeof Protect.Type;

const PROTECT_CHOICES: ReadonlyArray<{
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

const sameList = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && a.every((v, i) => v === b[i]);

const AccessCardMessage = UiSchema.TaggedEnum({
  PickedProtect: { protect: Protect },
  PickedMember: { github: Schema.String },
  RemovedMember: { github: Schema.String },
  EditedEntry: { value: Schema.String },
  LeftEntry: {},
  AddedEntry: {},
  RemovedEmail: { email: Schema.String },
  SubmittedAccess: {},
  DiscardedAccess: {},
  SavedAccess: {},
  FailedSave: { reason: Schema.String },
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
    /** The address field says what's wrong once an entry was tried (added, saved or left), not while it's typed. */
    tried: Schema.Boolean,
  }),
  message: AccessCardMessage,
  queries: { platform: { query: ListMembers, args: () => ({}) } },
}).make({
  init: () => ({ protect: null, members: null, emails: null, typed: '', tried: false }),
  update: {
    PickedProtect: ($, { protect }) => $.evolve({ protect }),
    // Picking adds to the list above; the picker itself stays empty, ready for the next.
    PickedMember: ($, { github }) => {
      const members = $.model.members ?? $.props.access.members;
      return members.some((m) => sameLogin(m, github))
        ? $.model
        : $.evolve({ members: [...members, github] });
    },
    RemovedMember: ($, { github }) =>
      $.evolve({ members: ($.model.members ?? $.props.access.members).filter((m) => m !== github) }),
    EditedEntry: ($, { value }) => $.evolve({ typed: value }),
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
    RemovedEmail: ($, { email }) =>
      $.evolve({ emails: ($.model.emails ?? $.props.access.emails).filter((e) => e !== email) }),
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
        toast: { id: `access:${$.props.app}`, title: `Saved ${$.props.app}'s access`, type: 'success' },
      }),
    FailedSave: ($, { reason }) =>
      $.send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: { id: `access-failed:${reason}`, title: reason, type: 'error' },
      }),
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
                membersField(h, h.props.org, h.props.owners, d.members, platform, fixed),
                emailsField(h, model.typed, d.emails, showError, fixed),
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
  org: string,
  owners: ReadonlyArray<string>,
  members: ReadonlyArray<string>,
  platform: ReadonlyArray<PlatformMember> | undefined,
  fixed: boolean,
) => {
  const candidates = (platform ?? [])
    .filter(
      (m) =>
        m.role !== 'admin' &&
        !owners.some((o) => sameLogin(o, m.github)) &&
        !members.some((x) => sameLogin(x, m.github)),
    )
    .toSorted((a, b) => a.github.localeCompare(b.github));
  // Someone let in who has since joined the org, or left the platform (the API refuses a list with them).
  const hintOf = (github: string) =>
    platform !== undefined && !platform.some((m) => sameLogin(m.github, github))
      ? h.span.class('text-[var(--warn)]').children('not a platform member')
      : owners.some((o) => sameLogin(o, github))
        ? `in ${org}`
        : null;
  return h.div
    .key('members')
    .class('field max-w-xl')
    .children(
      h.span.class('field-label').children('Platform members'),
      h.p.class('field-hint').children(`Beside ${org}'s members, signing in with GitHub.`),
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
                ),
              ),
            ),
      h.div.class('mt-1 w-64 max-w-full').children(
        SelectField(h, {
          key: 'member-picker',
          props: {
            label: 'Platform members',
            options: candidates.map((m) => ({ value: m.github, label: m.github })),
            value: null,
            placeholder:
              platform === undefined
                ? 'Loading members…'
                : candidates.length === 0
                  ? 'No other platform members'
                  : 'Add a platform member',
            disabled: fixed || platform === undefined || candidates.length === 0,
          },
          onEmit: { Picked: ({ value }) => AccessCardMessage.PickedMember({ github: value }) },
        }),
      ),
    );
};

/** Anyone else, by address or by domain. Enter adds what's typed to the list rather than saving the card. */
const emailsField = (
  h: Html.H<Msg>,
  typed: string,
  emails: ReadonlyArray<string>,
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
                ),
              ),
            ),
      h.div.class('mt-1 flex items-center gap-2').children(
        h.input
          .id(id)
          .class('ctl mono max-w-sm')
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
        Button(h, { size: 's', disabled: fixed || typed.trim() === '' })
          .attr('aria-label', 'Add address')
          .on('click', AccessCardMessage.AddedEntry())
          .children('Add'),
      ),
      showError
        ? h.p
            .id(`${id}-error`)
            .class('field-error')
            .children('An address (name@example.com) or a domain (@example.com).')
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
) =>
  h.li
    .key(name)
    .class('access-row')
    .children(
      // The person or address keeps its room; the note gives way first on a narrow screen.
      h.span.class('flex min-w-0 flex-auto items-center').children(label),
      h.span.class('t-small t-secondary min-w-0 shrink-[4] truncate').children(hint),
      IconButton(h, { icon: 'close', label: `Remove ${name}`, size: 's', disabled: fixed }).on(
        'click',
        onRemove,
      ),
    );
