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
import { absurd, Effect, Option, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, Subscription, UiSchema, type View } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { type ApiFailure, failureMessage, failureOf } from '#domain/errors';
import { fmtDateTime, relTime } from '#domain/format';
import { isOrgMember, managesOrg, orgBlurb, roleLabel, sameLogin } from '#domain/orgs';
import { RemoveMember, RemoveOrg, SetMember, UpdateOrg } from '../features/orgs/commands.ts';
import { RememberShape, Shape, shapeMemory } from '../features/orgs/shape.ts';
import { hereOf, type Here, orgsHref, pageHref } from '../links.ts';
import { ListApps } from '../queries/apps.ts';
import { GetOrg, ListMembers } from '../queries/orgs.ts';
import { GetMe } from '../queries/session.ts';
import { AppRoute } from '../routes.ts';
import { AppMark } from '../ui/AppMark.ts';
import { ConfirmDialog } from '../ui/Confirm.ts';
import { ErrorState, UnreadCell } from '../ui/ErrorState.ts';
import { FormDialog, FormDialogClose } from '../ui/FormDialog.ts';
import { Icon } from '../ui/Icon.ts';
import { MemberName } from '../ui/members.ts';
import { MenuButton } from '../ui/MenuButton.ts';
import { Page } from '../ui/Page.ts';
import {
  Badge,
  Button,
  CliCommand,
  EmptyLoading,
  EmptyState,
  Ghost,
  KeyValues,
  Panel,
  Skeleton,
  SkeletonText,
} from '../ui/parts.ts';
import { SearchSelect } from '../ui/SearchSelect.ts';
import { SettingCard } from '../ui/SettingCard.ts';
import { DESCRIPTION_MAX } from './OrgsPage.ts';

const OrgRoute = AppRoute.subset(['Org']);

const DESCRIPTION_ABOUT = 'What the org is for, in a line. It shows under its name in the list of orgs.';
const GITHUB_ABOUT =
  "CI deploys of the org's apps are also accepted from this account's repositories, beside platform members' own.";

/** The most rows a card holds while the org is read: past them, they're under the fold. */
const MAX_ROWS = 12;
/** The `i`th name's width while it's read, varied as names are. */
const nameWidth = (i: number) => ['w-24', 'w-20', 'w-28', 'w-16'][i % 4] ?? 'w-20';
/** The command the Apps card gives when it has none. */
const createCommand = (org: string) => `plat apps create <name> --repo <owner/name> --org ${org}`;

/** A list of names in words: "a", "a and b", "a, b and c". */
const listed = (names: ReadonlyArray<string>) =>
  names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

const ROLE_LABEL: Record<OrgRole, string> = { owner: 'Owner', member: 'Member' };

/** The Add member dialog's popup id: the member it adds takes focus as it closes. */
const ADD_MEMBER_DIALOG = 'add-member-dialog';

/** Owners first, then by login. */
const byRole = (a: OrgMember, b: OrgMember) =>
  Number(b.role === 'owner') - Number(a.role === 'owner') || a.github.localeCompare(b.github);

/**
 * A question about a member: removing them, or giving up your own ownership. `beside` is the member
 * whose menu takes focus once a removed one's row goes (`null`: none is left, so Add member does).
 * It's kept after it closes (`open` false), so the dialog fades out as it came in.
 */
const Asking = Schema.Struct({
  github: Schema.String,
  kind: Schema.Literals(['remove', 'demote']),
  beside: Schema.NullOr(Schema.String),
  open: Schema.Boolean,
});

const closedAsking = (asking: typeof Asking.Type | null) =>
  asking === null ? null : { ...asking, open: false };

/** The member listed after `github` (else before it), whose menu takes focus once `github`'s row goes. */
const besideMember = (members: ReadonlyArray<OrgMember>, github: string): string | null => {
  const sorted = members.toSorted(byRole);
  const at = sorted.findIndex((m) => m.github === github);
  return at === -1 ? null : (sorted[at + 1]?.github ?? sorted[at - 1]?.github ?? null);
};

const rememberedOf = (org: string) => {
  const shape = shapeMemory.read(org);
  return shape === null ? null : { org, shape };
};

const OrgMessage = UiSchema.TaggedEnum({
  /** What the org listed last time, read when the page opens on it. */
  ReadRemembered: { org: Schema.String, shape: Schema.NullOr(Shape) },
  /** The org (or who's reading it) answered: what its cards list is remembered. */
  ChangedOrg: {},
  PickedMemberAction: { github: Schema.String, value: Schema.String },
  ClickedConfirmMember: {},
  ClosedMemberDialog: {},
  ClickedAdd: {},
  ClosedAdd: {},
  /** The platform's members answered, for the Add member dialog. */
  ReadPlatform: {},
  PickedCandidate: { github: Schema.String },
  PickedRole: { role: OrgRole },
  SubmittedAdd: {},
  /** Enter before a member is chosen: focus goes to the picker. */
  SubmittedIncompleteAdd: {},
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
    /** The open confirmation was agreed to and its write is in flight. */
    confirmed: Schema.Boolean,
    adding: Schema.Boolean,
    candidate: Schema.NullOr(Schema.String),
    role: OrgRole,
    addError: Schema.NullOr(Schema.String),
    /** Bumped to move focus to the member picker (`SearchSelect.focus`); null asks nothing. */
    focusPicker: Schema.NullOr(Schema.Finite),
    leaving: Schema.Boolean,
    leaveError: Schema.NullOr(Schema.String),
    /** Drafts of the settings; null is the org's own value. */
    description: Schema.NullOr(Schema.String),
    github: Schema.NullOr(Schema.String),
    deleting: Schema.Boolean,
    typed: Schema.String,
    deleteError: Schema.NullOr(Schema.String),
    /** How many apps and members the org listed last time, by its name. */
    remembered: Schema.NullOr(Schema.Struct({ org: Schema.String, shape: Shape })),
  }),
  message: OrgMessage,
  queries: {
    org: {
      query: GetOrg,
      args: ({ props }) => ({ org: props.route.params.org }),
      onChange: () => OrgMessage.ChangedOrg(),
    },
    me: { query: GetMe, args: () => ({}), onChange: () => OrgMessage.ChangedOrg() },
    apps: { query: ListApps, args: () => ({}) },
    // Who can be added: read once someone means to add.
    platform: {
      query: ListMembers,
      args: ({ model }) => (model.adding ? {} : undefined),
      onChange: () => OrgMessage.ReadPlatform(),
    },
  },
  restore: (model) => ({
    ...model,
    asking: null,
    memberError: null,
    confirmed: false,
    adding: false,
    addError: null,
    focusPicker: null,
    leaving: false,
    leaveError: null,
    deleting: false,
    typed: '',
    deleteError: null,
  }),
}).make({
  init: ({ props }) => ({
    asking: null,
    memberError: null,
    confirmed: false,
    adding: false,
    candidate: null,
    role: 'member' as const,
    addError: null,
    focusPicker: null,
    leaving: false,
    leaveError: null,
    description: null,
    github: null,
    deleting: false,
    typed: '',
    deleteError: null,
    remembered: rememberedOf(props.route.params.org),
  }),
  subscriptions: ({ props }) => [
    Subscription.make('remembered', props.route.params.org, (org) =>
      Stream.fromEffect(Effect.sync(() => OrgMessage.ReadRemembered({ org, shape: shapeMemory.read(org) }))),
    ),
  ],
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
      case 'ReadRemembered':
        return message.shape === null || $.model.remembered?.org === message.org
          ? $.model
          : $.evolve({ remembered: { org: message.org, shape: message.shape } });
      case 'ChangedOrg': {
        if (org === undefined || me === undefined) return $.model;
        const lines = endLines(org, me, managesOrg(org, me));
        const shape: Shape = {
          apps: org.apps.length,
          members: org.members.length,
          end: {
            leave: lines.leave,
            remove: lines.remove === null ? null : lines.remove.map((part) => part.text).join(''),
          },
        };
        const was = $.model.remembered;
        return was !== null && was.org === org.name && JSON.stringify(was.shape) === JSON.stringify(shape)
          ? $.model
          : $.evolve({ remembered: { org: org.name, shape } }).run(
              RememberShape.make({ org: org.name, shape }).pipe(Command.asNoop),
            );
      }
      case 'PickedMemberAction': {
        const member = org?.members.find((m) => m.github === message.github);
        if (org === undefined || member === undefined || me === undefined) return $.model;
        if (message.value === 'remove')
          return $.evolve({
            asking: {
              github: member.github,
              kind: 'remove',
              beside: besideMember(org.members, member.github),
              open: true,
            },
            memberError: null,
            confirmed: false,
          });
        const next: OrgRole = member.role === 'owner' ? 'member' : 'owner';
        // Giving up your own ownership ends managing the org (unless you're an admin): asked first.
        if (sameLogin(member.github, me.github) && next === 'member' && me.role !== 'admin') {
          return $.evolve({
            asking: { github: member.github, kind: 'demote', beside: null, open: true },
            memberError: null,
            confirmed: false,
          });
        }
        return $.run(setRole(member.github, next, 'toast'));
      }
      case 'ClickedConfirmMember': {
        const asking = $.model.asking;
        if (asking === null || !asking.open) return $.model;
        return $.evolve({ memberError: null, confirmed: true }).run(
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
        return $.evolve({ asking: closedAsking($.model.asking), memberError: null, confirmed: false });
      case 'ClickedAdd':
        // Each opening starts a blank form.
        return $.evolve({ adding: true, candidate: null, role: 'member', addError: null, focusPicker: null });
      case 'ClosedAdd':
        return $.evolve({ adding: false, addError: null });
      case 'SubmittedIncompleteAdd':
        return $.evolve({ focusPicker: (n) => (n ?? 0) + 1 });
      // Everyone's in already: the picker that had focus goes, and the dialog's one button takes it.
      case 'ReadPlatform': {
        const platform = $.queries.platform;
        return $.model.adding &&
          org !== undefined &&
          AsyncResult.isSuccess(platform) &&
          candidatesOf(org, platform.value).length === 0
          ? $.run(HtmlCommand.Focus.make({ ref: FormDialogClose }).pipe(Command.asNoop))
          : $.model;
      }
      case 'PickedCandidate':
        return $.evolve({ candidate: message.github === '' ? null : message.github });
      case 'PickedRole':
        return $.evolve({ role: message.role });
      case 'SubmittedAdd': {
        const github = $.model.candidate;
        if (github === null) return $.model;
        // Done waits for the org to be read anew, so the new member's row is there to take focus.
        return $.evolve({ addError: null }).run(
          SetMember.make({ org: name, github, role: $.model.role }).pipe(
            Command.match({
              onSuccess: () => OrgMessage.Done({ toast: `Added ${github} to ${name}`, next: 'stay' }),
              onFailure: (failure) => OrgMessage.Failed({ reason: failureMessage(failure), where: 'add' }),
            }),
            Command.afterRefetch('5 seconds'),
          ),
        );
      }
      case 'ClickedLeave':
        return $.evolve({ leaving: true, leaveError: null, confirmed: false });
      case 'ClosedLeave':
        return $.evolve({ leaving: false, leaveError: null, confirmed: false });
      case 'ClickedConfirmLeave':
        if (me === undefined) return $.model;
        return $.evolve({ leaveError: null, confirmed: true }).run(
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
                OrgMessage.Done({ toast: 'Description saved', next: 'stay', saved: 'description' }),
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
                  toast: value === '' ? 'GitHub account unlinked' : 'GitHub account saved',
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
      // A refusal was for the name as it was: editing it clears the refusal.
      case 'EditedTyped':
        return $.evolve({ typed: message.value, deleteError: null });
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
        // What was agreed to stays `confirmed` while its dialog closes: where focus goes depends on it.
        const closed = $.evolve({
          asking: closedAsking($.model.asking),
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
            return $.evolve({ memberError: message.reason, confirmed: false });
          case 'add':
            return $.evolve({ addError: message.reason });
          case 'leave':
            return $.evolve({ leaveError: message.reason, confirmed: false });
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
      // In the page's column under its name, as it was drawn while read: a missing org is named as
      // typed, as a missing flag or trace is, with the way back.
      return Page(h, {
        children: [
          h.div.class('reading grid gap-5').children(
            h.header.class('grid min-w-0 gap-0.5').children(
              h.h1.class('t-heading-xl truncate').children(name),
              // The room of the line an org has under its name, which the page held while it read
              // it: the card under it stays where it was drawn.
              h.p.class('t-secondary invisible').attr('aria-hidden', 'true').children(' '),
            ),
            Panel(h, {
              label: name,
              children: [
                failure?.kind === 'not_found'
                  ? EmptyState(h, {
                      icon: 'group',
                      title: `No org ${name}`,
                      children: [
                        "It doesn't exist, or you're not one of its members. ",
                        h.a.class('link').attr('href', orgsHref(here)).children('All orgs'),
                      ],
                    }).class('wrap-anywhere')
                  : ErrorState(h, {
                      key: 'error',
                      props: {
                        title: `Couldn't load ${name}`,
                        ...(failure === undefined ? {} : { failure: failure }),
                      },
                    }),
              ],
            }),
          ),
        ],
      });
    }
    const role = org !== undefined && me !== undefined ? roleLabel(org, me) : undefined;
    const manage = org !== undefined && me !== undefined && managesOrg(org, me);
    // The page is one 720px column, its header included: nothing sits out at the panel's edge.
    const header = h.header.class('grid min-w-0 gap-0.5').children(
      h.h1
        .class('t-heading-xl flex items-center gap-2')
        .children(h.span.class('truncate').children(name), role === undefined ? null : Badge(h, role)),
      // One line either way, so the page doesn't move when the org arrives.
      org === undefined
        ? Skeleton(h, 'my-0.5 h-4 w-64')
        : h.p.class('t-secondary max-w-[80ch] text-pretty').children(orgBlurb(org)),
    );
    // Every card's frame, rows as many as the org listed last time and shaped as they'll be: an
    // owner's page, the likeliest (a member's has one card of details in place of the two settings).
    if (org === undefined || me === undefined) {
      const remembered = model.remembered?.org === name ? model.remembered.shape : null;
      // The apps list (the navigation's read, usually in already) says how many are the org's; else
      // as many as last time, or one.
      const inList = AsyncResult.isSuccess(h.queries.apps)
        ? h.queries.apps.value.filter((a) => a.app.org === name).length
        : undefined;
      // The org itself, read before the person, says it outright.
      const appCount = org?.apps.length ?? inList ?? remembered?.apps ?? 1;
      return Page(h, {
        children: [
          h.div
            .class('reading grid gap-5')
            .attr('aria-busy', 'true')
            .children(
              header,
              Panel(h, {
                title: 'Apps',
                description: appCount === 0 ? undefined : null,
                flush: true,
                children: [
                  appCount === 0
                    ? // Its line in shimmers, the command's words wrapping as they will.
                      EmptyLoading(h, {
                        lines: [
                          SkeletonText(h, 'Move an app here from its Settings, or create one with '),
                          CliCommand(h, createCommand(name), true),
                          SkeletonText(h, '.'),
                        ],
                      })
                    : h.ul.class('org-apps').children(
                        Array.from({ length: Math.min(appCount, MAX_ROWS) }, (_, i) =>
                          h.li.key(`app:${i}`).children(
                            h.div.class('org-app').children(
                              Skeleton(h, 'h-7 w-7 rounded-lg'),
                              // The name's line and the description's, at their heights.
                              h.span
                                .class('grid min-w-0 flex-1')
                                .children(
                                  h.span
                                    .class('flex h-5 items-center')
                                    .children(Skeleton(h, `h-3.5 ${nameWidth(i)}`)),
                                  h.span
                                    .class('flex h-4 items-center')
                                    .children(Skeleton(h, 'h-2.5 w-48 max-w-full')),
                                ),
                            ),
                          ),
                        ),
                      ),
                ],
              }),
              // An org never read here: the cards under Apps come with it, once Apps is as tall as
              // the org makes it, so none of them moves.
              remembered === null
                ? null
                : [
                    Panel(h, {
                      title: 'Members',
                      description: null,
                      flush: true,
                      // An owner's Add member, whose room on a phone is a line under the title.
                      actions: [
                        Ghost(h, 'rounded-(--radius-control)', [
                          h.span.class('btn').children(Icon(h, 'user-profile'), 'Add member'),
                        ]),
                      ],
                      // Framed as an owner sees it, with the actions column, as the settings below are.
                      children: [
                        membersTable(
                          h,
                          true,
                          Array.from({ length: Math.min(remembered.members, MAX_ROWS) }, (_, i) =>
                            memberSkeleton(h, i),
                          ),
                        ),
                      ],
                    }),
                    settingSkeleton(h, 'Description', DESCRIPTION_ABOUT, 'max-w-xl'),
                    settingSkeleton(h, 'GitHub account', GITHUB_ABOUT, 'max-w-sm'),
                    endLoading(h, remembered.end),
                  ],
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
        h.div.class('reading grid gap-5').children(
          header,
          appsPanel(h, org, apps, AsyncResult.isFailure(h.queries.apps), here),
          membersPanel(
            h,
            org,
            me,
            manage,
            h.isRunning(SetMember) || h.isRunning(RemoveMember),
            model.candidate,
          ),
          manage
            ? [
                SettingCard(h, {
                  title: 'Description',
                  description: DESCRIPTION_ABOUT,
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
                  description: GITHUB_ABOUT,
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
              ]
            : detailsPanel(h, org),
          endCard(h, org, me, manage, here),
        ),
        asking === null
          ? null
          : ConfirmDialog(h, {
              key: `member:${asking.kind}:${asking.github}`,
              open: asking.open,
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
              // Its member's menu opened it, and the entry picked went with the menu. A removal agreed
              // to takes that member's row too: focus goes on to the member beside them, or Add member.
              returnTo:
                model.confirmed && asking.kind === 'remove'
                  ? asking.beside === null
                    ? h.id('add-member')
                    : h.id('member-menu', asking.beside)
                  : h.id('member-menu', asking.github),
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
          // An admin stays on the page, but their Leave goes with their membership.
          ...(model.confirmed && admin && manage ? { returnTo: h.id('add-member') } : {}),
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
          typed: { name, value: model.typed, onInput: (value) => OrgMessage.EditedTyped({ value }) },
          running: h.isRunning(RemoveOrg),
          error: model.deleteError,
          onConfirm: OrgMessage.ClickedConfirmDelete(),
          onClose: OrgMessage.ClosedDelete(),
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
            icon: 'grid-view',
            title: `No apps in ${org.name}`,
            children: [
              'Move an app here from its Settings, or create one with ',
              CliCommand(h, createCommand(org.name)),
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
                              ? UnreadCell(h, "Couldn't load the app's description")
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

const membersPanel = (
  h: Html.H<Msg>,
  org: OrgRecord,
  me: MeResponse,
  manage: boolean,
  busy: boolean,
  /** Who Add member has picked: once they're in, their menu is where its dialog leaves focus. */
  candidate: string | null,
) => {
  const members = org.members.toSorted(byRole);
  return Panel(h, {
    title: 'Members',
    description: `${members.length} ${members.length === 1 ? 'member' : 'members'}`,
    flush: true,
    actions: manage
      ? [
          Button(h, { icon: 'user-profile' })
            .id(h.id('add-member'))
            .on('click', OrgMessage.ClickedAdd())
            .children('Add member'),
        ]
      : [],
    children: [
      membersTable(
        h,
        manage,
        members.map((m) => {
          const self = sameLogin(m.github, me.github);
          const next: OrgRole = m.role === 'owner' ? 'member' : 'owner';
          return h.tr.key(m.github).children(
            h.td
              .class('w-full font-medium')
              .children(MemberName(h, m.github, { note: self ? 'you' : undefined })),
            h.td.class('whitespace-nowrap').children(ROLE_LABEL[m.role]),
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
                      id: h.id('member-menu', m.github),
                      // The dialog closes as the org is read anew with them in: its trigger can't be
                      // pointed here while it's open, so the row says it's where focus goes.
                      ...(candidate !== null && sameLogin(m.github, candidate)
                        ? { finalFocusOf: h.id(ADD_MEMBER_DIALOG) }
                        : {}),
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
      manage
        ? null
        : h.footer.class('panel-footer t-small t-secondary').children('Owners add and remove members.'),
    ],
  });
};

/** The members' table: every row one height, whether a photo has loaded or not. */
const membersTable = <C extends View.Children<Msg>>(h: Html.H<Msg>, manage: boolean, rows: C) =>
  h.table
    .class('tbl org-members')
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
      h.tbody.children(rows),
    );

/** A member's row while the org is read: a photo, a login, a role, when they were added. */
const memberSkeleton = (h: Html.H<Msg>, i: number) =>
  h.tr.key(`member:${i}`).children(
    h.td
      .class('w-full')
      .children(
        h.span
          .class('member-name')
          .children(Skeleton(h, 'h-6 w-6 rounded-full'), Skeleton(h, `h-3.5 ${nameWidth(i)}`)),
      ),
    // The longer role's word, which the column is as wide as.
    h.td.class('whitespace-nowrap').children(SkeletonText(h, 'Member')),
    h.td.class('max-sm:hidden').children(Skeleton(h, 'h-3.5 w-12')),
    // Holds the room of the actions button, so the columns don't move when it arrives.
    h.td.class('w-0 py-0').children(h.span.class('block w-(--control-height)')),
  );

/** A setting's card while the org is read: its title and what it means, a shimmer for its field. */
const settingSkeleton = (h: Html.H<Msg>, title: string, about: string, width: string) =>
  h.section
    .key(title)
    .class('panel setting-card')
    .attr('aria-label', title)
    .children(
      h.div
        .class('setting-card-body')
        .children(
          h.h2.class('t-heading-s').children(title),
          h.p.class('t-secondary text-pretty').children(about),
          h.div.class('mt-3').children(Skeleton(h, `h-8 w-full ${width}`)),
        ),
      h.footer
        .class('panel-footer flex justify-end')
        .children(Button(h, { variant: 'primary', size: 's', disabled: true }).children('Save')),
    );

/** Platform members not in the org yet, by login. */
const candidatesOf = (org: OrgRecord, all: ReadonlyArray<PlatformMember>) =>
  all.filter((m) => !isOrgMember(org, m.github)).toSorted((a, b) => a.github.localeCompare(b.github));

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
    readonly focusPicker: number | null;
  },
  platform: AsyncResult.AsyncResult<ReadonlyArray<PlatformMember>, ApiFailure>,
) => {
  const all = AsyncResult.isSuccess(platform) ? platform.value : undefined;
  const candidates = candidatesOf(org, all ?? []);
  // Only an admin puts an admin in an org: a member sees them, but can't pick them.
  const blocked = (m: PlatformMember) => m.role === 'admin' && me.role !== 'admin';
  const hintId = h.id('member-hint');
  const failure = failureOf(platform);
  return FormDialog(h, {
    key: 'add-member',
    id: h.id(ADD_MEMBER_DIALOG),
    open: model.adding,
    title: `Add a member to ${org.name}`,
    description: 'Members manage all of its apps; owners also manage the org.',
    submitLabel: `Add to ${org.name}`,
    runningLabel: 'Adding…',
    running: h.isRunning(SetMember),
    ready: model.candidate !== null,
    nothing: all !== undefined && candidates.length === 0,
    error: model.addError,
    onSubmit: OrgMessage.SubmittedAdd(),
    onIncomplete: OrgMessage.SubmittedIncompleteAdd(),
    onClose: OrgMessage.ClosedAdd(),
    body: [
      all === undefined && failure !== undefined
        ? ErrorState(h, {
            key: 'members-error',
            props: { title: "Couldn't load the platform's members", inline: true, failure: failure },
          })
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
                SearchSelect(h, {
                  key: 'member',
                  props: {
                    label: 'Member',
                    name: 'Platform members',
                    options: candidates.map((m) => ({
                      value: m.github,
                      label: m.github,
                      avatar: m.github,
                      ...(m.role === 'admin' ? { detail: 'Admin' } : {}),
                      ...(blocked(m) ? { disabled: true } : {}),
                    })),
                    value: model.candidate,
                    placeholder: all === undefined ? 'Loading members…' : 'Choose a platform member',
                    loading: all === undefined,
                    describedBy: hintId,
                    focus: model.focusPicker,
                  },
                  onEmit: { Picked: ({ value }) => OrgMessage.PickedCandidate({ github: value }) },
                }),
                h.p
                  .id(hintId)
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

/**
 * The page's last card: leaving and deleting, each a line of what it costs beside its button.
 * Its members leave; whoever manages it (its owners, an admin) deletes it.
 */
const endCard = (h: Html.H<Msg>, org: OrgRecord, me: MeResponse, manage: boolean, here: Here) => {
  const lines = endLines(org, me, manage);
  const member = lines.leave !== null;
  if (!member && !manage) return null;
  const row = <T extends View.Children<Msg>, B extends View.Children<Msg>>(
    key: string,
    title: string,
    text: T,
    button: B,
  ) =>
    h.div
      .key(key)
      .class('end-row')
      .children(
        h.div
          .class('grid min-w-0 gap-1')
          .children(
            h.h2.class('t-heading-s').children(title),
            h.p.class('t-secondary text-pretty').children(text),
          ),
        button,
      );
  return h.section
    .class('panel setting-card')
    .attrs({
      'aria-label': member && manage ? 'Leave or delete' : member ? 'Leave org' : 'Delete org',
      'data-danger': '',
    })
    .children(
      member
        ? row(
            'leave',
            'Leave org',
            [lines.leave],
            [Button(h, { size: 's' }).on('click', OrgMessage.ClickedLeave()).children('Leave org')],
          )
        : null,
      lines.remove !== null
        ? row(
            'delete',
            'Delete org',
            lines.remove.map(({ text, app }) =>
              app === undefined
                ? text
                : h.a
                    .key(app)
                    .class('link')
                    .attr('href', pageHref(app, 'Settings', { time: here.time }))
                    .children(text),
            ),
            [
              Button(h, { variant: 'danger', size: 's', disabled: org.apps.length > 0 })
                .on('click', OrgMessage.ClickedDelete())
                .children('Delete org'),
            ],
          )
        : null,
    );
};

/**
 * The last card's lines, null where its row isn't drawn: leaving, for its members; deleting, for
 * whoever manages it, in parts whose `app` links to that app's settings.
 */
const endLines = (org: OrgRecord, me: MeResponse, manage: boolean) => ({
  leave: !isOrgMember(org, me.github)
    ? null
    : me.role === 'admin'
      ? 'As a platform admin, you keep managing it and its apps.'
      : org.apps.length > 0
        ? `You'll no longer manage ${listed(org.apps)}.`
        : `You'll no longer see ${org.name}.`,
  remove: !manage
    ? null
    : org.apps.length === 0
      ? [{ text: 'Removes the org and its list of members.' }]
      : [
          { text: 'Move or delete its apps first: ' },
          ...org.apps.flatMap((text, i) => {
            const app = Option.getOrUndefined(Schema.decodeOption(AppName)(text));
            return [...(i > 0 ? [{ text: ', ' }] : []), app === undefined ? { text } : { text, app }];
          }),
          { text: '.' },
        ],
});

/**
 * The last card while the org is read: its rows in the words they had last time, else both an
 * owner's rows in words like theirs, each beside its button (unseen) so the words wrap as they will.
 */
const endLoading = <M>(h: Html.H<M>, end: Shape['end']) => {
  const leave = end === undefined ? "You'll no longer manage its apps." : end.leave;
  const remove = end === undefined ? 'Move or delete its apps first: xxxxx.' : end.remove;
  const rows = [
    ...(leave === null ? [] : [{ title: 'Leave org', words: leave, variant: 'normal' as const }]),
    ...(remove === null ? [] : [{ title: 'Delete org', words: remove, variant: 'danger' as const }]),
  ];
  return rows.length === 0
    ? null
    : h.section
        .class('panel setting-card')
        .attrs({ 'aria-hidden': 'true', 'data-danger': '' })
        .children(
          rows.map(({ title, words, variant }) =>
            h.div
              .key(title)
              .class('end-row')
              .children(
                h.div
                  .class('grid min-w-0 gap-1')
                  .children(
                    h.h2.class('t-heading-s').children(title),
                    h.p.class('t-secondary text-pretty').children(SkeletonText(h, words)),
                  ),
                Ghost(h, 'rounded-(--radius-control)', [
                  Button(h, { variant, size: 's' }).attr('tabindex', '-1').children(title),
                ]),
              ),
          ),
        );
};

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
          `CI deploys of the org's apps are accepted from the repositories of platform members${org.github === undefined ? '' : ` and of ${org.github}`}.`,
        ),
      h.footer.class('panel-footer t-small t-secondary -mx-4 -mb-4 mt-4').children('Owners change these.'),
    ],
  });
