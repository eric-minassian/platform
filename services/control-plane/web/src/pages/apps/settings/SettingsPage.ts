/**
 * An app's record, in two tabs. General: its description and the repository
 * CI may deploy it from, each saved on its own; the org whose members manage
 * it, which its owners can move it out of; whether the public directory lists
 * it, which plat.config.ts decides; and deleting it, which removes only that
 * record, only once no stage is left, and asks for the app's name first.
 * Access: who may open its stages.
 */
import { type AppSummary, OPEN_ACCESS, platformNames, REPO_PATTERN } from '@ericminassian/platform-core';
import type { AppName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { failureMessage } from '#domain/errors';
import { isProtected } from '#domain/status';
import type { TimeSearch } from '#domain/time';
import { AccessCard } from '../../../features/access/AccessCard.ts';
import { OrgCard } from '../../../features/settings/OrgCard.ts';
import { hereOf, pageHref, pageTitle, settingsHref, timeOf } from '../../../links.ts';
import { GetAppSummary } from '../../../queries/apps.ts';
import { RemoveApp, UpdateApp } from '../../../queries/settings.ts';
import { AppRoute, type SettingsTab } from '../../../routes.ts';
import { ConfirmDialog } from '../../../ui/Confirm.ts';
import { Page } from '../../../ui/Page.ts';
import { Button, Link, PageHeader, Skeleton } from '../../../ui/parts.ts';
import { SettingCard } from '../../../ui/SettingCard.ts';

const SettingsRoute = AppRoute.subset(['Settings']);

/** The server cuts longer descriptions to this length. */
const DESCRIPTION_MAX = 200;

const SettingsMessage = UiSchema.TaggedEnum({
  EditedDescription: { value: Schema.String },
  DiscardedDescription: {},
  SavedDescription: {},
  EditedRepo: { value: Schema.String },
  DiscardedRepo: {},
  SavedRepo: {},
  ClickedDelete: {},
  EditedTyped: { value: Schema.String },
  ClickedConfirmDelete: {},
  ClosedDelete: {},
  /** A setting saved: its draft is the record's own again. */
  Saved: { what: Schema.Literals(['description', 'repo']) },
  Deleted: {},
  Failed: { reason: Schema.String, where: Schema.Literals(['toast', 'delete']) },
});
type Msg = typeof SettingsMessage.Type;

const toast = (title: string, type: 'success' | 'error') => ({
  _tag: 'RequestedAdd' as const,
  toast: { id: `settings:${title}`, title, type },
});

export const SettingsPage = Html.component({
  name: 'SettingsPage',
  props: Schema.Struct({ route: SettingsRoute }),
  model: Schema.Struct({
    /** Drafts of the settings; null is the record's own value. */
    description: Schema.NullOr(Schema.String),
    repo: Schema.NullOr(Schema.String),
    deleting: Schema.Boolean,
    typed: Schema.String,
    deleteError: Schema.NullOr(Schema.String),
  }),
  message: SettingsMessage,
  queries: { summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) } },
  restore: (model) => ({ ...model, deleting: false, typed: '', deleteError: null }),
}).make({
  init: () => ({ description: null, repo: null, deleting: false, typed: '', deleteError: null }),
  update: {
    EditedDescription: ($, { value }) => $.evolve({ description: value }),
    DiscardedDescription: ($) => $.evolve({ description: null }),
    SavedDescription: ($) => {
      const app = $.props.route.params.app;
      return $.run(
        UpdateApp.make({ app, payload: { description: ($.model.description ?? '').trim() } }).pipe(
          Command.match({
            onSuccess: () => SettingsMessage.Saved({ what: 'description' }),
            onFailure: (failure) =>
              SettingsMessage.Failed({ reason: failureMessage(failure), where: 'toast' }),
          }),
          // The draft gives way to the record once it's read again, so the old value doesn't flash back.
          Command.afterRefetch('5 seconds'),
        ),
      );
    },
    EditedRepo: ($, { value }) => $.evolve({ repo: value }),
    DiscardedRepo: ($) => $.evolve({ repo: null }),
    SavedRepo: ($) => {
      const app = $.props.route.params.app;
      const repo = ($.model.repo ?? '').trim();
      if (!REPO_PATTERN.test(repo)) return $.model;
      return $.run(
        UpdateApp.make({ app, payload: { repo } }).pipe(
          Command.match({
            onSuccess: () => SettingsMessage.Saved({ what: 'repo' }),
            onFailure: (failure) =>
              SettingsMessage.Failed({ reason: failureMessage(failure), where: 'toast' }),
          }),
          Command.afterRefetch('5 seconds'),
        ),
      );
    },
    Saved: ($, { what }) =>
      $.evolve(what === 'description' ? { description: null } : { repo: null }).send(
        ToastProvider,
        toast(
          `Saved ${$.props.route.params.app}'s ${what === 'description' ? 'description' : 'repository'}`,
          'success',
        ),
      ),
    ClickedDelete: ($) => {
      const summary = AsyncResult.isSuccess($.queries.summary) ? $.queries.summary.value : undefined;
      return summary === undefined || liveStages(summary).length > 0
        ? $.model
        : $.evolve({ deleting: true, typed: '', deleteError: null });
    },
    EditedTyped: ($, { value }) => $.evolve({ typed: value }),
    ClosedDelete: ($) => $.evolve({ deleting: false, typed: '', deleteError: null }),
    ClickedConfirmDelete: ($) => {
      const app = $.props.route.params.app;
      if ($.model.typed !== app) return $.model;
      return $.evolve({ deleteError: null }).run(
        RemoveApp.make({ app }).pipe(
          Command.match({
            onSuccess: () => SettingsMessage.Deleted(),
            onFailure: (failure) =>
              SettingsMessage.Failed({ reason: failureMessage(failure), where: 'delete' }),
          }),
        ),
      );
    },
    // The app is gone: the apps list is where you land.
    Deleted: ($) => {
      const time = timeOf($.props.route);
      return $.evolve({ deleting: false })
        .send(ToastProvider, toast(`Deleted ${$.props.route.params.app}`, 'success'))
        .run(
          Router.push(
            AppRoute,
            AppRoute.Apps({ search: { range: time.range, from: time.from, to: time.to } }),
          ).pipe(Command.asNoop),
        );
    },
    Failed: ($, { reason, where }) =>
      where === 'delete' ? $.evolve({ deleteError: reason }) : $.send(ToastProvider, toast(reason, 'error')),
  },
  head: ({ props }) => [
    Head.title(pageTitle(props.route.search.tab === 'access' ? 'Access' : 'Settings', props.route)),
  ],
  view: (h, model) => {
    const { route } = h.props;
    const app = route.params.app;
    const time = timeOf(route);
    const tab = route.search.tab ?? 'general';
    const header = [
      PageHeader(h, {
        title: 'Settings',
        description:
          tab === 'access'
            ? `Who can open ${app}'s stages.`
            : `The record of ${app}: what it is, where it deploys from and which org manages it.`,
      }),
      tabsOf(h, route, tab),
    ];
    const result = h.queries.summary;
    // The layout says when the app couldn't be read; until it's read, the cards hold their places.
    if (!AsyncResult.isSuccess(result)) {
      return Page(h, {
        children: [
          ...header,
          h.div
            .class('grid max-w-3xl gap-5')
            .attr('aria-busy', 'true')
            .children(
              (tab === 'access' ? ['h-64'] : ['h-36', 'h-36', 'h-44', 'h-24']).map((size, i) =>
                h.div
                  .key(`${tab}:${i}`)
                  .class('panel grid gap-3 p-5')
                  .children(
                    Skeleton(h, 'h-4 w-32'),
                    Skeleton(h, 'h-3.5 w-3/4'),
                    Skeleton(h, `w-full ${size === 'h-64' ? 'h-40' : 'h-8'}`),
                  ),
              ),
            ),
        ],
      });
    }
    const summary = result.value;
    const record = summary.app;
    if (tab === 'access') {
      return Page(h, {
        children: [
          ...header,
          h.div.class('grid max-w-3xl gap-5').children(
            AccessCard(h, {
              key: 'access',
              props: {
                app,
                org: record.org,
                owners: record.owners,
                access: record.access ?? OPEN_ACCESS,
                fixed: app === platformNames.controlPlaneApp,
              },
            }),
          ),
        ],
      });
    }
    const saving = h.isRunning(UpdateApp);
    const description = model.description ?? record.description ?? '';
    const repo = model.repo ?? record.repo;
    const repoBad = !REPO_PATTERN.test(repo.trim());
    return Page(h, {
      children: [
        ...header,
        h.div.class('grid max-w-3xl gap-5').children(
          SettingCard(h, {
            title: 'Description',
            description: "What the app does, in a line. It shows under the app's name in the list of apps.",
            note: [`Up to ${DESCRIPTION_MAX} characters.`],
            changed: description.trim() !== (record.description ?? ''),
            invalid: false,
            saving,
            onSave: SettingsMessage.SavedDescription(),
            onDiscard: SettingsMessage.DiscardedDescription(),
            children: [
              h.input
                .class('ctl max-w-xl')
                .attrs({
                  'aria-label': 'Description',
                  maxlength: String(DESCRIPTION_MAX),
                  placeholder: 'What the app does, in a line',
                })
                .value(description)
                .on('input', ({ value }) => SettingsMessage.EditedDescription({ value })),
            ],
          }),
          SettingCard(h, {
            title: 'Repository',
            description: 'CI deploys are accepted only from this GitHub repository, through GitHub OIDC.',
            note: [
              h.code.class('mono text-[var(--heading)]').children('main'),
              ' deploys to prod; pull requests deploy previews.',
            ],
            changed: repo.trim() !== record.repo,
            invalid: repoBad,
            saving,
            onSave: SettingsMessage.SavedRepo(),
            onDiscard: SettingsMessage.DiscardedRepo(),
            children: [
              h.input
                .class('ctl mono max-w-sm')
                .attrs({
                  'aria-label': 'Repository',
                  autocomplete: 'off',
                  spellcheck: 'false',
                  placeholder: 'owner/name',
                  'aria-invalid': repoBad ? 'true' : undefined,
                })
                .value(repo)
                .on('input', ({ value }) => SettingsMessage.EditedRepo({ value })),
              repoBad ? h.p.class('field-error mt-2').children('A GitHub repository as owner/name.') : null,
            ],
          }),
          OrgCard(h, {
            key: 'org',
            props: { app, org: record.org, owners: record.owners, repo: record.repo, time },
          }),
          directoryPanel(h, summary),
          deletePanel(h, summary, app, time),
        ),
        ConfirmDialog(h, {
          key: 'delete',
          open: model.deleting,
          title: `Delete ${app}?`,
          description:
            "This removes the app's record and can't be undone. Its repository and code are untouched.",
          confirmLabel: 'Delete app',
          danger: true,
          canConfirm: model.typed === app,
          running: h.isRunning(RemoveApp),
          error: model.deleteError,
          onConfirm: SettingsMessage.ClickedConfirmDelete(),
          onClose: SettingsMessage.ClosedDelete(),
          body: [
            h.label.class('field').children(
              h.span
                .class('field-label')
                .children('Type ', h.span.class('mono').children(app), ' to confirm'),
              h.input
                .class('ctl mono')
                .attrs({ autocomplete: 'off', spellcheck: 'false' })
                .value(model.typed)
                .on('input', ({ value }) => SettingsMessage.EditedTyped({ value })),
            ),
          ],
        }),
      ],
    });
  },
});

/**
 * General and Access, as links: each tab is a page of its own, kept in the address. A phone's bar
 * lists them with the section's other pages, so there they're left to it.
 */
const tabsOf = (h: Html.H<Msg>, route: typeof SettingsRoute.Type, tab: typeof SettingsTab.Type) => {
  const here = hereOf(route);
  const app = route.params.app;
  return h.nav
    .class('tabs settings-tabs')
    .attr('aria-label', 'Settings tabs')
    .children(
      [
        { key: 'general' as const, label: 'General', href: settingsHref(app, here) },
        { key: 'access' as const, label: 'Access', href: settingsHref(app, here, 'access') },
      ].map((t) =>
        h.a
          .key(t.key)
          .class('tab')
          .attrs({ href: t.href, 'aria-current': t.key === tab ? 'page' : undefined })
          .children(t.label),
      ),
    );
};

/** The stages that keep the app from being deleted. */
const liveStages = (summary: AppSummary) => summary.stages.filter((s) => s.status !== 'destroyed');

const code = (h: Html.H<Msg>, text: string) => h.code.class('mono text-[var(--heading)]').children(text);

/**
 * Read here, not set: plat.config.ts's `listed` decides, so it changes with a deploy. A protected
 * prod is left out whatever it says.
 */
const directoryPanel = (h: Html.H<Msg>, summary: AppSummary) => {
  const optOut = [code(h, 'listed: false'), ' in ', code(h, 'plat.config.ts')];
  return h.section
    .class('panel setting-card')
    .attr('aria-label', 'Public directory')
    .children(
      h.div
        .class('grid gap-1 px-5 pt-4 pb-4')
        .children(
          h.h2.class('t-heading-s').children('Public directory'),
          h.p
            .class('t-secondary text-pretty')
            .children(
              isProtected(summary.app, 'prod')
                ? ['Not listed: prod is protected, so the directory leaves it out.']
                : summary.listed === undefined
                  ? ["Prod is listed once it's deployed, unless ", ...optOut, ' keeps it out.']
                  : summary.listed
                    ? [
                        "Listed: anyone can read prod's description, address and daily page views at ",
                        Link(h, '/v1/public/apps').class('mono').children('/v1/public/apps'),
                        '. ',
                        ...optOut,
                        ' takes it out.',
                      ]
                    : ['Not listed: ', ...optOut, ' keeps it out.'],
            ),
        ),
    );
};

const deletePanel = (h: Html.H<Msg>, summary: AppSummary, app: AppName, time: TimeSearch) => {
  const live = liveStages(summary);
  return h.section
    .class('panel setting-card')
    .attrs({ 'aria-label': 'Delete app', 'data-danger': '' })
    .children(
      h.div
        .class('grid gap-1 px-5 pt-4 pb-4')
        .children(
          h.h2.class('t-heading-s').children('Delete app'),
          h.p
            .class('t-secondary text-pretty')
            .children(
              live.length > 0
                ? [
                    'Destroy its stages first: ',
                    ...live.flatMap((s, i) => [i > 0 ? ', ' : '', code(h, s.stage).key(s.stage)]),
                    '. Previews can be destroyed on ',
                    Link(h, pageHref(app, 'Deployments', { time })).children('Deployments'),
                    '; prod with ',
                    code(h, 'plat destroy --stage prod --force').class('whitespace-nowrap'),
                    '.',
                  ]
                : ["Removes the app's record. Its repository and code are untouched."],
            ),
        ),
      h.footer.class('panel-footer flex justify-end').children(
        Button(h, { variant: 'danger', size: 's', disabled: live.length > 0 })
          .on('click', SettingsMessage.ClickedDelete())
          .children('Delete app'),
      ),
    );
};
