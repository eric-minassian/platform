/**
 * Settings › Secrets: every secret on every stage, in one table: set, missing where a stage's code
 * asks for one nothing set, whose value and since when. A cell opens a form under its row to set,
 * replace or delete the value there; one can also be added by name, before any code declares it.
 * Values are write-only: nothing ever reads one back, and what's typed goes with the page.
 */
import {
  type AppSummary,
  ENV_NAME_PATTERN,
  PROD_STAGE,
  type SecretsResponse,
} from '@ericminassian/platform-core';
import { type AppName, StageName as StageNameSchema } from '@ericminassian/platform-core/platform-api';
import { Option, Redacted, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, UiSchema, type View } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { stagesUp } from '#domain/deployments';
import { failureMessage, failureOf } from '#domain/errors';
import { agoFormat } from '#domain/format';
import { isMissing, type SecretCell, type SecretRow, secretRows, valueOf } from '#domain/secrets';
import { GetAppSummary } from '../../queries/apps.ts';
import { stageMemory } from '../../queries/remembered.ts';
import { DeleteSecret, ListSecrets, PutSecret } from '../../queries/secrets.ts';
import { AppRoute } from '../../routes.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { Diff } from '../../ui/Diff.ts';
import { ErrorState, UnreadCell } from '../../ui/ErrorState.ts';
import { Segments } from '../../ui/Filters.ts';
import { heldHeights, HoldsHeights } from '../../ui/held.ts';
import { MenuButton } from '../../ui/MenuButton.ts';
import { PageBody } from '../../ui/Page.ts';
import {
  Button,
  EmptyLoading,
  EmptyState,
  Flash,
  Section,
  SkeletonText,
  StageName as StageMark,
  StagePill,
  Status,
} from '../../ui/parts.ts';
import { ReviewDialog } from '../../ui/Review.ts';
import { actorShort } from '../deployments/parts.ts';
import { listed } from '../settings/DeleteApp.ts';
import { SettingMeta, SettingsColumn } from '../settings/rows.ts';
import { AddSecretValidation, EMPTY_VALUE, MASKED, SecretInput, SecretValue, ValueInput } from './fields.ts';

const SettingsRoute = AppRoute.subset(['Settings']);

/** What the table showed last time, by app: its columns, and whether it had rows at all. */
const Remembered = Schema.Struct({ stages: Schema.Array(Schema.String), rows: Schema.Finite });
const matrixMemory = stageMemory('secrets-matrix', Remembered);

const RememberMatrix = Command.make(
  'RememberSecretsMatrix',
  { args: { app: Schema.String, shown: Remembered } },
  ({ app, shown }) => matrixMemory.write(app, shown),
);

/** Where a value applies when it isn't one stage: every stage without its own. No stage has this name. */
const EVERY = '*';

/** Stages side by side; with more, each secret is a card with a line per stage, as on a phone. */
const COLUMNS_MAX = 3;

const Editing = Schema.Struct({
  /** The secret; null is a new one, named in the form. */
  name: Schema.NullOr(Schema.String),
  /** The stage whose cell opened it; a new one's has none. */
  cell: Schema.NullOr(Schema.String),
  /** The stage it's set for, or `EVERY`. */
  target: Schema.String,
});

/** What a review asks about, as it stood when it opened: it closes with the same words the write changed. */
const Asked = Schema.Struct({
  what: Schema.Literals(['put', 'delete']),
  name: Schema.String,
  target: Schema.String,
  /** The value it writes over: when it was set and by whom. */
  was: Schema.NullOr(Schema.String),
  /** The issues it resolves, by their titles. */
  fixes: Schema.Array(Schema.String),
});
type Asked = typeof Asked.Type;

const SecretsMessage = UiSchema.TaggedEnum({
  ReadSecrets: {},
  ClickedAdd: {},
  ClickedCell: { name: Schema.String, stage: Schema.String },
  EditedName: { value: Schema.String },
  EditedValue: { value: SecretValue },
  ToggledShown: {},
  PickedTarget: { target: Schema.String },
  ClickedCancel: {},
  Submitted: {},
  Confirmed: {},
  ClosedReview: {},
  ClickedDelete: {},
  EditedTyped: { value: Schema.String },
  ConfirmedDelete: {},
  Saved: { title: Schema.String },
  Failed: { reason: Schema.String },
});
type Msg = typeof SecretsMessage.Type;
type H = Html.H<Msg>;

const CellButton = Html.ref('SecretCell', 'button');
const AddButton = Html.ref('SecretAdd', 'button');
const NameInput = Html.ref('SecretName', 'input');

const blank = (name: string) => AddSecretValidation.init({ name, value: EMPTY_VALUE });

const CLOSED = { editing: null, shown: false, asked: null, asking: false, typed: '', error: null } as const;

export const Secrets = Html.component({
  name: 'Secrets',
  props: Schema.Struct({ route: SettingsRoute }),
  model: Schema.Struct({
    editing: Schema.NullOr(Editing),
    form: AddSecretValidation.State,
    shown: Schema.Boolean,
    asked: Schema.NullOr(Asked),
    asking: Schema.Boolean,
    typed: Schema.String,
    error: Schema.NullOr(Schema.String),
    remembered: Schema.NullOr(Remembered),
  }),
  message: SecretsMessage,
  // Optional only for `Router.prefetch` (`ConsoleProvider`): its walk renders this view without them.
  reads: { prefs: { owner: ConsoleKey, optional: true } },
  queries: {
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
    secrets: {
      queryMany: ListSecrets,
      args: ({ props, queries }) =>
        AsyncResult.isSuccess(queries.summary)
          ? stagesOf(queries.summary.value).map((stage) => ({
              app: props.route.params.app,
              stage: StageNameSchema.make(stage),
            }))
          : [],
      onChange: () => SecretsMessage.ReadSecrets(),
    },
  },
  // A value typed isn't kept past the page it was typed on.
  restore: false,
}).make({
  init: ({ props }) => ({
    ...CLOSED,
    form: blank(''),
    remembered: matrixMemory.read(props.route.params.app),
  }),
  update: {
    ReadSecrets: ($) => {
      const { summary, secrets } = $.queries;
      if (!AsyncResult.isSuccess(summary)) return $.model;
      const read = answersOf(secrets);
      const stages = stagesOf(summary.value);
      if (read.size < stages.length) return $.model;
      const shown = { stages, rows: secretRows(read).length };
      return $.run(RememberMatrix.make({ app: $.props.route.params.app, shown }).pipe(Command.asNoop));
    },
    ClickedAdd: ($) =>
      $.evolve({
        ...CLOSED,
        editing: { name: null, cell: null, target: EVERY },
        form: () => blank(''),
      }).run(HtmlCommand.Focus.make({ ref: NameInput }).pipe(Command.asNoop)),
    ClickedCell: ($, { name, stage }) => {
      const open = $.model.editing;
      // The button that opened the form closes it.
      if (open?.name === name && open.cell === stage) return $.evolve({ ...CLOSED, form: () => blank('') });
      const cell = secretRows(answersOf($.queries.secrets))
        .find((row) => row.name === name)
        ?.cells.get(stage);
      // A value every stage shares stays shared when it's replaced.
      const target =
        cell !== undefined && cell.own === undefined && cell.shared !== undefined ? EVERY : stage;
      return $.evolve({
        ...CLOSED,
        editing: { name, cell: stage, target },
        form: () => blank(name),
      }).run(HtmlCommand.Focus.make({ ref: SecretInput }).pipe(Command.asNoop));
    },
    EditedName: ($, { value }) => $.evolve({ form: AddSecretValidation.change('name', value.toUpperCase()) }),
    EditedValue: ($, { value }) => $.evolve({ form: AddSecretValidation.change('value', value) }),
    ToggledShown: ($) => $.evolve({ shown: !$.model.shown }),
    PickedTarget: ($, { target }) =>
      $.model.editing === null ? $.model : $.evolve({ editing: { ...$.model.editing, target } }),
    ClickedCancel: ($) => {
      const { editing } = $.model;
      if (editing === null) return $.model;
      return $.evolve({ ...CLOSED, form: () => blank('') }).run(
        HtmlCommand.Focus.make({
          ref:
            editing.name === null || editing.cell === null
              ? AddButton
              : CellButton.at(cellKey(editing.name, editing.cell)),
        }).pipe(Command.asNoop),
      );
    },
    Submitted: ($) =>
      Option.match(AddSecretValidation.validate($.model.form).value, {
        onNone: () => $.evolve({ form: () => AddSecretValidation.submit($.model.form) }),
        onSome: ({ name, value }) =>
          $.model.editing === null || name === '' || Redacted.value(value) === ''
            ? $.model
            : $.evolve({
                asked: askedOf('put', name, $.model.editing.target, $.queries.secrets, $.reads.prefs?.utc),
                asking: true,
                error: null,
              }),
      }),
    ClosedReview: ($) => $.evolve({ asking: false, typed: '' }),
    Confirmed: ($) => {
      const { asked } = $.model;
      const { app } = $.props.route.params;
      return asked === null
        ? $.evolve({ asking: false })
        : Option.match(AddSecretValidation.validate($.model.form).value, {
            onNone: () => $.evolve({ asking: false }),
            onSome: ({ value }) => {
              const { name, target, was } = asked;
              return $.evolve({ error: null }).run(
                PutSecret.make({ app, name, value, ...where(target) }).pipe(
                  Command.match({
                    onSuccess: () =>
                      SecretsMessage.Saved({
                        title: `${was === null ? 'Set' : 'Replaced'} ${name} ${onWhat(target)}`,
                      }),
                    onFailure: (failure) => SecretsMessage.Failed({ reason: failureMessage(failure) }),
                  }),
                  Command.afterRefetch('5 seconds'),
                ),
              );
            },
          });
    },
    ClickedDelete: ($) => {
      const { editing } = $.model;
      return editing === null || editing.name === null
        ? $.model
        : $.evolve({
            asked: askedOf('delete', editing.name, editing.target, $.queries.secrets, $.reads.prefs?.utc),
            asking: true,
            typed: '',
            error: null,
          });
    },
    EditedTyped: ($, { value }) => $.evolve({ typed: value, error: null }),
    ConfirmedDelete: ($) => {
      const { asked, typed } = $.model;
      if (asked === null || typed.trim() !== asked.name) return $.model;
      const { name, target } = asked;
      return $.evolve({ error: null }).run(
        DeleteSecret.make({ app: $.props.route.params.app, name, ...where(target) }).pipe(
          Command.match({
            onSuccess: () => SecretsMessage.Saved({ title: `Deleted ${name} ${onWhat(target)}` }),
            onFailure: (failure) => SecretsMessage.Failed({ reason: failureMessage(failure) }),
          }),
          Command.afterRefetch('5 seconds'),
        ),
      );
    },
    // The form goes, and the value typed in it. Focus goes on to the cell it wrote, which "Add secret"
    // has just made; a secret deleted and not declared has none left.
    Saved: ($, { title }) => {
      const { asked, editing } = $.model;
      const cells = secretRows(answersOf($.queries.secrets)).find((row) => row.name === asked?.name)?.cells;
      const stage = [editing?.cell, asked?.target, cells?.keys().next().value].find(
        (each) => each != null && cells?.has(each) === true,
      );
      return $.evolve({ editing: null, shown: false, asking: false, typed: '', form: () => blank('') })
        .send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: { id: `secret:${title}`, title, type: 'success' },
        })
        .run(
          HtmlCommand.Focus.make({
            ref: asked == null || stage == null ? AddButton : CellButton.at(cellKey(asked.name, stage)),
          }).pipe(Command.asNoop),
        );
    },
    Failed: ($, { reason }) => $.evolve({ error: reason }),
  },
  view: (h, model) => {
    const { app } = h.props.route.params;
    const { summary, secrets } = h.queries;
    const record = AsyncResult.isSuccess(summary) ? summary.value : undefined;
    const undeployed = record !== undefined && stagesUp(record).length === 0;
    const stages = record === undefined ? (model.remembered?.stages ?? [PROD_STAGE]) : stagesOf(record);
    const read = answersOf(secrets);
    const failed = secrets.filter(
      ({ result }) => AsyncResult.isFailure(result) && !read.has(resultStage(result, secrets)),
    );
    const reading = failureOf(summary) === undefined && read.size + failed.length < stages.length;
    const rows = secretRows(read);
    const { editing } = model;
    const declared = rows.filter((row) => row.declared).length;
    const missing = rows.filter((row) => [...row.cells.values()].some(isMissing)).length;
    const when = agoFormat(h.reads.prefs?.utc === true);
    const failure =
      failureOf(summary) ?? secrets.map(({ result }) => failureOf(result)).find((f) => f !== undefined);
    const empty = !reading && failure === undefined && rows.length === 0;
    const wide = stages.length <= COLUMNS_MAX;
    return PageBody(h, {
      children: SettingsColumn(h, [
        Section(h, {
          title: 'Secrets',
          note: SettingMeta(h, {
            held: `secrets:${app}`,
            usual: '2 declared · 1 missing on a stage',
            words: reading
              ? undefined
              : failure !== undefined
                ? null
                : declared === 0
                  ? 'none declared'
                  : `${declared} declared${missing === 0 ? '' : ` · ${missing} missing on a stage`}`,
            help: {
              label: 'About secrets',
              text: 'Declared in plat.config.ts. Values are write-only and never shown. Running code picks up a change within about 5 minutes; nothing is redeployed.',
            },
          }),
          end: [
            Button(h, { size: 's', icon: 'plus' })
              .ref(AddButton)
              .attr('aria-expanded', editing !== null && editing.name === null ? 'true' : 'false')
              .on('click', () =>
                editing !== null && editing.name === null
                  ? SecretsMessage.ClickedCancel()
                  : SecretsMessage.ClickedAdd(),
              )
              .children('Add secret'),
          ],
          children: [
            editing !== null && editing.name === null
              ? h.div
                  .key('adding')
                  .class('table-frame set-adding')
                  .children(editor(h, app, stages, model, rows, when))
              : null,
            reading
              ? model.remembered?.rows === 0
                ? h.div
                    .key('reading')
                    .class('table-frame')
                    .children(EmptyLoading(h, { body: NONE_BODY }))
                : table(h, stages, wide, loading(h, app, stages, wide)).attr('aria-busy', 'true')
              : empty
                ? h.div
                    .key('empty')
                    .class('table-frame')
                    .children(
                      EmptyState(h, {
                        icon: 'key-round',
                        title: undeployed ? 'No secrets declared' : 'No secrets yet',
                        children: [NONE_BODY],
                      }),
                    )
                : rows.length === 0
                  ? null
                  : table(
                      h,
                      stages,
                      wide,
                      rows.flatMap((row) => [
                        secretRow(h, row, stages, read, editing, when),
                        ...(editing !== null && editing.name === row.name
                          ? [
                              h.tr
                                .key(`edit:${row.name}`)
                                .class('secrets-edit')
                                .children(
                                  h.td
                                    .attr('colspan', String(stages.length + 1))
                                    .children(editor(h, app, stages, model, rows, when)),
                                ),
                            ]
                          : []),
                      ]),
                    ).onMount(
                      HoldsHeights({ key: `${app}/secrets`, parts: 'tbody > tr:not(.secrets-edit)' }),
                    ),
            failure === undefined
              ? null
              : ErrorState(h, {
                  key: 'failed',
                  props: {
                    title:
                      failureOf(summary) !== undefined || rows.length === 0
                        ? 'Couldn’t load the secrets'
                        : `Couldn’t load the secrets of ${listed(failed.map(({ args }) => args.stage))}`,
                    failure,
                    inline: true,
                  },
                }),
          ],
        }).class('set-section'),
        model.asked === null ? null : review(h, app, stages, model, model.asked, rows),
      ]),
    });
  },
});

const NONE_BODY = 'Secrets declared in plat.config.ts appear here after a deploy.';

const cellKey = (name: string, stage: string) => `${name}:${stage}`;
const cellId = (name: string, stage: string) => `secret-${name}-${stage}`;

/** The stages an app's secrets are read on: those up; prod before the first deploy. */
const stagesOf = (summary: AppSummary): ReadonlyArray<string> => {
  const up = stagesUp(summary).map((each) => each.stage);
  return up.length === 0 ? [PROD_STAGE] : up;
};

type Answers = ReadonlyArray<{
  readonly args: { readonly stage: string };
  readonly result: AsyncResult.AsyncResult<SecretsResponse, unknown>;
}>;

const answersOf = (all: Answers): ReadonlyMap<string, SecretsResponse> =>
  new Map(
    all.flatMap(({ args, result }) =>
      AsyncResult.isSuccess(result) ? [[args.stage, result.value] as const] : [],
    ),
  );

const resultStage = (result: Answers[number]['result'], all: Answers): string =>
  all.find((each) => each.result === result)?.args.stage ?? '';

/** Where a write goes, as the API takes it: a shared one still names a stage, which it ignores. */
const where = (target: string) => ({
  stage: StageNameSchema.make(target === EVERY ? PROD_STAGE : target),
  scope: target === EVERY ? ('shared' as const) : ('stage' as const),
});

const onWhat = (target: string) => (target === EVERY ? 'for every stage' : `on ${target}`);

type When = ReturnType<typeof agoFormat>;

interface SetBy {
  readonly updatedAt?: string | undefined;
  readonly updatedBy?: string | undefined;
}
const setAt = ({ updatedAt }: SetBy, when: When) => (updatedAt === undefined ? '' : when(updatedAt));
const setBy = ({ updatedBy }: SetBy) => (updatedBy === undefined ? '' : `by ${actorShort(updatedBy)}`);
const setWords = (value: SetBy, when: When) => [setAt(value, when), setBy(value)].filter(Boolean).join(' ');

const table = <C extends View.Children<Msg>>(h: H, stages: ReadonlyArray<string>, wide: boolean, rows: C) =>
  h.div
    .key('table')
    .class('table-frame set-table')
    .children(
      h.table
        .class('tbl secrets')
        .attrs({ 'aria-label': 'Secrets', 'data-cards': wide ? undefined : '' })
        .children(
          h.thead.children(
            h.tr.children(
              h.th.attr('scope', 'col').children('Secret'),
              stages.map((stage) => h.th.key(stage).attr('scope', 'col').children(StageMark(h, stage))),
            ),
          ),
          h.tbody.children(rows),
        ),
    );

const loading = (h: H, app: string, stages: ReadonlyArray<string>, wide: boolean) =>
  (heldHeights(`${app}/secrets`) ?? (wide ? [undefined, undefined] : [])).map((height, i) =>
    h.tr
      .key(String(i))
      .style({ height: height === undefined ? undefined : `${height}px` })
      .children(
        h.td
          .class('secrets-name')
          .children(
            h.span.class('mono font-medium').children(SkeletonText(h, 'FEED_TOKEN')),
            h.div.class('set-sub').children(SkeletonText(h, 'Read access to the feeds')),
          ),
        stages.map((stage) =>
          h.td
            .key(stage)
            .class('secrets-cell')
            .children(
              h.span.class('secrets-stage').children(StagePill(h, stage)),
              h.div.children(
                SkeletonText(h, 'Set'),
                h.div.class('set-sub').children(SkeletonText(h, 'Dec 14, 12:48 by demo')),
              ),
            ),
        ),
      ),
  );

const secretRow = (
  h: H,
  row: SecretRow,
  stages: ReadonlyArray<string>,
  read: ReadonlyMap<string, SecretsResponse>,
  editing: typeof Editing.Type | null,
  when: When,
) =>
  h.tr.key(row.name).children(
    h.td
      .class('secrets-name')
      .children(
        h.span.class('mono font-medium').children(row.name),
        row.description !== undefined
          ? h.div.class('set-sub').children(row.description)
          : row.declared
            ? null
            : h.div.class('set-sub').children('Not declared by any stage'),
      ),
    stages.map((stage) => {
      const cell = row.cells.get(stage);
      const open = editing !== null && editing.name === row.name && editing.cell === stage;
      const lead = h.span.class('secrets-stage').children(StagePill(h, stage));
      if (cell === undefined)
        return h.td
          .key(stage)
          .class('secrets-cell')
          .children(lead, read.has(stage) ? null : UnreadCell(h, `Couldn’t load the secrets of ${stage}`));
      const value = valueOf(cell);
      const verb = value === undefined ? 'Set' : 'Replace';
      return h.td
        .key(stage)
        .class('secrets-cell')
        .attrs({
          'data-missing': isMissing(cell) ? '' : undefined,
          'data-unset': value === undefined ? '' : undefined,
          'data-open': open ? '' : undefined,
        })
        .children(
          lead,
          h.div.children(...standing(h, cell, when)),
          Button(h, { size: 'xs', variant: 'link' })
            .id(cellId(row.name, stage))
            .ref(CellButton.at(cellKey(row.name, stage)))
            .attrs({
              'aria-expanded': open ? 'true' : 'false',
              'aria-label': `${verb} ${row.name} on ${stage}`,
            })
            .on('click', SecretsMessage.ClickedCell({ name: row.name, stage }))
            .children(verb),
        );
    }),
  );

/** How a secret stands on a stage, and under it whose value it reads or why it should have one. */
const standing = (h: H, cell: SecretCell, when: When) => {
  const value = valueOf(cell);
  const sub = <C extends View.Children<Msg>>(children: C) => h.div.class('set-sub').children(children);
  if (value === undefined)
    return cell.declared
      ? [Status(h, 'warn', 'Missing'), sub(['Declared in ', h.span.class('mono').children('plat.config.ts')])]
      : [Status(h, 'muted', 'Not set', { muted: true }), sub(['Not declared here'])];
  const said = setWords(value, when);
  return [
    Status(h, 'ok', 'Set'),
    sub([
      value.scope === 'shared'
        ? h.span.key('shared').attr('title', 'One value for every stage without its own').children('Shared')
        : said === ''
          ? 'This stage’s own'
          : null,
      value.scope === 'shared' && said !== '' ? ' · ' : null,
      `${setAt(value, when)} `,
      // A name with a hyphen doesn't break at it; the longest ends in an ellipsis at its column's edge.
      h.span.key('by').class('set-nowrap secrets-by').attr('title', setBy(value)).children(setBy(value)),
    ]),
  ];
};

type Model = {
  readonly editing: typeof Editing.Type | null;
  readonly form: typeof AddSecretValidation.State.Type;
  readonly shown: boolean;
  readonly asked: Asked | null;
  readonly asking: boolean;
  readonly typed: string;
  readonly error: string | null;
};

/** The form that sets, replaces or deletes one: under its row, or over the table for a new one. */
const editor = (
  h: H,
  app: string,
  stages: ReadonlyArray<string>,
  model: Model,
  rows: ReadonlyArray<SecretRow>,
  when: When,
) => {
  const editing = model.editing!;
  const { fields } = AddSecretValidation.validate(model.form);
  const { target } = editing;
  const name = fields.name.value;
  const error = (field: (typeof fields)[keyof typeof fields]) =>
    field._tag === 'Invalid' ? field.errors[0] : undefined;
  const nameError = error(fields.name);
  const was = writtenOver(rows, name, target);
  const why = !ENV_NAME_PATTERN.test(name)
    ? 'Name the secret first'
    : Redacted.value(fields.value.value) === ''
      ? 'Paste the value first'
      : error(fields.value);
  const choices = [
    ...(editing.cell === null ? stages : [editing.cell]).map((stage) => ({
      value: stage,
      label: stage,
      stage: true,
    })),
    { value: EVERY, label: 'Every stage' },
  ];
  const errorId = h.id('error');
  return h.form
    .class('set-editor')
    .attrs({
      novalidate: '',
      'aria-label':
        editing.name === null ? 'Add a secret' : `${was === undefined ? 'Set' : 'Replace'} ${name}`,
    })
    .on('submit', () => (why === undefined ? SecretsMessage.Submitted() : undefined))
    .on('keydown', ({ key }) => (key === 'Escape' ? SecretsMessage.ClickedCancel() : undefined))
    .children(
      h.div.class('set-editor-head').children(
        editing.name === null
          ? h.span.class('font-medium').children('Add a secret for')
          : h.span
              .class('font-medium')
              .children(
                was === undefined ? 'Set ' : 'Replace ',
                h.span.class('mono').children(name),
                target === EVERY ? ' for' : ' on',
              ),
        choices.length <= COLUMNS_MAX + 1
          ? Segments(h, {
              label: 'Applies to',
              value: target,
              choices,
              onPick: (value) => SecretsMessage.PickedTarget({ target: value }),
            }).attr('data-size', 's')
          : MenuButton(h, {
              key: 'target',
              props: {
                look: 'button',
                size: 's',
                text: target === EVERY ? 'Every stage' : target,
                stage: target !== EVERY,
                label: `Applies to: ${target === EVERY ? 'every stage' : target}`,
                entries: choices.map((choice) => ({ ...choice, selected: choice.value === target })),
              },
              onEmit: { Picked: ({ value }) => SecretsMessage.PickedTarget({ target: value }) },
            }),
        h.span
          .class('set-aside')
          .children(
            was === undefined
              ? 'write-only: the value is never shown again'
              : `replaces the value set ${setWords(was, when)}`,
          ),
      ),
      h.div.class('set-inline set-editor-fields').children(
        editing.name === null
          ? h.input
              .key('name')
              .ref(NameInput)
              .class('ctl mono set-editor-name')
              .attrs({
                'data-size': 's',
                'aria-label': 'Name',
                placeholder: 'STRIPE_KEY',
                autocomplete: 'off',
                autocapitalize: 'characters',
                spellcheck: 'false',
                'aria-invalid': nameError === undefined ? undefined : 'true',
                'aria-describedby': nameError === undefined ? undefined : errorId,
              })
              .value(name)
              .on('input', ({ value }) => SecretsMessage.EditedName({ value }))
          : null,
        ValueInput(h, {
          id: h.id('value'),
          name: editing.name === null ? 'Value' : `Value of ${name}`,
          placeholder: 'Paste the value',
          value: fields.value.value,
          shown: model.shown,
          error: error(fields.value),
          describedBy: errorId,
          disabled: h.isRunning(PutSecret),
          small: true,
          onInput: (value) => SecretsMessage.EditedValue({ value }),
          onToggle: SecretsMessage.ToggledShown(),
        }),
        Button(h, { size: 's', variant: 'link' })
          .on('click', SecretsMessage.ClickedCancel())
          .children('Cancel'),
        Button(h, { size: 's', variant: 'primary', type: 'submit', disabled: why !== undefined })
          .id(REVIEW)
          .attrs({ title: why, 'aria-description': why })
          .children('Review'),
      ),
      nameError === undefined && error(fields.value) === undefined
        ? null
        : h.p
            .id(errorId)
            .class('field-error')
            .children(nameError ?? error(fields.value)!),
      h.div
        .class('set-editor-foot')
        .children(
          h.span
            .class('set-sub')
            .children(
              'Or from a terminal: ',
              h.span
                .class('mono')
                .children(
                  `plat secrets set ${name === '' ? 'NAME' : name} ${
                    target === EVERY ? '--shared' : `--stage ${target}`
                  }${editing.name === null ? ` --app ${app}` : ''}`,
                ),
            ),
          editing.name === null || was === undefined
            ? null
            : Button(h, { size: 's', variant: 'link' })
                .id(DELETE)
                .class('set-editor-delete')
                .on('click', SecretsMessage.ClickedDelete())
                .children('Delete this value'),
        ),
    );
};

const REVIEW = 'secret-review';
const DELETE = 'secret-delete';

/** The value a write to `target` replaces, from the rows: that stage's own, or the shared one. */
const writtenOver = (rows: ReadonlyArray<SecretRow>, name: string, target: string) => {
  const cells = [...(rows.find((row) => row.name === name)?.cells.values() ?? [])];
  return target === EVERY
    ? cells.find((cell) => cell.shared !== undefined)?.shared
    : cells.find((cell) => cell.stage === target)?.own;
};

const askedOf = (
  what: Asked['what'],
  name: string,
  target: string,
  answers: Answers,
  utc: boolean | undefined,
): Asked => {
  const rows = secretRows(answersOf(answers));
  const was = writtenOver(rows, name, target);
  const cells = [...(rows.find((row) => row.name === name)?.cells.values() ?? [])];
  return {
    what,
    name,
    target,
    was: was === undefined ? null : `set ${setWords(was, agoFormat(utc === true))}`.trim(),
    fixes: cells
      .filter((cell) => isMissing(cell) && (target === EVERY || cell.stage === target))
      .map((cell) => `${name} isn’t set on ${cell.stage}`),
  };
};

const review = (
  h: H,
  app: AppName,
  stages: ReadonlyArray<string>,
  model: Model,
  asked: Asked,
  rows: ReadonlyArray<SecretRow>,
) => {
  const { name, target, was, fixes } = asked;
  const cells = [...(rows.find((row) => row.name === name)?.cells.values() ?? [])];
  const own = stages.filter((stage) => cells.some((cell) => cell.stage === stage && cell.own !== undefined));
  /** The stages that read the value every stage shares: all but those with their own. */
  const readers = stages.filter((stage) => !own.includes(stage));
  const shared = {
    open: model.asking,
    where:
      target === EVERY
        ? { app, ...(readers.includes(PROD_STAGE) ? { prod: 'reads the value every stage shares' } : {}) }
        : { app, stage: StageNameSchema.make(target) },
    target: ['secret ', h.span.class('mono').children(name)],
    error: model.error,
    returnTo: asked.what === 'delete' ? DELETE : REVIEW,
    onClose: SecretsMessage.ClosedReview(),
  };
  const reach =
    target !== EVERY
      ? `${target} only`
      : own.length === 0
        ? 'every stage'
        : `every stage; ${listed(own)} ${own.length === 1 ? 'keeps its' : 'keep their'} own`;
  if (asked.what === 'put')
    return ReviewDialog(h, {
      ...shared,
      key: 'put',
      title: `${was === null ? 'Set' : 'Replace'} ${name} ${onWhat(target)}`,
      body: [
        Diff(h, {
          head: name,
          icon: 'key-round',
          end: reach,
          lines: [
            { kind: 'removed', field: 'value', value: was ?? 'not set', prose: true },
            { kind: 'added', field: 'value', value: MASKED },
          ],
        }),
        fixes.length === 0
          ? null
          : Flash(h, {
              tone: 'ok',
              children: [
                `Resolves the ${fixes.length === 1 ? 'issue' : 'issues'} `,
                h.b.children(
                  fixes.length > 2 ? `${fixes[0]!} and ${fixes.length - 1} more` : fixes.join(' and '),
                ),
                '.',
              ],
            }),
      ],
      confirmLabel: was === null ? 'Set secret' : 'Replace secret',
      running: h.isRunning(PutSecret),
      onConfirm: SecretsMessage.Confirmed(),
    });
  const falls = target !== EVERY && cells.some((cell) => cell.stage === target && cell.shared !== undefined);
  const lose = target === EVERY ? readers : [target];
  const asks = lose.filter((stage) => cells.some((cell) => cell.stage === stage && cell.declared));
  return ReviewDialog(h, {
    ...shared,
    key: 'delete',
    title: `Delete ${name} ${onWhat(target)}`,
    body: [
      Diff(h, {
        head: name,
        icon: 'key-round',
        end: reach,
        lines: [{ kind: 'removed', field: 'value', value: was ?? 'set', prose: true }],
      }),
      h.p
        .class('set-note')
        .children(
          falls
            ? `${target} reads the value every stage shares instead. This one can’t be brought back.`
            : asks.length > 0
              ? `${listed(asks)} ${asks.length === 1 ? 'declares' : 'declare'} it: the code there finds nothing until it’s set again. The value can’t be brought back.`
              : 'No stage’s code asks for it. The value can’t be brought back.',
        ),
    ],
    typed: { name, value: model.typed, onInput: (value) => SecretsMessage.EditedTyped({ value }) },
    danger: true,
    confirmLabel: 'Delete secret',
    running: h.isRunning(DeleteSecret),
    onConfirm: SecretsMessage.ConfirmedDelete(),
  });
};
