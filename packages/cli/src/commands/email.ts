import {
  EmailSending,
  EmailStatsResponse,
  PROD_STAGE,
  SuppressedResponse,
} from '@ericminassian/platform-core';
import type { Command } from 'commander';
import { Effect } from 'effect';
import pc from 'picocolors';
import { Api } from '../api.ts';
import { targetApp, targetStage } from '../runtime/project.ts';
import { Output, sparkline, table } from '../util/output.ts';
import { shortTime, sinceRange } from '../util/time.ts';
import { action, type CommonOpts, withTarget } from './common.ts';

export function registerEmail(program: Command): void {
  const email = program
    .command('email')
    .description("a stage's email: sending status, suppression list, resuming after a pause");

  // The default subcommand, so `plat email --stage pr-3` reaches it; options on
  // `email` itself would swallow the same options given to its subcommands.
  withTarget(
    email
      .command('status', { isDefault: true })
      .description("sender, sending status, today's recipients and delivery counts")
      .option('--since <duration>', 'time range', '7d'),
  ).action(
    action(
      Effect.fn('email.status')(function* (opts: CommonOpts & { since: string }) {
        const { from, to, res } = yield* sinceRange(opts.since);
        const stats = yield* (yield* Api).observe.email({
          params: { app: yield* targetApp },
          query: { stage: yield* targetStage, from: String(from), to: String(to), res },
        });
        yield* (yield* Output).encoded(EmailStatsResponse, stats, (s) => formatEmailStats(s, opts.since));
      }),
    ),
  );

  withTarget(
    email
      .command('suppressed')
      .description("addresses SES won't send to from this stage (they bounced or complained)")
      .option('--next <token>', 'continue from a previous page'),
  ).action(
    action(
      Effect.fn('email.suppressed')(function* (opts: CommonOpts & { next?: string }) {
        const app = yield* targetApp;
        const stage = yield* targetStage;
        const page = yield* (yield* Api).manage.suppressed({
          params: { app },
          query: { stage, ...(opts.next ? { next: opts.next } : {}) },
        });
        yield* (yield* Output).encoded(SuppressedResponse, page, (p) => formatSuppressed(p, stage));
      }),
    ),
  );

  withTarget(email.command('unsuppress <address>').description('let SES send to an address again')).action(
    action(
      Effect.fn('email.unsuppress')(function* (address: string) {
        const app = yield* targetApp;
        const stage = yield* targetStage;
        yield* (yield* Api).manage.unsuppress({
          params: { app, address },
          query: { stage },
        });
        yield* (yield* Output).result(
          { address, stage, unsuppressed: true },
          () => `${pc.green('✓')} removed ${address} from ${stage}'s suppression list`,
        );
      }),
    ),
  );

  withTarget(email.command('resume').description('resume sending after SES paused it')).action(
    action(
      Effect.fn('email.resume')(function* () {
        const app = yield* targetApp;
        const stage = yield* targetStage;
        const sending = yield* (yield* Api).manage.resumeEmail({
          params: { app },
          query: { stage },
        });
        yield* (yield* Output).encoded(EmailSending, sending, (s) =>
          s.status === 'enabled'
            ? `${pc.green('✓')} ${stage} can send email`
            : formatSending(s, stage).join('\n'),
        );
      }),
    ),
  );
}

const PAUSED_BY: Record<NonNullable<EmailSending['pausedBy']>, string> = {
  policy: 'by the reputation policy',
  manual: 'manually',
  aws: 'by AWS',
};

/** The sending status lines: the status, then SES's cause and what to do about it. */
export function formatSending(s: EmailSending, stage: string): string[] {
  if (s.status === 'enabled') return [pc.green('enabled')];
  const resume = `plat email resume${stage === PROD_STAGE ? '' : ` --stage ${stage}`}`;
  return [
    `${pc.red('PAUSED')} ${PAUSED_BY[s.pausedBy ?? 'policy']}${s.since ? ` since ${shortTime(s.since)}` : ''}`,
    ...(s.cause ? [s.cause] : []),
    pc.dim(
      s.pausedBy === 'aws'
        ? 'only AWS Support can lift this pause, through the case AWS opened in the Support Center'
        : `run \`${resume}\` once the cause is fixed`,
    ),
  ];
}

export function formatEmailStats(s: EmailStatsResponse, since: string): string {
  if (!s.enabled) return pc.dim(`(no email on ${s.stage}; set email: true in plat.config.ts and deploy)`);
  const { sends, deliveries, bounces, complaints } = s.totals;
  const pct = (n: number, digits: number) => (sends ? `${((n / sends) * 100).toFixed(digits)}%` : '-');
  const [status, ...detail] = s.sending ? formatSending(s.sending, s.stage) : [pc.dim('not deployed yet')];
  const row = (label: string, value: number, values: number[]) =>
    `  ${label.padEnd(11)}${String(value).padStart(8)}  ${sparkline(values)}`;
  return [
    `${pc.bold(s.app)} ${pc.dim(`${s.stage} · last ${since} · ${s.res} buckets`)}`,
    '',
    `  from       ${s.from ?? '-'}`,
    `  sending    ${status}`,
    ...detail.map((line) => `             ${line}`),
    `  today      ${s.today ? `${s.today.sent} / ${s.today.limit} recipients (UTC day)` : '-'}`,
    '',
    row(
      'sent',
      sends,
      s.points.map((p) => p.sends),
    ),
    row(
      'delivered',
      deliveries,
      s.points.map((p) => p.deliveries),
    ),
    row(
      'bounced',
      bounces,
      s.points.map((p) => p.bounces),
    ),
    row(
      'complaints',
      complaints,
      s.points.map((p) => p.complaints),
    ),
    '',
    `  bounce rate ${pct(bounces, 1)} · complaint rate ${pct(complaints, 2)}`,
  ].join('\n');
}

export function formatSuppressed(p: SuppressedResponse, stage: string): string {
  const rows = p.items.length
    ? table(p.items.map((i) => ({ address: i.address, reason: i.reason, since: shortTime(i.since) })))
    : pc.dim(`(no suppressed addresses on ${stage})`);
  return p.next ? `${rows}\n${pc.dim(`more: --next ${p.next}`)}` : rows;
}
