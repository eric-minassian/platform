/**
 * One org: its apps and its members. Its owners (and admins) also manage it
 * here: add and remove members and change their roles, describe it, link the
 * GitHub account CI may deploy its apps from, and delete it once it has no
 * apps. Its other members see it as it is, and can leave.
 */
import {
  GITHUB_LOGIN_PATTERN,
  type MeResponse,
  type OrgMember,
  type OrgRecord,
  OrgRole,
  type PlatformMember,
} from '@ericminassian/platform-core';
import { AppName } from '@ericminassian/platform-core/platform-api';
import { absurd, Option, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { type ApiFailure, failureMessage, failureOf } from '#domain/errors';
import { fmtDateTime, relTime } from '#domain/format';
import { isOrgMember, managesOrg, orgBlurb, roleLabel, sameLogin } from '#domain/orgs';
import { RemoveMember, RemoveOrg, SetMember, UpdateOrg } from '../features/orgs/commands.ts';
import { hereOf, type Here, orgsHref, pageHref } from '../links.ts';
import { ListApps } from '../queries/apps.ts';
import { GetOrg, ListMembers } from '../queries/orgs.ts';
import { GetMe } from '../queries/session.ts';
import { AppRoute } from '../routes.ts';
import { AppMark } from '../ui/AppMark.ts';
import { ConfirmDialog } from '../ui/Confirm.ts';
import { FormDialog } from '../ui/FormDialog.ts';
import { Icon } from '../ui/Icon.ts';
import { MemberName } from '../ui/members.ts';
import { MenuButton } from '../ui/MenuButton.ts';
import { NotFound } from '../ui/NotFound.ts';
import { Page } from '../ui/Page.ts';
import { Badge, Button, EmptyState, KeyValues, PageHeader, Panel, Skeleton } from '../ui/parts.ts';
import { SettingCard } from '../ui/SettingCard.ts';
import { DESCRIPTION_MAX } from './OrgsPage.ts';

const OrgRoute = AppRoute.subset(['Org']);

/** A list of names in words: "a", "a and b", "a, b and c". */
const listed = (names: ReadonlyArray<string>) =>
  names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

const ROLE_LABEL: Record<OrgRole, string> = { owner: 'Owner', member: 'Member' };

/** Owners first, then by login. */
const byRole = (a: OrgMember, b: OrgMember) =>
  Number(b.role === 'owner') - Number(a.role === 'owner') || a.github.localeCompare(b.github);

/** A question about a member: removing them, or giving up your own ownership. */
const Asking = Schema.Struct({ github: Schema.String, kind: Schema.Literals(['remove', 'demote']) });

const OrgMessage = UiSchema.TaggedEnum({
  PickedMemberAction: { github: Schema.String, value: Schema.String },
  ClickedConfirmMember: {},
  ClosedMemberDialog: {},
  ClickedAdd: {},
  ClosedAdd: {},
  PickedCandidate: { github: Schema.String },
  PickedRole: { role: OrgRole },
  SubmittedAdd: {},
  ClickedLeave: {},
  ClickedConfirmLeave: {},
  ClosedLeave: {},
  EditedDescription: { value: Schema.String },
  DiscardedDescription: {},
  SavedDescription: {},
  EditedGithub: { value: Schema.String },
  DiscardedGithub: {},
  SavedGithub: {},
  ClickedDelete: {},
  EditedTyped: { value: Schema.String },
  ClickedConfirmDelete: {},
  ClosedDelete: {},
  /** A write went through: say so, close what asked, and maybe leave for the list. */
  Done: {
    toast: Schema.String,
    next: Schema.Literals(['stay', 'orgs']),
    /** The setting saved, whose draft is the org's own again. */
    saved: Schema.optional(Schema.Literals(['description', 'github'])),
  },
  Failed: { reason: Schema.String, where: Schema.Literals(['toast', 'member', 'add', 'leave', 'delete']) },
});
type Msg = typeof OrgMessage.Type;

export const OrgPage = Html.component({
  name: 'OrgPage',
  props: Schema.Struct({ route: OrgRoute }),
  model: Schema.Struct({
    asking: Schema.NullOr(Asking),
    memberError: Schema.NullOr(Schema.String),
    adding: Schema.Boolean,
    candidate: Schema.NullOr(Schema.String),
    role: OrgRole,
    addError: Schema.NullOr(Schema.String),
    leaving: Schema.Boolean,
    leaveError: Schema.NullOr(Schema.String),
    /** Drafts of the settings; null is the org's own value. */
    description: Schema.NullOr(Schema.String),
    github: Schema.NullOr(Schema.String),
    deleting: Schema.Boolean,
    typed: Schema.String,
    deleteError: Schema.NullOr(Schema.String),
  }),
  message: OrgMessage,
  queries: {
    org: { query: GetOrg, args: ({ props }) => ({ org: props.route.params.org }) },
    me: { query: GetMe, args: () => ({}) },
    apps: { query: ListApps, args: () => ({}) },
    // Who can be added: read once someone means to add.
    platform: { query: ListMembers, args: ({ model }) => (model.adding ? {} : undefined) },
  },
  restore: (model) => ({
    ...model,
    asking: null,
    memberError: null,
    adding: false,
    addError: null,
    leaving: false,
    leaveError: null,
    deleting: false,
    typed: '',
    deleteError: null,
  }),
}).make({
  init: () => ({
    asking: null,
    memberError: null,
    adding: false,
    candidate: null,
    role: 'member' as const,
    addError: null,
    leaving: false,
    leaveError: null,
    description: null,
    github: null,
    deleting: false,
    typed: '',
    deleteError: null,
  }),
  update: ($, message) => {
    const name = $.props.route.params.org;
    const org = AsyncResult.isSuccess($.queries.org) ? $.queries.org.value : undefined;
    const me = AsyncResult.isSuccess($.queries.me) ? $.queries.me.value : undefined;
    const time = $.props.route.search;
    const toList = Router.push(
      AppRoute,
      AppRoute.Orgs({ search: { range: time.range, from: time.from, to: time.to } }),
    );
    const setRole = (github: string, role: OrgRole, where: 'toast' | 'member') =>
      SetMember.make({ org: name, github, role }).pipe(
        Command.match({
          onSuccess: () =>
            OrgMessage.Done({
              toast: `${github} is now ${role === 'owner' ? 'an owner' : 'a member'} of ${name}`,
              next: 'stay',
            }),
          onFailure: (failure) => OrgMessage.Failed({ reason: failureMessage(failure), where }),
        }),
      );
    switch (message._tag) {
      case 'PickedMemberAction': {
        const member = org?.members.find((m) => m.github === message.github);
        if (member === undefined || me === undefined) return $.model;
        if (message.value === 'remove')
          return $.evolve({ asking: { github: member.github, kind: 'remove' }, memberError: null });
        const next: OrgRole = member.role === 'owner' ? 'member' : 'owner';
        // Giving up your own ownership ends managing the org (unless you're an admin): asked first.
        if (sameLogin(member.github, me.github) && next === 'member' && me.role !== 'admin') {
          return $.evolve({ asking: { github: member.github, kind: 'demote' }, memberError: null });
        }
        return $.run(setRole(member.github, next, 'toast'));
      }
      case 'ClickedConfirmMember': {
        const asking = $.model.asking;
        if (asking === null) return $.model;
        return $.evolve({ memberError: null }).run(
          asking.kind === 'demote'
            ? setRole(asking.github, 'member', 'member')
            : RemoveMember.make({ org: name, github: asking.github }).pipe(
                Command.match({
                  onSuccess: () =>
                    OrgMessage.Done({ toast: `Removed ${asking.github} from ${name}`, next: 'stay' }),
                  onFailure: (failure) =>
                    OrgMessage.Failed({ reason: failureMessage(failure), where: 'member' }),
                }),
              ),
        );
      }
      case 'ClosedMemberDialog':
        return $.evolve({ asking: null, memberError: null });
      case 'ClickedAdd':
        // Each opening starts a blank form.
        return $.evolve({ adding: true, candidate: null, role: 'member', addError: null });
      case 'ClosedAdd':
        return $.evolve({ adding: false, addError: null });
      case 'PickedCandidate':
        return $.evolve({ candidate: message.github === '' ? null : message.github });
      case 'PickedRole':
        return $.evolve({ role: message.role });
      case 'SubmittedAdd': {
        const github = $.model.candidate;
        if (github === null) return $.model;
        return $.evolve({ addError: null }).run(
          SetMember.make({ org: name, github, role: $.model.role }).pipe(
            Command.match({
              onSuccess: () => OrgMessage.Done({ toast: `Added ${github} to ${name}`, next: 'stay' }),
              onFailure: (failure) => OrgMessage.Failed({ reason: failureMessage(failure), where: 'add' }),
            }),
          ),
        );
      }
      case 'ClickedLeave':
        return $.evolve({ leaving: true, leaveError: null });
      case 'ClosedLeave':
        return $.evolve({ leaving: false, leaveError: null });
      case 'ClickedConfirmLeave':
        if (me === undefined) return $.model;
        return $.evolve({ leaveError: null }).run(
          RemoveMember.make({ org: name, github: me.github }).pipe(
            Command.match({
              // Someone who can't see it afterwards leaves for the list.
              onSuccess: () =>
                OrgMessage.Done({ toast: `Left ${name}`, next: me.role === 'admin' ? 'stay' : 'orgs' }),
              onFailure: (failure) => OrgMessage.Failed({ reason: failureMessage(failure), where: 'leave' }),
            }),
          ),
        );
      case 'EditedDescription':
        return $.evolve({ description: message.value });
      case 'DiscardedDescription':
        return $.evolve({ description: null });
      case 'SavedDescription': {
        const description = ($.model.description ?? '').trim();
        return $.run(
          UpdateOrg.make({ org: name, payload: { description } }).pipe(
            Command.match({
              onSuccess: () =>
                OrgMessage.Done({ toast: `Saved ${name}'s description`, next: 'stay', saved: 'description' }),
              onFailure: (failure) => OrgMessage.Failed({ reason: failureMessage(failure), where: 'toast' }),
            }),
          ),
        );
      }
      case 'EditedGithub':
        return $.evolve({ github: message.value });
      case 'DiscardedGithub':
        return $.evolve({ github: null });
      case 'SavedGithub': {
        const value = ($.model.github ?? '').trim();
        return $.run(
          UpdateOrg.make({ org: name, payload: { github: value === '' ? null : value } }).pipe(
            Command.match({
              onSuccess: () =>
                OrgMessage.Done({
                  toast: `Saved ${name}'s ${value === '' ? 'GitHub account (unlinked)' : 'GitHub account'}`,
                  next: 'stay',
                  saved: 'github',
                }),
              onFailure: (failure) => OrgMessage.Failed({ reason: failureMessage(failure), where: 'toast' }),
            }),
          ),
        );
      }
      case 'ClickedDelete':
        return org === undefined || org.apps.length > 0
          ? $.model
          : $.evolve({ deleting: true, typed: '', deleteError: null });
      case 'EditedTyped':
        return $.evolve({ typed: message.value });
      case 'ClosedDelete':
        return $.evolve({ deleting: false, typed: '', deleteError: null });
      case 'ClickedConfirmDelete':
        if ($.model.typed !== name) return $.model;
        return $.evolve({ deleteError: null }).run(
          RemoveOrg.make({ org: name }).pipe(
            Command.match({
              onSuccess: () => OrgMessage.Done({ toast: `Deleted ${name}`, next: 'orgs' }),
              onFailure: (failure) => OrgMessage.Failed({ reason: failureMessage(failure), where: 'delete' }),
            }),
          ),
        );
      case 'Done': {
        const closed = $.evolve({
          asking: null,
          adding: false,
          leaving: false,
          deleting: false,
          ...(message.saved === undefined ? {} : { [message.saved]: null }),
        }).send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: { id: `org:${message.toast}`, title: message.toast, type: 'success' },
        });
        return message.next === 'orgs' ? closed.run(toList.pipe(Command.asNoop)) : closed;
      }
      case 'Failed':
        switch (message.where) {
          case 'member':
            return $.evolve({ memberError: message.reason });
          case 'add':
            return $.evolve({ addError: message.reason });
          case 'leave':
            return $.evolve({ leaveError: message.reason });
          case 'delete':
            return $.evolve({ deleteError: message.reason });
          case 'toast':
            return $.send(ToastProvider, {
              _tag: 'RequestedAdd',
              toast: { id: `org-failed:${message.reason}`, title: message.reason, type: 'error' },
            });
        }
      default:
        return absurd<never>(message);
    }
  },
  head: ({ props, queries }) => [
    Head.title(
      AsyncResult.isFailure(queries.org) && failureOf(queries.org)?.kind === 'not_found'
        ? 'Not found'
        : props.route.params.org,
    ),
  ],
  view: (h, model) => {
    const { route } = h.props;
    const name = route.params.org;
    const here = hereOf(route);
    const result = h.queries.org;
    const org = AsyncResult.isSuccess(result) ? result.value : undefined;
    const me = AsyncResult.isSuccess(h.queries.me) ? h.queries.me.value : undefined;
    if (org === undefined && AsyncResult.isFailure(result)) {
      const failure = failureOf(result);
      if (failure?.kind === 'not_found') {
        return Page(h, {
          children: [
            NotFound(h, {
              title: 'Org not found',
              body: `There's no org named ${name}, or you're not one of its members.`,
              action: { href: orgsHref(here), label: 'All orgs' },
            }),
          ],
        });
      }
      return Page(h, {
        children: [
          PageHeader(h, { title: name }),
          Panel(h, {
            label: name,
            children: [
              h.p
                .class('t-secondary')
                .attr('role', 'alert')
                .children(failure === undefined ? "The org couldn't be read." : failureMessage(failure)),
            ],
          }),
        ],
      });
    }
    const role = org !== undefined && me !== undefined ? roleLabel(org, me) : undefined;
    const manage = org !== undefined && me !== undefined && managesOrg(org, me);
    const header = h.header.class('flex flex-wrap items-end gap-x-4 gap-y-2').children(
      h.div.class('grid min-w-0 flex-1 gap-0.5').children(
        h.h1
          .class('t-heading-xl flex items-center gap-2')
          .children(h.span.class('truncate').children(name), role === undefined ? null : Badge(h, role)),
        // One line either way, so the page doesn't move when the org arrives.
        org === undefined
          ? Skeleton(h, 'my-0.5 h-4 w-64')
          : h.p.class('t-secondary max-w-[80ch]').children(orgBlurb(org)),
      ),
      org !== undefined && me !== undefined && isOrgMember(org, me.github)
        ? Button(h).on('click', OrgMessage.ClickedLeave()).children('Leave org')
        : null,
    );
    if (org === undefined || me === undefined) {
      return Page(h, {
        children: [
          header,
          h.div
            .class('grid max-w-3xl gap-5')
            .attr('aria-busy', 'true')
            .children(
              Panel(h, { title: 'Apps', children: [Skeleton(h, 'h-10 w-full')] }),
              Panel(h, { title: 'Members', children: [Skeleton(h, 'h-20 w-full')] }),
            ),
        ],
      });
    }
    const apps = AsyncResult.isSuccess(h.queries.apps) ? h.queries.apps.value : undefined;
    const descriptionDraft = model.description ?? org.description ?? '';
    const githubDraft = model.github ?? org.github ?? '';
    const githubBad = githubDraft.trim() !== '' && !GITHUB_LOGIN_PATTERN.test(githubDraft.trim());
    const asking = model.asking;
    const admin = me.role === 'admin';
    return Page(h, {
      children: [
        header,
        h.div.class('grid max-w-3xl gap-5').children(
          appsPanel(h, org, apps, AsyncResult.isFailure(h.queries.apps), here),
          membersPanel(h, org, me, manage, h.isRunning(SetMember) || h.isRunning(RemoveMember)),
          manage
            ? [
                SettingCard(h, {
                  title: 'Description',
                  description: 'What the org is for, in a line. It shows under its name in the list of orgs.',
                  note: [`Up to ${DESCRIPTION_MAX} characters.`],
                  changed: descriptionDraft.trim() !== (org.description ?? ''),
                  invalid: false,
                  saving: h.isRunning(UpdateOrg),
                  onSave: OrgMessage.SavedDescription(),
                  onDiscard: OrgMessage.DiscardedDescription(),
                  children: [
                    h.input
                      .class('ctl max-w-xl')
                      .attrs({
                        'aria-label': 'Description',
                        maxlength: String(DESCRIPTION_MAX),
                        placeholder: 'What the org is for, in a line',
                      })
                      .value(descriptionDraft)
                      .on('input', ({ value }) => OrgMessage.EditedDescription({ value })),
                  ],
                }),
                SettingCard(h, {
                  title: 'GitHub account',
                  description:
                    "CI deploys of the org's apps are also accepted from this account's repositories, beside platform members' own.",
                  note:
                    org.github === undefined
                      ? ['A GitHub user or organization.']
                      : [
                          'Linked to ',
                          h.a
                            .class('link')
                            .attrs({
                              href: `https://github.com/${org.github}`,
                              target: '_blank',
                              rel: 'noreferrer',
                            })
                            .children(org.github),
                          '. Clear it to unlink.',
                        ],
                  changed: githubDraft.trim() !== (org.github ?? ''),
                  invalid: githubBad,
                  saving: h.isRunning(UpdateOrg),
                  onSave: OrgMessage.SavedGithub(),
                  onDiscard: OrgMessage.DiscardedGithub(),
                  children: [
                    h.div.class('ctl-affix max-w-sm').children(
                      h.span.class('ctl-affix-text mono').attr('aria-hidden', 'true').children('github.com/'),
                      h.input
                        .class('ctl mono')
                        .attrs({
                          'aria-label': 'GitHub account',
                          autocomplete: 'off',
                          spellcheck: 'false',
                          placeholder: 'acme',
                          'aria-invalid': githubBad ? 'true' : undefined,
                        })
                        .value(githubDraft)
                        .on('input', ({ value }) => OrgMessage.EditedGithub({ value })),
                    ),
                    githubBad
                      ? h.p
                          .class('field-error mt-2')
                          .children(
                            'Up to 39 letters, digits and single hyphens, not starting or ending with one.',
                          )
                      : null,
                  ],
                }),
                deletePanel(h, org, here),
              ]
            : detailsPanel(h, org),
        ),
        asking === null
          ? null
          : ConfirmDialog(h, {
              key: `member:${asking.kind}:${asking.github}`,
              open: true,
              ...(asking.kind === 'remove'
                ? {
                    title: `Remove ${asking.github} from ${name}?`,
                    description:
                      org.apps.length > 0
                        ? `They'll no longer manage ${listed(org.apps)}, unless they're a platform admin.`
                        : `They'll no longer see ${name}.`,
                    confirmLabel: 'Remove member',
                    danger: true,
                  }
                : {
                    title: `Stop owning ${name}?`,
                    description:
                      "You'll still manage its apps, but no longer its members, settings or apps leaving it.",
                    confirmLabel: 'Make me a member',
                  }),
              running: h.isRunning(SetMember) || h.isRunning(RemoveMember),
              error: model.memberError,
              onConfirm: OrgMessage.ClickedConfirmMember(),
              onClose: OrgMessage.ClosedMemberDialog(),
            }),
        ConfirmDialog(h, {
          key: 'leave',
          open: model.leaving,
          title: `Leave ${name}?`,
          description: admin
            ? 'As a platform admin, you keep managing it and its apps.'
            : org.apps.length > 0
              ? `You'll no longer manage ${listed(org.apps)}.`
              : `You'll no longer see ${name}.`,
          confirmLabel: `Leave ${name}`,
          danger: true,
          running: h.isRunning(RemoveMember),
          error: model.leaveError,
          onConfirm: OrgMessage.ClickedConfirmLeave(),
          onClose: OrgMessage.ClosedLeave(),
        }),
        ConfirmDialog(h, {
          key: 'delete',
          open: model.deleting,
          title: `Delete ${name}?`,
          description: "This removes the org and its list of members, and can't be undone.",
          confirmLabel: `Delete ${name}`,
          danger: true,
          canConfirm: model.typed === name,
          running: h.isRunning(RemoveOrg),
          error: model.deleteError,
          onConfirm: OrgMessage.ClickedConfirmDelete(),
          onClose: OrgMessage.ClosedDelete(),
          body: [
            h.label.class('field').children(
              h.span
                .class('field-label')
                .children('Type ', h.span.class('mono').children(name), ' to confirm'),
              h.input
                .class('ctl mono')
                .attrs({ autocomplete: 'off', spellcheck: 'false' })
                .value(model.typed)
                .on('input', ({ value }) => OrgMessage.EditedTyped({ value })),
            ),
          ],
        }),
        addDialog(h, org, me, model, h.queries.platform),
      ],
    });
  },
});

/** The org's apps, each linking to it, with its description from the apps list once that's read. */
const appsPanel = (
  h: Html.H<Msg>,
  org: OrgRecord,
  apps:
    | ReadonlyArray<{
        readonly app: {
          readonly name: string;
          readonly description?: string | undefined;
          readonly repo: string;
        };
      }>
    | undefined,
  failed: boolean,
  here: Here,
) =>
  Panel(h, {
    title: 'Apps',
    description:
      org.apps.length > 0
        ? `Every member of ${org.name} manages ${org.apps.length === 1 ? 'it' : 'them'}`
        : undefined,
    flush: true,
    children: [
      org.apps.length === 0
        ? EmptyState(h, {
            title: `No apps in ${org.name}`,
            children: [
              'Move an app here from its Settings, or create one with ',
              h.code.class('mono').children(`plat apps create <name> --repo <owner/name> --org ${org.name}`),
              '.',
            ],
          })
        : h.ul.class('org-apps').children(
            org.apps.map((app) => {
              const record = apps?.find((s) => s.app.name === app)?.app;
              const name = Option.getOrUndefined(Schema.decodeOption(AppName)(app));
              return h.li.key(app).children(
                h.a
                  .class('org-app')
                  .attr('href', name === undefined ? '#' : pageHref(name, 'Overview', { time: here.time }))
                  .children(
                    AppMark(h, app, 'm'),
                    h.span.class('grid min-w-0 flex-1').children(
                      h.span.class('truncate font-medium').children(app),
                      // Two lines from the start: the description fills the second once the list is read.
                      h.span
                        .class('t-small t-secondary flex h-4 items-center truncate')
                        .children(
                          record !== undefined
                            ? (record.description ?? record.repo)
                            : failed
                              ? ''
                              : Skeleton(h, 'h-2.5 w-48'),
                        ),
                    ),
                    Icon(h, 'angle-right', 's'),
                  ),
              );
            }),
          ),
    ],
  });

const membersPanel = (h: Html.H<Msg>, org: OrgRecord, me: MeResponse, manage: boolean, busy: boolean) => {
  const members = org.members.toSorted(byRole);
  return Panel(h, {
    title: 'Members',
    description: `${members.length} ${members.length === 1 ? 'member' : 'members'}`,
    flush: true,
    actions: manage
      ? [Button(h, { icon: 'user-profile' }).on('click', OrgMessage.ClickedAdd()).children('Add member')]
      : [],
    children: [
      h.table
        .class('tbl')
        .attr('aria-label', 'Members')
        .children(
          h.thead.children(
            h.tr.children(
              h.th.attr('scope', 'col').children('Member'),
              h.th.attr('scope', 'col').children('Role'),
              h.th.class('max-sm:hidden').attr('scope', 'col').children('Added'),
              manage ? h.th.attr('scope', 'col').children(h.span.class('sr-only').children('Actions')) : null,
            ),
          ),
          h.tbody.children(
            members.map((m) => {
              const self = sameLogin(m.github, me.github);
              const next: OrgRole = m.role === 'owner' ? 'member' : 'owner';
              return h.tr.key(m.github).children(
                h.td
                  .class('w-full')
                  .children(
                    h.span
                      .class('flex items-center gap-2')
                      .children(
                        h.span.class('font-medium').children(MemberName(h, m.github)),
                        m.github === me.github ? h.span.class('t-small t-secondary').children('you') : null,
                      ),
                  ),
                h.td.children(ROLE_LABEL[m.role]),
                h.td
                  .class('t-secondary whitespace-nowrap max-sm:hidden')
                  .attr(
                    'title',
                    `${fmtDateTime(m.addedAt)}${m.addedBy === 'platform' ? '' : `, by ${m.addedBy}`}`,
                  )
                  .children(relTime(m.addedAt)),
                manage
                  ? h.td.class('w-0 py-0 whitespace-nowrap text-right').children(
                      MenuButton(h, {
                        key: `menu:${m.github}`,
                        props: {
                          entries: [
                            {
                              value: 'role',
                              label: next === 'owner' ? 'Make owner' : 'Make member',
                              icon: 'user-profile',
                            },
                            // You leave with the page's Leave, which says what you lose.
                            ...(self
                              ? []
                              : [
                                  {
                                    value: 'remove',
                                    label: 'Remove from org',
                                    icon: 'remove',
                                    danger: true,
                                    separated: true,
                                  },
                                ]),
                          ],
                          look: 'icon',
                          icon: 'ellipsis',
                          label: `Actions for ${m.github}`,
                          align: 'end',
                          disabled: busy,
                        },
                        onEmit: {
                          Picked: ({ value }) => OrgMessage.PickedMemberAction({ github: m.github, value }),
                        },
                      }),
                    )
                  : null,
              );
            }),
          ),
        ),
      manage
        ? null
        : h.footer.class('panel-footer t-small t-secondary').children('Owners add and remove members.'),
    ],
  });
};

/** "Add member": a platform member who isn't in the org yet, as a member or an owner. */
const addDialog = (
  h: Html.H<Msg>,
  org: OrgRecord,
  me: MeResponse,
  model: {
    readonly adding: boolean;
    readonly candidate: string | null;
    readonly role: OrgRole;
    readonly addError: string | null;
  },
  platform: AsyncResult.AsyncResult<ReadonlyArray<PlatformMember>, ApiFailure>,
) => {
  const all = AsyncResult.isSuccess(platform) ? platform.value : undefined;
  const candidates = (all ?? [])
    .filter((m) => !isOrgMember(org, m.github))
    .toSorted((a, b) => a.github.localeCompare(b.github));
  // Only an admin puts an admin in an org: a member sees them, but can't pick them.
  const blocked = (m: PlatformMember) => m.role === 'admin' && me.role !== 'admin';
  const memberId = h.id('member');
  const failure = failureOf(platform);
  return FormDialog(h, {
    key: 'add-member',
    open: model.adding,
    title: `Add a member to ${org.name}`,
    description: 'Members manage all of its apps; owners also manage the org.',
    submitLabel: `Add to ${org.name}`,
    runningLabel: 'Adding…',
    running: h.isRunning(SetMember),
    ready: model.candidate !== null,
    error: model.addError,
    onSubmit: OrgMessage.SubmittedAdd(),
    onClose: OrgMessage.ClosedAdd(),
    body: [
      all === undefined && failure !== undefined
        ? h.p.class('t-secondary').attr('role', 'alert').children(failureMessage(failure))
        : all !== undefined && candidates.length === 0
          ? h.p
              .class('t-secondary')
              .children(
                `Every platform member is in ${org.name}. Others join the platform in `,
                h.code.class('mono').children('platform.config.ts'),
                ' first.',
              )
          : h.div.class('grid gap-4').children(
              h.div.class('field').children(
                h.label.class('field-label').attr('for', memberId).children('Member'),
                h.select
                  .id(memberId)
                  .class('ctl')
                  .attr('aria-disabled', all === undefined ? 'true' : undefined)
                  .value(model.candidate ?? '')
                  .on('change', ({ value }) => OrgMessage.PickedCandidate({ github: value }))
                  .children(
                    h.option
                      .attr('value', '')
                      .children(all === undefined ? 'Loading members…' : 'Choose a platform member'),
                    candidates.map((m) =>
                      h.option
                        .key(m.github)
                        .attrs({ value: m.github, disabled: blocked(m) ? '' : undefined })
                        .children(m.role === 'admin' ? `${m.github} (admin)` : m.github),
                    ),
                  ),
                h.p
                  .class('field-hint')
                  .children(
                    candidates.some(blocked)
                      ? 'Platform members not in the org yet. Only an admin can add an admin.'
                      : 'Platform members not in the org yet.',
                  ),
              ),
              h.fieldset
                .class('field')
                .attr('role', 'radiogroup')
                .attr('aria-label', 'Role')
                .children(
                  h.legend.class('field-label').children('Role'),
                  h.div.class('flex flex-wrap gap-x-6 gap-y-2 py-1').children(
                    OrgRole.literals.map((role) =>
                      h.label
                        .key(role)
                        .class('choice')
                        .children(
                          h.input
                            .class('check')
                            .attrs({ type: 'radio', name: h.id('role'), value: role })
                            .checked(model.role === role)
                            .on('change', OrgMessage.PickedRole({ role })),
                          ROLE_LABEL[role],
                        ),
                    ),
                  ),
                ),
            ),
    ],
  });
};

const deletePanel = (h: Html.H<Msg>, org: OrgRecord, here: Here) =>
  h.section
    .class('panel setting-card')
    .attrs({ 'aria-label': 'Delete org', 'data-danger': '' })
    .children(
      h.div.class('grid gap-1 px-5 pt-4 pb-4').children(
        h.h2.class('t-heading-s').children('Delete org'),
        org.apps.length > 0
          ? h.p.class('t-secondary text-pretty').children(
              'Move or delete its apps first: ',
              ...org.apps.flatMap((app, i) => {
                const name = Option.getOrUndefined(Schema.decodeOption(AppName)(app));
                return [
                  i > 0 ? ', ' : '',
                  name === undefined
                    ? app
                    : h.a
                        .key(app)
                        .class('link')
                        .attr('href', pageHref(name, 'Settings', { time: here.time }))
                        .children(app),
                ];
              }),
              '.',
            )
          : h.p.class('t-secondary text-pretty').children('Removes the org and its list of members.'),
      ),
      h.footer.class('panel-footer flex justify-end').children(
        Button(h, { variant: 'danger', size: 's', disabled: org.apps.length > 0 })
          .on('click', OrgMessage.ClickedDelete())
          .children('Delete org'),
      ),
    );

/** The org's settings, for members who don't own it: as they are. */
const detailsPanel = (h: Html.H<Msg>, org: OrgRecord) =>
  Panel(h, {
    title: 'Details',
    children: [
      KeyValues(h, [
        [
          'GitHub account',
          org.github === undefined
            ? h.span.class('t-secondary').children('None linked')
            : h.a
                .class('link')
                .attrs({ href: `https://github.com/${org.github}`, target: '_blank', rel: 'noreferrer' })
                .children(org.github),
        ],
        [
          'Created',
          h.span.children(
            fmtDateTime(org.createdAt),
            org.createdBy === 'platform'
              ? null
              : h.span.class('t-secondary').children(` by ${org.createdBy}`),
          ),
        ],
      ]),
      h.p
        .class('t-small t-secondary mt-4')
        .children(
          `CI deploys of the org's apps are accepted from platform members' repositories${org.github === undefined ? '' : ` and from ${org.github}'s`}.`,
        ),
      h.footer.class('panel-footer t-small t-secondary -mx-4 -mb-4 mt-4').children('Owners change these.'),
    ],
  });
