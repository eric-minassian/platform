/**
 * An org's members: who's in it, their role and since when. Its owners (and platform admins) add,
 * re-role and remove them here; each changes who can open and change the org's apps, so each is
 * reviewed under the access band.
 */
import type { MeResponse, OrgMember, OrgRecord, PlatformMember } from '@ericminassian/platform-core';
import { OrgRole } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, UiSchema, type View } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { failureMessage, failureOf } from '#domain/errors';
import { counted, fmtDateTime, listDayFormat } from '#domain/format';
import { isOrgMember, managesOrg, sameLogin } from '#domain/orgs';
import { GetOrg, ListMembers } from '../../queries/orgs.ts';
import { GetMe } from '../../queries/session.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { Diff, type DiffLine } from '../../ui/Diff.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { MemberName } from '../../ui/members.ts';
import { MenuButton } from '../../ui/MenuButton.ts';
import { Button, Section, Skeleton, SkeletonText } from '../../ui/parts.ts';
import { ReviewDialog } from '../../ui/Review.ts';
import { SearchSelect } from '../../ui/SearchSelect.ts';
import { listed } from '../settings/DeleteApp.ts';
import { RemoveMember, SetMember } from './commands.ts';

/**
 * A change being asked about, and what it changes from: kept as its review closes, by when the list
 * has been read again, so it fades out with its words.
 */
const before = { github: Schema.String, members: Schema.Finite, was: Schema.optionalKey(OrgRole) };
const Asked = Schema.Union([
  Schema.Struct({ what: Schema.Literal('add'), ...before }),
  Schema.Struct({ what: Schema.Literal('role'), to: OrgRole, ...before }),
  Schema.Struct({ what: Schema.Literal('remove'), ...before }),
]);
type Asked = typeof Asked.Type;

const AddButton = Html.ref('AddOrgMember', 'button');

const MembersMessage = UiSchema.TaggedEnum({
  ClickedAdd: {},
  ClosedAdd: {},
  PickedCandidate: { github: Schema.String },
  SubmittedAdd: {},
  PickedAction: { github: Schema.String, action: Schema.String },
  Confirmed: {},
  ClosedReview: {},
  Saved: { asked: Asked },
  Failed: { reason: Schema.String },
});
type Msg = typeof MembersMessage.Type;
type H = Html.H<Msg>;

export const OrgMembers = Html.component({
  name: 'OrgMembers',
  props: Schema.Struct({
    org: Schema.String,
    /** How many it listed last time: as many rows while it's read. */
    remembered: Schema.NullOr(Schema.Finite),
  }),
  model: Schema.Struct({
    adding: Schema.Boolean,
    candidate: Schema.NullOr(Schema.String),
    asked: Schema.NullOr(Asked),
    asking: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
  }),
  message: MembersMessage,
  // Optional only for `Router.prefetch` (`ConsoleProvider`): its walk renders this view without them.
  reads: { prefs: { owner: ConsoleKey, optional: true } },
  restore: (model) => ({ ...model, asked: null, asking: false, error: null }),
  queries: {
    org: { query: GetOrg, args: ({ props }) => ({ org: props.org }) },
    me: { query: GetMe, args: () => ({}) },
    // Who can be added: read once someone means to add.
    platform: { query: ListMembers, args: ({ model }) => (model.adding ? {} : undefined) },
  },
}).make({
  init: () => ({ adding: false, candidate: null, asked: null, asking: false, error: null }),
  update: {
    ClickedAdd: ($) => $.evolve({ adding: true, candidate: null }),
    ClosedAdd: ($) =>
      $.evolve({ adding: false, candidate: null }).run(
        HtmlCommand.Focus.make({ ref: AddButton }).pipe(Command.asNoop),
      ),
    PickedCandidate: ($, { github }) => $.evolve({ candidate: github === '' ? null : github }),
    SubmittedAdd: ($) =>
      $.model.candidate === null
        ? $.model
        : $.evolve({
            asked: { what: 'add', ...beforeOf($.queries.org, $.model.candidate) },
            asking: true,
            error: null,
          }),
    PickedAction: ($, { github, action }) =>
      $.evolve({
        asked:
          action === 'remove'
            ? { what: 'remove', ...beforeOf($.queries.org, github) }
            : {
                what: 'role',
                to: action === 'owner' ? 'owner' : 'member',
                ...beforeOf($.queries.org, github),
              },
        asking: true,
        error: null,
      }),
    ClosedReview: ($) => $.evolve({ asking: false, error: null }),
    Confirmed: ($) => {
      const { asked } = $.model;
      if (asked === null) return $.model;
      const { org } = $.props;
      const outcome = {
        onSuccess: () => MembersMessage.Saved({ asked }),
        onFailure: (failure: Parameters<typeof failureMessage>[0]) =>
          MembersMessage.Failed({ reason: failureMessage(failure) }),
      };
      // The list is read again first, so the review closes over what it made.
      return $.evolve({ error: null }).run(
        asked.what === 'remove'
          ? RemoveMember.make({ org, github: asked.github }).pipe(
              Command.match(outcome),
              Command.afterRefetch('5 seconds'),
            )
          : SetMember.make({
              org,
              github: asked.github,
              role: asked.what === 'role' ? asked.to : 'member',
            }).pipe(Command.match(outcome), Command.afterRefetch('5 seconds')),
      );
    },
    Saved: ($, { asked }) => {
      const { org } = $.props;
      const { github } = asked;
      const saved = $.evolve({
        asking: false,
        ...(asked.what === 'add' ? { adding: false, candidate: null } : {}),
      }).send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: {
          id: `org:${org}:${asked.what}:${github}`,
          title:
            asked.what === 'add'
              ? `Added ${github} to ${org}`
              : asked.what === 'remove'
                ? `Removed ${github} from ${org}`
                : `Made ${github} ${asked.to === 'owner' ? 'an owner' : 'a member'} of ${org}`,
          type: 'success',
        },
      });
      // The form that asked is gone: back to Add member, by the list.
      return asked.what !== 'add'
        ? saved
        : saved.run(HtmlCommand.Focus.make({ ref: AddButton }).pipe(Command.asNoop));
    },
    Failed: ($, { reason }) => $.evolve({ error: reason }),
  },
  view: (h, model) => {
    const org = AsyncResult.isSuccess(h.queries.org) ? h.queries.org.value : undefined;
    const me = AsyncResult.isSuccess(h.queries.me) ? h.queries.me.value : undefined;
    const manage = org !== undefined && me !== undefined && managesOrg(org, me);
    const day = listDayFormat(h.reads.prefs?.utc === true);
    const review = model.asked === null || org === undefined ? undefined : reviewOf(org, me, model.asked);
    return Section(h, {
      title: 'Members',
      // The way to add one is there or not once it's known who's asking.
      count: me === undefined ? undefined : org?.members.length,
      end: manage
        ? [
            Button(h, { size: 's', icon: 'user' })
              .ref(AddButton)
              .on('click', MembersMessage.ClickedAdd())
              .children('Add member'),
          ]
        : [],
      children: [
        h.div.class('table-frame').children(
          org === undefined || me === undefined
            ? table(h, null, loadingRows(h, h.props.remembered ?? 1)).attr('aria-busy', 'true')
            : table(
                h,
                manage && model.adding ? addRow(h, org, me, model.candidate, h.queries.platform) : null,
                org.members.toSorted(byRole).map((member) => memberRow(h, org, me, member, manage, day)),
              ),
        ),
        model.asked === null || review === undefined
          ? null
          : ReviewDialog(h, {
              key: `member:${model.asked.what}`,
              open: model.asking,
              where: { org: h.props.org },
              ...review,
              body: [Diff(h, { lines: review.lines })],
              running: h.isRunning(SetMember) || h.isRunning(RemoveMember),
              error: model.error,
              returnTo: model.asked.what === 'add' ? undefined : menuId(model.asked.github),
              onConfirm: MembersMessage.Confirmed(),
              onClose: MembersMessage.ClosedReview(),
            }),
      ],
    });
  },
});

const ROLE: Readonly<Record<OrgRole, string>> = { owner: 'Owner', member: 'Member' };

const menuId = (github: string) => `org-member-${github}`;

/** Owners first, then by login. */
const byRole = (a: OrgMember, b: OrgMember) =>
  Number(b.role === 'owner') - Number(a.role === 'owner') || a.github.localeCompare(b.github);

/** Whether an org's only owner is `github`: it keeps one, so they can neither go nor step down. */
export const isLastOwner = (org: Pick<OrgRecord, 'members'>, github: string) => {
  const owners = org.members.filter((member) => member.role === 'owner');
  return owners.length === 1 && sameLogin(owners[0]!.github, github);
};

/** What a change does to who's in it: "kestrel · 3 → 2 members". */
export const membersAfter = (org: string, members: number, by: number) => {
  const after = members + by;
  return `${org} · ${members} → ${counted(after, 'member')}`;
};

/** How the org is as a change to someone in it is asked for. */
const beforeOf = (org: AsyncResult.AsyncResult<OrgRecord, unknown>, github: string) => {
  const members = AsyncResult.isSuccess(org) ? org.value.members : [];
  const was = members.find((member) => sameLogin(member.github, github))?.role;
  return { github, members: members.length, ...(was === undefined ? {} : { was }) };
};

interface MemberReview {
  readonly title: string;
  readonly target: ReadonlyArray<string>;
  readonly access: string;
  readonly description: string;
  readonly lines: ReadonlyArray<DiffLine>;
  readonly confirmLabel: string;
  readonly danger?: boolean;
}

/** What asking about a change says: whose access it is, and what they can do after it. */
const reviewOf = (org: OrgRecord, me: MeResponse | undefined, asked: Asked): MemberReview => {
  const { github, members, was } = asked;
  const you = me !== undefined && sameLogin(github, me.github);
  const role = was === undefined ? [] : [ROLE[was]];
  switch (asked.what) {
    case 'add':
      return {
        title: `Add ${github} to ${org.name}`,
        target: ['Member'],
        access: membersAfter(org.name, members, 1),
        description: `${github} can deploy and manage ${
          org.apps.length === 0
            ? `any app added to ${org.name}`
            : `${listed(org.apps)} on every stage, and any app added to ${org.name} later`
        }. Owners can change their role or remove them.`,
        lines: [{ kind: 'added', field: 'member', value: github, prose: true }],
        confirmLabel: 'Add as member',
      };
    case 'role':
      return {
        title: `Make ${github} ${asked.to === 'owner' ? 'an owner' : 'a member'} of ${org.name}`,
        target: role,
        access: `${org.name} · ${asked.to === 'owner' ? 'Member → Owner' : 'Owner → Member'}`,
        description:
          asked.to === 'owner'
            ? `${github} can add and remove members, change ${org.name} and take its apps out of it.`
            : `${you ? 'You' : github} can no longer add members, change ${org.name} or take its apps out of it, but can still deploy and manage them.`,
        lines: [
          ...role.map((value) => ({ kind: 'removed' as const, field: 'role', value, prose: true })),
          { kind: 'added', field: 'role', value: ROLE[asked.to], prose: true },
        ],
        confirmLabel: asked.to === 'owner' ? 'Make owner' : 'Make member',
      };
    case 'remove':
    default:
      return {
        title: `Remove ${github} from ${org.name}`,
        target: role,
        access: membersAfter(org.name, members, -1),
        description: `${github} loses access to ${org.apps.length === 0 ? org.name : listed(org.apps)} at once, unless they’re a platform admin. You can add them again.`,
        lines: [{ kind: 'removed', field: 'member', value: github, prose: true }],
        confirmLabel: 'Remove member',
        danger: true,
      };
  }
};

const table = <F extends View.Input<Msg, unknown>, R extends View.Children<Msg>>(h: H, form: F, rows: R) =>
  h.table
    .class('tbl org-members')
    .attr('aria-label', 'Members')
    .children(
      h.thead.children(
        h.tr.children(
          h.th.attr('scope', 'col').children('Member'),
          h.th.attr('scope', 'col').children('Role'),
          h.th.attrs({ scope: 'col', 'data-fold': '' }).children(h.span.children('Added')),
          h.th.attr('scope', 'col').children(h.span.class('sr-only').children('Actions')),
        ),
      ),
      h.tbody.children(form, rows),
    );

const memberRow = (
  h: H,
  org: OrgRecord,
  me: MeResponse,
  member: OrgMember,
  manage: boolean,
  day: (iso: string) => string | undefined,
) => {
  const you = sameLogin(member.github, me.github);
  return h.tr.key(member.github).children(
    h.td.class('font-medium').children(MemberName(h, member.github, you ? { note: 'you' } : {})),
    h.td.children(ROLE[member.role]),
    h.td
      .attrs({
        'data-fold': '',
        title: `${fmtDateTime(member.addedAt)}${member.addedBy === 'platform' ? '' : `, by ${member.addedBy}`}`,
      })
      .children(h.span.class('t-secondary').children(day(member.addedAt) ?? 'Today')),
    h.td.class('org-more').children(
      !manage || isLastOwner(org, member.github)
        ? null
        : MenuButton(h, {
            key: `menu:${member.github}`,
            props: {
              id: menuId(member.github),
              look: 'icon',
              size: 's',
              icon: 'ellipsis',
              label: you ? 'Change your role' : `Change ${member.github}’s role or remove them`,
              heading: `${member.github} · ${ROLE[member.role]}`,
              align: 'end',
              entries: [
                member.role === 'owner'
                  ? { value: 'member', label: 'Make a member', icon: 'shield' }
                  : { value: 'owner', label: 'Make an owner', icon: 'shield' },
                // You go with the page's Leave org, which says what you lose.
                ...(you
                  ? []
                  : [
                      {
                        value: 'remove',
                        label: `Remove from ${org.name}`,
                        icon: 'trash' as const,
                        danger: true,
                        separated: true,
                      },
                    ]),
              ],
            },
            onEmit: {
              Picked: ({ value }) => MembersMessage.PickedAction({ github: member.github, action: value }),
            },
          }),
    ),
  );
};

/** Adding someone: a platform member who isn't in the org yet. */
const addRow = (
  h: H,
  org: OrgRecord,
  me: MeResponse,
  candidate: string | null,
  platform: AsyncResult.AsyncResult<ReadonlyArray<PlatformMember>, Parameters<typeof failureMessage>[0]>,
) => {
  const failure = failureOf(platform);
  const all = AsyncResult.isSuccess(platform) ? platform.value : undefined;
  const candidates = (all ?? [])
    .filter((member) => !isOrgMember(org, member.github))
    .toSorted((a, b) => a.github.localeCompare(b.github));
  // Only an admin puts an admin in an org: an owner sees them, but can't pick them.
  const blocked = (member: PlatformMember) => member.role === 'admin' && me.role !== 'admin';
  const nobody = all !== undefined && candidates.length === 0;
  const cancel = Button(h, { size: 's', variant: 'link' })
    .on('click', MembersMessage.ClosedAdd())
    .children('Cancel');
  return h.tr
    .key(':add')
    .class('org-add')
    .children(
      h.td.attr('colspan', '4').children(
        failure !== undefined
          ? h.div.class('row-form').children(
              ErrorState(h, {
                key: 'failed',
                props: { title: 'Couldn’t load the platform’s members', failure, inline: true },
              }),
              cancel,
            )
          : nobody
            ? h.div
                .class('row-form')
                .children(
                  h.span
                    .class('t-secondary')
                    .children(
                      `Every platform member is in ${org.name}. Others are added to `,
                      h.code.class('mono').children('platform.config.ts'),
                      ' first.',
                    ),
                  cancel,
                )
            : h.form
                .class('row-form')
                .attr('novalidate', '')
                .on('submit', MembersMessage.SubmittedAdd())
                .children(
                  h.div.class('picker-field').children(
                    SearchSelect(h, {
                      key: 'candidate',
                      props: {
                        label: 'Member to add',
                        name: 'Platform members',
                        options: candidates.map((member) => ({
                          value: member.github,
                          label: member.github,
                          avatar: member.github,
                          ...(member.role === 'admin' ? { detail: 'Admin' } : {}),
                          ...(blocked(member) ? { disabled: true } : {}),
                        })),
                        value: candidate,
                        placeholder: all === undefined ? 'Loading members…' : 'Choose a platform member',
                        loading: all === undefined,
                        ...(candidates.some(blocked) ? { describedBy: h.id('add-help') } : {}),
                        focus: 1,
                      },
                      onEmit: { Picked: ({ value }) => MembersMessage.PickedCandidate({ github: value }) },
                    }),
                  ),
                  Button(h, { size: 's', variant: 'primary', type: 'submit', disabled: candidate === null })
                    .attr('title', candidate === null ? 'Choose a platform member first' : undefined)
                    .children('Add as member'),
                  cancel,
                  candidates.some(blocked)
                    ? h.p
                        .id(h.id('add-help'))
                        .class('field-hint')
                        .children('Only a platform admin can add a platform admin.')
                    : null,
                ),
      ),
    );
};

const loadingRows = (h: H, rows: number) =>
  Array.from({ length: rows }, (_, i) =>
    h.tr
      .key(String(i))
      .children(
        h.td.children(
          h.span
            .class('member-name')
            .children(Skeleton(h, 'size-6 rounded-full'), h.span.children(SkeletonText(h, 'rin-okada'))),
        ),
        h.td.children(SkeletonText(h, 'Owner')),
        h.td.attr('data-fold', '').children(SkeletonText(h, 'Oct 24')),
        h.td.class('org-more').children(null),
      ),
  );
