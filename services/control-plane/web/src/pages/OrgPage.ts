/**
 * One org: its apps, its members, and what it's called for. Its owners (and platform admins) manage
 * it here, and delete it once it has no apps; its other members see it as it is. Anyone in it can
 * leave, unless that would leave it without an owner.
 */
import '../styles/orgs.css';
import type { MeResponse, OrgRecord } from '@ericminassian/platform-core';
import { AppName } from '@ericminassian/platform-core/platform-api';
import { Option, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Head, Router, UiSchema } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { failureMessage, failureOf } from '#domain/errors';
import { counted } from '#domain/format';
import { isOrgMember, managesOrg, sameLogin } from '#domain/orgs';
import { AppList } from '../features/apps/AppList.ts';
import { OrgCommandsLive, RemoveMember, RemoveOrg } from '../features/orgs/commands.ts';
import { isLastOwner, membersAfter, OrgMembers } from '../features/orgs/Members.ts';
import { OrgGeneral } from '../features/orgs/OrgGeneral.ts';
import { RememberShapes, Shape, shapeMemory } from '../features/orgs/shape.ts';
import { listed } from '../features/settings/DeleteApp.ts';
import { type Here, hereOf, orgsHref, pageHref } from '../links.ts';
import { DataLive } from '../queries/data.ts';
import { ObserveLive } from '../queries/observe.ts';
import { GetOrg, OrgsLive } from '../queries/orgs.ts';
import { SecretsLive } from '../queries/secrets.ts';
import { GetMe } from '../queries/session.ts';
import { SettingsLive } from '../queries/settings.ts';
import { AppRoute } from '../routes.ts';
import { ErrorState } from '../ui/ErrorState.ts';
import { HelpTip } from '../ui/HelpTip.ts';
import { ItemHeader } from '../ui/ItemHeader.ts';
import { NotFound } from '../ui/NotFound.ts';
import { OrgMark } from '../ui/OrgMark.ts';
import { Page } from '../ui/Page.ts';
import { Button, Link, Section, SkeletonText } from '../ui/parts.ts';
import { ReviewDialog } from '../ui/Review.ts';

const OrgRoute = AppRoute.subset(['Org']);

/** Takes focus once an admin has left, when Leave org went with their membership. */
const Heading = Html.ref('OrgPage', 'div');

const Asked = Schema.Literals(['leave', 'delete']);
type Asked = typeof Asked.Type;

const OrgMessage = UiSchema.TaggedEnum({
  /** The org (or who's reading it) answered: what it lists is remembered. */
  ReadOrg: {},
  ClickedLeave: {},
  ClickedDelete: {},
  EditedTyped: { value: Schema.String },
  Confirmed: {},
  ClosedReview: {},
  /** `stays`: an admin, who still sees an org they left. */
  Left: { stays: Schema.Boolean },
  Deleted: {},
  Failed: { reason: Schema.String },
});
type Msg = typeof OrgMessage.Type;
type H = Html.H<Msg>;

export const OrgPage = Html.component({
  name: 'OrgPage',
  props: Schema.Struct({ route: OrgRoute }),
  model: Schema.Struct({
    /** What's being asked; kept as its review closes, so it fades out with its words. */
    asked: Schema.NullOr(Asked),
    asking: Schema.Boolean,
    typed: Schema.String,
    error: Schema.NullOr(Schema.String),
    remembered: Schema.NullOr(Shape),
  }),
  message: OrgMessage,
  queries: {
    org: {
      query: GetOrg,
      args: ({ props }) => ({ org: props.route.params.org }),
      onChange: () => OrgMessage.ReadOrg(),
    },
    me: { query: GetMe, args: () => ({}), onChange: () => OrgMessage.ReadOrg() },
  },
  restore: (model) => ({ ...model, asked: null, asking: false, typed: '', error: null }),
})
  .make({
    init: ({ props }) => ({
      asked: null,
      asking: false,
      typed: '',
      error: null,
      remembered: shapeMemory.read(props.route.params.org),
    }),
    update: {
      ReadOrg: ($) => {
        const { org, me } = $.queries;
        if (!AsyncResult.isSuccess(org) || !AsyncResult.isSuccess(me)) return $.model;
        const shape = {
          apps: org.value.apps.length,
          members: org.value.members.length,
          manages: managesOrg(org.value, me.value),
        };
        return $.evolve({ remembered: shape }).run(
          RememberShapes.make({ shapes: [{ org: org.value.name, shape }] }).pipe(Command.asNoop),
        );
      },
      ClickedLeave: ($) => $.evolve({ asked: 'leave', asking: true, error: null }),
      ClickedDelete: ($) => $.evolve({ asked: 'delete', asking: true, typed: '', error: null }),
      // A refusal was for the name as it was: editing it clears the refusal.
      EditedTyped: ($, { value }) => $.evolve({ typed: value, error: null }),
      ClosedReview: ($) => $.evolve({ asking: false, typed: '', error: null }),
      Confirmed: ($) => {
        const { org } = $.props.route.params;
        const { me } = $.queries;
        const onFailure = (failure: Parameters<typeof failureMessage>[0]) =>
          OrgMessage.Failed({ reason: failureMessage(failure) });
        if ($.model.asked === 'delete')
          return $.model.typed.trim() !== org
            ? $.model
            : $.evolve({ error: null }).run(
                RemoveOrg.make({ org }).pipe(
                  Command.match({ onSuccess: () => OrgMessage.Deleted(), onFailure }),
                ),
              );
        if (!AsyncResult.isSuccess(me)) return $.model;
        const { github, role } = me.value;
        const stays = role === 'admin';
        const leave = RemoveMember.make({ org, github }).pipe(
          Command.match({ onSuccess: () => OrgMessage.Left({ stays }), onFailure }),
        );
        // Staying, the page is read again first, so focus isn't given back to a Leave org about to go.
        return $.evolve({ error: null }).run(stays ? leave.pipe(Command.afterRefetch('5 seconds')) : leave);
      },
      Left: ($, { stays }) => {
        const { org } = $.props.route.params;
        const left = $.evolve({ asking: false }).send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: { id: `left:${org}`, title: `Left ${org}`, type: 'success' },
        });
        return left.run(
          stays
            ? HtmlCommand.Focus.make({ ref: Heading }).pipe(Command.asNoop)
            : toList($.props.route).pipe(Command.asNoop),
        );
      },
      Deleted: ($) => {
        const { org } = $.props.route.params;
        return $.evolve({ asking: false })
          .send(ToastProvider, {
            _tag: 'RequestedAdd',
            toast: { id: `deleted:${org}`, title: `Deleted ${org}`, type: 'success' },
          })
          .run(toList($.props.route).pipe(Command.asNoop));
      },
      Failed: ($, { reason }) => $.evolve({ error: reason }),
    },
    head: ({ props, queries }) => [
      Head.title(failureOf(queries.org)?.kind === 'not_found' ? 'Not found' : props.route.params.org),
    ],
    view: (h, model) => {
      const { route } = h.props;
      const name = route.params.org;
      const here = hereOf(route);
      const failure = failureOf(h.queries.org);
      if (failure?.kind === 'not_found')
        return Page(h, {
          children: [
            NotFound(h, {
              title: ['No org ', h.span.class('mono').children(name)],
              body: 'It doesn’t exist, or you’re not one of its members.',
              action: { href: orgsHref(here), label: 'All orgs' },
            }),
          ],
        });
      const org = AsyncResult.isSuccess(h.queries.org) ? h.queries.org.value : undefined;
      const me = AsyncResult.isSuccess(h.queries.me) ? h.queries.me.value : undefined;
      const head = h.div
        .ref(Heading)
        .class('org-head')
        .attr('tabindex', '-1')
        .children(
          OrgMark(h, name, 'l'),
          ItemHeader(h, {
            title: name,
            noun: 'Org',
            held: `orgs/${name}`,
            usual: [98, 64, 30, 116],
            ...(org === undefined || me === undefined
              ? failure === undefined
                ? { actions: [undefined], likely: ['Leave org'] }
                : { facts: [] }
              : {
                  facts: factsOf(h, org, me),
                  actions:
                    isOrgMember(org, me.github) && !isLastOwner(org, me.github)
                      ? [
                          Button(h, { size: 's', icon: 'arrow-left' })
                            .on('click', OrgMessage.ClickedLeave())
                            .children('Leave org'),
                        ]
                      : [null],
                }),
          }),
        );
      if (failure !== undefined)
        return Page(h, {
          children: [
            head,
            ErrorState(h, { key: 'failed', props: { title: `Couldn’t load ${name}`, failure } }),
          ],
        });
      const manages = org === undefined || me === undefined ? undefined : managesOrg(org, me);
      return Page(h, {
        children: [
          head,
          h.div.class('org-parts').children(
            Section(h, {
              title: 'Apps',
              count: org?.apps.length,
              beside: [
                HelpTip(h, {
                  key: 'apps',
                  props: { label: 'About the org’s apps', text: `Every member of ${name} manages them.` },
                }),
              ],
              children: [
                AppList(h, {
                  key: 'apps-list',
                  props: {
                    route,
                    org: name,
                    q: '',
                    sort: 'deployed',
                    view: 'list',
                    grouped: false,
                    expected: model.remembered?.apps ?? 1,
                  },
                }),
              ],
            }),
            OrgMembers(h, {
              key: 'members',
              props: { org: name, remembered: model.remembered?.members ?? null },
            }),
            OrgGeneral(h, {
              key: 'general',
              props: { org: name, manages: model.remembered?.manages ?? true },
            }),
            (manages ?? model.remembered?.manages ?? true) ? deleteSection(h, name, org, here) : null,
          ),
          org === undefined || model.asked === null
            ? null
            : ReviewDialog(h, {
                key: model.asked,
                open: model.asking,
                where: { org: name },
                ...reviewOf(org, me, model.asked, model.typed),
                danger: true,
                running: h.isRunning(RemoveMember) || h.isRunning(RemoveOrg),
                error: model.error,
                onConfirm: OrgMessage.Confirmed(),
                onClose: OrgMessage.ClosedReview(),
              }),
        ],
      });
    },
  })
  .pipe(Component.provide([DataLive, ObserveLive, OrgCommandsLive, OrgsLive, SecretsLive, SettingsLive]));

const toList = (route: typeof OrgRoute.Type) => {
  const { time } = hereOf(route);
  return Router.push(
    AppRoute,
    AppRoute.Orgs({ search: { range: time.range, from: time.from, to: time.to } }),
  );
};

const factsOf = (h: H, org: OrgRecord, me: MeResponse) => {
  const role = org.members.find((member) => sameLogin(member.github, me.github))?.role;
  return [
    role === 'owner'
      ? 'You are an owner'
      : role === 'member'
        ? 'You are a member'
        : 'You manage it as a platform admin',
    counted(org.members.length, 'member'),
    counted(org.apps.length, 'app'),
    org.github === undefined
      ? null
      : h.a
          .class('org-github')
          .attrs({ href: `https://github.com/${org.github}`, target: '_blank', rel: 'noreferrer' })
          .children(`github.com/${org.github}`, h.span.class('sr-only').children(' (opens in a new tab)')),
  ];
};

const deleteSection = (h: H, name: string, org: OrgRecord | undefined, here: Here) =>
  Section(h, {
    title: 'Delete org',
    children: [
      h.p.class('org-delete').children(
        org === undefined
          ? SkeletonText(h, 'An org can be deleted once it has no apps. Move or delete them first.')
          : org.apps.length === 0
            ? `Removes ${name} and its member list. It has no apps, so nothing else is deleted.`
            : [
                'An org can be deleted once it has no apps. Move or delete ',
                ...org.apps.flatMap((text, i) => {
                  const app = Option.getOrUndefined(Schema.decodeOption(AppName)(text));
                  return [
                    ...(i === 0 ? [] : [i === org.apps.length - 1 ? ' and ' : ', ']),
                    app === undefined
                      ? text
                      : Link(h, pageHref(app, 'Settings', { time: here.time }))
                          .key(text)
                          .children(text),
                  ];
                }),
                ' first.',
              ],
      ),
      h.div.children(
        Button(h, {
          size: 's',
          variant: 'danger',
          icon: 'trash',
          disabled: org === undefined || org.apps.length > 0,
        })
          .attr(
            'title',
            org === undefined || org.apps.length === 0
              ? undefined
              : `${name} still has ${counted(org.apps.length, 'app')}`,
          )
          .on('click', () =>
            org === undefined || org.apps.length > 0 ? undefined : OrgMessage.ClickedDelete(),
          )
          .children('Delete org'),
      ),
    ],
  });

const reviewOf = (org: OrgRecord, me: MeResponse | undefined, asked: Asked, typed: string) =>
  asked === 'delete'
    ? {
        title: `Delete ${org.name}`,
        target: [`${counted(org.members.length, 'member')} · no apps`],
        description: `${org.name} and its member list are removed. Nobody loses access to an app, because it has none. The name can be used again afterwards.`,
        confirmLabel: 'Delete org',
        typed: {
          name: org.name,
          value: typed,
          onInput: (value: string) => OrgMessage.EditedTyped({ value }),
        },
      }
    : {
        title: `Leave ${org.name}`,
        target: ['your membership'],
        access: membersAfter(org.name, org.members.length, -1),
        description:
          me?.role === 'admin'
            ? `As a platform admin, you keep managing ${org.name} and its apps.`
            : `You lose access to ${org.apps.length === 0 ? org.name : listed(org.apps)} at once. An owner can add you again.`,
        confirmLabel: 'Leave org',
      };
