/**
 * A deployment in its stage's list: what it was (id, message, commit, branch, who, when, how long
 * it built), what it changed in the config, and what going live did to 5xx and p95. The whole row
 * is a link to its page; its menu reads its logs, visits it, compares it, or rolls the stage to it.
 */
import { DeploymentRecord, wentLive } from '@ericminassian/platform-core';
import { AppName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, UiSchema } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { CHANGE_SIGN, CHANGE_WORD, changeName, changeValue } from '#domain/config-changes';
import { deploymentTitle } from '#domain/deployments';
import { failureOf } from '#domain/errors';
import { agoFormat, momentFormat } from '#domain/format';
import { impactFigures, impactNote, noImpactReason } from '#domain/impact';
import { compareHref, deploymentHref, Here, logsHref } from '../../links.ts';
import { GetImpact } from '../../queries/deployments.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { CopyText } from '../../ui/clipboard.ts';
import { failureReason } from '../../ui/ErrorState.ts';
import { awaited, sectionRoom } from '../../ui/held.ts';
import { Icon } from '../../ui/Icon.ts';
import { MenuButton, type MenuEntry } from '../../ui/MenuButton.ts';
import { Badge, Skeleton } from '../../ui/parts.ts';
import { LinkItem, plain, RowControls } from '../../ui/rows.ts';
import { ActorName, deploymentName, DeploymentStatusMark, inProgress, RefMark, tookOf } from './parts.ts';

const DeploymentLink = Html.ref('DeploymentLink', 'a');

const RowMessage = UiSchema.TaggedEnum({
  FollowedLink: {},
  PickedAction: { value: Schema.String },
  CopiedId: { ok: Schema.Boolean },
});

export const DeploymentRowEvents = UiSchema.TaggedEnum({
  /** Its page is opening: the list marks it for when you come back. */
  Opened: { id: Schema.String },
  AskedRollback: { id: Schema.String },
});

/** The most changes a row names; the rest are counted, and on its page. */
const CHIPS = 4;

export const DeploymentRow = Html.component({
  name: 'DeploymentRow',
  props: Schema.Struct({
    app: AppName,
    /** Its stage and the window, which its links keep. */
    here: Here,
    deployment: DeploymentRecord,
    /** What its list keeps its rows' heights under. */
    held: Schema.String,
    /** What its stage serves now, which it's compared with; absent before anything is live. */
    live: Schema.optional(Schema.String),
    /** It's later than what its stage serves: it would be rolled forward to. */
    ahead: Schema.Boolean,
    /** What prod serves, which a preview's is compared with. */
    prod: Schema.optional(Schema.String),
    /** Its stage is gone: nothing to visit or roll back. */
    destroyed: Schema.Boolean,
    /** The one whose page was open last. */
    opened: Schema.Boolean,
    /** It lands with the focus: the first of what "Show more" brought. */
    focused: Schema.Boolean,
  }),
  model: Schema.Null,
  message: RowMessage,
  events: DeploymentRowEvents,
  reads: { prefs: { owner: ConsoleKey, optional: true } },
  queries: {
    impact: {
      query: GetImpact,
      args: ({ props }) => (wentLive(props.deployment) ? { id: props.deployment.id } : undefined),
    },
  },
}).make({
  init: ($) =>
    $.props.focused
      ? $.set(null).run(HtmlCommand.Focus.make({ ref: DeploymentLink }).pipe(Command.asNoop))
      : null,
  update: {
    FollowedLink: ($) => $.emit(DeploymentRowEvents.Opened({ id: $.props.deployment.id })),
    PickedAction: ($, { value }) =>
      value === 'rollback'
        ? $.emit(DeploymentRowEvents.AskedRollback({ id: $.props.deployment.id }))
        : value === 'copy'
          ? $.run(
              CopyText.make({ text: $.props.deployment.id }).pipe(
                Command.map((ok) => RowMessage.CopiedId({ ok })),
              ),
            )
          : // The other entries are links.
            $.model,
    CopiedId: ($, { ok }) =>
      $.send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: ok
          ? { id: 'copied', title: 'Copied the deployment’s id', type: 'success' }
          : { id: 'copied', title: 'Couldn’t copy to the clipboard', type: 'error' },
      }),
  },
  view: (h) => {
    const { app, here, deployment: d, live, ahead, prod, destroyed, opened } = h.props;
    const name = deploymentName(d);
    const utc = h.reads.prefs?.utc === true;
    const isLive = d.id === live;
    const took = tookOf(d);
    const result = h.queries.impact;
    const impact = AsyncResult.isSuccess(result) ? result.value : undefined;
    const failure = failureOf(result);
    const figures = impact && impactFigures(impact);
    const note = impact && impactNote(impact);
    const reading = awaited(result);
    const against = here.stage === undefined || here.stage === 'prod' ? live : prod;
    const entries: ReadonlyArray<MenuEntry> = [
      { value: 'open', label: 'Open', icon: 'cloud-upload', href: deploymentHref(app, here, d.id) },
      { value: 'logs', label: 'Logs', icon: 'logs', href: logsHref(app, here, { f: { revs: [d.id] } }) },
      ...(against === undefined || against === d.id || !wentLive(d)
        ? []
        : [
            {
              value: 'compare',
              label: against === live ? 'Compare with current' : 'Compare with prod',
              icon: 'git-compare',
              href:
                against === live
                  ? compareHref(app, here, d.id, against)
                  : compareHref(app, here, against, d.id),
            },
          ]),
      ...(d.url === undefined || destroyed
        ? []
        : [{ value: 'visit', label: 'Visit', icon: 'arrow-up-right', href: d.url, external: true }]),
      { value: 'copy', label: 'Copy deployment id', icon: 'copy' },
      ...(!isLive && live !== undefined && wentLive(d) && !destroyed
        ? [
            {
              value: 'rollback',
              label: `Roll ${ahead ? 'forward' : 'back'} to ${name}`,
              icon: ahead ? 'rotate-cw' : 'rotate-ccw',
              separated: true,
            },
          ]
        : []),
    ];
    const figure = (at: 0 | 1, label: string) => {
      const value = figures?.[at];
      return h.span
        .key(label)
        .class('dep-figure')
        .children(
          h.span.class('sr-only').children(`${label} `),
          value === undefined
            ? wentLive(d) && impact === undefined && failure === undefined
              ? h.span.class('dep-figure-wait').children(Skeleton(h, 'h-2.5 w-10'), Skeleton(h, 'h-2 w-8'))
              : h.span
                  .class('t-secondary')
                  .attr(
                    'title',
                    failure !== undefined
                      ? `Couldn’t load it: ${failureReason(failure)}`
                      : impact === undefined
                        ? 'It never went live'
                        : noImpactReason(impact),
                  )
                  .children('—')
            : [
                h.span.attr('title', value.before && `${value.before} before`).children(value.after),
                value.change === undefined
                  ? null
                  : h.span
                      .class('dep-change')
                      .attr('data-worse', value.worse ? '' : undefined)
                      .children(value.change),
              ],
        );
    };
    return (
      LinkItem(h)
        .class('dep-row')
        // Its impact comes after it: it keeps the room it had with it.
        .style(sectionRoom(h.props.held, d.id, reading))
        .attrs({
          'data-held': d.id,
          'data-opened': opened ? '' : undefined,
          'data-live': isLive ? '' : undefined,
        })
        .children(
          h.div.class('dep-state').children(DeploymentStatusMark(h, d)),
          h.div.class('dep-main').children(
            h.div.class('dep-line').children(
              h.a
                .ref(DeploymentLink)
                .class('dep-title')
                .attrs({
                  href: deploymentHref(app, here, d.id),
                  'data-row-link': '',
                  'aria-current': opened ? 'true' : undefined,
                })
                .on('click', (click) => (plain(click) ? RowMessage.FollowedLink() : undefined))
                .children(
                  h.span.class('mono').children(name),
                  isLive ? Badge(h, 'Current') : null,
                  h.span.class('dep-message').attr('title', d.message).children(deploymentTitle(d)),
                ),
              note === undefined
                ? reading
                  ? h.span.class('dep-note').children(Skeleton(h, 'my-1 h-2.5 w-28'))
                  : null
                : h.span
                    .class('dep-note')
                    .attr('title', note.detail.join('\n'))
                    .children(
                      note.bad
                        ? h.span.class('dot').attrs({ 'data-tone': 'bad', 'aria-hidden': 'true' })
                        : null,
                      h.span.class('truncate').children(note.text),
                    ),
            ),
            h.div.class('dep-facts').children(
              d.commit === undefined
                ? null
                : h.span
                    .class('dep-commit')
                    .children(
                      Icon(h, 'git-commit-horizontal', 's'),
                      h.span.class('mono').children(d.commit.slice(0, 7)),
                    ),
              RefMark(h, d),
              ActorName(h, d.actor, `row:${d.id}`),
              h.span.attr('title', momentFormat(utc)(d.createdAt)).children(agoFormat(utc)(d.createdAt)),
              took === undefined
                ? null
                : h.span
                    .class('dep-took')
                    .attr('title', `Deployed in ${took}`)
                    .children(Icon(h, 'hammer', 's'), took),
            ),
          ),
          h.div.class('dep-changed').children(
            d.status === 'failed'
              ? h.span
                  .class('dep-error')
                  .attr('title', d.error)
                  .children(d.error ?? '')
              : d.changes === undefined
                ? h.span
                    .class('t-secondary')
                    .attr(
                      'title',
                      inProgress.has(d.status) ? undefined : 'Its stage’s first, or its config wasn’t kept',
                    )
                    .children('—')
                : d.changes.length === 0
                  ? h.span.class('dep-code-only').children('Code only')
                  : [
                      ...d.changes.slice(0, CHIPS).map((change) =>
                        h.span
                          .key(`${change.what}:${change.name}`)
                          .class('dep-chip')
                          .attr(
                            'title',
                            [`${CHANGE_WORD[change.change]} ${changeName(change)}`, changeValue(change)]
                              .filter((part) => part !== undefined)
                              .join('\n'),
                          )
                          .children(
                            h.b.attr('aria-hidden', 'true').children(CHANGE_SIGN[change.change]),
                            h.span.class('sr-only').children(`${CHANGE_WORD[change.change]} `),
                            h.span.class('truncate').children(changeName(change)),
                          ),
                      ),
                      d.changes.length > CHIPS
                        ? h.span
                            .key('more')
                            .class('dep-code-only')
                            .children(`+${d.changes.length - CHIPS} more`)
                        : null,
                    ],
          ),
          figure(0, '5xx'),
          figure(1, 'p95'),
          h.div.class('dep-menu').children(
            RowControls(h, [
              MenuButton(h, {
                key: 'menu',
                props: {
                  entries,
                  look: 'icon',
                  icon: 'ellipsis',
                  label: `Actions for ${name}`,
                  align: 'end',
                  size: 's',
                  id: rowMenuId(d.id),
                },
                onEmit: { Picked: ({ value }) => RowMessage.PickedAction({ value }) },
              }),
            ]),
          ),
        )
    );
  },
});

/** The id of a row's menu, which the rollback's review gives focus back to. */
export const rowMenuId = (deployment: string) => `deployment-menu-${deployment}`;
