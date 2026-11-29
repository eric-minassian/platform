/**
 * One browser session: where it came from and on what, its replay when it
 * was recorded, and its timeline, which is every page view and how it went
 * (time visible, vitals), every event, error, failed call and flag read, and
 * the server requests its pages made, each linking its trace. Picking a moment
 * on the timeline plays the replay from there; as the replay plays, the
 * timeline follows it.
 */
import { useAtomValue } from '@effect/atom-react';
import {
  SESSION_MAX_MS,
  type SessionResponse,
  type SessionSummary,
  type Vital,
} from '@ericminassian/platform-core';
import { Link, useLocation } from '@tanstack/react-router';
import { AsyncResult } from 'effect/reactivity';
import {
  ArrowLeftRight,
  ChartGantt,
  Copy,
  Eye,
  Flag,
  LogOut,
  MonitorPlay,
  MousePointerClick,
  ScrollText,
  TriangleAlert,
  Unplug,
} from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { isNotFound } from '../../client.ts';
import { ValueText, valueLabel } from '../../components/analytics/filters.tsx';
import {
  type ReplayMarker,
  ReplayPlayer,
  type ReplaySeek,
} from '../../components/analytics/replay-player.tsx';
import { VitalValue } from '../../components/analytics/vitals.tsx';
import {
  BackLink,
  EmptyState,
  Flagged,
  Loading,
  LoadError,
  Mono,
  PageHeader,
  Panel,
  ScrollFade,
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

/**
 * The replay beside the timeline once the page has room for both at a size
 * the recording can be read at (a container query on the page): the timeline
 * then takes the replay's height and scrolls. Narrower, the timeline goes
 * under the replay, which takes the page's width.
 */
const SPLIT = '@min-[80rem]:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]';

/** The timeline beside a replay asks for this much at least, so a short replay doesn't squeeze it. */
const TIMELINE_FLOOR = 320;

export function SessionPage() {
  const { app, sid } = sessionRoute.useParams();
  const { at } = sessionRoute.useSearch();
  // Whether it was recorded, when the link that opened it knew (the sessions list does).
  const replay = useLocation({ select: (l) => l.state.replay });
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
    <>
      <BackLink
        to="/apps/$app/sessions"
        params={{ app }}
        search={(prev: Record<string, unknown>) => ({ ...prev, at: undefined })}
      >
        Sessions
      </BackLink>
      <Session app={app} stage={stage} sid={sid} range={range} replay={replay} />
    </>
  );
}

function Session({
  app,
  stage,
  sid,
  range,
  replay,
}: {
  app: string;
  stage: string;
  sid: string;
  range: SessionWindow;
  replay: boolean | undefined;
}) {
  const result = useAtomValue(sessionAtom({ app, stage, sid, ...range }));
  return AsyncResult.match(result, {
    onInitial: () => <SessionLoading sid={sid} replay={replay} />,
    onFailure: ({ cause, previousSuccess }) =>
      // A refresh that fails keeps what the page showed.
      previousSuccess._tag === 'Some' ? (
        <SessionView app={app} stage={stage} range={range} data={previousSuccess.value.value} />
      ) : (
        <>
          <Header sid={sid} failed />
          {isNotFound(cause) ? (
            <Panel>
              <EmptyState
                icon={<MonitorPlay />}
                title={
                  <>
                    No session <Mono>{sid}</Mono> on {stage}
                  </>
                }
                action={
                  <Button
                    variant="outline"
                    size="sm"
                    render={
                      <Link
                        to="/apps/$app/sessions"
                        params={{ app }}
                        search={(prev) => ({ ...prev, at: undefined, f: undefined })}
                      />
                    }
                  >
                    All sessions
                  </Button>
                }
              >
                It may be older than the stage’s log retention, or from another stage.
              </EmptyState>
            </Panel>
          ) : (
            <Panel>
              <LoadError error={cause} />
            </Panel>
          )}
        </>
      ),
    onSuccess: ({ value }) => <SessionView app={app} stage={stage} range={range} data={value} />,
  });
}

function Header({
  sid,
  session,
  failed = false,
  actions,
}: {
  sid: string;
  session?: SessionSummary;
  /** The session couldn't be read: there's nothing to describe, so no line for it. */
  failed?: boolean;
  actions?: ReactNode;
}) {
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
          Session <Mono className="min-w-0 truncate text-xl font-medium text-muted-foreground">{sid}</Mono>
        </>
      }
      description={
        session ? (
          [
            when(session.start),
            fmtSpan(session.durationMs),
            countOf(session.pages, 'page', 'pages'),
            countOf(session.events, 'event', 'events'),
          ].join(' · ')
        ) : failed ? undefined : (
          // The description's own line box, so the header is as tall loading as loaded.
          <span aria-busy className="flex items-center">
            {'\u200b'}
            <Skeleton className="h-3.5 w-64 max-w-full" />
          </span>
        )
      }
      actions={actions}
    />
  );
}

/**
 * Where the facts strip has room: two columns on a phone, three, then all six in a row, sized to
 * what they hold: the device ("Desktop · Chrome · macOS") gets the most, the error count its own.
 */
const FACT_CELLS =
  'grid min-w-0 grid-cols-2 overflow-hidden rounded-xl border bg-card @min-[40rem]:grid-cols-3 @min-[64rem]:grid-cols-[repeat(3,minmax(0,1fr))_minmax(0,1.6fr)_minmax(0,1fr)_auto] [&>div]:-mt-px [&>div]:-ml-px [&>div]:border-t [&>div]:border-l';

const FACT_LABELS = ['Entry', 'Came from', 'Where', 'Device', 'User', 'Errors'] as const;

/**
 * The page's shape while the session loads: its header, facts, and the replay beside the timeline
 * unless the link said it wasn't recorded (not knowing, the replay's place is held).
 */
function SessionLoading({ sid, replay }: { sid: string; replay: boolean | undefined }) {
  return (
    <>
      <Header sid={sid} />
      <div aria-busy className={FACT_CELLS}>
        {FACT_LABELS.map((label) => (
          <div key={label} className="flex min-w-0 flex-col gap-1 px-5 py-3.5">
            <span className="text-[13px] text-muted-foreground">{label}</span>
            <span className="flex items-center text-sm">
              {'\u200b'}
              <Skeleton className="h-3.5 w-20" />
            </span>
          </div>
        ))}
      </div>
      <div className={cn('grid grid-cols-1 gap-4', replay === false ? 'items-start' : SPLIT)}>
        {replay !== false && (
          <ReplayFrame>
            <Skeleton aria-busy className="absolute inset-0 rounded-none" />
          </ReplayFrame>
        )}
        <Panel flush title="Timeline" description={<Skeleton className="my-1 h-3 w-40" />}>
          <Loading rows={6} />
        </Panel>
      </div>
    </>
  );
}

/**
 * The replay's frame while there's no player in it (loading, failed, gone):
 * the player's own proportions and its control bar's height, so it opens in
 * place.
 */
function ReplayFrame({ children }: { children: ReactNode }) {
  return (
    <section aria-label="Replay" className="flex min-w-0 flex-col overflow-hidden rounded-xl border bg-card">
      <div className="relative aspect-[16/10] max-h-[62vh] min-h-60 w-full bg-muted">{children}</div>
      <div className="h-11 border-t" />
    </section>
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
                  search={(prev) => ({ ...prev, ...logs, f: undefined, at: undefined })}
                />
              }
            >
              <ScrollText />
              View logs
            </Button>
            <Button variant="outline" size="sm" onClick={() => copySid(s.sid)}>
              <Copy />
              Copy id
            </Button>
          </>
        }
      />
      <Facts session={s} />
      {items.length === 0 ? (
        <Panel>
          <EmptyState title="Nothing recorded for this session in the window" />
        </Panel>
      ) : (
        <div className={cn('grid grid-cols-1 gap-4', s.replay ? SPLIT : 'items-start')}>
          {s.replay && (
            <Replay
              app={app}
              stage={stage}
              sid={s.sid}
              range={range}
              span={{ start, end }}
              markers={markers}
              seek={seek}
              onTime={setNow}
            />
          )}
          <Timeline
            app={app}
            items={items}
            start={start}
            contained={s.replay}
            now={s.replay ? now : undefined}
            onSeek={s.replay ? (ts) => setSeek({ ts, nonce: Date.now() }) : undefined}
          />
        </div>
      )}
    </>
  );
}

function Facts({ session: s }: { session: SessionSummary }) {
  const device = [s.dev && valueLabel('device', s.dev), s.br, s.os].filter(Boolean).join(' · ');
  const values: Record<(typeof FACT_LABELS)[number], { node: ReactNode; text: string }> = {
    Entry: { node: <Mono>{s.entry}</Mono>, text: s.entry },
    'Came from': s.ref
      ? { node: s.ref, text: s.ref }
      : s.ch
        ? { node: valueLabel('channel', s.ch), text: valueLabel('channel', s.ch) }
        : { node: '—', text: 'Unknown' },
    Where: s.country
      ? { node: <ValueText dim="country" value={s.country} />, text: valueLabel('country', s.country) }
      : { node: 'Unknown', text: 'Unknown' },
    Device: { node: device || '—', text: device || 'Unknown' },
    User: s.user ? { node: <Mono>{s.user}</Mono>, text: s.user } : { node: 'Anonymous', text: 'Anonymous' },
    Errors: {
      node: (
        <Flagged tone={s.errors > 0 ? 'bad' : undefined}>
          <span className="tabular">{fmtNum(s.errors)}</span>
        </Flagged>
      ),
      text: countOf(s.errors, 'error', 'errors'),
    },
  };
  return (
    <dl className={FACT_CELLS}>
      {FACT_LABELS.map((label) => (
        <div key={label} className="flex min-w-0 flex-col gap-1 px-5 py-3.5">
          <dt className="text-[13px] text-muted-foreground">{label}</dt>
          {/* Cut to its cell where there's no room: the whole value is its title. */}
          <dd title={values[label].text} className="min-w-0 truncate text-sm font-medium">
            {values[label].node}
          </dd>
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
  span,
  markers,
  seek,
  onTime,
}: {
  app: string;
  stage: string;
  sid: string;
  range: SessionWindow;
  span: { start: number; end: number };
  markers: readonly ReplayMarker[];
  seek: ReplaySeek | undefined;
  onTime: (ts: number) => void;
}) {
  const result = useAtomValue(replayAtom({ app, stage, sid, ...range }));
  return AsyncResult.match(result, {
    onInitial: () => (
      <ReplayFrame>
        <Skeleton aria-busy className="absolute inset-0 rounded-none" />
      </ReplayFrame>
    ),
    onFailure: ({ cause }) => (
      <ReplayFrame>
        <div className="absolute inset-0 grid place-items-center">
          {isNotFound(cause) ? <Expired /> : <LoadError error={cause} />}
        </div>
      </ReplayFrame>
    ),
    onSuccess: ({ value }) =>
      value.chunks.length === 0 ? (
        <ReplayFrame>
          <div className="absolute inset-0 grid place-items-center">
            <Expired />
          </div>
        </ReplayFrame>
      ) : (
        <ReplayPlayer
          key={sid}
          chunks={value.chunks}
          markers={markers}
          span={span}
          seek={seek}
          onTime={onTime}
        />
      ),
  });
}

function Expired() {
  return (
    <EmptyState icon={<MonitorPlay />} title="The recording has expired" className="py-6">
      Recordings are kept for 30 days.
    </EmptyState>
  );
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
  contained,
  now,
  onSeek,
}: {
  app: string;
  items: readonly Item[];
  start: number;
  /** Beside the replay: it takes the replay's height and scrolls inside it. */
  contained: boolean;
  /** The replay's moment: items up to it are what the replay has shown. */
  now: number | undefined;
  onSeek: ((ts: number) => void) | undefined;
}) {
  const list = useRef<HTMLOListElement>(null);
  const current = now === undefined ? -1 : items.findLastIndex((i) => Date.parse(i.ts) <= now);
  // As the replay plays, the moment it's at stays in view: the list scrolls, never the page.
  useEffect(() => {
    const ol = list.current;
    const scroller = ol?.parentElement;
    const li = current >= 0 ? ol?.children[current] : undefined;
    if (!scroller || !(li instanceof HTMLElement) || scroller.scrollHeight <= scroller.clientHeight) return;
    const top = li.offsetTop - ol.offsetTop;
    const bottom = top + li.offsetHeight;
    // A margin for the fade at the list's foot.
    if (top < scroller.scrollTop || bottom > scroller.scrollTop + scroller.clientHeight - 48)
      scroller.scrollTo({
        top: Math.max(0, top - scroller.clientHeight / 3),
        behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
      });
  }, [current]);
  const count = countOf(items.length, 'entry', 'entries');
  return (
    <Panel
      flush
      title="Timeline"
      description={onSeek ? `${count} · pick a time to play from there` : `${count}, oldest first`}
      bodyClassName="flex flex-col"
    >
      <ScrollFade
        floor={contained ? TIMELINE_FLOOR : undefined}
        className={cn('min-h-0 flex-1', contained && '@min-[80rem]:contain-size')}
      >
        <ol ref={list} aria-label="Session timeline" className="flex flex-col pb-1">
          {keyed(items, (it) => `${it.ts}:${it.stream}:${it.event.t}`).map(({ key, item }, i) => {
            const look = lookOf(item);
            const ts = Date.parse(item.ts);
            return (
              <li
                key={key}
                aria-current={i === current ? 'step' : undefined}
                className={cn(
                  'grid grid-cols-[3.25rem_1.25rem_minmax(0,1fr)] items-start gap-x-2.5 border-t px-4 py-2 text-[13px] transition-[background-color,opacity] duration-200 first:border-t-0 motion-reduce:transition-none',
                  look.tone === 'bad' && 'bg-bad-mark/[0.05]',
                  i === current && 'bg-accent shadow-[inset_2px_0_0_var(--foreground)]',
                  now !== undefined && ts > now && 'opacity-60',
                )}
              >
                {onSeek ? (
                  <button
                    type="button"
                    aria-label={`Play from ${fmtOffset(ts - start)}`}
                    onClick={() => onSeek(ts)}
                    className="h-5 rounded-sm text-left font-mono text-[12px] text-muted-foreground tabular outline-hidden hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid active:text-foreground"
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
      </ScrollFade>
    </Panel>
  );
}

const linkLook =
  'rounded-sm outline-hidden hover:underline focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid';

const CALL_FAILURE: Record<'network' | 'abort' | 'timeout', string> = {
  network: 'never reached the server',
  abort: 'aborted',
  timeout: 'timed out',
};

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
          {/* The message is what tells one error from another: two lines before it's cut. */}
          <Link
            to="/apps/$app/errors"
            params={{ app }}
            search={(prev) => ({
              ...prev,
              fp: e.fingerprint,
              source: 'browser',
              status: 'all',
              at: undefined,
              f: undefined,
            })}
            title={`${e.name}: ${e.message}`}
            className={cn('line-clamp-2 font-medium break-words text-bad', linkLook)}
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
            {e.reason === 'http' ? `answered ${e.status}` : CALL_FAILURE[e.reason]}
          </span>
          <span className="text-xs whitespace-nowrap text-muted-foreground tabular">{fmtMs(e.ms)}</span>
        </span>
      );
    case 'exposure':
      return (
        <span className="block truncate text-muted-foreground">
          Flag{' '}
          <Link
            to="/apps/$app/flags/$flag"
            params={{ app, flag: e.flag }}
            search={(prev) => ({ ...prev, at: undefined, f: undefined })}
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
          <span className="tabular">
            <Flagged tone={e.status >= 500 ? 'bad' : e.status >= 400 ? 'warn' : undefined}>
              {e.status}
            </Flagged>
          </span>
          <span className="text-xs whitespace-nowrap text-muted-foreground tabular">{fmtMs(e.dur)}</span>
          {e.trace && (
            <Link
              to="/apps/$app/traces/$trace"
              params={{ app, trace: e.trace }}
              search={(prev) => ({ ...prev, at: Date.parse(item.ts), f: undefined })}
              aria-label={`Trace of ${e.method} ${e.route}`}
              className={cn(
                'ml-auto inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground hover:text-foreground',
                linkLook,
              )}
            >
              <ChartGantt aria-hidden className="size-3.5" />
              {/* The icon alone on a phone, so the route keeps the room. */}
              <span className="max-sm:sr-only">Trace</span>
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
