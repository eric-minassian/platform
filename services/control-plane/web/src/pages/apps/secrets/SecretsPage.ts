/**
 * An app's secrets as the stage in view sees them: its own and the shared
 * ones (all stages), which of them the live deployment declares, and the
 * declared ones nobody has set. Values are write-only: add one, set or
 * replace one, or delete it after confirming; nothing ever reads a value back.
 */
import type { SecretsResponse } from '@ericminassian/platform-core';
import type { StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { type ApiFailure, failureMessage, failureOf } from '#domain/errors';
import { fmtDateTime, relTime, type Tone } from '#domain/format';
import { AddSecret } from '../../../features/secrets/AddSecret.ts';
import { scopeLabel } from '../../../features/secrets/fields.ts';
import { SecretDialog } from '../../../features/secrets/SecretDialog.ts';
import { pageTitle, stageOf } from '../../../links.ts';
import { DeleteSecret, ListSecrets, SecretScope } from '../../../queries/secrets.ts';
import { AppRoute } from '../../../routes.ts';
import { ConfirmDialog } from '../../../ui/Confirm.ts';
import { MenuButton } from '../../../ui/MenuButton.ts';
import { Page } from '../../../ui/Page.ts';
import { Button, EmptyState, Flash, PageHeader, Panel, Skeleton, StatusChip } from '../../../ui/parts.ts';
import { nextSort, Sort, SortHeader, sortedBy } from '../../../ui/table.ts';

const SecretsRoute = AppRoute.subset(['Secrets']);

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
  missing: { tone: 'bad', label: 'Missing' },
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
});
type Msg = typeof SecretsMessage.Type;

export const SecretsPage = Html.component({
  name: 'SecretsPage',
  props: Schema.Struct({ route: SecretsRoute }),
  model: Schema.Struct({
    sort: Schema.NullOr(Sort),
    editing: Schema.NullOr(Schema.Struct({ ...Target.fields, replacing: Schema.Boolean })),
    deleting: Schema.NullOr(Target),
    deleteError: Schema.NullOr(Schema.String),
  }),
  message: SecretsMessage,
  queries: {
    secrets: {
      query: ListSecrets,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
    },
  },
  restore: (model) => ({ ...model, editing: null, deleting: null, deleteError: null }),
}).make({
  init: () => ({ sort: { key: 'name', desc: false }, editing: null, deleting: null, deleteError: null }),
  update: {
    ClickedSort: ($, { key }) => $.evolve({ sort: nextSort($.model.sort, key) }),
    // A declared secret nobody has set is shared unless the dialog says otherwise.
    ClickedSet: ($, { name }) => $.evolve({ editing: { name, scope: 'shared', replacing: false } }),
    PickedAction: ($, { name, scope, value }) =>
      value === 'replace'
        ? $.evolve({ editing: { name, scope, replacing: true } })
        : $.evolve({ deleting: { name, scope }, deleteError: null }),
    ClosedDialog: ($) => $.evolve({ editing: null }),
    SavedSecret: ($, { name, scope }) =>
      $.evolve({ editing: null }).send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: {
          id: `secret:${name}`,
          title: `Saved ${name} for ${scope === 'shared' ? 'all stages' : stageOf($.props.route)}`,
          type: 'success',
        },
      }),
    ClosedDelete: ($) => $.evolve({ deleting: null, deleteError: null }),
    ClickedConfirmDelete: ($) => {
      const deleting = $.model.deleting;
      if (deleting === null) return $.model;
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
      $.evolve({ deleting: null }).send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: { id: `secret-deleted:${name}`, title: `Deleted ${name}`, type: 'success' },
      }),
    FailedDelete: ($, { reason }) => $.evolve({ deleteError: reason }),
  },
  head: ({ props }) => [Head.title(pageTitle('Secrets', props.route))],
  view: (h, model) => {
    const { route } = h.props;
    const app = route.params.app;
    const stage = stageOf(route);
    const result = h.queries.secrets;
    const missing = AsyncResult.isSuccess(result) ? result.value.missing : [];
    const editing = model.editing;
    const deleting = model.deleting;
    return Page(h, {
      children: [
        PageHeader(h, {
          title: 'Secrets',
          description:
            'Write-only: a value is never shown again. Running code picks up a change within about 5 minutes.',
        }),
        missing.length === 0
          ? null
          : Flash(h, {
              tone: 'warn',
              children: [
                `${stage} declares ${missing.length === 1 ? 'a secret' : `${missing.length} secrets`} in `,
                h.code.class('mono').children('plat.config.ts'),
                ` that ${missing.length === 1 ? "isn't" : "aren't"} set: `,
                ...missing.flatMap((m, i) => [i > 0 ? ', ' : '', h.code.key(m).class('mono').children(m)]),
                '.',
              ],
            }),
        AddSecret(h, { key: `add:${stage}`, props: { app, stage } }),
        secretsPanel(h, stage, result, model.sort, h.isRunning(DeleteSecret)),
        editing === null
          ? null
          : SecretDialog(h, {
              key: `set:${editing.scope}:${editing.name}:${editing.replacing}`,
              props: { app, stage, ...editing },
              onEmit: {
                Saved: ({ name, scope }) => SecretsMessage.SavedSecret({ name, scope }),
                Closed: () => SecretsMessage.ClosedDialog(),
              },
            }),
        deleting === null
          ? null
          : ConfirmDialog(h, {
              key: `delete:${deleting.scope}:${deleting.name}`,
              open: true,
              title: `Delete ${deleting.name}?`,
              description:
                deleting.scope === 'shared'
                  ? `Every stage without its own ${deleting.name} loses it.`
                  : `${stage} reads the shared ${deleting.name} instead, if there is one.`,
              confirmLabel: 'Delete secret',
              danger: true,
              running: h.isRunning(DeleteSecret),
              error: model.deleteError,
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
) =>
  Panel(h, {
    title: 'Secrets',
    description: `What ${stage} sees: its own values and the shared ones`,
    flush: true,
    dimmed: AsyncResult.isSuccess(result) && result.waiting,
    children: [
      AsyncResult.match(result, {
        onInitial: () =>
          h.div
            .class('grid gap-3 px-4 pb-4')
            .attr('aria-busy', 'true')
            .children(Array.from({ length: 3 }, (_, i) => Skeleton(h, 'h-6 w-full').key(String(i)))),
        onFailure: () =>
          h.p
            .class('t-secondary px-4 pb-4')
            .attr('role', 'alert')
            .children(
              failureOf(result) === undefined
                ? "The secrets couldn't be read."
                : failureMessage(failureOf(result)!),
            ),
        onSuccess: ({ value }) => {
          const rows = rowsOf(value);
          return rows.length === 0
            ? EmptyState(h, { title: 'No secrets yet', children: ['Add one above.'] })
            : secretsTable(h, stage, sortedBy(rows, sort, valueOf), sort, busy);
        },
      }),
    ],
  });

const secretsTable = (
  h: Html.H<Msg>,
  stage: StageName,
  rows: ReadonlyArray<Row>,
  sort: Sort | null,
  busy: boolean,
) => {
  const header = (label: string, key: string, options: { numeric?: boolean; hidden?: boolean } = {}) =>
    SortHeader(h, { label, key, sort, numeric: options.numeric, onSort: SecretsMessage.ClickedSort({ key }) })
      .key(key)
      .class(options.hidden ? 'max-sm:hidden' : '');
  return h.table
    .class('tbl')
    .attr('aria-label', 'Secrets')
    .children(
      h.thead.children(
        h.tr.children(
          header('Name', 'name'),
          header('Status', 'state'),
          header('Applies to', 'scope', { hidden: true }),
          header('Updated', 'updated', { numeric: true, hidden: true }),
          h.th.key('actions').attr('scope', 'col').children(h.span.class('sr-only').children('Actions')),
        ),
      ),
      h.tbody.children(
        rows.map((r) => {
          const state = STATE[stateOf(r)];
          return h.tr.key(`${r.scope ?? 'missing'}:${r.name}`).children(
            h.td.attr('data-truncate', '').children(
              h.span.class('mono font-semibold').children(r.name),
              // On a phone, where its column is hidden, the scope reads under the name.
              r.scope === undefined
                ? null
                : h.div.class('t-small t-secondary sm:hidden').children(scopeLabel(r.scope, stage)),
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
    },
    onEmit: { Picked: ({ value }) => SecretsMessage.PickedAction({ name: r.name, scope, value }) },
  });
};
