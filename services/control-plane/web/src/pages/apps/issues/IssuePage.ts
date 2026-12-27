/**
 * One issue, told in the order it's read: what happened, where, what is known
 * of why, and what can be done about it, with its facts beside them.
 *
 * What's done here is recorded for everyone on the app, so on prod it's
 * reviewed first; on a preview muting, resolving and turning a flag off happen
 * at once, with Undo. Running a job again and discarding it can't be undone,
 * so they're reviewed everywhere.
 */
import '../../../styles/issues.css';
import type { Issue, IssueDetail, UpdateIssueRequest } from '@ericminassian/platform-core';
import { PROD_STAGE } from '@ericminassian/platform-core';
import { type AppName, StageName as StageNameSchema } from '@ericminassian/platform-core/platform-api';
import { absurd, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Head, UiSchema } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { liveOf } from '#domain/deployments';
import { type ApiFailure, failureMessage, failureOf } from '#domain/errors';
import { fmtNum, momentFormat, relTime, shortId } from '#domain/format';
import {
  countNoun,
  ISSUE_KINDS,
  issueListed,
  issueStatus,
  issueTitle,
  issueWhere,
  kindOfId,
  spanWords,
} from '#domain/issues';
import { Columns } from '../../../charts/Sparkline.ts';
import { DeploymentCommandsLive } from '../../../features/deployments/commands.ts';
import { RollbackDialog } from '../../../features/deployments/RollbackDialog.ts';
import { FlagCommandsLive, UpdateFlag } from '../../../features/flags/commands.ts';
import { FIX_ICON, fixLabel, FixSection } from '../../../features/issues/Fix.ts';
import { type Fix, fixesOf, openingOf, primaryOf, undoneOf } from '../../../features/issues/fixes.ts';
import { issueRoom } from '../../../features/issues/room.ts';
import { What } from '../../../features/issues/What.ts';
import { Where } from '../../../features/issues/Where.ts';
import { Why } from '../../../features/issues/Why.ts';
import { SecretInput } from '../../../features/secrets/fields.ts';
import {
  deploymentHref,
  type Here,
  hereOf,
  issuesHref,
  pageTitle,
  rulesHref,
  stageOf,
} from '../../../links.ts';
import { GetAppSummary } from '../../../queries/apps.ts';
import { GetIssue, ListIssues, UpdateIssue } from '../../../queries/changes.ts';
import { ListDeployments } from '../../../queries/deployments.ts';
import { ErrorsLive } from '../../../queries/errors.ts';
import { FlagsLive, ListFlags } from '../../../queries/flags.ts';
import { Discard, JobsLive, Redrive } from '../../../queries/jobs.ts';
import { ObserveLive } from '../../../queries/observe.ts';
import { SecretsLive } from '../../../queries/secrets.ts';
import { TracesLive } from '../../../queries/traces.ts';
import { UsesLive } from '../../../queries/uses.ts';
import { AppRoute } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { Undo } from '../../../shell/undo.ts';
import { WorkKey, WorkMessage } from '../../../shell/WorkKey.ts';
import { Diff } from '../../../ui/Diff.ts';
import { ErrorState } from '../../../ui/ErrorState.ts';
import { awaited, HoldsSections } from '../../../ui/held.ts';
import { Icon } from '../../../ui/Icon.ts';
import { ItemHeader } from '../../../ui/ItemHeader.ts';
import { MenuButton } from '../../../ui/MenuButton.ts';
import { NodeName } from '../../../ui/NodeName.ts';
import { missing, NotFound } from '../../../ui/NotFound.ts';
import { Page } from '../../../ui/Page.ts';
import { Button, KeyValues, SectionFrames, StageName, Status } from '../../../ui/parts.ts';
import { ReviewDialog } from '../../../ui/Review.ts';

const IssueRoute = AppRoute.subset(['Issue']);

const Change = Schema.Literals(['1h', '4h', 'tomorrow', '7d', 'forever', 'unmute', 'resolve', 'reopen']);
type Change = typeof Change.Type;
const isChange = Schema.is(Change);

const HOUR = 3_600_000;

/** Nine in the morning of the day after `now`, in the reader's zone or UTC. */
const tomorrowAtNine = (now: number, utc: boolean): number => {
  const at = new Date(now);
  return utc
    ? Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 1, 9)
    : new Date(at.getFullYear(), at.getMonth(), at.getDate() + 1, 9).getTime();
};

const MUTES = [
  { value: '1h', label: 'For 1 hour', until: (now: number) => now + HOUR },
  { value: '4h', label: 'For 4 hours', until: (now: number) => now + 4 * HOUR },
  { value: 'tomorrow', label: 'Until tomorrow 09:00', until: tomorrowAtNine },
  { value: '7d', label: 'For a week', until: (now: number) => now + 7 * 24 * HOUR },
  { value: 'forever', label: 'Until I unmute it', until: () => undefined },
] as const satisfies ReadonlyArray<{
  readonly value: Change;
  readonly label: string;
  readonly until: (now: number, utc: boolean) => number | undefined;
}>;

/** Each change's request, made as it's sent: a mute ends that long from then. */
const requestOf = (change: Change, now: number, utc: boolean): UpdateIssueRequest => {
  if (change === 'unmute' || change === 'resolve' || change === 'reopen') return { action: change };
  const until = MUTES.find((mute) => mute.value === change)?.until(now, utc);
  return { action: 'mute', ...(until === undefined ? {} : { until: new Date(until).toISOString() }) };
};

const DONE: Readonly<Record<UpdateIssueRequest['action'], string>> = {
  mute: 'Muted',
  unmute: 'Unmuted',
  resolve: 'Resolved',
  reopen: 'Reopened',
};
/** What puts a change back. */
const BACK = { mute: 'unmute', resolve: 'reopen', reopen: 'resolve' } as const;

const actionOf = (change: Change): UpdateIssueRequest['action'] =>
  change === 'unmute' || change === 'resolve' || change === 'reopen' ? change : 'mute';

/** What's being asked about: a change to the issue, or a fix. */
const Asked = Schema.Union([
  Schema.Struct({ what: Schema.Literal('change'), change: Change }),
  Schema.Struct({ what: Schema.Literal('flag'), flag: Schema.String }),
  Schema.Struct({ what: Schema.Literals(['rollback', 'redrive', 'discard']) }),
]);
type Asked = typeof Asked.Type;

const IssueMessage = UiSchema.TaggedEnum({
  Picked: { change: Change },
  /** `from`: the id of the button pressed, which gets focus back. */
  PickedFix: { asked: Asked, from: Schema.String },
  ClickedSetSecret: {},
  Confirmed: {},
  Closed: {},
  Changed: { stage: StageNameSchema, change: Change, title: Schema.String },
  FailedChange: { reason: Schema.String },
  /** Turned off, on the stage the page was on. */
  TurnedFlagOff: { stage: StageNameSchema, flag: Schema.String },
  FinishedLetters: { action: Schema.Literals(['redrive', 'discard']), count: Schema.Finite },
});
type Msg = typeof IssueMessage.Type;

/** Which of a stage's flags and deployments the fixes ask about: only when a suspect names one. */
const suspected = (result: AsyncResult.AsyncResult<IssueDetail, unknown>, what: 'flag' | 'deploy') =>
  AsyncResult.isSuccess(result) &&
  result.value.suspects.some((suspect) =>
    what === 'deploy'
      ? suspect.kind === 'deploy'
      : suspect.kind === 'change' && suspect.event.kind === 'flag.update',
  );

export const IssuePage = Html.component({
  name: 'IssuePage',
  props: Schema.Struct({ route: IssueRoute }),
  model: Schema.Struct({
    /** What's being asked about, kept while its dialog closes. */
    asked: Schema.NullOr(Asked),
    asking: Schema.Boolean,
    /** The button that asked, for focus as the dialog closes. */
    from: Schema.NullOr(Schema.String),
    error: Schema.NullOr(Schema.String),
  }),
  message: IssueMessage,
  reads: { prefs: ConsoleKey, work: { owner: WorkKey, optional: true } },
  queries: {
    detail: {
      query: GetIssue,
      args: ({ props }) => ({
        app: props.route.params.app,
        stage: stageOf(props.route),
        id: props.route.params.issue,
      }),
    },
    // The list it was opened from, or the sidebar's own: it names the issue before the issue is read.
    listed: {
      query: ListIssues,
      args: ({ props }) => ({ app: props.route.params.app, status: 'open' as const }),
    },
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
    deployments: {
      query: ListDeployments,
      args: ({ props, queries }) =>
        suspected(queries.detail, 'deploy')
          ? { app: props.route.params.app, stage: stageOf(props.route) }
          : undefined,
    },
    flags: {
      query: ListFlags,
      args: ({ props, queries }) =>
        suspected(queries.detail, 'flag')
          ? { app: props.route.params.app, stage: stageOf(props.route) }
          : undefined,
    },
  },
  restore: false,
})
  .make({
    init: () => ({ asked: null, asking: false, from: null, error: null }),
    update: ($, message) => {
      const { route } = $.props;
      const { app, issue: id } = route.params;
      const stage = stageOf(route);
      const prod = stage === PROD_STAGE;
      const detail = AsyncResult.isSuccess($.queries.detail) ? $.queries.detail.value : undefined;
      const failed = (failure: ApiFailure) => IssueMessage.FailedChange({ reason: failureMessage(failure) });
      const send = (change: Change, title: string) =>
        UpdateIssue.make({
          app,
          stage,
          id,
          change: requestOf(change, Date.now(), $.reads.prefs.utc),
        }).pipe(
          Command.match({
            onSuccess: () => IssueMessage.Changed({ stage, change, title }),
            onFailure: failed,
          }),
        );
      const turnOff = (flag: string) =>
        UpdateFlag.make({ app, stage, flag, change: { enabled: false } }).pipe(
          Command.match({
            onSuccess: () => IssueMessage.TurnedFlagOff({ stage, flag }),
            onFailure: failed,
          }),
        );
      const letters = (action: 'redrive' | 'discard') => {
        const ids = (detail?.deadLetters ?? [])
          .filter((letter) => action === 'discard' || letter.kind !== 'unknown')
          .map((letter) => letter.id);
        const outcome = Command.match({
          onSuccess: ({ count }: { readonly count: number }) =>
            IssueMessage.FinishedLetters({ action, count }),
          onFailure: failed,
        });
        return action === 'redrive'
          ? Redrive.make({ app, stage, ids }).pipe(outcome)
          : Discard.make({ app, stage, ids }).pipe(outcome);
      };
      const toast = (key: string, title: string) => ({
        _tag: 'RequestedAdd' as const,
        toast: { id: key, title, type: 'success' as const },
      });
      switch (message._tag) {
        case 'Picked': {
          if (detail === undefined) return $.model;
          const asked = { what: 'change' as const, change: message.change };
          return prod
            ? $.evolve({ asked, asking: true, from: null, error: null })
            : $.evolve({ asked, error: null }).run(send(message.change, issueTitle(detail.issue)));
        }
        case 'PickedFix': {
          const { asked, from } = message;
          return asked.what === 'flag' && !prod
            ? $.evolve({ asked, error: null }).run(turnOff(asked.flag))
            : $.evolve({ asked, asking: true, from, error: null });
        }
        case 'ClickedSetSecret':
          return $.run(HtmlCommand.Focus.make({ ref: SecretInput }).pipe(Command.asNoop));
        case 'Confirmed': {
          const { asked } = $.model;
          if (detail === undefined || asked === null) return $.evolve({ asking: false });
          switch (asked.what) {
            case 'change':
              return $.evolve({ error: null }).run(send(asked.change, issueTitle(detail.issue)));
            case 'flag':
              return $.evolve({ error: null }).run(turnOff(asked.flag));
            case 'redrive':
            case 'discard':
              return $.evolve({ error: null }).run(letters(asked.what));
            // Its own dialog runs it.
            case 'rollback':
              return $.model;
            default:
              return absurd<never>(asked);
          }
        }
        case 'Closed':
          return $.evolve({ asking: false });
        // Both name the stage they changed: the page may be on another by now.
        case 'Changed': {
          const { change, title } = message;
          const action = actionOf(change);
          const done = $.evolve({ asking: false });
          // Reviewed changes and an unmute (how long it had left isn't kept) aren't undone in one press.
          if (message.stage === PROD_STAGE || action === 'unmute')
            return done.send(ToastProvider, toast(`issue:${id}`, `${DONE[action]} ${title}`));
          const back = BACK[action];
          return done.send(
            WorkKey,
            WorkMessage.Offered({
              id: `issue:${message.stage}:${id}`,
              title: `${DONE[action]} ${title}`,
              done: `${DONE[back]} ${title}`,
              undo: Undo.ChangesIssue({ app, stage: message.stage, issue: id, change: { action: back } }),
            }),
          );
        }
        case 'TurnedFlagOff': {
          const { flag } = message;
          const title = `Turned off ${flag} on ${message.stage}`;
          const done = $.evolve({ asking: false });
          return message.stage === PROD_STAGE
            ? done.send(ToastProvider, toast(`issue:${id}`, title))
            : done.send(
                WorkKey,
                WorkMessage.Offered({
                  id: `flag:${app}:${message.stage}:${flag}`,
                  title,
                  done: `Turned on ${flag} on ${message.stage}`,
                  undo: Undo.ChangesFlag({ app, stage: message.stage, flag, change: { enabled: true } }),
                }),
              );
        }
        case 'FinishedLetters': {
          const { action, count } = message;
          return $.evolve({ asking: false }).send(
            ToastProvider,
            toast(`issue:${id}`, `${action === 'redrive' ? 'Redrove' : 'Discarded'} ${lettersOf(count)}`),
          );
        }
        case 'FailedChange': {
          const { asked, asking } = $.model;
          if (asking) return $.evolve({ error: message.reason });
          // Done at once, on a preview: no dialog says what it was.
          const what =
            asked?.what === 'flag'
              ? `turn off ${asked.flag}`
              : `${asked?.what === 'change' ? actionOf(asked.change) : 'change'} the issue`;
          return $.send(ToastProvider, {
            _tag: 'RequestedAdd',
            toast: {
              id: `issue:${id}`,
              title: `Couldn’t ${what}`,
              description: message.reason,
              type: 'error',
            },
          });
        }
        default:
          return absurd<never>(message);
      }
    },
    head: ({ props, queries }) => [
      Head.title(
        pageTitle(
          AsyncResult.isSuccess(queries.detail) ? issueTitle(queries.detail.value.issue) : 'Issue',
          props.route,
        ),
      ),
    ],
    view: (h, model) => {
      const { route } = h.props;
      const { app, issue: id } = route.params;
      const stage = stageOf(route);
      const here = hereOf(route);
      const result = h.queries.detail;
      const failure = failureOf(result);
      if (failure?.kind === 'not_found')
        return Page(h, {
          children: NotFound(h, {
            title: missing(h, 'issue', id, `on ${stage}`),
            body: 'It may have been resolved and aged out, or it belongs to another stage.',
            action: { href: issuesHref(app, here), label: 'All issues' },
          }),
        });
      const detail = AsyncResult.isSuccess(result) ? result.value : undefined;
      if (detail === undefined && failure !== undefined)
        return Page(h, {
          title: 'Issue',
          children: ErrorState(h, { key: 'failed', props: { title: 'Couldn’t load the issue', failure } }),
        });
      const issue = detail?.issue ?? issueListed(h.queries.listed, id, stage);
      const room = issueRoom(app, stage, { id, kind: issue?.kind ?? kindOfId(id) });
      const { summary, deployments, flags } = h.queries;
      const known = {
        flags: AsyncResult.isSuccess(flags) ? flags.value.flags : undefined,
        live: liveOf(
          AsyncResult.isSuccess(summary) ? summary.value : undefined,
          AsyncResult.isSuccess(deployments) ? deployments.value : undefined,
          stage,
        ),
      };
      const fixes =
        detail === undefined
          ? []
          : fixesOf({
              ...known,
              detail,
              deployments: AsyncResult.isSuccess(deployments) ? deployments.value : undefined,
            });
      // What a fix would change is read once the issue says what it began after.
      const reading =
        (suspected(result, 'deploy') && (awaited(summary) || awaited(deployments))) || awaited(flags);
      const busy =
        h.isRunning(UpdateIssue) || h.isRunning(UpdateFlag) || h.isRunning(Redrive) || h.isRunning(Discard);
      const pick = (fix: Fix, from: string): Msg =>
        fix.kind === 'secret'
          ? IssueMessage.ClickedSetSecret()
          : IssueMessage.PickedFix({
              asked: fix.kind === 'flag' ? { what: 'flag', flag: fix.flag.name } : { what: fix.kind },
              from,
            });
      const status = issue === undefined ? undefined : issueStatus(issue);
      const opens = detail === undefined ? undefined : openingOf(app, here, detail);
      const opening =
        opens === undefined
          ? null
          : h.a
              .key('opening')
              .class('btn')
              .attrs({ href: opens.href, 'data-size': 's', 'data-variant': 'primary' })
              .children(Icon(h, opens.icon), opens.text);
      const primary = detail === undefined ? undefined : primaryOf(detail, fixes);
      return Page(h, {
        children: [
          ItemHeader(h, {
            title: issue === undefined ? undefined : issueTitle(issue),
            noun: 'Issue',
            held: `${app}/${stage}/issues/${id}`,
            facts: [
              issue === undefined || status === undefined
                ? undefined
                : Status(
                    h,
                    status.tone,
                    issue.status === 'resolved' && issue.resolved !== undefined
                      ? `${status.text} ${relTime(issue.resolved.at)}`
                      : status.text,
                    { live: issue.status === 'firing', muted: issue.status === 'muted' },
                  ),
              issue?.resolved?.how !== 'recovered' || issue.firstSeen === undefined
                ? null
                : `${issue.kind === 'alert' ? 'Fired' : 'Down'} for ${spanWords(Date.parse(issue.resolved.at) - Date.parse(issue.firstSeen))}`,
              issue === undefined
                ? undefined
                : issue.message === undefined
                  ? null
                  : h.span.class('issue-lead').children(issue.message),
            ],
            usual: [48, 0, 340],
            // An error's is its message.
            usualLines: kindOfId(id) === 'error' ? 2 : 1,
            actions:
              detail === undefined || issue === undefined
                ? issue?.status === 'resolved'
                  ? []
                  : [undefined, kindOfId(id) === 'error' ? undefined : null, undefined]
                : issue.status === 'resolved'
                  ? []
                  : [
                      issue.status === 'muted'
                        ? Button(h, { size: 's', icon: 'bell-off', disabled: busy })
                            .key('unmute')
                            .on('click', () => (busy ? undefined : IssueMessage.Picked({ change: 'unmute' })))
                            .children('Unmute')
                        : MenuButton(h, {
                            key: 'mute',
                            props: {
                              id: h.id('mute'),
                              look: 'button',
                              size: 's',
                              align: 'end',
                              icon: 'bell-off',
                              text: 'Mute',
                              disabled: busy,
                              entries: MUTES.map(({ value, label }) => ({
                                value,
                                label,
                                group: 'Stop notifications',
                              })),
                            },
                            onEmit: {
                              Picked: ({ value }) =>
                                isChange(value) ? IssueMessage.Picked({ change: value }) : undefined,
                            },
                          }),
                      issue.kind === 'error'
                        ? Button(h, { size: 's', icon: 'check', disabled: busy })
                            .key('resolve')
                            .id(h.id('resolve'))
                            .on('click', () =>
                              busy ? undefined : IssueMessage.Picked({ change: 'resolve' }),
                            )
                            .children('Resolve')
                        : null,
                      // Not before the fixes are known, or what it opens would give its place to one.
                      primary !== undefined
                        ? Button(h, {
                            size: 's',
                            variant: 'primary',
                            icon: FIX_ICON[primary.kind],
                            disabled: busy,
                          })
                            .key('primary')
                            .id(h.id('primary'))
                            .on('click', () => (busy ? undefined : pick(primary, h.id('primary'))))
                            .children(fixLabel(primary))
                        : reading
                          ? undefined
                          : opening,
                    ],
            main: 2,
            likely: [
              'Mute',
              'Resolve',
              detail === undefined ? usualFix(id) : (likelyFix(detail) ?? opens?.text ?? null),
            ],
          }),
          h.div
            .key('issue')
            .class('item-cols')
            .attr('aria-busy', detail === undefined ? 'true' : undefined)
            .children(
              h.div
                .class('item-body')
                .onMount(HoldsSections({ key: room.key, like: room.like, reading: detail === undefined }))
                .children(
                  detail === undefined
                    ? SectionFrames(h, room)
                    : [
                        What(h, { app, stage, here, detail }),
                        Where(h, { key: 'where', props: { app, stage, detail } }),
                        Why(h, { key: 'why', props: { app, stage, detail } }),
                        FixSection(h, {
                          app,
                          stage,
                          here,
                          detail,
                          fixes,
                          undone: undoneOf({ ...known, detail }),
                          reading,
                          busy,
                          idOf: (fix) => h.id(`fix-${fix.kind}`),
                          onFix: (fix) => pick(fix, h.id(`fix-${fix.kind}`)),
                          onReopen: IssueMessage.Picked({ change: 'reopen' }),
                        }),
                      ],
                ),
              facts(h, app, here, room, id, issue, detail),
            ),
          detail === undefined ? null : review(h, model, app, stage, detail, fixes, busy),
        ],
      });
    },
  })
  .pipe(
    Component.provide([
      DeploymentCommandsLive,
      ErrorsLive,
      FlagCommandsLive,
      FlagsLive,
      JobsLive,
      ObserveLive,
      SecretsLive,
      TracesLive,
      UsesLive,
    ]),
  );

const lettersOf = (count: number) => `${fmtNum(count)} dead ${count === 1 ? 'letter' : 'letters'}`;

/**
 * What its main button most likely says, or how wide it is, before the issue is read: a secret's has
 * its name, which the id has (`secret:NAME`), and an error's takes back a deployment or a flag.
 */
const usualFix = (id: string): string | number => {
  const kind = kindOfId(id);
  return kind === 'secret'
    ? `Set ${id.slice(id.indexOf(':') + 1)}`
    : kind === 'error'
      ? 'Roll back to 00000000'
      : 130;
};

/** What its main button will most likely say, before what the fix would change is read. */
const likelyFix = ({ suspects: [first] }: IssueDetail): string | undefined =>
  first === undefined
    ? undefined
    : first.kind === 'deploy'
      ? `Roll back to ${shortId(first.deployment.id)}`
      : first.event.kind === 'flag.update' && first.event.target !== undefined
        ? `Turn off ${first.event.target}`
        : undefined;

/**
 * What it is and how it stands, beside the story: what the list says of it as soon as that's known,
 * the rest (its rule, the deployment it last hit) under it.
 */
const facts = (
  h: Html.H<Msg> & { readonly reads: { readonly prefs: { readonly utc: boolean } } },
  app: AppName,
  here: Here,
  room: { readonly key: string; readonly like: string },
  id: string,
  issue: Issue | undefined,
  detail: IssueDetail | undefined,
) => {
  const when = momentFormat(h.reads.prefs.utc, 'minute');
  const at = (iso: string) => h.time.attrs({ datetime: iso, title: when(iso) }).children(relTime(iso));
  const kind = issue?.kind ?? kindOfId(id);
  const { icon, label } = ISSUE_KINDS[kind];
  const where = issue === undefined ? undefined : issueWhere(issue);
  const sample = detail?.error?.sample;
  const device = [sample?.br, sample?.os, sample?.dev].filter((part) => part !== undefined).join(' · ');
  const spanned = kind === 'alert' || kind === 'down';
  /** One that's there only for some, or only once it's read. */
  const later = (known: boolean, some: boolean) => (known || !some ? null : undefined);
  return h.aside
    .class('item-aside')
    .attr('aria-label', 'Facts')
    .children(
      KeyValues(
        h,
        [
          ['Kind', h.span.class('issue-kind').children(Icon(h, icon, 's'), label)],
          ['Stage', StageName(h, here.stage ?? PROD_STAGE)],
          ['Where', where === undefined ? later(issue !== undefined, true) : NodeName(h, where)],
          [
            spanned ? 'Opened' : kind === 'secret' ? 'Unset since' : 'First seen',
            issue?.firstSeen === undefined ? later(issue !== undefined, true) : at(issue.firstSeen),
          ],
          issue?.resolved === undefined
            ? [
                'Last seen',
                spanned || issue?.lastSeen === undefined
                  ? later(issue !== undefined, kind === 'error' || kind === 'dead')
                  : at(issue.lastSeen),
              ]
            : ['Resolved', at(issue.resolved.at)],
          [
            'Events',
            issue?.count === undefined
              ? later(issue !== undefined, kind !== 'secret' && kind !== 'down')
              : h.span
                  .class('issue-count')
                  .children(
                    h.span.children(
                      h.b.class('tabular').children(fmtNum(issue.count)),
                      ` ${countNoun(issue)}`,
                    ),
                    issue.trend === undefined
                      ? null
                      : Columns(h, issue.trend, { hot: issue.status === 'firing' }),
                  ),
          ],
          [
            'Alert rule',
            detail?.rule === undefined
              ? later(detail !== undefined, kind === 'alert')
              : h.a
                  .class('link')
                  .attr('href', rulesHref(app, here, { rule: detail.rule.id }))
                  .children(detail.rule.name),
          ],
          [
            'Last deployment hit',
            sample?.rev === undefined
              ? later(detail !== undefined, kind === 'error')
              : h.a
                  .class('link mono')
                  .attr('href', deploymentHref(app, here, sample.rev))
                  .children(shortId(sample.rev)),
          ],
          ['Last browser', device === '' ? later(detail !== undefined, kind === 'error') : device],
          [
            'Muted',
            issue?.mute === undefined
              ? null
              : `${issue.mute.until === undefined ? 'Until it’s unmuted' : `Until ${when(issue.mute.until)}`}, by ${issue.mute.by}`,
          ],
        ],
        { stacked: true, held: room },
      ),
    );
};

const ASK: Readonly<Record<UpdateIssueRequest['action'], { readonly title: string; readonly says: string }>> =
  {
    mute: {
      title: 'Mute',
      says: 'It leaves the open issues’ count and notifies no one while it’s muted. A muted rule still evaluates.',
    },
    unmute: { title: 'Unmute', says: 'It counts among the open issues again, and notifies as it did.' },
    resolve: { title: 'Resolve', says: 'It opens again by itself the next time it happens.' },
    reopen: { title: 'Reopen', says: 'It goes back among the open issues.' },
  };

const review = (
  h: Html.H<Msg>,
  model: {
    readonly asked: Asked | null;
    readonly asking: boolean;
    readonly from: string | null;
    readonly error: string | null;
  },
  app: AppName,
  stage: ReturnType<typeof stageOf>,
  detail: IssueDetail,
  fixes: ReadonlyArray<Fix>,
  busy: boolean,
) => {
  const { asked } = model;
  if (asked === null) return null;
  const { issue, deadLetters = [] } = detail;
  const returnTo = model.from === null ? {} : { returnTo: model.from };
  const shared = {
    open: model.asking,
    where: { app, stage },
    running: busy,
    error: model.error,
    ...returnTo,
    onConfirm: IssueMessage.Confirmed(),
    onClose: IssueMessage.Closed(),
  };
  switch (asked.what) {
    case 'change': {
      const action = actionOf(asked.change);
      const mute = MUTES.find(({ value }) => value === asked.change);
      return ReviewDialog(h, {
        ...shared,
        key: 'change',
        title: `${ASK[action].title} ${issueTitle(issue)}`,
        description: ASK[action].says,
        body: mute === undefined ? [] : [KeyValues(h, [['How long', mute.label]])],
        confirmLabel: ASK[action].title,
        ...(action === 'mute' ? { returnTo: h.id('mute') } : {}),
      });
    }
    case 'flag': {
      const fix = fixes.find((each) => each.kind === 'flag' && each.flag.name === asked.flag);
      const rollout = fix?.kind === 'flag' ? fix.flag.state.rollout : undefined;
      return ReviewDialog(h, {
        ...shared,
        key: 'flag',
        title: `Turn off ${asked.flag}`,
        target: ['flag'],
        description: 'It takes effect within 30 seconds, without a deploy.',
        body: [
          Diff(h, {
            head: asked.flag,
            icon: 'flag',
            end: stage,
            lines: [
              {
                kind: 'removed',
                field: stage,
                value: rollout === undefined ? 'on' : `on · ${rollout}%`,
                prose: true,
              },
              { kind: 'added', field: stage, value: 'off', prose: true },
            ],
          }),
        ],
        confirmLabel: 'Turn off',
      });
    }
    case 'redrive':
    case 'discard': {
      const redrive = asked.what === 'redrive';
      const letters = redrive ? deadLetters.filter((letter) => letter.kind !== 'unknown') : deadLetters;
      return ReviewDialog(h, {
        ...shared,
        key: asked.what,
        title: `${redrive ? 'Redrive' : 'Discard'} ${lettersOf(letters.length)}`,
        target: ['on ', h.span.class('mono').children(issue.title)],
        description: redrive
          ? `${letters.length === 1 ? 'It runs' : 'Each runs'} again from the first attempt, on the deployment that’s live now.`
          : `${letters.length === 1 ? 'It leaves' : 'They leave'} the dead-letter queue and won’t run again.`,
        body: [
          Diff(h, {
            head: issue.title,
            icon: 'inbox',
            end: lettersOf(letters.length),
            lines: letters.slice(0, 5).map((letter) => ({
              kind: redrive ? ('added' as const) : ('removed' as const),
              field: letter.id,
              value: letter.preview,
            })),
          }),
        ],
        confirmLabel: redrive ? 'Redrive' : 'Discard',
        danger: !redrive,
      });
    }
    case 'rollback': {
      const fix = fixes.find((each) => each.kind === 'rollback');
      return fix?.kind !== 'rollback'
        ? null
        : RollbackDialog(h, {
            key: 'rollback',
            props: { app, stage, deployment: fix.to, open: model.asking, ...returnTo },
            onEmit: { Closed: () => IssueMessage.Closed() },
          });
    }
    default:
      return absurd<never>(asked);
  }
};
