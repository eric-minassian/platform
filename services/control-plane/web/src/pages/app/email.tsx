/**
 * An app stage's transactional email: its sender, whether SES lets it send
 * (and resuming it after a pause by the reputation policy or by hand), how
 * much of today's recipient limit is used, sends, deliveries, bounces and
 * complaints over the page's window against the rates SES acts on, and the
 * stage's suppression list.
 */
import { useAtom, useAtomSet, useAtomValue } from '@effect/atom-react';
import type {
  EmailPoint,
  EmailSending,
  EmailStatsResponse,
  SuppressedAddress,
} from '@ericminassian/platform-core';
import { AsyncResult, Atom } from 'effect/reactivity';
import { CirclePause } from 'lucide-react';
import { type ReactElement, useCallback, useMemo } from 'react';
import { ApiClient, fresh, loadedPages, pages, timeToLive } from '../../client.ts';
import { ConfirmAction } from '../../components/actions/confirm-action.tsx';
import { report } from '../../components/actions/report.ts';
import { ChartSkeleton, LEGEND_SLOT_PX } from '../../components/charts/frame.tsx';
import { columns, DataTable } from '../../components/data-table.tsx';
import {
  EmptyState,
  ErrorNotice,
  Loaded,
  Loading,
  LoadError,
  Mono,
  PageHeader,
  Panel,
  PanelLoading,
  Stat,
  Stats,
  StatsLoading,
  StatusDot,
  StatusPill,
  type Tone,
} from '../../components/page.tsx';
import { type PointSeries, PointsChart } from '../../components/points/points-chart.tsx';
import { Button } from '../../components/ui/button.tsx';
import { Skeleton } from '../../components/ui/skeleton.tsx';
import { family } from '../../data/atoms.ts';
import { fmtDateTime, fmtNum, fmtPct, relTime } from '../../format.ts';
import { useAutoRefresh, useStage, useSticky, useTime } from '../../lib/hooks.ts';
import { apiTime, type TimeSearch } from '../../lib/time.ts';
import { appRoute } from '../../router.tsx';

/** Reactivity keys of a stage's sending status and of its suppression list. */
const emailChanged = (app: string, stage: string) => [`email:${app}:${stage}`];
const suppressedChanged = (app: string, stage: string) => [`email-suppressed:${app}:${stage}`];

const statsAtom = family((k: { app: string; stage: string; time: TimeSearch }) =>
  fresh(
    ApiClient.query('observe', 'email', {
      params: { app: k.app },
      query: { stage: k.stage, ...apiTime(k.time) },
      reactivityKeys: emailChanged(k.app, k.stage),
      timeToLive,
    }),
    { every: '60 seconds' },
  ),
);
const suppressedPages = family((k: { app: string; stage: string }) =>
  // Removing an address reloads the list from its first page.
  Atom.withReactivity(suppressedChanged(k.app, k.stage))(
    pages(
      (next) =>
        ApiClient.use((client) =>
          client.manage.suppressed({ params: { app: k.app }, query: { stage: k.stage, next } }),
        ),
      (page) => page.next,
    ),
  ),
);
const unsuppressAtom = ApiClient.mutation('manage', 'unsuppress');
const resumeAtom = ApiClient.mutation('manage', 'resumeEmail');

const PAUSED_BY: Record<NonNullable<EmailSending['pausedBy']>, string> = {
  policy: 'by the reputation policy',
  manual: 'by hand',
  aws: 'by AWS',
};

const count = (n: number, one: string, many: string) => `${fmtNum(n)} ${n === 1 ? one : many}`;

/** SES reviews an account above the lower rate and may pause it above the higher one. */
const rateTone = (rate: number | null, review: number, pause: number): Tone | undefined =>
  rate === null ? undefined : rate >= pause ? 'bad' : rate >= review ? 'warn' : undefined;

type Outcome = 'delivered' | 'bounced' | 'complained' | 'pending';

/** What became of the mail, bottom of a bar first; together the parts are what was sent. */
const OUTCOMES: readonly PointSeries<Outcome>[] = [
  { key: 'delivered', label: 'Delivered', color: 'var(--chart-1)' },
  { key: 'bounced', label: 'Bounced', color: 'var(--s4xx)' },
  { key: 'complained', label: 'Complained', color: 'var(--s5xx)' },
  { key: 'pending', label: 'No outcome yet', color: 'var(--chart-neutral)' },
];

/**
 * Each bucket's mail by what became of it, in parts that add up to what was
 * sent: delivered, bounced, delivered and then reported as spam (SES counts
 * a complaint against mail it delivered, so complaints come out of
 * deliveries), and neither delivered nor bounced yet.
 */
function outcomes(points: readonly EmailPoint[]): Array<{ ts: string } & Record<Outcome, number>> {
  return points.map((p) => {
    const complained = Math.min(p.complaints, p.deliveries);
    return {
      ts: p.ts,
      delivered: p.deliveries - complained,
      bounced: p.bounces,
      complained,
      pending: Math.max(0, p.sends - p.deliveries - p.bounces),
    };
  });
}

/** The chart's height; the loading page keeps its frame at this size. */
const DELIVERY_HEIGHT = 200;
const DELIVERY_TITLE = 'Delivery';
const DELIVERY_DESCRIPTION = 'Mail sent, by what SES did with it';

export function EmailPage(): ReactElement {
  const { app } = appRoute.useParams();
  const stage = useStage();
  const time = useTime();
  const atom = statsAtom({ app, stage, time: time.search });
  useAutoRefresh(atom, time.search.from === undefined);
  const result = useSticky(useAtomValue(atom));
  return (
    <Loaded
      result={result}
      // The page keeps its header; the failure is a framed card where the figures would be.
      renderFailure={(error) => (
        <div className="flex flex-col gap-5">
          <PageHeader title="Email" />
          <div className="rounded-xl border bg-card">
            <LoadError error={error} />
          </div>
        </div>
      )}
      loading={
        // The loaded page's shape: the sender line, the figures, the chart's frame and the list.
        <div className="flex flex-col gap-5">
          <PageHeader
            title="Email"
            description={
              // Padding, not margins: they'd collapse, and the line would come out shorter than the text's.
              <div className="py-0.5">
                <Skeleton className="h-4 w-72 max-w-full" />
              </div>
            }
          />
          <StatsLoading count={5} />
          <Panel title={DELIVERY_TITLE} description={DELIVERY_DESCRIPTION}>
            <ChartSkeleton height={DELIVERY_HEIGHT + LEGEND_SLOT_PX} />
          </Panel>
          <PanelLoading rows={3} />
        </div>
      }
    >
      {(s) =>
        s.enabled ? (
          <EmailStage app={app} stage={stage} stats={s} />
        ) : (
          <div className="flex flex-col gap-5">
            <PageHeader title="Email" />
            <Panel>
              <EmptyState title={`No email on ${stage}`}>
                Set <Mono>email</Mono> in <Mono>plat.config.ts</Mono> and deploy.
              </EmptyState>
            </Panel>
          </div>
        )
      }
    </Loaded>
  );
}

function EmailStage({ app, stage, stats: s }: { app: string; stage: string; stats: EmailStatsResponse }) {
  const { sends, deliveries, bounces, complaints } = s.totals;
  const bounceRate = sends ? bounces / sends : null;
  const complaintRate = sends ? complaints / sends : null;
  const today = s.today;
  const paused = s.sending?.status === 'paused';
  const delivery = useMemo(() => outcomes(s.points), [s.points]);
  // "No outcome yet" only when some mail has none: otherwise every bar is settled.
  const series = useMemo(
    () => OUTCOMES.filter((o) => o.key !== 'pending' || delivery.some((p) => p.pending > 0)),
    [delivery],
  );
  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="Email"
        description={
          s.from ? (
            <>
              Sends from <span className="text-foreground">{s.from}</span>
            </>
          ) : undefined
        }
      />
      {s.sending && paused && <Paused app={app} stage={stage} sending={s.sending} />}
      <Stats>
        <Stat
          label="Sending"
          value={
            s.sending ? (
              <span className="flex items-center gap-2.5">
                <StatusDot tone={paused ? 'bad' : 'ok'} className="size-2.5" />
                {paused ? 'Paused' : 'Enabled'}
              </span>
            ) : (
              '—'
            )
          }
          tone={paused ? 'bad' : undefined}
          note={
            !s.sending
              ? 'not deployed yet'
              : paused && s.sending.since
                ? `since ${relTime(s.sending.since)}`
                : 'SES accepts its mail'
          }
        />
        <Stat
          label="Today"
          value={today ? `${fmtNum(today.sent)} of ${fmtNum(today.limit)}` : '—'}
          tone={
            !today
              ? undefined
              : today.sent >= today.limit
                ? 'bad'
                : today.sent >= today.limit * 0.8
                  ? 'warn'
                  : undefined
          }
          note="recipients this UTC day"
        />
        {/* Messages, not recipients: "Today" counts recipients, as the daily limit does. */}
        <Stat label="Messages sent" value={fmtNum(sends)} note={`${fmtNum(deliveries)} delivered`} />
        <Stat
          label="Bounce rate"
          value={fmtPct(bounceRate)}
          tone={rateTone(bounceRate, 0.05, 0.1)}
          note={`${count(bounces, 'bounce', 'bounces')}, review at 5%`}
        />
        <Stat
          label="Complaint rate"
          value={fmtPct(complaintRate)}
          tone={rateTone(complaintRate, 0.001, 0.005)}
          note={`${count(complaints, 'complaint', 'complaints')}, review at 0.1%`}
        />
      </Stats>
      <Panel title={DELIVERY_TITLE} description={DELIVERY_DESCRIPTION}>
        {/* One bar per bucket, as tall as what was sent, stacked by outcome. */}
        <PointsChart
          points={delivery}
          res={s.res}
          series={series}
          kind="bar"
          format={fmtNum}
          height={DELIVERY_HEIGHT}
          totalLabel="Sent"
          empty="No mail sent in this range"
          ariaLabel="Emails sent, by whether they were delivered, bounced or reported as spam"
        />
      </Panel>
      {/* Without a tenant there's no list to read yet. */}
      {s.sending && <SuppressionList app={app} stage={stage} />}
    </div>
  );
}

function Paused({ app, stage, sending }: { app: string; stage: string; sending: EmailSending }) {
  const [resume, resumeEmail] = useAtom(resumeAtom, { mode: 'promiseExit' });
  const byAws = sending.pausedBy === 'aws';
  return (
    <div
      role="alert"
      className="flex flex-wrap items-start gap-3 rounded-lg border border-bad-mark/30 bg-bad-mark/8 px-3.5 py-3 text-sm"
    >
      <CirclePause className="mt-0.5 size-4 shrink-0 text-bad" />
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="font-medium text-bad">
          Sending paused {PAUSED_BY[sending.pausedBy ?? 'policy']}
          {sending.since && (
            <span className="font-normal text-muted-foreground" title={fmtDateTime(sending.since)}>
              {' '}
              · {relTime(sending.since)}
            </span>
          )}
        </div>
        {sending.cause && <div>{sending.cause}</div>}
        {byAws && (
          <div className="text-muted-foreground">
            Only AWS Support can lift this pause, through the case AWS opened in the Support Center.
          </div>
        )}
      </div>
      {!byAws && (
        <Button
          size="sm"
          disabled={resume.waiting}
          onClick={() =>
            void report(
              resumeEmail({ params: { app }, query: { stage }, reactivityKeys: emailChanged(app, stage) }),
              `Sending resumed on ${stage}`,
            )
          }
        >
          Resume sending
        </Button>
      )}
    </div>
  );
}

function SuppressionList({ app, stage }: { app: string; stage: string }) {
  const atom = suppressedPages({ app, stage });
  const result = useAtomValue(atom);
  const loadMore = useAtomSet(atom);
  const [removal, unsuppress] = useAtom(unsuppressAtom, { mode: 'promiseExit' });
  const loaded = loadedPages(result);
  const rows = loaded.flatMap((p) => p.items);
  const more = loaded.at(-1)?.next !== undefined;
  const remove = useCallback(
    (address: string) =>
      report(
        unsuppress({
          params: { app, address },
          query: { stage },
          reactivityKeys: suppressedChanged(app, stage),
        }),
        `${address} can receive mail from ${stage} again`,
      ),
    [app, stage, unsuppress],
  );
  const tableColumns = useMemo(
    () => suppressedColumns(stage, removal.waiting, remove),
    [stage, removal.waiting, remove],
  );
  return (
    <Panel
      flush
      title="Suppression list"
      description="Addresses SES no longer sends to from this stage, after a bounce or a complaint"
    >
      {result._tag === 'Failure' && <ErrorNotice error={result.cause} className="mx-5 mb-3" />}
      {AsyncResult.isInitial(result) ? (
        <Loading rows={3} />
      ) : (
        <DataTable
          columns={tableColumns}
          data={rows}
          getRowId={(r) => r.address}
          empty={<EmptyState title="No suppressed addresses" />}
        />
      )}
      {more && (
        <div className="border-t px-5 py-2.5">
          <Button variant="outline" size="sm" onClick={() => loadMore()} disabled={result.waiting}>
            {result.waiting ? 'Loading…' : 'Load more'}
          </Button>
        </div>
      )}
    </Panel>
  );
}

const suppressed = columns<SuppressedAddress>();
function suppressedColumns(stage: string, busy: boolean, remove: (address: string) => Promise<boolean>) {
  return suppressed.columns([
    suppressed.accessor('address', {
      header: 'Address',
      // Takes the room the other columns leave, and truncates there rather than widening the table.
      meta: { className: 'w-full max-w-0' },
      cell: ({ getValue }) => <Mono className="block truncate">{getValue()}</Mono>,
    }),
    suppressed.accessor('reason', {
      header: 'Reason',
      cell: ({ getValue }) => (
        <StatusPill tone={getValue() === 'complaint' ? 'bad' : 'warn'}>
          {getValue() === 'complaint' ? 'Complaint' : 'Bounce'}
        </StatusPill>
      ),
    }),
    suppressed.accessor('since', {
      header: 'Since',
      meta: { className: 'max-sm:hidden', headerClassName: 'max-sm:hidden' },
      cell: ({ getValue }) => <span title={fmtDateTime(getValue())}>{relTime(getValue())}</span>,
    }),
    suppressed.display({
      id: 'actions',
      header: () => <span className="sr-only">Actions</span>,
      meta: { className: 'w-0 text-right' },
      cell: ({ row }) => {
        const { address } = row.original;
        return (
          <ConfirmAction
            trigger={<Button variant="outline" size="xs" aria-label={`Remove ${address}`} />}
            disabled={busy}
            title={`Remove ${address}?`}
            description={`SES sends mail from ${stage} to this address again.`}
            confirmLabel="Remove address"
            onConfirm={() => remove(address)}
          >
            Remove
          </ConfirmAction>
        );
      },
    }),
  ]);
}
