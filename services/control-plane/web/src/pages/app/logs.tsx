/**
 * An app stage's logs. Search text, pick facets, read the volume by level
 * (drag across it to zoom), open a line beside the list for every field it
 * carries; or tail live, or switch to Logs Insights for anything filters
 * can't express.
 */
import { useAtomSet, useAtomValue } from '@effect/atom-react';
import type { LogFilters, LogLine } from '@ericminassian/platform-core';
import { QUERY_RESOLUTION_MS } from '@ericminassian/platform-core';
import { useNavigate } from '@tanstack/react-router';
import { createListboxController } from '@ui-sdk/react/listbox';
import { useShortcut } from '@ui-sdk/react/shortcuts';
import { Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { ListFilter, Pause, Play, Radio, Search, SearchX, X } from 'lucide-react';
import {
  createContext,
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ApiClient, apiUrl, fresh, loadedPages, pages, timeToLive } from '../../client.ts';
import { HeldWindow, heldFade } from '../../components/charts/chart-group.tsx';
import { ChartSkeleton } from '../../components/charts/frame.tsx';
import { TimeChart } from '../../components/charts/time-chart.tsx';
import { Facets } from '../../components/logs/facets.tsx';
import { Insights, SAMPLE_QUERY } from '../../components/logs/insights.tsx';
import { useLiveTail } from '../../components/logs/live-tail.ts';
import { LogDetail } from '../../components/logs/log-detail.tsx';
import { LEVEL_COLORS, LogTable, lineKeys } from '../../components/logs/log-table.tsx';
import { EmptyState, ErrorNotice, Loading, LoadError, PageHeader } from '../../components/page.tsx';
import { Button } from '../../components/ui/button.tsx';
import {
  Drawer,
  DrawerBody,
  DrawerClose,
  DrawerContent,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  DrawerTrigger,
} from '../../components/ui/drawer.tsx';
import { InputGroup, InputGroupAddon, InputGroupInput } from '../../components/ui/input.tsx';
import { Kbd } from '../../components/ui/kbd.tsx';
import { Segmented } from '../../components/ui/segmented.tsx';
import { Skeleton } from '../../components/ui/skeleton.tsx';
import { family } from '../../data/atoms.ts';
import { useLiveManifest } from '../../data/hooks.ts';
import { fmtNum } from '../../format.ts';
import {
  isStandIn,
  useAutoRefresh,
  useHeld,
  useMediaQuery,
  useStage,
  useSticky,
  useTime,
} from '../../lib/hooks.ts';
import { usePrefs } from '../../lib/prefs.tsx';
import { apiTime, type TimeSearch } from '../../lib/time.ts';
import { cn } from '../../lib/utils.ts';
import { viewResolution } from '../../lib/view.ts';
import { logsRoute } from '../../router.tsx';

interface LogsKey {
  readonly app: string;
  readonly stage: string;
  readonly time: TimeSearch;
  readonly q: string | undefined;
  readonly f: LogFilters | undefined;
}

const hasFilters = (f: LogFilters | undefined) =>
  !!f && Object.values(f).some((v) => (Array.isArray(v) ? v.length > 0 : !!v));

/** How many values the filters pick, across every facet. */
const filterCount = (f: LogFilters) =>
  Object.values(f).reduce<number>((n, v) => n + (Array.isArray(v) ? v.length : v ? 1 : 0), 0);

/**
 * A CloudWatch filter pattern (`{ $.status >= 500 }`, `?a ?b`) rather than
 * text. Only the line search reads one: facets, volume and structured
 * filters run on Logs Insights, which can't.
 */
const isPattern = (q: string | undefined) => /^\s*[{?]/.test(q ?? '');

const PATTERN_NOTE = 'Counts need plain text: a filter pattern only lists the lines it matches.';

// In the buckets every chart of the range takes (`viewResolution`), so the volume's bars don't change
// size, and its peak its height, with the room the list leaves it.
const statsAtom = family((k: LogsKey) =>
  fresh(
    ApiClient.query('observe', 'logStats', {
      params: { app: k.app },
      query: {
        stage: k.stage,
        ...apiTime(k.time),
        res: viewResolution(k.time),
        ...(k.q ? { q: k.q } : {}),
        ...(hasFilters(k.f) ? { f: k.f } : {}),
      },
      timeToLive,
    }),
    { staleTime: '30 seconds' },
  ),
);

const linesAtom = family((k: LogsKey) =>
  pages(
    (next) =>
      ApiClient.use((client) =>
        client.observe.logs({
          params: { app: k.app },
          query: {
            stage: k.stage,
            ...apiTime(k.time),
            ...(k.q ? { q: k.q } : {}),
            ...(hasFilters(k.f) ? { f: k.f } : {}),
            limit: 200,
            ...(next ? { next } : {}),
          },
        }),
      ),
    (page) => page.nextToken,
  ),
);

const LEVELS = ['error', 'warn', 'info', 'debug', 'system'] as const;

type Mode = 'search' | 'live' | 'insights';

/**
 * Whether the list still shows the previous search's lines (dimmed) while the
 * new ones load: the volume and the facet counts hold theirs too, so the
 * page never shows one filter's counts over another's rows.
 */
const LinesHeld = createContext<{ readonly held: boolean; readonly setHeld: (held: boolean) => void }>({
  held: false,
  setHeld: () => undefined,
});

export function LogsPage() {
  const { app } = logsRoute.useParams();
  const search = logsRoute.useSearch();
  const navigate = useNavigate({ from: logsRoute.fullPath });
  const stage = useStage();
  const time = useTime();
  const { utc } = usePrefs();
  const filters = search.f ?? {};
  const mode: Mode = search.insights !== undefined ? 'insights' : search.live ? 'live' : 'search';

  const setSearch = (patch: Record<string, unknown>, replace = false) =>
    void navigate({ search: (prev) => ({ ...prev, ...patch }), replace });
  const setFilters = (f: LogFilters) => setSearch({ f: hasFilters(f) ? f : undefined });

  const scope = { app, stage, q: search.q, filters, utc };
  const manifest = useLiveManifest(app, stage);
  const streams = useMemo(
    () =>
      manifest
        ? [
            ...(manifest.web ? ['web'] : []),
            ...(manifest.worker ? ['worker'] : []),
            ...(manifest.analytics ? ['browser'] : []),
          ]
        : [],
    [manifest],
  );
  const [held, setHeld] = useState(false);
  const linesHeld = useMemo(() => ({ held: mode === 'search' && held, setHeld }), [mode, held]);
  // Below `lg` the facets don't fit beside the lines; a button opens them in a drawer instead.
  const narrow = useMediaQuery('(max-width: 1023px)');
  const facets = (heading: boolean) =>
    isPattern(search.q) ? (
      <Facets
        stats={undefined}
        filters={filters}
        onChange={setFilters}
        note="No counts for a filter pattern."
        heading={heading}
        streams={streams}
      />
    ) : (
      <CountedFacets
        {...scope}
        time={time.search}
        streams={streams}
        onChange={setFilters}
        heading={heading}
      />
    );
  return (
    <LinesHeld.Provider value={linesHeld}>
      <PageHeader
        title="Logs"
        actions={
          <Segmented<Mode>
            label="Mode"
            value={mode}
            onChange={(m) =>
              setSearch({
                insights: m === 'insights' ? (search.insights ?? SAMPLE_QUERY) : undefined,
                live: m === 'live' ? true : undefined,
              })
            }
            options={[
              { value: 'search', label: 'Search' },
              { value: 'live', label: 'Live' },
              { value: 'insights', label: 'Insights' },
            ]}
          />
        }
      />
      {mode === 'insights' ? (
        <Insights
          app={app}
          stage={stage}
          time={time.search}
          query={search.insights ?? SAMPLE_QUERY}
          onQueryChange={(insights) => setSearch({ insights }, true)}
        />
      ) : (
        <>
          <div className="flex gap-2">
            <SearchBox
              key={search.q ?? ''}
              q={search.q}
              onSearch={(q) => setSearch({ q })}
              placeholder={
                narrow
                  ? 'Search text or a pattern'
                  : 'Search text, or a filter pattern like { $.status >= 500 }'
              }
            />
            {narrow && (
              <FiltersDrawer filters={filters} onClear={() => setFilters({})}>
                {facets(false)}
              </FiltersDrawer>
            )}
          </div>
          {/* Fills the panel to its bottom edge (the shell's padding is for pages that scroll). A 0px
              basis keeps the lines from sizing the page: they scroll inside instead. */}
          <div className="flex min-h-[30rem] grow basis-0 gap-6">
            {!narrow && (
              <aside aria-label="Filters" className="relative w-52 shrink-0 overflow-y-auto pb-4">
                {facets(true)}
              </aside>
            )}
            {mode === 'live' ? (
              <LiveView {...scope} onFilter={(patch) => setFilters({ ...filters, ...patch })} />
            ) : (
              <SearchView
                {...scope}
                time={time.search}
                withDate={time.window.to - time.window.from > 86_400_000}
                onFilter={(patch) => setFilters({ ...filters, ...patch })}
              />
            )}
          </div>
        </>
      )}
    </LinesHeld.Provider>
  );
}

function SearchBox({
  q,
  onSearch,
  placeholder,
}: {
  q: string | undefined;
  onSearch: (q: string | undefined) => void;
  placeholder: string;
}) {
  const [draft, setDraft] = useState(q ?? '');
  const input = useRef<HTMLInputElement>(null);
  // `/` focuses the search box, as in most log viewers.
  useShortcut('/', () => input.current?.focus(), { description: 'Search log lines' });
  return (
    <search className="min-w-0 flex-1">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSearch(draft.trim() || undefined);
        }}
      >
        <InputGroup>
          <InputGroupAddon>
            <Search />
          </InputGroupAddon>
          <InputGroupInput
            ref={input}
            aria-label="Search log lines"
            aria-keyshortcuts="/"
            placeholder={placeholder}
            value={draft}
            onValueChange={setDraft}
            className="font-mono text-[13px] placeholder:font-sans placeholder:text-sm"
          />
          {q ? (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Clear the search"
              onClick={() => {
                setDraft('');
                onSearch(undefined);
              }}
            >
              <X />
            </Button>
          ) : (
            !draft && <Kbd aria-hidden>/</Kbd>
          )}
        </InputGroup>
      </form>
    </search>
  );
}

type Scope = {
  app: string;
  stage: string;
  q: string | undefined;
  filters: LogFilters;
  utc: boolean;
};

type StatsProps = Scope & { time: TimeSearch };

function CountedFacets({
  app,
  stage,
  time,
  q,
  filters,
  streams,
  onChange,
  heading,
}: StatsProps & { streams: readonly string[]; onChange: (f: LogFilters) => void; heading: boolean }) {
  const result = useSticky(useAtomValue(statsAtom({ app, stage, time, q, f: filters })));
  const held = useContext(LinesHeld).held;
  const stats = useHeld(Option.getOrUndefined(AsyncResult.value(result)), held);
  return (
    <Facets
      stats={stats}
      stale={isStandIn(result) || held}
      loading={AsyncResult.isInitial(result)}
      filters={filters}
      onChange={onChange}
      heading={heading}
      streams={streams}
    />
  );
}

/** The facets in a drawer, behind a button that counts the values they pick. */
function FiltersDrawer({
  filters,
  onClear,
  children,
}: {
  filters: LogFilters;
  onClear: () => void;
  children: ReactNode;
}) {
  const count = filterCount(filters);
  return (
    <Drawer>
      <DrawerTrigger
        render={<Button variant="outline" />}
        aria-label={count ? `Filters, ${count} applied` : 'Filters'}
      >
        <ListFilter />
        Filters
        {count > 0 && (
          <span className="-mr-1 grid h-4.5 min-w-4.5 place-items-center rounded-full bg-foreground px-1 text-[11px] text-background tabular">
            {count}
          </span>
        )}
      </DrawerTrigger>
      <DrawerContent width="20rem">
        <DrawerHeader>
          <DrawerTitle>Filters</DrawerTitle>
        </DrawerHeader>
        <DrawerBody>{children}</DrawerBody>
        <DrawerFooter>
          <Button variant="outline" disabled={count === 0} onClick={onClear}>
            Clear
          </Button>
          <DrawerClose render={<Button />}>Done</DrawerClose>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  );
}

/** Whether the list has room for the line panel beside it; otherwise the panel is a drawer. */
function useRoomBeside(card: RefObject<HTMLElement | null>): boolean {
  const [wide, setWide] = useState(true);
  useLayoutEffect(() => {
    const el = card.current;
    if (!el) return undefined;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setWide(entry.contentRect.width >= 832);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [card]);
  return wide;
}

/** The list in its card, with whatever sits above it, and the open line beside it. */
function Workspace({
  app,
  stage,
  utc,
  q,
  filters,
  lines,
  top,
  onFilter,
  hasMore,
  loadingMore,
  onLoadMore,
  withDate,
  empty,
  stale = false,
}: Scope & {
  lines: readonly LogLine[];
  top: ReactNode;
  stale?: boolean;
  onFilter: (patch: Partial<LogFilters>) => void;
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  withDate: boolean;
  empty: ReactNode;
}) {
  const [selected, setSelected] = useState<{ key: string; line: LogLine }>();
  const [controller] = useState(() => createListboxController());
  const card = useRef<HTMLElement>(null);
  const beside = useRoomBeside(card);
  const keys = useMemo(() => lineKeys(lines), [lines]);
  const index = selected ? keys.indexOf(selected.key) : -1;
  const step = (delta: -1 | 1) => {
    const line = index < 0 ? undefined : lines[index + delta];
    if (line) setSelected({ key: keys[index + delta]!, line });
  };
  return (
    <section ref={card} className="flex min-w-0 flex-1 overflow-hidden rounded-xl border bg-card">
      <div className="flex min-w-0 flex-1 flex-col">
        {top}
        <LogTable
          lines={lines}
          keys={keys}
          q={q}
          utc={utc}
          selected={selected?.key}
          following={selected !== undefined}
          onSelect={(line, key) => setSelected({ line, key })}
          controller={controller}
          {...(hasMore !== undefined ? { hasMore } : {})}
          {...(loadingMore !== undefined ? { loadingMore } : {})}
          {...(onLoadMore ? { onLoadMore } : {})}
          withDate={withDate}
          className="min-h-0 flex-1"
          empty={empty}
          stale={stale}
          // Filtered to one level, every row would carry the same tint.
          tinted={filters.levels?.length !== 1}
        />
      </div>
      {selected && (
        <LogDetail
          app={app}
          stage={stage}
          line={selected.line}
          utc={utc}
          inline={beside}
          onStep={step}
          onFilter={onFilter}
          onClose={(refocus) => {
            setSelected(undefined);
            // Once the panel (or the drawer that made the page inert) is gone.
            if (refocus)
              requestAnimationFrame(() => {
                controller.highlight(selected.key);
                controller.focus();
              });
          }}
        />
      )}
    </section>
  );
}

function SearchView(
  props: StatsProps & { withDate: boolean; onFilter: (patch: Partial<LogFilters>) => void },
) {
  const { app, stage, time, q, filters } = props;
  const atom = linesAtom({ app, stage, time, q, f: filters });
  // Other filters or another window keep the last lines on screen, dimmed, until theirs arrive.
  const result = useSticky(useAtomValue(atom));
  const stale = isStandIn(result);
  const { setHeld } = useContext(LinesHeld);
  useEffect(() => {
    setHeld(stale);
    return () => setHeld(false);
  }, [stale, setHeld]);
  const loadMore = useAtomSet(atom);
  const loaded = loadedPages(result);
  const lines = useMemo(() => loaded.flatMap((p) => p.lines), [loaded]);
  // With no lines to show, the list's one quiet error stands for the volume's too.
  const failed = result._tag === 'Failure' && lines.length === 0;
  return (
    <Workspace
      {...props}
      lines={lines}
      stale={stale}
      top={
        failed ? null : isPattern(q) ? (
          <p className="border-b px-5 py-3 text-xs text-muted-foreground">{PATTERN_NOTE}</p>
        ) : (
          <Volume {...props} hold={stale} />
        )
      }
      hasMore={!stale && loaded.at(-1)?.nextToken !== undefined}
      loadingMore={result.waiting}
      onLoadMore={() => loadMore()}
      empty={
        result._tag === 'Failure' ? (
          <LoadError error={result.cause} />
        ) : AsyncResult.isInitial(result) || (result.waiting && !stale) ? (
          <Loading rows={10} />
        ) : (
          <EmptyState icon={<SearchX />} title="No lines match">
            Widen the time range or remove a filter.
          </EmptyState>
        )
      }
    />
  );
}

const VOLUME_HEIGHT = 104;

/** Lines over the window by level, above the list: its counts come with the facets' (one Logs Insights answer). */
function Volume({ app, stage, time, q, filters, hold }: StatsProps & { hold: boolean }) {
  const atom = statsAtom({ app, stage, time, q, f: filters });
  useAutoRefresh(atom, time.from === undefined);
  const result = useSticky(useAtomValue(atom));
  // The counts wait for their lines: while the old lines stand in, so do the old counts.
  const stale = isStandIn(result) || hold;
  const stats = useHeld(Option.getOrUndefined(AsyncResult.value(result)), hold);
  const series = useMemo(
    () =>
      stats
        ? LEVELS.filter((l) => stats.levels[l].some((n) => n > 0)).map((l) => ({
            key: l,
            label: l,
            color: LEVEL_COLORS[l]!,
            values: stats.levels[l],
          }))
        : [],
    [stats],
  );
  const timestamps = useMemo(() => stats?.timestamps.map((t) => Date.parse(t)) ?? [], [stats]);
  if (!stats && result._tag === 'Failure') {
    // Quiet, and the height of the chart it stands for.
    return (
      <LoadError error={result.cause} className="min-h-[8.5rem] shrink-0 justify-center border-b py-4" />
    );
  }
  return (
    <div aria-busy={stale || undefined} className={cn('shrink-0 border-b px-5 pt-3.5 pb-1', heldFade(stale))}>
      <div className="flex h-5 flex-wrap items-center gap-x-4 gap-y-1">
        {stats ? (
          <p className="text-[13px] text-muted-foreground">
            <span className="font-semibold text-foreground tabular">{fmtNum(stats.total)}</span> lines
          </p>
        ) : (
          <Skeleton aria-busy className="h-3.5 w-20 bg-muted" />
        )}
        <ul className="ml-auto flex gap-3 text-xs text-muted-foreground" aria-label="Levels">
          {series.map((s) => (
            <li key={s.key} className="flex items-center gap-1.5">
              <span aria-hidden className="size-2 rounded-[2px]" style={{ background: s.color }} />
              {s.label}
            </li>
          ))}
        </ul>
      </div>
      {stats ? (
        // Held counts keep the window they were read for.
        <HeldWindow held={stale}>
          <TimeChart
            timestamps={timestamps}
            stepMs={QUERY_RESOLUTION_MS[stats.res]}
            series={series}
            kind="bar"
            format={fmtNum}
            height={VOLUME_HEIGHT}
            empty="No lines in this range"
            ariaLabel="Log lines over time by level"
          />
        </HeldWindow>
      ) : (
        <ChartSkeleton height={VOLUME_HEIGHT} className="my-0.5" />
      )}
    </div>
  );
}

function LiveView(props: Scope & { onFilter: (patch: Partial<LogFilters>) => void }) {
  const { app, stage, q, filters } = props;
  const [paused, setPaused] = useState(false);
  const url = apiUrl.observe.tail({
    params: { app },
    query: { stage, ...(q ? { q } : {}), ...(hasFilters(filters) ? { f: filters } : {}) },
  });
  const tail = useLiveTail(url, paused);
  return (
    <Workspace
      {...props}
      lines={tail.lines}
      withDate={false}
      top={
        <>
          <div className="flex h-11 shrink-0 items-center gap-3 border-b px-5 text-[13px] text-muted-foreground">
            <span className="flex items-center gap-2">
              <span
                aria-hidden
                className={cn('size-2 rounded-full', paused ? 'bg-subtle' : 'animate-pulse bg-ok-mark')}
              />
              {paused
                ? `Paused · ${fmtNum(tail.waiting - tail.lines.length)} new lines waiting`
                : 'Streaming new lines as they arrive'}
            </span>
            <Button variant="outline" size="xs" className="ml-auto" onClick={() => setPaused((p) => !p)}>
              {paused ? <Play /> : <Pause />}
              {paused ? 'Resume' : 'Pause'}
            </Button>
          </div>
          {tail.error && <ErrorNotice error={tail.error} className="m-4" />}
        </>
      }
      empty={
        <EmptyState icon={<Radio />} title="Waiting for log lines…">
          A tail runs for up to 15 minutes.
        </EmptyState>
      }
    />
  );
}
