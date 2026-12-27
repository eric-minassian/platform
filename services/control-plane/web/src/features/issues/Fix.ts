/**
 * What to do about it: the platform's own fixes (`fixes.ts`), a row each with
 * what it does in a sentence and its button, then what closes the issue. Once
 * it's closed, how that came about, and for an error the way back.
 */
import type { IssueDetail } from '@ericminassian/platform-core';
import type { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { absurd } from 'effect';
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { describeCondition } from '#domain/alerts';
import { relTime, shortId } from '#domain/format';
import { howResolved, spanWords } from '#domain/issues';
import type { IconName } from '#ui/icons';
import { activityHref, deploymentHref, flagHref, type Here, logsHref, pageHref } from '../../links.ts';
import { CopyButton } from '../../ui/CopyButton.ts';
import { Icon } from '../../ui/Icon.ts';
import { Button, Flash, QuietLink, Section, SkeletonText } from '../../ui/parts.ts';
import type { Fix, Undone } from './fixes.ts';
import { issuePart } from './room.ts';
import { SetSecret } from './SetSecret.ts';
import { framesOf, placeOf } from './stack.ts';

/** The words on a fix's button, and beside "on prod" in its review. */
export const fixLabel = (fix: Fix): string => {
  switch (fix.kind) {
    case 'flag':
      return `Turn off ${fix.flag.name}`;
    case 'rollback':
      return `Roll back to ${shortId(fix.to.id)}`;
    case 'secret':
      return `Set ${fix.name}`;
    case 'redrive':
      return 'Redrive';
    case 'discard':
      return 'Discard';
    default:
      return absurd<never>(fix);
  }
};

export const FIX_ICON: Readonly<Record<Fix['kind'], IconName>> = {
  flag: 'toggle-left',
  rollback: 'rotate-ccw',
  secret: 'key-round',
  redrive: 'rotate-ccw',
  discard: 'trash',
};

const began = (minutes: number) =>
  minutes < 1 ? 'as this began' : `${spanWords(minutes * 60_000)} before this began`;

export const FixSection = <M>(
  h: Html.H<M>,
  options: {
    readonly app: AppName;
    readonly stage: StageName;
    readonly here: Here;
    readonly detail: IssueDetail;
    readonly fixes: ReadonlyArray<Fix>;
    readonly undone: ReadonlyArray<Undone>;
    /** What a fix would change is still read: which there are isn't known yet. */
    readonly reading: boolean;
    /** A change is being saved: the buttons wait for it. */
    readonly busy: boolean;
    readonly idOf: (fix: Fix) => string;
    readonly onFix: (fix: Fix) => M;
    readonly onReopen: M;
  },
) => {
  const { app, stage, here, detail, fixes, busy } = options;
  const { issue, error, rule, deadLetters = [] } = detail;
  if (issue.status === 'resolved') {
    const how = howResolved(issue);
    return Section(h, {
      title: 'Fix',
      children: [
        Flash(h, {
          tone: 'ok',
          children: [
            how === undefined
              ? 'Resolved'
              : issue.resolved!.how === 'recovered'
                ? `${issue.kind === 'down' ? 'It answered again' : 'It recovered by itself'} ${relTime(issue.resolved!.at)}`
                : `${how} ${relTime(issue.resolved!.at)}`,
          ],
          actions: [
            issue.resolved?.by === undefined
              ? null
              : QuietLink(h, activityHref(app, here, { group: groupOf(issue.resolved.how) }), 'In Activity'),
            issue.kind === 'error'
              ? Button(h, { size: 's', disabled: busy })
                  .on('click', () => (busy ? undefined : options.onReopen))
                  .children('Reopen')
              : null,
          ],
        }),
      ],
    });
  }
  const row = <A extends View.Content<M, unknown>>(
    key: string,
    title: ReadonlyArray<View.Content<M> | string>,
    text: ReadonlyArray<View.Content<M> | string> | string,
    action: A,
  ) =>
    h.li
      .key(key)
      .class('issue-fix')
      .children(
        h.div
          .class('issue-fix-text')
          .children(h.h3.children(...title), h.p.children(...(typeof text === 'string' ? [text] : text))),
        action,
      );
  const button = (fix: Fix, label: string) =>
    Button(h, { size: 's', icon: FIX_ICON[fix.kind], disabled: busy })
      .id(options.idOf(fix))
      .on('click', () => (busy ? undefined : options.onFix(fix)))
      .children(label);
  const mono = (text: string) => h.span.class('mono').children(text);
  const secret = fixes.find((fix) => fix.kind === 'secret');
  if (secret !== undefined)
    return Section(h, {
      title: 'Fix',
      children: [SetSecret(h, { key: 'secret', props: { app, stage, name: secret.name } })],
    });
  const many = (issue.count ?? deadLetters.length) > 1;
  const rows = fixes.flatMap((fix) => {
    switch (fix.kind) {
      case 'flag': {
        const { flag, suspect } = fix;
        return [
          row(
            `flag:${flag.name}`,
            ['Turn off ', mono(flag.name), ` on ${stage}`],
            `It’s on for ${flag.state.rollout}% of ${stage}, changed ${began(suspect.minutes)}. Off within 30 seconds, without a deploy.`,
            button(fix, 'Turn off'),
          ),
        ];
      }
      case 'rollback': {
        const { to, suspect } = fix;
        const message = to.message?.split('\n')[0];
        return [
          row(
            'rollback',
            ['Roll back to ', mono(shortId(to.id))],
            [
              'The live deployment, ',
              h.a
                .class('link mono')
                .attr('href', deploymentHref(app, here, suspect.deployment.id))
                .children(shortId(suspect.deployment.id)),
              `, went live ${began(suspect.minutes)}. ${stage} goes back to the build before it${message === undefined ? '' : `, “${message}”`}, without a new build.`,
            ],
            button(fix, 'Roll back'),
          ),
        ];
      }
      case 'redrive':
        return [
          row(
            'redrive',
            [many ? 'Redrive them' : 'Redrive it'],
            `${many ? 'Each runs' : 'It runs'} again from the first attempt, on the deployment that’s live now.`,
            button(fix, 'Redrive'),
          ),
        ];
      case 'discard':
        return [
          row(
            'discard',
            [many ? 'Discard them' : 'Discard it'],
            `${many ? 'They leave' : 'It leaves'} the dead-letter queue and won’t run again.`,
            button(fix, 'Discard'),
          ),
        ];
      case 'secret':
        return [];
      default:
        return absurd<never>(fix);
    }
  });
  const put = options.undone.map((each) =>
    each.kind === 'flag'
      ? row(
          `off:${each.flag.name}`,
          [mono(each.flag.name), ` is off on ${stage}`],
          each.flag.updatedAt === undefined
            ? 'It was turned off since this began.'
            : `Turned off ${relTime(each.flag.updatedAt)}${each.flag.updatedBy === undefined ? '' : ` by ${each.flag.updatedBy}`}.`,
          QuietLink(h, flagHref(app, here, each.flag.name), 'Open flag'),
        )
      : row(
          `back:${each.live.id}`,
          [`${stage} is back on `, mono(shortId(each.live.id))],
          ['The deployment this began after, ', mono(shortId(each.was.id)), ', isn’t live any more.'],
          QuietLink(h, deploymentHref(app, here, each.live.id), 'Open deployment'),
        ),
  );
  const deployments = h.a
    .class('btn')
    .attrs({ href: pageHref(app, 'Deployments', here), 'data-size': 's' })
    .children(Icon(h, 'layers'), 'Deployments');
  const closing = (() => {
    if (error !== undefined) {
      const frame = framesOf(error.sample.stack ?? '').frames.find((each) => each.own)?.text;
      const at = frame === undefined ? undefined : placeOf(frame);
      const fn = /^at (?<fn>[^ (]+) \(/.exec(frame ?? '')?.groups?.fn;
      return [
        row(
          'code',
          ['Fix the code'],
          [
            ...(at === undefined
              ? []
              : ['It’s thrown at ', mono(at), ...(fn === undefined ? [] : [' in ', mono(fn)]), '. ']),
            'Resolve it once the fix is live; it opens again if it comes back.',
          ],
          at === undefined
            ? deployments
            : CopyButton(h, { key: 'copy', props: { text: at, what: 'the line', label: 'Copy the line' } }),
        ),
      ];
    }
    if (rule !== undefined)
      return [
        row(
          'code',
          ['Deploy a fix'],
          `The alert closes by itself once it’s no longer ${describeCondition(rule)}.`,
          deployments,
        ),
      ];
    if (issue.kind === 'down')
      return [
        row(
          'logs',
          ['Read its log'],
          'This closes by itself at the first check it answers.',
          h.a
            .class('btn')
            .attrs({ href: logsHref(app, here, { f: { levels: ['error'] } }), 'data-size': 's' })
            .children(Icon(h, 'logs'), 'Logs'),
        ),
      ];
    return [];
  })();
  const { reading } = options;
  return Section(h, {
    title: 'Fix',
    children: [
      h.ul
        .class('issue-fixes')
        .attr('aria-busy', reading ? 'true' : undefined)
        .children(
          // Before all is known only what is there whatever the rest says, so nothing comes in over it.
          reading
            ? rows.slice(0, fixes.filter(({ kind }) => kind === 'redrive' || kind === 'discard').length)
            : rows,
          reading ? null : put,
          reading
            ? h.li
                .key('reading')
                .class('issue-fix')
                .children(
                  h.div
                    .class('issue-fix-text')
                    .children(
                      h.h3.children(SkeletonText(h, 'Roll back to a deployment')),
                      h.p.children(SkeletonText(h, `${stage} goes back to the build before it.`)),
                    ),
                )
            : closing,
        ),
    ],
  }).style(issuePart({ app, stage, issue }, 'Fix', reading));
};

/** The kind of change that closed it, as Activity filters it. */
const groupOf = (how: 'resolved' | 'recovered' | 'redriven' | 'discarded' | 'set') =>
  how === 'set' ? 'secrets' : how === 'redriven' || how === 'discarded' ? 'jobs' : 'alerts';
