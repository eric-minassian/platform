/**
 * An app's record, as two pages the navigation lists under Settings (with
 * Secrets), in one reading column. General: its description and the repository
 * CI may deploy it from, each saved on its own; the org whose members manage
 * it, which its owners can move it out of; whether the public directory lists
 * it, which plat.config.ts decides; and deleting it, which removes only that
 * record, only once no stage is left, and asks for the app's name first.
 * Access: who may open its stages. While the record is read, the cards are
 * drawn as they will be, what the record says held by shimmers; the Access card
 * as this browser last saw it, when it has.
 */
import {
  AppAccess,
  type AppSummary,
  OPEN_ACCESS,
  platformNames,
  REPO_PATTERN,
} from '@ericminassian/platform-core';
import type { AppName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { failureMessage } from '#domain/errors';
import { isProtected } from '#domain/status';
import type { TimeSearch } from '#domain/time';
import { AccessCard, PROTECT_CHOICES } from '../../../features/access/AccessCard.ts';
import { OrgCard } from '../../../features/settings/OrgCard.ts';
import { pageHref, pageTitle, timeOf } from '../../../links.ts';
import { GetAppSummary } from '../../../queries/apps.ts';
import { stageMemory } from '../../../queries/remembered.ts';
import { RemoveApp, UpdateApp } from '../../../queries/settings.ts';
import { AppRoute } from '../../../routes.ts';
import { ConfirmDialog } from '../../../ui/Confirm.ts';
import { Page } from '../../../ui/Page.ts';
import { Button, Link, PageHeader, Skeleton, SkeletonText } from '../../../ui/parts.ts';
import { SettingCard } from '../../../ui/SettingCard.ts';

const SettingsRoute = AppRoute.subset(['Settings']);

/** The server cuts longer descriptions to this length. */
const DESCRIPTION_MAX = 200;

/** What the Access card showed of an app: its next load draws the card so until the record is read. */
const AccessShown = Schema.Struct({
  org: Schema.String,
  owners: Schema.Array(Schema.String),
  access: AppAccess,
});
type AccessShown = typeof AccessShown.Type;
const accessMemory = stageMemory('access', AccessShown);

const RememberAccess = Command.make(
  'RememberAccess',
  { args: { app: Schema.String, shown: AccessShown } },
  ({ app, shown }) => accessMemory.write(app, shown),
);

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
  /** The record was read: what its Access card shows is remembered for the next load. */
  ReadRecord: {},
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
    /** What the Access card showed of the app when this browser last saw it. */
    remembered: Schema.NullOr(AccessShown),
  }),
  message: SettingsMessage,
  queries: {
    summary: {
      query: GetAppSummary,
      args: ({ props }) => ({ app: props.route.params.app }),
      onChange: (result) => (AsyncResult.isSuccess(result) ? SettingsMessage.ReadRecord() : undefined),
    },
  },
  restore: (model) => ({ ...model, deleting: false, typed: '', deleteError: null }),
}).make({
  init: ({ props }) => ({
    description: null,
    repo: null,
    deleting: false,
    typed: '',
    deleteError: null,
    remembered: accessMemory.read(props.route.params.app),
  }),
  update: {
    ReadRecord: ($) => {
      if (!AsyncResult.isSuccess($.queries.summary)) return $.model;
      const { org, owners, access } = $.queries.summary.value.app;
      const shown: AccessShown = { org, owners, access: access ?? OPEN_ACCESS };
      return JSON.stringify(shown) === JSON.stringify($.model.remembered)
        ? $.model
        : $.evolve({ remembered: shown }).run(
            RememberAccess.make({ app: $.props.route.params.app, shown }).pipe(Command.asNoop),
          );
    },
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
        toast(what === 'description' ? 'Description saved' : 'Repository saved', 'success'),
      ),
    ClickedDelete: ($) => {
      const summary = AsyncResult.isSuccess($.queries.summary) ? $.queries.summary.value : undefined;
      return summary === undefined || liveStages(summary).length > 0
        ? $.model
        : $.evolve({ deleting: true, typed: '', deleteError: null });
    },
    // A refusal was for the name as it was: editing it clears the refusal.
    EditedTyped: ($, { value }) => $.evolve({ typed: value, deleteError: null }),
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
    const header = PageHeader(h, {
      title: tab === 'access' ? 'Access' : 'General',
      description:
        tab === 'access'
          ? `Who can open the stages of ${app}.`
          : `The record of ${app}: what it is, where it deploys from and which org manages it.`,
    });
    const result = h.queries.summary;
    const fixed = app === platformNames.controlPlaneApp;
    // The layout says when the app couldn't be read. Until it's read, the cards are drawn in their
    // shapes, out of reach until they can be used.
    if (!AsyncResult.isSuccess(result)) {
      const remembered = model.remembered;
      return Page(h, {
        children: [
          header,
          h.div
            .class('reading grid gap-5')
            .attrs({ 'aria-busy': 'true', inert: '' })
            .children(
              tab !== 'access'
                ? generalLoading(h, app, time, remembered)
                : remembered === null
                  ? accessLoading(h, fixed)
                  : AccessCard(h, {
                      key: 'access',
                      props: {
                        app,
                        org: remembered.org,
                        owners: remembered.owners,
                        access: remembered.access,
                        fixed,
                      },
                    }),
            ),
        ],
      });
    }
    const summary = result.value;
    const record = summary.app;
    if (tab === 'access') {
      return Page(h, {
        children: [
          header,
          h.div.class('reading grid gap-5').children(
            AccessCard(h, {
              key: 'access',
              props: {
                app,
                org: record.org,
                owners: record.owners,
                access: record.access ?? OPEN_ACCESS,
                fixed,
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
        header,
        h.div.class('reading grid gap-5').children(
          SettingCard(h, {
            ...DESCRIPTION_CARD,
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
            ...REPO_CARD,
            note: repoNote(h),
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
            props: { app, record: { org: record.org, owners: record.owners, repo: record.repo }, time },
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
          typed: {
            name: app,
            value: model.typed,
            onInput: (value) => SettingsMessage.EditedTyped({ value }),
          },
          running: h.isRunning(RemoveApp),
          error: model.deleteError,
          onConfirm: SettingsMessage.ClickedConfirmDelete(),
          onClose: SettingsMessage.ClosedDelete(),
        }),
      ],
    });
  },
});

const DESCRIPTION_CARD = {
  title: 'Description',
  description: "What the app does, in a line. It shows under the app's name in the list of apps.",
};

const REPO_CARD = {
  title: 'Repository',
  description: 'CI deploys are accepted only from this GitHub repository, through GitHub OIDC.',
};

const repoNote = (h: Html.H<Msg>) => [
  h.code.class('mono text-[var(--heading)]').children('main'),
  ' deploys to prod; pull requests deploy previews.',
];

/** A field while its value is read: the field's box, a shimmer where its text will be. */
const fieldLoading = (h: Html.H<Msg>, width: string, text: string) =>
  h.div.class(`ctl ${width} flex items-center`).children(Skeleton(h, `h-3 ${text}`));

/**
 * General's cards while the record is read, each as tall as it will be: the fields' boxes, the
 * org held by a shimmer, and the directory's and delete's sentences by shimmers of their likeliest
 * words (a listed prod, unless this browser last saw prod protected; stages left to destroy).
 */
const generalLoading = (h: Html.H<Msg>, app: AppName, time: TimeSearch, remembered: AccessShown | null) => {
  // Never sent: nothing in these cards can be changed or saved yet.
  const none = SettingsMessage.DiscardedDescription();
  const card = { changed: false, invalid: false, saving: false, onSave: none, onDiscard: none };
  return [
    SettingCard(h, {
      ...DESCRIPTION_CARD,
      ...card,
      note: [`Up to ${DESCRIPTION_MAX} characters.`],
      children: [fieldLoading(h, 'max-w-xl', 'w-64')],
    }),
    SettingCard(h, {
      ...REPO_CARD,
      ...card,
      note: repoNote(h),
      children: [fieldLoading(h, 'max-w-sm', 'w-32')],
    }),
    OrgCard(h, { key: 'org', props: { app, record: null, time } }),
    directoryPanel(h, undefined, remembered !== null && isProtected(remembered, 'prod')),
    deletePanel(h, undefined, app, time),
  ];
};

/** The Access card while the record is read, on a first visit: its choices, none of them taken yet. */
const accessLoading = (h: Html.H<Msg>, fixed: boolean) =>
  h.section
    .class('panel setting-card')
    .attr('aria-label', 'Access')
    .children(
      h.div.class('setting-card-body').children(
        h.h2.class('t-heading-s').children('Access'),
        h.p
          .class('t-secondary text-pretty')
          .children(
            SkeletonText(
              h,
              "Which of the app's stages only some people can open. Members of its org and platform admins always get in.",
            ),
          ),
        h.div.class('mt-3 grid gap-3').children(
          PROTECT_CHOICES.map((c) =>
            h.div
              .key(c.value)
              .class('grid gap-0.5')
              .children(
                h.label
                  .class('choice')
                  .children(h.input.class('check').attrs({ type: 'radio' }).disabled(true), c.label),
                h.p.class('t-small t-secondary pl-6 text-pretty').children(c.detail),
              ),
          ),
        ),
      ),
      h.footer
        .class('panel-footer flex flex-wrap items-center gap-2')
        .children(
          h.span
            .class('t-small t-secondary min-w-0 flex-1')
            .children(
              fixed
                ? "The console is the platform's own app: only platform members sign in to it."
                : 'Saving signs everyone out of protected stages until they sign in again.',
            ),
          Button(h, { variant: 'primary', size: 's', disabled: true }).children('Save'),
        ),
    );

const PROTECTED_PROD = 'Not listed: prod is protected, so the directory leaves it out.';

/** The stages that keep the app from being deleted. */
const liveStages = (summary: AppSummary) => summary.stages.filter((s) => s.status !== 'destroyed');

const code = (h: Html.H<Msg>, text: string) => h.code.class('mono text-[var(--heading)]').children(text);

/**
 * Read here, not set: plat.config.ts's `listed` decides, so it changes with a deploy. A protected
 * prod is left out whatever it says.
 */
const directoryPanel = (h: Html.H<Msg>, summary: AppSummary | undefined, protectedProd = false) => {
  const optOut = [code(h, 'listed: false'), ' in ', code(h, 'plat.config.ts')];
  return h.section
    .class('panel setting-card')
    .attr('aria-label', 'Public directory')
    .children(
      h.div
        .class('setting-card-body')
        .children(
          h.h2.class('t-heading-s').children('Public directory'),
          h.p
            .class('t-secondary text-pretty')
            .children(
              summary === undefined
                ? SkeletonText(
                    h,
                    protectedProd
                      ? PROTECTED_PROD
                      : "Listed: anyone can read prod's description, address and daily page views at /v1/public/apps. listed: false in plat.config.ts takes it out.",
                  )
                : isProtected(summary.app, 'prod')
                  ? [PROTECTED_PROD]
                  : summary.listed === undefined
                    ? ["Prod is listed once it's deployed, unless ", ...optOut, ' keeps it out.']
                    : summary.listed
                      ? [
                          "Listed: anyone can read prod's description, address and daily page views at ",
                          Link(h, '/v1/public/apps', { server: true })
                            .class('mono')
                            .children('/v1/public/apps'),
                          '. ',
                          ...optOut,
                          ' takes it out.',
                        ]
                      : ['Not listed: ', ...optOut, ' keeps it out.'],
            ),
        ),
    );
};

const deletePanel = (h: Html.H<Msg>, summary: AppSummary | undefined, app: AppName, time: TimeSearch) => {
  const live = summary === undefined ? [] : liveStages(summary);
  return h.section
    .class('panel setting-card')
    .attrs({ 'aria-label': 'Delete app', 'data-danger': '' })
    .children(
      h.div
        .class('setting-card-body')
        .children(
          h.h2.class('t-heading-s').children('Delete app'),
          h.p
            .class('t-secondary text-pretty')
            .children(
              summary === undefined
                ? SkeletonText(
                    h,
                    'Destroy its stages first: prod. Previews can be destroyed on Deployments; prod with plat destroy --stage prod --force.',
                  )
                : live.length > 0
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
        Button(h, { variant: 'danger', size: 's', disabled: summary === undefined || live.length > 0 })
          .on('click', SettingsMessage.ClickedDelete())
          .children('Delete app'),
      ),
    );
};
