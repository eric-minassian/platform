/**
 * What two stages of an app have apart from their code: their flags and their secrets, side by
 * side. A deployment brings neither along, so Compare lists them beside the commits and the config.
 */
import type { FlagSummary } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { flagValue, pinnedCount, sameFlag } from '#domain/compare';
import { failureOf } from '#domain/errors';
import { flagHref } from '../../links.ts';
import { ListFlags } from '../../queries/flags.ts';
import { ListSecrets } from '../../queries/secrets.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { HeldColumns, heldRows } from '../../ui/held.ts';
import { HelpTip } from '../../ui/HelpTip.ts';
import { Button, Section, SkeletonText, StageName as StageMark, Status } from '../../ui/parts.ts';
import { SecretDialog } from '../secrets/SecretDialog.ts';

/** The stage compared, then the one it's compared with. */
const Stages = { app: AppName, head: StageName, base: StageName };

const Table = <M, R extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly name: string;
    readonly stages: readonly [string, string];
    readonly end: string;
    readonly held: string;
    readonly busy: boolean;
    readonly rows: R;
  },
) =>
  h.div.class('apart').children(
    h.table
      .class('tbl')
      .attrs({ 'aria-label': options.label, 'aria-busy': options.busy ? 'true' : undefined })
      .children(
        HeldColumns(h, { key: options.held, reading: options.busy }),
        h.thead.children(
          h.tr.children(
            h.th.attr('scope', 'col').children(options.name),
            options.stages.map((stage) => h.th.key(stage).attr('scope', 'col').children(StageMark(h, stage))),
            h.th.attr('scope', 'col').children(h.span.class('sr-only').children(options.end)),
          ),
        ),
        h.tbody.children(options.rows),
      ),
  );

const loadingRows = <M>(h: Html.H<M>, held: string, name: string) =>
  heldRows(held, 3).map((room, at) =>
    h.tr
      .key(`loading:${at}`)
      .style(room)
      .children(
        [name, 'Not set', 'Not set', ''].map((text, i) =>
          h.td.key(String(i)).children(text === '' ? null : SkeletonText(h, text)),
        ),
      ),
  );

export const FlagsApart = Html.component({
  name: 'FlagsApart',
  props: Schema.Struct(Stages),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    // Neither stage's are ever drawn under another's name.
    head: {
      query: ListFlags,
      dropPrevious: true,
      args: ({ props: { app, head } }) => ({ app, stage: head }),
    },
    base: {
      query: ListFlags,
      dropPrevious: true,
      args: ({ props: { app, base } }) => ({ app, stage: base }),
    },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { app, head: headStage, base: baseStage } = h.props;
    const { head, base } = h.queries;
    const held = `apart-flags:${app}/${headStage}/${baseStage}`;
    const failure = failureOf(head) ?? failureOf(base);
    const read = AsyncResult.isSuccess(head) && AsyncResult.isSuccess(base);
    if (!read && failure !== undefined)
      return Section(h, {
        title: 'Flags',
        children: [
          ErrorState(h, {
            key: 'failed',
            props: { title: 'Couldn’t load the flags', failure, inline: true },
          }),
        ],
      });
    const rows = read ? flagRows(head.value.flags, base.value.flags) : [];
    if (read && rows.length === 0)
      return Section(h, {
        title: 'Flags',
        children: [h.p.class('t-secondary').children('Neither stage has flags.')],
      });
    const same = rows.filter((row) => row.same).length;
    return Section(h, {
      title: 'Flags',
      note: read ? `${rows.length - same} differ · ${same} the same` : undefined,
      children: [
        Table(h, {
          label: 'Flags on both stages',
          held,
          name: 'Flag',
          stages: [headStage, baseStage],
          end: 'Whether they differ',
          busy: !read,
          rows: read
            ? rows.map((row) =>
                h.tr
                  .key(row.name)
                  .attr('data-differs', row.same ? undefined : '')
                  .children(
                    h.td.children(
                      h.a
                        .class('apart-name mono')
                        .attr('href', flagHref(app, { stage: headStage, time: {} }, row.name))
                        .children(row.name),
                    ),
                    [row.head, row.base].map((flag, i) =>
                      h.td
                        .key(String(i))
                        .children(
                          flagValue(flag?.state),
                          pinnedCount(flag?.state) === 0
                            ? null
                            : h.span.class('t-secondary').children(` · ${pinnedCount(flag?.state)} pinned`),
                        ),
                    ),
                    h.td
                      .class('apart-end')
                      .children(
                        row.same
                          ? h.span.class('t-secondary').children('Same')
                          : h.span.class('apart-differs').children('Differs'),
                      ),
                  ),
              )
            : loadingRows(h, held, 'source-health'),
        }),
      ],
    });
  },
});

const flagRows = (head: ReadonlyArray<FlagSummary>, base: ReadonlyArray<FlagSummary>) =>
  [...new Set([...head, ...base].map((flag) => flag.name))]
    .toSorted((a, b) => a.localeCompare(b))
    .map((name) => {
      const pair = [head, base].map((flags) => flags.find((flag) => flag.name === name));
      return { name, head: pair[0], base: pair[1], same: sameFlag(pair[0]?.state, pair[1]?.state) };
    });

const SecretsApartMessage = UiSchema.TaggedEnum({
  ClickedSet: { stage: StageName, name: Schema.String },
  Saved: {},
  Closed: {},
});

export const SecretsApart = Html.component({
  name: 'SecretsApart',
  props: Schema.Struct(Stages),
  model: Schema.Struct({
    /** The secret being set. Closed, it stays while its dialog fades out. */
    setting: Schema.NullOr(Schema.Struct({ stage: StageName, name: Schema.String })),
    open: Schema.Boolean,
    /** A new dialog each time: its form starts empty. */
    opened: Schema.Finite,
  }),
  message: SecretsApartMessage,
  restore: false,
  queries: {
    head: {
      query: ListSecrets,
      dropPrevious: true,
      args: ({ props: { app, head } }) => ({ app, stage: head }),
    },
    base: {
      query: ListSecrets,
      dropPrevious: true,
      args: ({ props: { app, base } }) => ({ app, stage: base }),
    },
  },
}).make({
  init: () => ({ setting: null, open: false, opened: 0 }),
  update: {
    ClickedSet: ($, { stage, name }) =>
      $.evolve({ setting: () => ({ stage, name }), open: true, opened: $.model.opened + 1 }),
    Closed: ($) => $.evolve({ open: false }),
    Saved: ($) =>
      $.evolve({ open: false }).send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: {
          id: 'set-secret',
          title: `Set ${$.model.setting?.name ?? 'the secret'} on ${$.model.setting?.stage ?? 'its stage'}`,
          type: 'success',
        },
      }),
  },
  view: (h, model) => {
    const { app, head: headStage, base: baseStage } = h.props;
    const { head, base } = h.queries;
    const held = `apart-secrets:${app}/${headStage}/${baseStage}`;
    const failure = failureOf(head) ?? failureOf(base);
    const read = AsyncResult.isSuccess(head) && AsyncResult.isSuccess(base);
    if (!read && failure !== undefined)
      return Section(h, {
        title: 'Secrets',
        children: [
          ErrorState(h, {
            key: 'failed',
            props: { title: 'Couldn’t load the secrets', failure, inline: true },
          }),
        ],
      });
    const sides = read
      ? [
          { stage: headStage, ...head.value },
          { stage: baseStage, ...base.value },
        ]
      : [];
    const names = [
      ...new Set(sides.flatMap((side) => [...side.declared, ...side.secrets.map((secret) => secret.name)])),
    ].toSorted((a, b) => a.localeCompare(b));
    if (read && names.length === 0)
      return Section(h, {
        title: 'Secrets',
        children: [h.p.class('t-secondary').children('Neither stage has secrets.')],
      });
    const buttonId = (stage: string, name: string) => h.id('set-secret', `${stage}:${name}`);
    return Section(h, {
      title: 'Secrets',
      count: read ? names.length : undefined,
      note: HelpTip(h, {
        key: 'help',
        props: { label: 'About secrets', text: 'Only their names are compared. Values are write-only.' },
      }),
      children: [
        Table(h, {
          label: 'Secrets on both stages',
          held,
          name: 'Secret',
          stages: [headStage, baseStage],
          end: 'Actions',
          busy: !read,
          rows: read
            ? names.map((name) => {
                const lacking = sides.filter((side) => side.missing.includes(name));
                return h.tr.key(name).children(
                  h.td.children(h.span.class('apart-name mono').children(name)),
                  sides.map((side) =>
                    h.td
                      .key(side.stage)
                      .children(
                        side.missing.includes(name)
                          ? Status(h, 'warn', 'Missing')
                          : side.secrets.some((secret) => secret.name === name)
                            ? Status(h, 'ok', 'Set')
                            : h.span.class('t-secondary').children('Not set'),
                      ),
                  ),
                  h.td.class('apart-end').children(
                    lacking.map(({ stage }) =>
                      Button(h, { size: 's', icon: 'key-round' })
                        .key(stage)
                        .attrs({
                          id: buttonId(stage, name),
                          'aria-haspopup': 'dialog',
                          'aria-label': `Set ${name} on ${stage}`,
                        })
                        .on('click', SecretsApartMessage.ClickedSet({ stage, name }))
                        .children('Set', h.span.class('apart-on').children(` on ${stage}`)),
                    ),
                  ),
                );
              })
            : loadingRows(h, held, 'RANKING_KEY'),
        }),
        model.setting === null
          ? null
          : SecretDialog(h, {
              key: `set:${model.opened}`,
              props: {
                open: model.open,
                app,
                stage: model.setting.stage,
                name: model.setting.name,
                returnTo: buttonId(model.setting.stage, model.setting.name),
              },
              onEmit: {
                Saved: () => SecretsApartMessage.Saved(),
                Closed: () => SecretsApartMessage.Closed(),
              },
            }),
      ],
    });
  },
});
