/**
 * One browser session: where it came from and on what, its replay when it
 * was recorded, and its timeline, which is every page view and how it went
 * (time visible, vitals), every event, error, failed call and flag read, and
 * the server requests its pages made, each linking its trace. Picking a moment
 * on the timeline plays the replay from there.
 */
import { useAtomValue } from '@effect/atom-react';
import {
  SESSION_MAX_MS,
  type SessionResponse,
  type SessionSummary,
  type Vital,
} from '@ericminassian/platform-core';
import { Link } from '@tanstack/react-router';
import { AsyncResult } from 'effect/reactivity';
import {
  ArrowLeftRight,
  ChartGantt,
  Copy,
  Eye,
  Flag,
  LogOut,
  MousePointerClick,
  ScrollText,
  TriangleAlert,
  Unplug,
} from 'lucide-react';
import { type ReactNode, useMemo, useState } from 'react';
import { ValueText, valueLabel } from '../../components/analytics/filters.tsx';
import { RequiresAnalytics } from '../../components/analytics/gate.tsx';
import {
  type ReplayMarker,
  ReplayPlayer,
  type ReplaySeek,
} from '../../components/analytics/replay-player.tsx';
import { VitalValue } from '../../components/analytics/vitals.tsx';
import {
  EmptyState,
  ErrorNotice,
  Mono,
  PageHeader,
  Panel,
  type Tone,
  TONE_TEXT,
} from '../../components/page.tsx';
import { Button } from '../../components/ui/button.tsx';
import { toast } from '../../components/ui/overlays.tsx';
import { Skeleton } from '../../components/ui/skeleton.tsx';
import { replayAtom, type SessionWindow, sessionAtom } from '../../data/analytics.ts';
import { fmtMs, fmtNum } from '../../format.ts';
import { countOf, fmtOffset, fmtSpan, VITAL_LABELS } from '../../lib/analytics.ts';
import { useStage, useTime } from '../../lib/hooks.ts';
import { usePrefs } from '../../lib/prefs.tsx';
import { timeFormat } from '../../lib/time.ts';
import { cn, keyed } from '../../lib/utils.ts';
import { sessionRoute } from '../../router.tsx';

type Item = SessionResponse['items'][number];

/** How far either side of `at` the session's lines are read: a session lasts a day at most. */
const AROUND = SESSION_MAX_MS + 3_600_000;

export function SessionPage() {
  const { app, sid } = sessionRoute.useParams();
  const { at } = sessionRoute.useSearch();
  const stage = useStage();
  const time = useTime();
  // Without a moment from a link, the window the page was opened with: a relative one moves every
  // minute, and the session it found doesn't.
  const [opened] = useState<SessionWindow>(() => ({ from: time.window.from, to: time.window.to }));
  const range: SessionWindow = useMemo(
    () => (at === undefined ? opened : { from: at - AROUND, to: at + AROUND }),
    [at, opened],
  );
  return (
    <RequiresAnalytics app={app} stage={stage} title="Session">
      <Session app={app} stage={stage} sid={sid} range={range} />
    </RequiresAnalytics>
  );
}

function Session({
  app,
  stage,
  sid,
  range,
}: {
  app: string;
  stage: string;
  sid: string;
  range: SessionWindow;
}) {
  const result = useAtomValue(sessionAtom({ app, stage, sid, ...range }));
  return AsyncResult.match(result, {
    onInitial: () => <SessionSkeleton sid={sid} />,
    onFailure: ({ cause }) => (
      <>
        <Header sid={sid} />
        <ErrorNotice error={cause} />
      </>
    ),
    onSuccess: ({ value }) => <SessionView app={app} stage={stage} range={range} data={value} />,
  });
}

function Header({ sid, session, actions }: { sid: string; session?: SessionSummary; actions?: ReactNode }) {
  const { utc } = usePrefs();
  const when = timeFormat(utc, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  return (
    <PageHeader
      title={
        <>
          Session <Mono className="text-xl font-medium text-muted-foreground">{sid}</Mono>
        </>
      }
      description={
        session
          ? `${when(session.start)} · ${fmtSpan(session.durationMs)} · ${countOf(session.pages, 'page', 'pages')}`
          : '\u00a0'
      }
      actions={actions}
    />
  );
}

function SessionSkeleton({ sid }: { sid: string }) {
  return (
    <>
      <Header sid={sid} />
      <Skeleton aria-busy className="h-[74px] rounded-xl" />
      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,3fr)_minmax(22rem,2fr)]">
        <Skeleton className="aspect-[16/11] rounded-xl" />
        <Skeleton className="h-[32rem] rounded-xl" />
      </div>
    </>
  );
}

const copySid = (sid: string) =>
  void navigator.clipboard.writeText(sid).then(
    () => toast.success('Copied the session id'),
    () => toast.error("Couldn't copy to the clipboard"),
  );

function SessionView({
  app,
  stage,
  range,
  data,
}: {
  app: string;
  stage: string;
  range: SessionWindow;
  data: SessionResponse;
}) {
  const s = data.session;
  const start = Date.parse(s.start);
  const end = Date.parse(s.end);
  const items = useMemo(() => data.items.filter((i) => i.event.t !== 'replay'), [data.items]);
  const [seek, setSeek] = useState<ReplaySeek | undefined>(undefined);
  const [now, setNow] = useState<number | undefined>(undefined);
  const markers = useMemo(
    () =>
      items.flatMap((i): ReplayMarker[] => {
        const look = lookOf(i);
        return look.mark ? [{ ts: Date.parse(i.ts), tone: look.tone, label: look.title }] : [];
      }),
    [items],
  );
  const logs = { q: s.sid, from: start - 60_000, to: end + 60_000, range: undefined };
  return (
    <>
      <Header
        sid={s.sid}
        session={s}
        actions={
          <>
            <Button
              variant="outline"
              size="sm"
              render={
                <Link
                  to="/apps/$app/logs"
                  params={{ app }}
                  search={(prev) => ({ ...prev, ...logs, f: undefined })}
                />
              }
            >
              <ScrollText />
              Logs
            </Button>
            <Button variant="outline" size="sm" onClick={() => copySid(s.sid)}>
              <Copy />
              Copy id
            </Button>
          </>
        }
      />
      <Facts session={s} />
      {data.items.length === 0 ? (
        <Panel>
          <EmptyState title="Nothing recorded for this session in the window" />
        </Panel>
      ) : (
        <div
          className={cn(
            'grid grid-cols-1 items-start gap-4',
            s.replay && 'xl:grid-cols-[minmax(0,3fr)_minmax(22rem,2fr)]',
          )}
        >
          {s.replay && (
            <Replay
              app={app}
              stage={stage}
              sid={s.sid}
              range={range}
              markers={markers}
              seek={seek}
              onTime={setNow}
            />
          )}
          <Timeline
            app={app}
            items={items}
            start={start}
            now={s.replay ? now : undefined}
            onSeek={s.replay ? (ts) => setSeek({ ts, nonce: Date.now() }) : undefined}
          />
        </div>
      )}
    </>
  );
}

function Facts({ session: s }: { session: SessionSummary }) {
  const facts: Array<[string, ReactNode]> = [
    ['Entry', <Mono key="entry">{s.entry}</Mono>],
    ['Came from', s.ref ? <Mono key="ref">{s.ref}</Mono> : s.ch ? valueLabel('channel', s.ch) : '—'],
    ['Where', s.country ? <ValueText key="where" dim="country" value={s.country} /> : 'Unknown'],
    ['Device', s.dev ? valueLabel('device', s.dev) : '—'],
    ['Browser', [s.br, s.os].filter(Boolean).join(' · ') || '—'],
    ['User', s.user ? <Mono key="user">{s.user}</Mono> : 'Anonymous'],
    [
      'Errors · events',
      <span key="counts" className="tabular">
        <span className={cn(s.errors > 0 && 'text-bad')}>{fmtNum(s.errors)}</span> · {fmtNum(s.events)}
      </span>,
    ],
  ];
  return (
    <dl className="grid min-w-0 grid-cols-2 overflow-hidden rounded-xl border bg-card md:grid-cols-4 xl:grid-cols-7 [&>div]:-mt-px [&>div]:-ml-px [&>div]:border-t [&>div]:border-l">
      {facts.map(([label, value]) => (
        <div key={label} className="flex min-w-0 flex-col gap-1 px-5 py-3.5">
          <dt className="text-[13px] text-muted-foreground">{label}</dt>
          <dd className="min-w-0 truncate text-sm font-medium">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Replay({
  app,
  stage,
  sid,
  range,
  markers,
  seek,
  onTime,
}: {
  app: string;
  stage: string;
  sid: string;
  range: SessionWindow;
  markers: readonly ReplayMarker[];
  seek: ReplaySeek | undefined;
  onTime: (ts: number) => void;
}) {
  const result = useAtomValue(replayAtom({ app, stage, sid, ...range }));
  return AsyncResult.match(result, {
    onInitial: () => <Skeleton aria-busy className="aspect-[16/11] rounded-xl" />,
    onFailure: ({ cause }) => <ErrorNotice error={cause} />,
    onSuccess: ({ value }) =>
      value.chunks.length === 0 ? (
        <Panel>
          <EmptyState title="The recording has expired">Recordings are kept for 30 days.</EmptyState>
        </Panel>
      ) : (
        <ReplayPlayer
          key={sid}
          chunks={value.chunks}
          markers={markers}
          seek={seek}
          onTime={onTime}
          className="xl:sticky xl:top-4"
        />
      ),
  });
}

// ---------------------------------------------------------------------------
// The timeline
// ---------------------------------------------------------------------------

interface Look {
  readonly icon: ReactNode;
  readonly tone: Tone;
  /** What happened, in a few words (also the replay marker's label). */
  readonly title: string;
  /** Shown on the replay's scrubber. */
  readonly mark: boolean;
}

/** The vitals a page reports as it's left; TTFB and FCP come with its view. */
const VITALS_OF_LEAVE: readonly Extract<Vital, 'lcp' | 'inp' | 'cls'>[] = ['lcp', 'inp', 'cls'];

function lookOf(item: Item): Look {
  const e = item.event;
  switch (e.t) {
    case 'view':
      return { icon: <Eye />, tone: 'info', title: `Viewed ${e.path}`, mark: true };
    case 'leave':
      return { icon: <LogOut />, tone: 'muted', title: `Left ${e.path}`, mark: false };
    case 'track':
      return { icon: <MousePointerClick />, tone: 'muted', title: e.name, mark: true };
    case 'err':
      return { icon: <TriangleAlert />, tone: 'bad', title: `${e.name}: ${e.message}`, mark: true };
    case 'call':
      return { icon: <Unplug />, tone: 'bad', title: `${e.method} ${e.route} failed`, mark: true };
    case 'exposure':
      return { icon: <Flag />, tone: 'muted', title: `${e.flag} = ${e.variant}`, mark: false };
    case 'req':
      return {
        icon: <ArrowLeftRight />,
        tone: e.status >= 500 ? 'bad' : e.status >= 400 ? 'warn' : 'muted',
        title: `${e.method} ${e.route}`,
        mark: e.status >= 500,
      };
    // A session's own lines are its browser's and its requests'; anything else reads by its kind.
    case 'job':
    case 'span':
    case 'log':
    case 'metric':
    case 'limit':
    case 'env':
    case 'replay':
      break;
  }
  return { icon: <ScrollText />, tone: 'muted', title: e.t, mark: false };
}

function Timeline({
  app,
  items,
  start,
  now,
  onSeek,
}: {
  app: string;
  items: readonly Item[];
  start: number;
  /** The replay's moment: items up to it are what the replay has shown. */
  now: number | undefined;
  onSeek: ((ts: number) => void) | undefined;
}) {
  const current = now === undefined ? -1 : items.findLastIndex((i) => Date.parse(i.ts) <= now);
  return (
    <Panel flush title="Timeline" description={`${countOf(items.length, 'moment', 'moments')}, in order`}>
      <ol aria-label="Session timeline" className="flex flex-col pb-1">
        {keyed(items, (it) => `${it.ts}:${it.stream}:${it.event.t}`).map(({ key, item }, i) => {
          const look = lookOf(item);
          const ts = Date.parse(item.ts);
          return (
            <li
              key={key}
              aria-current={i === current ? 'step' : undefined}
              className={cn(
                'grid grid-cols-[3.25rem_1.25rem_minmax(0,1fr)] items-start gap-x-2.5 border-t px-4 py-2 text-[13px] transition-colors first:border-t-0',
                look.tone === 'bad' && 'bg-bad-mark/[0.05]',
                i === current && 'bg-accent',
                now !== undefined && ts > now && 'opacity-60',
              )}
            >
              {onSeek ? (
                <button
                  type="button"
                  aria-label={`Play from ${fmtOffset(ts - start)}`}
                  onClick={() => onSeek(ts)}
                  className="h-5 rounded-sm text-left font-mono text-[12px] text-muted-foreground tabular outline-hidden hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid"
                >
                  {fmtOffset(ts - start)}
                </button>
              ) : (
                <span className="h-5 font-mono text-[12px] leading-5 text-muted-foreground tabular">
                  {fmtOffset(ts - start)}
                </span>
              )}
              <span
                aria-hidden
                className={cn('grid h-5 place-items-center [&>svg]:size-3.5', TONE_TEXT[look.tone])}
              >
                {look.icon}
              </span>
              <div className="min-w-0">
                <ItemText app={app} item={item} />
              </div>
            </li>
          );
        })}
      </ol>
    </Panel>
  );
}

const linkLook =
  'rounded-sm outline-hidden hover:underline focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid';

function ItemText({ app, item }: { app: string; item: Item }) {
  const e = item.event;
  switch (e.t) {
    case 'view':
      return (
        <div className="flex min-w-0 flex-col">
          <span className="truncate">
            Viewed <Mono className="text-foreground">{e.path}</Mono>
          </span>
          {(e.ref || e.ttfb !== undefined) && (
            <span className="truncate text-xs text-muted-foreground">
              {[
                e.ref && `from ${e.ref}`,
                e.ttfb !== undefined && `TTFB ${fmtMs(e.ttfb)}`,
                e.fcp !== undefined && `FCP ${fmtMs(e.fcp)}`,
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          )}
        </div>
      );
    case 'leave':
      return (
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate text-muted-foreground">
            {fmtSpan(e.ms)} on <Mono>{e.path}</Mono>
            {e.scroll !== undefined && `, scrolled ${Math.round(e.scroll)}%`}
            {e.rage ? `, ${countOf(e.rage, 'rage click', 'rage clicks')}` : ''}
          </span>
          <span className="flex flex-wrap gap-x-3 text-xs">
            {VITALS_OF_LEAVE.map((v) =>
              e[v] === undefined ? null : (
                <span key={v} className="inline-flex items-center gap-1">
                  <span className="text-muted-foreground">{VITAL_LABELS[v]}</span>
                  <VitalValue vital={v} value={e[v]} />
                </span>
              ),
            )}
          </span>
        </div>
      );
    case 'track':
      return (
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <Mono className="font-medium">{e.name}</Mono>
          {e.props && Object.keys(e.props).length > 0 && (
            <Mono className="truncate text-[12px] text-muted-foreground">{JSON.stringify(e.props)}</Mono>
          )}
          {e.src === 'server' && <span className="text-xs text-subtle">server</span>}
        </span>
      );
    case 'err':
      return (
        <span className="flex min-w-0 flex-col">
          <Link
            to="/apps/$app/errors"
            params={{ app }}
            search={(prev) => ({ ...prev, fp: e.fingerprint, source: 'browser', status: 'all' })}
            className={cn('truncate font-medium text-bad', linkLook)}
          >
            {e.name}: {e.message}
          </Link>
          {e.path && <Mono className="truncate text-[12px] text-muted-foreground">{e.path}</Mono>}
        </span>
      );
    case 'call':
      return (
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <span className="truncate">
            <span className="font-mono text-[11.5px] text-subtle">{e.method}</span> <Mono>{e.route}</Mono>
          </span>
          <span className="text-bad">
            {e.reason === 'http'
              ? `answered ${e.status}`
              : e.reason === 'network'
                ? 'never reached the server'
                : e.reason === 'abort'
                  ? 'aborted'
                  : 'timed out'}
          </span>
          <span className="text-xs text-muted-foreground tabular">{fmtMs(e.ms)}</span>
        </span>
      );
    case 'exposure':
      return (
        <span className="truncate text-muted-foreground">
          Flag{' '}
          <Link
            to="/apps/$app/flags/$flag"
            params={{ app, flag: e.flag }}
            className={cn('font-mono text-[12.5px] text-foreground', linkLook)}
          >
            {e.flag}
          </Link>{' '}
          read as <Mono className="text-foreground">{e.variant}</Mono>
        </span>
      );
    case 'req':
      return (
        <span className="flex min-w-0 items-baseline gap-x-2">
          <span className="min-w-0 truncate">
            <span className="font-mono text-[11.5px] text-subtle">{e.method}</span> <Mono>{e.route}</Mono>
          </span>
          <span
            className={cn(
              'tabular',
              e.status >= 500 ? 'text-bad' : e.status >= 400 ? 'text-warn' : 'text-muted-foreground',
            )}
          >
            {e.status}
          </span>
          <span className="text-xs text-muted-foreground tabular">{fmtMs(e.dur)}</span>
          {e.trace && (
            <Link
              to="/apps/$app/traces/$trace"
              params={{ app, trace: e.trace }}
              aria-label={`Trace of ${e.method} ${e.route}`}
              className={cn(
                'ml-auto inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground hover:text-foreground',
                linkLook,
              )}
            >
              <ChartGantt aria-hidden className="size-3.5" />
              Trace
            </Link>
          )}
        </span>
      );
    case 'job':
    case 'span':
    case 'log':
    case 'metric':
    case 'limit':
    case 'env':
    case 'replay':
      break;
  }
  return <span className="text-muted-foreground">{e.t}</span>;
}
