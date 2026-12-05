/**
 * The org whose members manage the app, and moving it to another org you're
 * in. Only owners of its org (and admins) can move it: a move takes it away
 * from the org's members, so the confirmation names who loses access and who
 * gains it, and whether CI's deploys stop being accepted. While the app's
 * record is read, the card is drawn as it will be, its org held by a shimmer.
 */
import type { OrgRecord, PlatformMember } from '@ericminassian/platform-core';
import { AppName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { failureMessage, failureOf } from '#domain/errors';
import { moveSummary } from '#domain/moves';
import { sameLogin } from '#domain/orgs';
import { orgHref, orgsHref } from '../../links.ts';
import { ListMembers, ListOrgs } from '../../queries/orgs.ts';
import { GetMe } from '../../queries/session.ts';
import { UpdateApp } from '../../queries/settings.ts';
import { ConfirmDialog } from '../../ui/Confirm.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { MemberStack } from '../../ui/members.ts';
import { Button, KeyValues, Link, Skeleton, SkeletonText } from '../../ui/parts.ts';
import { SelectField } from '../../ui/SelectField.ts';

const TimeSearchSchema = Schema.Struct({
  range: Schema.optional(Schema.String),
  from: Schema.optional(Schema.Finite),
  to: Schema.optional(Schema.Finite),
});

const OrgCardMessage = UiSchema.TaggedEnum({
  PickedTarget: { org: Schema.String },
  ClickedMove: {},
  ClickedConfirmMove: {},
  ClosedMove: {},
  Moved: { org: Schema.String },
  FailedMove: { reason: Schema.String },
});
type Msg = typeof OrgCardMessage.Type;

export const OrgCard = Html.component({
  name: 'OrgCard',
  props: Schema.Struct({
    app: AppName,
    /** The app's org, its owners and repository; `null` while the record is read. */
    record: Schema.NullOr(
      Schema.Struct({ org: Schema.String, owners: Schema.Array(Schema.String), repo: Schema.String }),
    ),
    time: TimeSearchSchema,
  }),
  model: Schema.Struct({
    target: Schema.NullOr(Schema.String),
    confirming: Schema.Boolean,
    /** The move the confirmation asks about; kept as it closes, so it fades out with its words. */
    asked: Schema.NullOr(Schema.Struct({ from: Schema.String, to: Schema.String })),
    error: Schema.NullOr(Schema.String),
  }),
  message: OrgCardMessage,
  queries: {
    me: { query: GetMe, args: () => ({}) },
    orgs: { query: ListOrgs, args: () => ({}) },
    // Who's an admin (they keep the app) and whether the repository's owner is a member: read once a move is being asked about.
    platform: { query: ListMembers, args: ({ model }) => (model.confirming ? {} : undefined) },
  },
  restore: (model) => ({ ...model, confirming: false, error: null }),
}).make({
  init: () => ({ target: null, confirming: false, asked: null, error: null }),
  update: {
    PickedTarget: ($, { org }) => $.evolve({ target: org }),
    ClickedMove: ($) => {
      const { target } = $.model;
      const from = $.props.record?.org;
      return target === null || from === undefined
        ? $.model
        : $.evolve({ confirming: true, asked: { from, to: target }, error: null });
    },
    ClosedMove: ($) => $.evolve({ confirming: false, error: null }),
    ClickedConfirmMove: ($) => {
      const target = $.model.asked?.to;
      if (target === undefined) return $.model;
      return $.evolve({ error: null }).run(
        UpdateApp.make({ app: $.props.app, payload: { org: target } }).pipe(
          Command.match({
            onSuccess: () => OrgCardMessage.Moved({ org: target }),
            onFailure: (failure) => OrgCardMessage.FailedMove({ reason: failureMessage(failure) }),
          }),
          // The card names its new org as the toast says it moved.
          Command.afterRefetch('5 seconds'),
        ),
      );
    },
    Moved: ($, { org }) =>
      $.evolve({ target: null, confirming: false }).send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: {
          id: `moved:${$.props.app}:${org}`,
          title: `Moved ${$.props.app} to ${org}`,
          type: 'success',
        },
      }),
    FailedMove: ($, { reason }) => $.evolve({ error: reason }),
  },
  view: (h, model) => {
    const { app, record, time } = h.props;
    const org = record?.org;
    const me = AsyncResult.isSuccess(h.queries.me) ? h.queries.me.value : undefined;
    const orgs = AsyncResult.isSuccess(h.queries.orgs) ? h.queries.orgs.value : undefined;
    const platform = AsyncResult.isSuccess(h.queries.platform) ? h.queries.platform.value : undefined;
    const current = orgs?.find((o) => o.name === org);
    const choices = org === undefined ? [] : (orgs?.filter((o) => o.name !== org) ?? []);
    const to = choices.find((o) => o.name === model.target);
    const known = me !== undefined && orgs !== undefined && org !== undefined;
    const askedFrom = orgs?.find((o) => o.name === model.asked?.from);
    const askedTo = orgs?.find((o) => o.name === model.asked?.to);
    const canMove =
      me?.role === 'admin' ||
      (current?.members.some((m) => sameLogin(m.github, me?.github) && m.role === 'owner') ?? false);
    const moving = h.isRunning(UpdateApp);
    // Who may move it, and where to, come from your orgs and your account: without them, the line
    // says which couldn't be read, with Retry, rather than holding its shimmer.
    const unread =
      orgs === undefined && AsyncResult.isFailure(h.queries.orgs)
        ? { title: "Couldn't load your orgs", failure: failureOf(h.queries.orgs) }
        : me === undefined && AsyncResult.isFailure(h.queries.me)
          ? { title: "Couldn't load your account", failure: failureOf(h.queries.me) }
          : undefined;
    const note =
      unread !== undefined
        ? ErrorState(h, {
            key: 'unread',
            props: {
              title: unread.title,
              inline: true,
              flush: true,
              ...(unread.failure === undefined ? {} : { failure: unread.failure }),
            },
          })
        : !known
          ? // The words it most often says: each of its notes is about as long, so it wraps as they will
            // (to two lines on a phone, beside the button).
            SkeletonText(h, 'Its stages, data and deployments stay as they are.')
          : !canMove
            ? h.span.children(`Only owners of ${org} can move it to another org.`)
            : choices.length === 0
              ? h.span.children(
                  "You're in no other org. ",
                  Link(h, orgsHref({ time })).children('Create one'),
                  ' to move it there.',
                )
              : h.span.children('Its stages, data and deployments stay as they are.');
    return h.section
      .class('panel setting-card')
      .attr('aria-label', 'Org')
      .children(
        h.div.class('setting-card-body').children(
          h.h2.class('t-heading-s').children('Org'),
          h.p
            .class('t-secondary text-pretty')
            .children(
              "Every member of the app's org manages it: deploys, secrets, data and settings. Admins manage every app.",
            ),
          h.div.class('mt-3 flex flex-wrap items-end gap-x-8 gap-y-4').children(
            // As wide as the picker, whatever the org's name and owners: the picker beside it is where
            // it will be before they're read, and stays there once they are.
            h.div
              .class('field w-56 max-w-full min-w-0')
              .children(
                h.span.class('field-label').children('Belongs to'),
                h.div
                  .class('flex h-8 min-w-0 items-center gap-3')
                  .children(
                    record === null
                      ? Skeleton(h, 'h-3.5 w-28')
                      : [
                          Link(h, orgHref({ time }, record.org), { plain: true })
                            .class('min-w-0 truncate font-semibold')
                            .attr('title', record.org)
                            .children(record.org),
                          MemberStack(h, record.owners, 'owners').class('flex-none'),
                        ],
                  ),
              ),
            h.div.class('field w-56 max-w-full').children(
              // The picker is named by its own label; this is the same words, for the eye.
              h.span.class('field-label').attr('aria-hidden', 'true').children('Move to'),
              SelectField(h, {
                key: 'move-to',
                props: {
                  label: 'Move to',
                  options: choices.map((o) => ({
                    value: o.name,
                    label: o.name,
                    detail: `${o.members.length} ${o.members.length === 1 ? 'member' : 'members'}`,
                  })),
                  value: to === undefined ? null : to.name,
                  placeholder: 'Choose an org',
                  disabled: !known || !canMove || choices.length === 0,
                },
                onEmit: { Picked: ({ value }) => OrgCardMessage.PickedTarget({ org: value }) },
              }),
            ),
          ),
        ),
        h.footer.class('panel-footer flex flex-wrap items-center gap-2').children(
          h.div.class('t-small t-secondary flex min-w-0 flex-1 items-center').children(note),
          Button(h, { size: 's', disabled: !known || !canMove || to === undefined || moving })
            .on('click', OrgCardMessage.ClickedMove())
            .children(moving ? 'Moving…' : 'Move app'),
        ),
        askedFrom === undefined || askedTo === undefined || record === null
          ? null
          : ConfirmDialog(h, {
              key: 'move',
              open: model.confirming,
              title: `Move ${app} to ${askedTo.name}?`,
              description: `Members of ${askedTo.name} will manage it instead of members of ${askedFrom.name}.`,
              confirmLabel: `Move to ${askedTo.name}`,
              running: moving,
              error: model.error,
              onConfirm: OrgCardMessage.ClickedConfirmMove(),
              onClose: OrgCardMessage.ClosedMove(),
              body: [summary(h, record.repo, askedFrom, askedTo, platform)],
            }),
      );
  },
});

/** Who gains and who loses the app, who keeps it as an admin, and whether CI's deploys stop. */
const summary = (
  h: Html.H<Msg>,
  repo: string,
  from: OrgRecord,
  to: OrgRecord,
  platform: ReadonlyArray<PlatformMember> | undefined,
) => {
  const s = moveSummary(repo, from, to, platform);
  const who = (list: ReadonlyArray<string>) => (list.length > 0 ? list.join(', ') : 'Nobody');
  return h.div.class('grid gap-3').children(
    KeyValues(h, [
      ['Gain access', who(s.gain)],
      ['Lose access', who(s.lose)],
    ]),
    s.keptByAdmins.length === 0
      ? null
      : h.p
          .class('t-small t-secondary')
          .children(
            `${s.keptByAdmins.join(', ')} ${s.keptByAdmins.length === 1 ? 'keeps' : 'keep'} access as a platform admin.`,
          ),
    s.ciStops
      ? h.p
          .class('t-small text-[var(--warn)]')
          .children(
            'CI deploys from ',
            h.code.class('mono').children(repo),
            ' stop being accepted: ',
            h.code.class('mono').children(s.owner ?? ''),
            ` is the GitHub account ${from.name} links, and ${to.name} ${to.github === undefined ? 'links none' : `links ${to.github}`}.`,
          )
      : null,
  );
};
