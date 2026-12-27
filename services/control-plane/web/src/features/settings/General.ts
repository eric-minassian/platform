/**
 * Settings › General: the app's record, what each stage runs, and deleting it. What's kept here (its
 * description, the repository CI may deploy it from, the org whose members manage it) is changed in
 * place, each change reviewed; what the config decides is only read (`Runs`).
 */
import {
  type AppSummary,
  type OrgRecord,
  platformNames,
  type PlatformMember,
  PROD_STAGE,
  REPO_PATTERN,
} from '@ericminassian/platform-core';
import type { AppName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Router, UiSchema, type View } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { deletionOf, hostsOf, prodHostOf, stagesUp } from '#domain/deployments';
import { failureMessage } from '#domain/errors';
import { counted, relTime } from '#domain/format';
import { moveSummary } from '#domain/moves';
import { managesOrg } from '#domain/orgs';
import { hereOf, orgHref } from '../../links.ts';
import { GetAppSummary, ListApps } from '../../queries/apps.ts';
import { ListMembers, ListOrgs } from '../../queries/orgs.ts';
import { GetMe } from '../../queries/session.ts';
import { UpdateApp } from '../../queries/settings.ts';
import { AppRoute } from '../../routes.ts';
import { Diff } from '../../ui/Diff.ts';
import { awaited, heldRoom, HoldsBoxes, HoldsHeights, isReading, Slots } from '../../ui/held.ts';
import { MenuButton } from '../../ui/MenuButton.ts';
import { OrgMark } from '../../ui/OrgMark.ts';
import { PageBody } from '../../ui/Page.ts';
import { Button, Link, Section, Skeleton } from '../../ui/parts.ts';
import { ReviewDialog, type ReviewWhere } from '../../ui/Review.ts';
import { DeleteApp, listed } from './DeleteApp.ts';
import { SettingBox, SettingRow, SettingRows, SettingsColumn } from './rows.ts';
import { Runs } from './Runs.ts';

const SettingsRoute = AppRoute.subset(['Settings']);

/** The server cuts longer descriptions to this length. */
const DESCRIPTION_MAX = 200;

/** A change being asked about; kept as its review closes, so it fades out with its words. */
const Asked = Schema.Union([
  Schema.Struct({ what: Schema.Literals(['description', 'repo']), from: Schema.String, to: Schema.String }),
  Schema.Struct({ what: Schema.Literal('org'), from: Schema.String, to: Schema.String }),
]);
type Asked = typeof Asked.Type;

const GeneralMessage = UiSchema.TaggedEnum({
  EditedDescription: { value: Schema.String },
  ClickedResetDescription: {},
  SubmittedDescription: {},
  ClickedChangeRepo: {},
  EditedRepo: { value: Schema.String },
  ClickedCancelRepo: {},
  SubmittedRepo: {},
  PickedOrg: { org: Schema.String },
  Confirmed: {},
  ClosedReview: {},
  Saved: { asked: Asked },
  FailedSave: { reason: Schema.String },
  ClickedDelete: {},
  ClosedDelete: {},
  Deleted: {},
});
type Msg = typeof GeneralMessage.Type;
type H = Html.H<Msg>;

const RepoField = Html.ref('SettingsRepo', 'input');
const RepoChange = Html.ref('SettingsRepoChange', 'button');

export const General = Html.component({
  name: 'SettingsGeneral',
  props: Schema.Struct({ route: SettingsRoute }),
  model: Schema.Struct({
    /** Drafts; null is the record's own value. `repo` has one while its field is open. */
    description: Schema.NullOr(Schema.String),
    repo: Schema.NullOr(Schema.String),
    asked: Schema.NullOr(Asked),
    asking: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
    deleting: Schema.Boolean,
  }),
  message: GeneralMessage,
  queries: {
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
    apps: { query: ListApps, args: () => ({}) },
    me: { query: GetMe, args: () => ({}) },
    orgs: { query: ListOrgs, args: () => ({}) },
    // Who's an admin (they keep the app) and whether the repository's owner is a member: read once a move is
    // being asked about.
    platform: {
      query: ListMembers,
      args: ({ model }) => (model.asking && model.asked?.what === 'org' ? {} : undefined),
    },
  },
  restore: (model) => ({ ...model, asking: false, asked: null, error: null, deleting: false }),
}).make({
  init: () => ({
    description: null,
    repo: null,
    asked: null,
    asking: false,
    error: null,
    deleting: false,
  }),
  update: {
    EditedDescription: ($, { value }) => $.evolve({ description: value }),
    ClickedResetDescription: ($) => $.evolve({ description: null }),
    SubmittedDescription: ($) => {
      const { summary } = $.queries;
      if (!AsyncResult.isSuccess(summary) || $.model.description === null) return $.model;
      const from = summary.value.app.description ?? '';
      const to = $.model.description.trim();
      return from === to
        ? $.model
        : $.evolve({ asked: { what: 'description', from, to }, asking: true, error: null });
    },
    ClickedChangeRepo: ($) => {
      const { summary } = $.queries;
      return AsyncResult.isSuccess(summary)
        ? $.evolve({ repo: summary.value.app.repo }).run(
            HtmlCommand.Focus.make({ ref: RepoField }).pipe(Command.asNoop),
          )
        : $.model;
    },
    EditedRepo: ($, { value }) => $.evolve({ repo: value }),
    ClickedCancelRepo: ($) =>
      $.evolve({ repo: null }).run(HtmlCommand.Focus.make({ ref: RepoChange }).pipe(Command.asNoop)),
    SubmittedRepo: ($) => {
      const { summary } = $.queries;
      const to = $.model.repo?.trim() ?? '';
      if (!AsyncResult.isSuccess(summary) || !REPO_PATTERN.test(to)) return $.model;
      const from = summary.value.app.repo;
      return from === to
        ? $.model
        : $.evolve({ asked: { what: 'repo', from, to }, asking: true, error: null });
    },
    PickedOrg: ($, { org }) => {
      const { summary } = $.queries;
      return AsyncResult.isSuccess(summary)
        ? $.evolve({
            asked: { what: 'org', from: summary.value.app.org, to: org },
            asking: true,
            error: null,
          })
        : $.model;
    },
    ClosedReview: ($) => $.evolve({ asking: false, error: null }),
    Confirmed: ($) => {
      const { asked } = $.model;
      if (asked === null) return $.model;
      const { app } = $.props.route.params;
      const payload =
        asked.what === 'org'
          ? { org: asked.to }
          : asked.what === 'repo'
            ? { repo: asked.to }
            : { description: asked.to };
      return $.evolve({ error: null }).run(
        UpdateApp.make({ app, payload }).pipe(
          Command.match({
            onSuccess: () => GeneralMessage.Saved({ asked }),
            onFailure: (failure) => GeneralMessage.FailedSave({ reason: failureMessage(failure) }),
          }),
          // The draft gives way to the record once it's read again, so the old value doesn't flash back.
          Command.afterRefetch('5 seconds'),
        ),
      );
    },
    Saved: ($, { asked }) => {
      const { app } = $.props.route.params;
      const saved = $.evolve({
        asking: false,
        ...(asked.what === 'description'
          ? { description: null }
          : asked.what === 'repo'
            ? { repo: null }
            : {}),
      });
      return (
        // The form gives way to the row it came from.
        (
          asked.what === 'repo'
            ? saved.run(HtmlCommand.Focus.make({ ref: RepoChange }).pipe(Command.asNoop))
            : saved
        ).send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: {
            id: `settings:${app}:${asked.what}`,
            title:
              asked.what === 'org'
                ? `Moved ${app} to ${asked.to}`
                : asked.what === 'repo'
                  ? 'Saved the repository'
                  : 'Saved the description',
            type: 'success',
          },
        })
      );
    },
    FailedSave: ($, { reason }) => $.evolve({ error: reason }),
    ClickedDelete: ($) => $.evolve({ deleting: true }),
    ClosedDelete: ($) => $.evolve({ deleting: false }),
    // The app is gone: the apps list is where you land.
    Deleted: ($) => {
      const { time } = hereOf($.props.route);
      return $.evolve({ deleting: false }).run(
        Router.push(
          AppRoute,
          AppRoute.Apps({ search: { range: time.range, from: time.from, to: time.to } }),
        ).pipe(Command.asNoop),
      );
    },
  },
  view: (h, model) => {
    const { route } = h.props;
    const { app } = route.params;
    const here = hereOf(route);
    const summary = AsyncResult.isSuccess(h.queries.summary) ? h.queries.summary.value : undefined;
    const orgs = AsyncResult.isSuccess(h.queries.orgs) ? h.queries.orgs.value : undefined;
    const me = AsyncResult.isSuccess(h.queries.me) ? h.queries.me.value : undefined;
    const platform = AsyncResult.isSuccess(h.queries.platform) ? h.queries.platform.value : undefined;
    const org = orgs?.find((each) => each.name === summary?.app.org);
    const apps = AsyncResult.isSuccess(h.queries.apps)
      ? h.queries.apps.value.filter((each) => each.app.org === summary?.app.org).length
      : undefined;
    const undeployed = summary !== undefined && stagesUp(summary).length === 0;
    return PageBody(h, {
      children: SettingsColumn(h, [
        Section(h, {
          title: 'App',
          children: [
            SettingRows(h, [
              SettingRow(h, { label: 'Name', children: [h.span.class('font-medium').children(app)] }),
              descriptionRow(h, summary, model.description),
              orgRow(h, {
                summary,
                apps,
                href: summary === undefined ? undefined : orgHref(here, summary.app.org),
                // Only its owners (and admins) can take it away from the org's other members.
                targets:
                  org === undefined || me === undefined
                    ? awaited(h.queries.orgs, h.queries.me)
                      ? undefined
                      : []
                    : managesOrg(org, me)
                      ? orgs!.filter((each) => each.name !== org.name)
                      : [],
              }),
              repoRow(h, summary, model.repo),
              undeployed
                ? SettingRow(h, {
                    label: 'Created',
                    children: [`${relTime(summary.app.createdAt)} by ${summary.app.createdBy}`],
                  })
                : null,
            ]),
          ],
        }).class('set-section'),
        Runs(h, { key: 'runs', props: { app, here } }),
        deleteBox(h, app, summary),
        model.asked === null || summary === undefined
          ? null
          : ReviewDialog(h, {
              key: `change:${model.asked.what}`,
              open: model.asking,
              ...changeOf(h, summary, model.asked, { orgs, platform }),
              running: h.isRunning(UpdateApp),
              error: model.error,
              returnTo:
                model.asked.what === 'org'
                  ? MOVE_MENU
                  : model.asked.what === 'description'
                    ? DESCRIPTION
                    : undefined,
              onConfirm: GeneralMessage.Confirmed(),
              onClose: GeneralMessage.ClosedReview(),
            }),
        DeleteApp(h, {
          key: 'delete',
          props: { app, open: model.deleting },
          onEmit: {
            Closed: () => GeneralMessage.ClosedDelete(),
            Deleted: () => GeneralMessage.Deleted(),
          },
        }),
      ]),
    });
  },
});

/** The org's menu, which its review gives focus back to. */
const MOVE_MENU = 'settings-move-org';
const DESCRIPTION = 'settings-description';

/** A value while the record is read. */
const reading = (h: H, width: string) => Skeleton(h, `h-3 ${width}`);

const descriptionRow = (h: H, summary: AppSummary | undefined, draft: string | null) => {
  const saved = summary?.app.description ?? '';
  const changed = summary !== undefined && draft !== null && draft.trim() !== saved;
  return SettingRow(h, {
    label: 'Description',
    help: 'Shown on Apps and in the switcher.',
    children: [
      h.form
        .class('set-inline')
        .attr('novalidate', '')
        .on('submit', GeneralMessage.SubmittedDescription())
        .children(
          h.input
            .id(DESCRIPTION)
            .class('ctl')
            .attrs({
              'data-size': 's',
              'aria-label': 'Description',
              autocomplete: 'off',
              maxlength: String(DESCRIPTION_MAX),
              placeholder: summary === undefined ? undefined : 'What the app does, in a line',
              readonly: summary === undefined ? '' : undefined,
            })
            .value(draft ?? saved)
            .on('input', ({ value }) => GeneralMessage.EditedDescription({ value })),
          changed
            ? Button(h, { size: 's', variant: 'link' })
                .key('reset')
                .attr('aria-label', 'Reset the description')
                .on('click', GeneralMessage.ClickedResetDescription())
                .children('Reset')
            : null,
          changed
            ? Button(h, { size: 's', variant: 'primary', type: 'submit' })
                .key('save')
                .attr('aria-label', 'Save the description')
                .children('Save')
            : null,
        ),
    ],
  });
};

const orgRow = (
  h: H,
  options: {
    readonly summary: AppSummary | undefined;
    /** How many apps it has, once they're read. */
    readonly apps: number | undefined;
    readonly href: string | undefined;
    /** The orgs you may move it to; undefined while they're read. */
    readonly targets: ReadonlyArray<OrgRecord> | undefined;
  },
) => {
  const { summary, apps, href, targets } = options;
  if (summary === undefined || href === undefined)
    return SettingRow(h, { label: 'Org', children: [reading(h, 'w-28')] });
  const { org, name } = summary.app;
  const beside = [
    apps === undefined ? undefined : h.span.class('set-aside').children(counted(apps, 'app')),
    targets === undefined
      ? undefined
      : targets.length === 0
        ? null
        : MenuButton(h, {
            key: 'move',
            props: {
              id: MOVE_MENU,
              look: 'link',
              size: 's',
              text: 'Move',
              label: `Move ${name} to another org`,
              entries: targets.map((each) => ({
                value: each.name,
                label: each.name,
                group: 'Move to',
                detail: counted(each.members.length, 'member'),
              })),
            },
            onEmit: { Picked: ({ value }) => GeneralMessage.PickedOrg({ org: value }) },
          }),
  ];
  const held = `settings-org:${name}`;
  return SettingRow(h, {
    label: 'Org',
    help: `Members of ${org} can open and change ${name}. Its owners can move it to another org.`,
    children: [
      Link(h, href, { plain: true })
        .class('set-org')
        .children(OrgMark(h, org), h.span.class('truncate font-medium').children(org)),
      h.span
        .class('contents')
        .onMount(HoldsBoxes({ key: held, reading: isReading(beside) }))
        .children(Slots(h, { key: held, items: beside })),
    ],
  });
};

const repoRow = (h: H, summary: AppSummary | undefined, draft: string | null) => {
  if (summary === undefined) return SettingRow(h, { label: 'Repository', children: [reading(h, 'w-40')] });
  const { repo } = summary.app;
  const typed = draft?.trim() ?? '';
  const wrong = draft !== null && typed !== '' && !REPO_PATTERN.test(typed);
  return SettingRow(h, {
    label: 'Repository',
    help: 'CI deploys are accepted only from here: pushes to main deploy to prod, and each pull request gets a preview stage of its own.',
    children:
      draft === null
        ? [
            repo === ''
              ? h.span.class('t-secondary').children('None yet')
              : h.a
                  .class('link truncate')
                  .attrs({ href: `https://github.com/${repo}`, target: '_blank', rel: 'noreferrer' })
                  .children(`github.com/${repo}`, h.span.class('sr-only').children(' (opens in a new tab)')),
            Button(h, { size: 's', variant: 'link' })
              .key('change')
              .ref(RepoChange)
              .attr('aria-label', 'Change the repository')
              .on('click', GeneralMessage.ClickedChangeRepo())
              .children('Change'),
          ]
        : [
            h.form
              .key('edit')
              .class('set-inline')
              .attr('novalidate', '')
              .on('submit', GeneralMessage.SubmittedRepo())
              .on('keydown', ({ key }) => (key === 'Escape' ? GeneralMessage.ClickedCancelRepo() : undefined))
              .children(
                h.div.class('ctl-affix').children(
                  h.span.class('ctl-affix-text').children('github.com/'),
                  h.input
                    .ref(RepoField)
                    .class('ctl mono')
                    .attrs({
                      'data-size': 's',
                      'aria-label': 'Repository',
                      'aria-invalid': wrong ? 'true' : undefined,
                      'aria-describedby': wrong ? h.id('repo-error') : undefined,
                      autocomplete: 'off',
                      spellcheck: 'false',
                      placeholder: 'owner/name',
                    })
                    .value(draft)
                    .on('input', ({ value }) => GeneralMessage.EditedRepo({ value })),
                ),
                Button(h, { size: 's', variant: 'link' })
                  .on('click', GeneralMessage.ClickedCancelRepo())
                  .children('Cancel'),
                Button(h, {
                  size: 's',
                  variant: 'primary',
                  type: 'submit',
                  disabled: typed === repo || !REPO_PATTERN.test(typed),
                })
                  .attr('aria-label', 'Save the repository')
                  .children('Save'),
              ),
            wrong
              ? h.p
                  .key('error')
                  .id(h.id('repo-error'))
                  .class('field-error')
                  .children('A GitHub repository as owner/name.')
              : null,
          ],
  });
};

interface Change {
  readonly title: string;
  readonly where: ReviewWhere;
  readonly target: ReadonlyArray<string>;
  readonly access?: string | undefined;
  readonly body: ReadonlyArray<View.Content<Msg> | null>;
  readonly confirmLabel: string;
}

/** The review of a change to the record: what it says before and after, and what else changes with it. */
const changeOf = (
  h: H,
  summary: AppSummary,
  asked: Asked,
  read: {
    readonly orgs: ReadonlyArray<OrgRecord> | undefined;
    readonly platform: ReadonlyArray<PlatformMember> | undefined;
  },
): Change => {
  const { app } = summary;
  const name = app.name as AppName;
  const prod = summary.stages.find((stage) => stage.stage === PROD_STAGE);
  const where =
    stagesUp(summary).length === 0
      ? { app: name, undeployed: true }
      : {
          app: name,
          ...(prod === undefined ? {} : { prod: `serves ${hostsOf(summary, prod)[0]!} · live traffic` }),
        };
  const lines = (field: string, prose: boolean) => [
    { kind: 'removed' as const, field, value: asked.from === '' ? 'none' : asked.from, prose },
    { kind: 'added' as const, field, value: asked.to === '' ? 'none' : asked.to, prose },
  ];
  switch (asked.what) {
    case 'description':
      return {
        title: `Change ${name}’s description`,
        where,
        target: ['shown on Apps and in the switcher'],
        body: [Diff(h, { lines: lines('description', true) })],
        confirmLabel: 'Save',
      };
    case 'repo':
      return {
        title: `Change ${name}’s repository`,
        where,
        target: ['where CI deploys from'],
        body: [
          Diff(h, { lines: lines('repository', false) }),
          h.p
            .class('set-note')
            .children(
              `CI deploys from ${asked.from === '' ? 'anywhere else' : asked.from} stop being accepted; pushes to main of ${asked.to} deploy to prod.`,
            ),
        ],
        confirmLabel: 'Save',
      };
    case 'org':
    default: {
      const from = read.orgs?.find((each) => each.name === asked.from);
      const to = read.orgs?.find((each) => each.name === asked.to);
      return {
        title: `Move ${name} to ${asked.to}`,
        where,
        target: [`from ${asked.from}`],
        access: to === undefined ? asked.to : `${to.name} · ${counted(to.members.length, 'member')}`,
        body: [
          Diff(h, { lines: lines('org', true) }),
          from === undefined || to === undefined ? null : moveFacts(h, app.repo, from, to, read.platform),
        ],
        confirmLabel: `Move to ${asked.to}`,
      };
    }
  }
};

/** Who gains and who loses the app, who keeps it as an admin, and whether CI's deploys stop. */
const moveFacts = (
  h: H,
  repo: string,
  from: OrgRecord,
  to: OrgRecord,
  platform: ReadonlyArray<PlatformMember> | undefined,
) => {
  const { gain, lose, keptByAdmins, ciStops, owner } = moveSummary(repo, from, to, platform);
  const fact = (label: string, value: string) => h.div.key(label).children(h.dt(label), h.dd(value));
  const who = (all: ReadonlyArray<string>) => (all.length === 0 ? 'Nobody' : listed(all));
  return h.dl
    .class('set-facts')
    .attr('data-bare', '')
    .children(
      fact('Gain access', who(gain)),
      fact('Lose access', who(lose)),
      keptByAdmins.length === 0 ? null : fact('Keep it as admins', listed(keptByAdmins)),
      fact('Unchanged', 'Its stages, data and deployments'),
      ciStops
        ? fact(
            'CI',
            `Deploys from ${repo} stop being accepted: ${owner ?? ''} is the GitHub account ${from.name} links, and ${to.name} ${to.github === undefined ? 'links none' : `links ${to.github}`}`,
          )
        : null,
    );
};

/** What deleting it takes; once agreed to, that it's under way, or which stage keeps the app and why. */
const deleteBox = (h: H, app: AppName, summary: AppSummary | undefined) => {
  const stages = stagesUp(summary);
  const names = stages.map((stage) => stage.stage);
  const deletion = deletionOf(summary);
  const going = deletion !== undefined && deletion.stuck.length === 0;
  const previews = names.filter((name) => name !== PROD_STAGE);
  const fixed = app === platformNames.controlPlaneApp;
  const off = summary === undefined || going || fixed;
  const held = `delete:${app}`;
  const waits = summary === undefined;
  return SettingBox(h, {
    title: `Delete ${app}`,
    children: [
      h.div
        .style(heldRoom(held, waits))
        .onMount(HoldsHeights({ key: held, reading: waits }))
        .children(
          summary === undefined
            ? [Skeleton(h, 'my-1 h-3 w-full'), Skeleton(h, 'my-1 h-3 w-2/3')]
            : fixed
              ? ['The console is the platform’s own app: it goes with the platform.']
              : deletion !== undefined
                ? [
                    going
                      ? stages.length === 0
                        ? `Its stages are destroyed; ${app} is about to be removed.`
                        : `${listed(names)} ${names.length === 1 ? 'is' : 'are'} being destroyed; ${app} goes after ${names.length === 1 ? 'it' : 'the last of them'}.`
                      : `${app} is being deleted, but still has ${listed(deletion.stuck.map((stage) => stage.stage))}.`,
                    ...deletion.stuck.flatMap((stage) =>
                      stage.destroyError === undefined
                        ? []
                        : [
                            h.span
                              .key(stage.stage)
                              .class('set-sub block')
                              .children(`${stage.stage} couldn’t be destroyed: ${stage.destroyError}`),
                          ],
                    ),
                  ]
                : stages.length === 0
                  ? [
                      summary.lastDeployment === undefined
                        ? `Removes ${app} from ${summary.app.org} and frees its name${prodHostOf(summary) === undefined ? '' : ` and ${prodHostOf(summary)!}`}. It has never deployed, so there are no stages, data or files to delete.`
                        : `Removes ${app} from ${summary.app.org} and frees its name. Its stages are destroyed already.`,
                    ]
                  : [
                      `Destroys every stage, ${listed(names)}, and removes ${app} from ${summary.app.org}.`,
                      previews.length === 0
                        ? ''
                        : ` ${listed(previews)} ${previews.length === 1 ? 'goes' : 'go'} with ${previews.length === 1 ? 'its' : 'their'} data, files and secrets.`,
                      names.includes(PROD_STAGE)
                        ? ' prod’s are kept, for an app deployed under the name again.'
                        : '',
                      ' The repository on GitHub is left as it is.',
                    ],
        ),
    ],
    action: [
      Button(h, { size: 's', variant: 'danger', icon: 'trash', disabled: off })
        .on('click', () => (off ? undefined : GeneralMessage.ClickedDelete()))
        .children(going ? 'Deleting…' : deletion === undefined ? `Delete ${app}` : 'Try again'),
    ],
  });
};
