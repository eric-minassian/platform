/**
 * An app's secrets as the stage in view sees them: its own and the shared
 * ones (all stages), which of them the live deployment declares, and the
 * declared ones nobody has set. Values are write-only: add one, set or
 * replace one, or delete it after confirming; nothing ever reads a value back.
 */
import type { SecretsResponse } from '@ericminassian/platform-core';
import type { StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Subscription, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { type ApiFailure, failureMessage, failureOf } from '#domain/errors';
import { fmtDateTime, relTime, type Tone } from '#domain/format';
import { AddSecret } from '../../../features/secrets/AddSecret.ts';
import { scopeLabel } from '../../../features/secrets/fields.ts';
import { SecretDialog } from '../../../features/secrets/SecretDialog.ts';
import { pageTitle, stageOf } from '../../../links.ts';
import { stageMemory } from '../../../queries/remembered.ts';
import { DeleteSecret, ListSecrets, SecretScope } from '../../../queries/secrets.ts';
import { AppRoute } from '../../../routes.ts';
import { ConfirmDialog } from '../../../ui/Confirm.ts';
import { ErrorState } from '../../../ui/ErrorState.ts';
import { MenuButton } from '../../../ui/MenuButton.ts';
import { Page } from '../../../ui/Page.ts';
import {
  Button,
  EmptyLoading,
  EmptyState,
  Ghost,
  HeldRoom,
  PageHeader,
  Panel,
  Skeleton,
  SkeletonText,
  StatusChip,
} from '../../../ui/parts.ts';
import { nextSort, Sort, SortHeader, sortedBy } from '../../../ui/table.ts';

const SecretsRoute = AppRoute.subset(['Secrets']);

/**
 * What the table listed last time, by app and stage: its secrets, and how many of them are declared
 * and missing, whose rows take a second line. Its next load draws rows of those shapes.
 */
const Listed = Schema.Struct({ rows: Schema.Finite, missing: Schema.Finite });
type Listed = typeof Listed.Type;
const listedMemory = stageMemory('secrets', Listed);
const listedKey = (app: string, stage: StageName) => `${app}/${stage}`;
/** Past a few screens' rows, loading ones are only work. */
const MOST_ROWS_LOADING = 30;

const RememberListed = Command.make(
  'RememberSecrets',
  { args: { key: Schema.String, listed: Listed } },
  ({ key, listed }) => listedMemory.write(key, listed),
);

/** A secret that's set, or one the live deployment declares that isn't (no scope). */
interface Row {
  readonly name: string;
  readonly scope: SecretScope | undefined;
  readonly declared: boolean;
  readonly updatedAt: string | undefined;
}

type State = 'set' | 'unused' | 'missing';

const STATE: Record<State, { readonly tone: Tone; readonly label: string }> = {
  set: { tone: 'ok', label: 'Set' },
  unused: { tone: 'muted', label: 'Not declared' },
  // Amber: a value to set, not a failure.
  missing: { tone: 'warn', label: 'Missing' },
};
const stateOf = (r: Row): State => (r.scope === undefined ? 'missing' : r.declared ? 'set' : 'unused');

const rowsOf = (d: SecretsResponse): ReadonlyArray<Row> => [
  ...d.missing.map((name) => ({ name, scope: undefined, declared: true, updatedAt: undefined })),
  ...d.secrets.map((s) => ({
    name: s.name,
    scope: s.scope,
    declared: d.declared.includes(s.name),
    updatedAt: s.updatedAt,
  })),
];

const valueOf = (r: Row, key: string): string => {
  switch (key) {
    case 'state':
      return stateOf(r);
    case 'scope':
      return r.scope ?? '';
    case 'updated':
      return r.updatedAt ?? '';
    default:
      return r.name;
  }
};

/** A set secret's ··· menu, by id: a dialog one of its entries opens hands focus back to it. */
const menuId = (h: Html.H<Msg>, scope: SecretScope, name: string) => h.id('secret-menu', `${scope}:${name}`);

/** A secret the dialog sets or replaces, or the page asks about deleting. */
const Target = Schema.Struct({ name: Schema.String, scope: SecretScope });

const SecretsMessage = UiSchema.TaggedEnum({
  ClickedSort: { key: Schema.String },
  ClickedSet: { name: Schema.String },
  PickedAction: { name: Schema.String, scope: SecretScope, value: Schema.String },
  ClosedDialog: {},
  SavedSecret: { name: Schema.String, scope: SecretScope },
  ClickedConfirmDelete: {},
  ClosedDelete: {},
  DeletedSecret: { name: Schema.String },
  FailedDelete: { reason: Schema.String },
  ReadRemembered: { key: Schema.String, listed: Schema.NullOr(Listed) },
  ChangedSecrets: {},
});
type Msg = typeof SecretsMessage.Type;

export const SecretsPage = Html.component({
  name: 'SecretsPage',
  props: Schema.Struct({ route: SecretsRoute }),
  model: Schema.Struct({
    sort: Schema.NullOr(Sort),
    /** The secret the set dialog is for; kept as it closes, so it fades out with its words. */
    editing: Schema.NullOr(Schema.Struct({ ...Target.fields, replacing: Schema.Boolean })),
    editOpen: Schema.Boolean,
    /** How many times the set dialog opened: each opening starts a fresh form, while the last fades out. */
    opened: Schema.Finite,
    /** The secret a delete is asked about; kept as the question closes, past the secret. */
    deleting: Schema.NullOr(Target),
    deleteOpen: Schema.Boolean,
    deleteError: Schema.NullOr(Schema.String),
    /** What this browser remembers the table listing (`key`: its app and stage). */
    remembered: Schema.NullOr(Schema.Struct({ key: Schema.String, listed: Listed })),
  }),
  message: SecretsMessage,
  queries: {
    secrets: {
      query: ListSecrets,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
      onChange: () => SecretsMessage.ChangedSecrets(),
    },
  },
  restore: (model) => ({
    ...model,
    editing: null,
    editOpen: false,
    deleting: null,
    deleteOpen: false,
    deleteError: null,
  }),
}).make({
  // What the table listed last time, read before the first paint so its loading rows are as many.
  init: ({ props }) => {
    const key = listedKey(props.route.params.app, stageOf(props.route));
    const listed = listedMemory.read(key);
    return {
      sort: { key: 'name', desc: false },
      editing: null,
      editOpen: false,
      opened: 0,
      deleting: null,
      deleteOpen: false,
      deleteError: null,
      remembered: listed === null ? null : { key, listed },
    };
  },
  subscriptions: ({ props }) => [
    Subscription.make('remembered', listedKey(props.route.params.app, stageOf(props.route)), (key) =>
      Stream.fromEffect(
        Effect.sync(() => SecretsMessage.ReadRemembered({ key, listed: listedMemory.read(key) })),
      ),
    ),
  ],
  update: {
    ClickedSort: ($, { key }) => $.evolve({ sort: nextSort($.model.sort, key) }),
    // A declared secret nobody has set is shared unless the dialog says otherwise.
    ClickedSet: ($, { name }) =>
      $.evolve({
        editing: { name, scope: 'shared', replacing: false },
        editOpen: true,
        opened: $.model.opened + 1,
      }),
    PickedAction: ($, { name, scope, value }) =>
      value === 'replace'
        ? $.evolve({ editing: { name, scope, replacing: true }, editOpen: true, opened: $.model.opened + 1 })
        : $.evolve({ deleting: { name, scope }, deleteOpen: true, deleteError: null }),
    ClosedDialog: ($) => $.evolve({ editOpen: false }),
    SavedSecret: ($, { name, scope }) =>
      $.evolve({ editOpen: false }).send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: {
          id: `secret:${name}`,
          title: `Saved ${name} for ${scope === 'shared' ? 'all stages' : stageOf($.props.route)}`,
          type: 'success',
        },
      }),
    ClosedDelete: ($) => $.evolve({ deleteOpen: false, deleteError: null }),
    ClickedConfirmDelete: ($) => {
      const deleting = $.model.deleting;
      if (deleting === null || !$.model.deleteOpen) return $.model;
      const { name, scope } = deleting;
      return $.evolve({ deleteError: null }).run(
        DeleteSecret.make({ app: $.props.route.params.app, stage: stageOf($.props.route), name, scope }).pipe(
          Command.match({
            onSuccess: () => SecretsMessage.DeletedSecret({ name }),
            onFailure: (failure) => SecretsMessage.FailedDelete({ reason: failureMessage(failure) }),
          }),
        ),
      );
    },
    DeletedSecret: ($, { name }) =>
      $.evolve({ deleteOpen: false }).send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: { id: `secret-deleted:${name}`, title: `Deleted ${name}`, type: 'success' },
      }),
    FailedDelete: ($, { reason }) => $.evolve({ deleteError: reason }),
    ReadRemembered: ($, { key, listed }) =>
      listed === null || $.model.remembered?.key === key
        ? $.model
        : $.evolve({ remembered: { key, listed } }),
    // A load's answer: how many secrets it lists, and how many of them are missing.
    ChangedSecrets: ($) => {
      const result = $.queries.secrets;
      if (!AsyncResult.isSuccess(result) || result.waiting) return $.model;
      const key = listedKey($.props.route.params.app, stageOf($.props.route));
      const listed = { rows: rowsOf(result.value).length, missing: result.value.missing.length };
      const was = $.model.remembered;
      return was?.key === key && was.listed.rows === listed.rows && was.listed.missing === listed.missing
        ? $.model
        : $.evolve({ remembered: { key, listed } }).run(
            RememberListed.make({ key, listed }).pipe(Command.asNoop),
          );
    },
  },
  head: ({ props }) => [Head.title(pageTitle('Secrets', props.route))],
  view: (h, model) => {
    const { route } = h.props;
    const app = route.params.app;
    const stage = stageOf(route);
    const result = h.queries.secrets;
    const editing = model.editing;
    const deleting = model.deleting;
    const remembered = model.remembered?.key === listedKey(app, stage) ? model.remembered.listed : null;
    return Page(h, {
      children: [
        PageHeader(h, {
          title: 'Secrets',
          description:
            'Write-only: a value is never shown again. Running code picks up a change within about 5 minutes.',
        }),
        // Settings' reading column, as General and Access have it. A declared secret nobody has set
        // says so in its own row, not in a notice over the form that would land after it's in use.
        h.div
          .class('reading grid gap-5')
          .children(
            AddSecret(h, { key: `add:${stage}`, props: { app, stage } }),
            secretsPanel(h, stage, result, model.sort, h.isRunning(DeleteSecret), remembered),
          ),
        editing === null
          ? null
          : SecretDialog(h, {
              key: `set:${model.opened}`,
              props: {
                open: model.editOpen,
                app,
                stage,
                ...editing,
                ...(editing.replacing ? { returnTo: menuId(h, editing.scope, editing.name) } : {}),
              },
              onEmit: {
                Saved: ({ name, scope }) => SecretsMessage.SavedSecret({ name, scope }),
                Closed: () => SecretsMessage.ClosedDialog(),
              },
            }),
        deleting === null
          ? null
          : ConfirmDialog(h, {
              key: `delete:${deleting.scope}:${deleting.name}`,
              open: model.deleteOpen,
              title: `Delete ${deleting.name}?`,
              description:
                deleting.scope === 'shared'
                  ? `Every stage without its own ${deleting.name} loses it.`
                  : `${stage} reads the shared ${deleting.name} instead, if there is one.`,
              confirmLabel: 'Delete secret',
              danger: true,
              running: h.isRunning(DeleteSecret),
              error: model.deleteError,
              returnTo: menuId(h, deleting.scope, deleting.name),
              onConfirm: SecretsMessage.ClickedConfirmDelete(),
              onClose: SecretsMessage.ClosedDelete(),
            }),
      ],
    });
  },
});

const secretsPanel = (
  h: Html.H<Msg>,
  stage: StageName,
  result: AsyncResult.AsyncResult<SecretsResponse, ApiFailure>,
  sort: Sort | null,
  busy: boolean,
  remembered: Listed | null,
) =>
  Panel(h, {
    title: 'Secrets',
    description: `What ${stage} sees: its own values and the shared ones`,
    flush: true,
    dimmed: AsyncResult.isSuccess(result) && result.waiting,
    children: [
      AsyncResult.match(result, {
        onInitial: () => loading(h, stage, sort, busy, remembered),
        // In the room the table took while it was read, so the card keeps its height around it.
        onFailure: () =>
          HeldRoom(
            h,
            [loading(h, stage, sort, busy, remembered)],
            [
              ErrorState(h, {
                key: 'error:result',
                props: {
                  title: "Couldn't load the secrets",
                  inline: true,
                  ...(failureOf(result) === undefined ? {} : { failure: failureOf(result)! }),
                },
              }),
            ],
          ),
        onSuccess: ({ value }) => {
          const rows = rowsOf(value);
          return rows.length === 0
            ? EmptyState(h, { icon: 'key', title: 'No secrets yet', children: ['Add one above.'] })
            : secretsTable(h, stage, sortedBy(rows, sort, valueOf), sort, busy);
        },
      }),
    ],
  });

/** The secrets while they're read: the empty state's place if there were none last time. */
const loading = (
  h: Html.H<Msg>,
  stage: StageName,
  sort: Sort | null,
  busy: boolean,
  remembered: Listed | null,
) =>
  remembered?.rows === 0
    ? EmptyLoading(h, { body: 'Add one above.' })
    : secretsTable(h, stage, remembered, sort, busy);

/**
 * The secrets, or (`Listed`, or `null` when nothing is remembered) their table while it's read: its
 * header over rows of shimmers.
 */
const secretsTable = (
  h: Html.H<Msg>,
  stage: StageName,
  rows: ReadonlyArray<Row> | Listed | null,
  sort: Sort | null,
  busy: boolean,
) => {
  const read = rows === null || !Array.isArray(rows) ? null : (rows as ReadonlyArray<Row>);
  // The narrow columns have widths of their own, so the header stands where it will when the rows
  // land rather than following what's in them; the name takes the rest.
  const header = (
    label: string,
    key: string,
    options: { numeric?: boolean; hidden?: boolean; width?: string } = {},
  ) =>
    SortHeader(h, { label, key, sort, numeric: options.numeric, onSort: SecretsMessage.ClickedSort({ key }) })
      .key(key)
      .class(options.hidden ? 'max-sm:hidden' : '', options.width ?? '');
  return h.table
    .class('tbl')
    .attrs({ 'aria-label': 'Secrets', 'aria-busy': read === null ? 'true' : undefined })
    .children(
      h.thead.children(
        h.tr.children(
          header('Name', 'name'),
          header('Status', 'state', { width: 'w-32' }),
          header('Applies to', 'scope', { hidden: true, width: 'w-32' }),
          header('Updated', 'updated', { numeric: true, hidden: true, width: 'w-26' }),
          h.th.key('actions').attr('scope', 'col').children(h.span.class('sr-only').children('Actions')),
        ),
      ),
      h.tbody.children(
        read === null
          ? loadingRows(h, rows as Listed | null)
          : read.map((r) => {
              const state = STATE[stateOf(r)];
              return h.tr.key(`${r.scope ?? 'missing'}:${r.name}`).children(
                h.td.attr('data-truncate', '').children(
                  h.span.class('mono font-semibold').children(r.name),
                  r.scope === undefined
                    ? // What "Missing" means: the live deployment asks for it, and nothing answers. It
                      // wraps in a phone's narrow column rather than cutting the file's name.
                      h.div
                        .class('t-small t-secondary whitespace-normal')
                        .children('Declared in ', h.code.class('mono').children('plat.config.ts'))
                    : // On a phone, where its column is hidden, the scope reads under the name.
                      h.div.class('t-small t-secondary sm:hidden').children(scopeLabel(r.scope, stage)),
                ),
                h.td.class('whitespace-nowrap').children(StatusChip(h, state.tone, state.label)),
                h.td
                  .class('max-sm:hidden whitespace-nowrap')
                  .children(
                    r.scope === undefined
                      ? h.span.class('t-secondary').children('—')
                      : scopeLabel(r.scope, stage),
                  ),
                h.td
                  .class('t-secondary max-sm:hidden')
                  .attrs({
                    'data-numeric': '',
                    title: r.updatedAt === undefined ? undefined : fmtDateTime(r.updatedAt),
                  })
                  .children(r.updatedAt === undefined ? '—' : relTime(r.updatedAt)),
                h.td.class('w-0 py-0 whitespace-nowrap text-right').children(rowAction(h, r, busy)),
              );
            }),
      ),
    );
};

/**
 * Rows as tall as the secrets' will be, as many as last time (three, the first time), a shimmer in
 * each column a row fills. A missing secret's row, missing ones first, has its "Declared in" line
 * and its Set button; a set one has its scope's line under its name on a phone.
 */
const loadingRows = (h: Html.H<Msg>, listed: Listed | null) =>
  Array.from(
    { length: listed === null ? 3 : Math.max(1, Math.min(listed.rows, MOST_ROWS_LOADING)) },
    (_, i) => {
      const missing = i < (listed?.missing ?? 0);
      return h.tr
        .key(String(i))
        .attr('aria-hidden', 'true')
        .children(
          h.td.children(
            h.div.class('flex h-[18px] items-center').children(Skeleton(h, 'h-3.5 w-32')),
            missing
              ? h.div
                  .class('t-small whitespace-normal')
                  .children(
                    SkeletonText(h, 'Declared in '),
                    h.code.class('mono').children(SkeletonText(h, 'plat.config.ts')),
                  )
              : h.div.class('flex h-4 items-center sm:hidden').children(Skeleton(h, 'h-2.5 w-20')),
          ),
          h.td.children(
            missing
              ? Ghost(h, 'rounded-full', [StatusChip(h, STATE.missing.tone, STATE.missing.label)])
              : Ghost(h, 'rounded-full', [StatusChip(h, STATE.set.tone, STATE.set.label)]),
          ),
          h.td.class('max-sm:hidden').children(Skeleton(h, 'h-3.5 w-20')),
          h.td.class('max-sm:hidden').attr('data-numeric', '').children(Skeleton(h, 'ml-auto h-3.5 w-14')),
          h.td
            .class('w-0 py-0')
            .children(
              missing
                ? Ghost(h, 'rounded-md', [Button(h, { size: 's' }).children('Set')])
                : h.div.class('size-7'),
            ),
        );
    },
  );

/** A missing secret is set; one that's set has its value replaced, or is deleted. */
const rowAction = (h: Html.H<Msg>, r: Row, busy: boolean) => {
  const scope = r.scope;
  if (scope === undefined) {
    return Button(h, { size: 's' })
      .attr('aria-label', `Set ${r.name}`)
      .on('click', SecretsMessage.ClickedSet({ name: r.name }))
      .children('Set');
  }
  return MenuButton(h, {
    key: `menu:${scope}:${r.name}`,
    props: {
      entries: [
        { value: 'replace', label: 'Replace value', icon: 'edit' },
        { value: 'delete', label: 'Delete', icon: 'remove', danger: true, separated: true },
      ],
      look: 'icon',
      icon: 'ellipsis',
      label: `Actions for ${r.name}`,
      align: 'end',
      disabled: busy,
      id: menuId(h, scope, r.name),
    },
    onEmit: { Picked: ({ value }) => SecretsMessage.PickedAction({ name: r.name, scope, value }) },
  });
};
