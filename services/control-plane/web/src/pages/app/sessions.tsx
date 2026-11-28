/**
 * Recent sessions in the window: where each entered and came from, how many
 * pages and how long, who (a signed-in user's hash), its errors and events,
 * and whether it was recorded. Filters narrow them to sessions with errors or
 * a replay, of one user, that saw a page, from a country or on a device.
 */
import { useAtomValue } from '@effect/atom-react';
import type { SessionFilters, SessionSummary } from '@ericminassian/platform-core';
import { Link, useNavigate } from '@tanstack/react-router';
import { Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { MonitorPlay, Search, X } from 'lucide-react';
import { type ReactNode, useMemo, useState } from 'react';
import { ValueText } from '../../components/analytics/filters.tsx';
import { columns, DataTable } from '../../components/data-table.tsx';
import {
  EmptyState,
  Flagged,
  Loaded,
  Mono,
  PageHeader,
  Panel,
  TableLoading,
} from '../../components/page.tsx';
import { Button } from '../../components/ui/button.tsx';
import { InputGroup, InputGroupAddon, InputGroupInput } from '../../components/ui/input.tsx';
import { Label } from '../../components/ui/label.tsx';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/select.tsx';
import { Skeleton } from '../../components/ui/skeleton.tsx';
import { Switch } from '../../components/ui/switch.tsx';
import { breakdownAtom, sessionsAtom } from '../../data/analytics.ts';
import { fmtNum } from '../../format.ts';
import { countryFlag, countryName, fmtSpan, sourceNote } from '../../lib/analytics.ts';
import { useAutoRefresh, useStage, useSticky, useTime } from '../../lib/hooks.ts';
import { usePrefs } from '../../lib/prefs.tsx';
import { timeFormat, type TimeSearch } from '../../lib/time.ts';
import { cn } from '../../lib/utils.ts';
import { sessionsRoute } from '../../router.tsx';

const DEVICES = ['desktop', 'mobile', 'tablet'] as const;

/** Sessions one read lists (the API's most). */
const LIMIT = 100;

/** Rows' height in the table (two lines each), for its placeholder. */
const ROW_HEIGHT = 53;

const capitalized = (v: string) => (v ? v[0]!.toUpperCase() + v.slice(1) : v);

export function SessionsPage() {
  const { app } = sessionsRoute.useParams();
  const stage = useStage();
  return <Sessions app={app} stage={stage} />;
}

/** How many sessions the list holds: "12 sessions in this range", "One session matches". */
function countLine(n: number, filtered: boolean): string {
  const what = n === 1 ? 'One session' : `${fmtNum(n)} sessions`;
  return filtered ? `${what} ${n === 1 ? 'matches' : 'match'}` : `${what} in this range`;
}

function Sessions({ app, stage }: { app: string; stage: string }) {
  const search = sessionsRoute.useSearch();
  const navigate = useNavigate({ from: sessionsRoute.fullPath });
  const time = useTime();
  const f: SessionFilters = useMemo(() => search.f ?? {}, [search.f]);
  const filtered = Object.keys(f).length > 0;
  const setFilters = (next: SessionFilters) => {
    const clean = Object.fromEntries(
      Object.entries(next).filter(([, v]) => v !== undefined && v !== '' && v !== false),
    );
    void navigate({ search: (prev) => ({ ...prev, f: Object.keys(clean).length ? clean : undefined }) });
  };
  const atom = sessionsAtom({ app, stage, time: time.search, f });
  useAutoRefresh(atom, time.search.from === undefined);
  const result = useSticky(useAtomValue(atom));
  const value = Option.getOrUndefined(AsyncResult.value(result));
  const open = (s: SessionSummary) =>
    void navigate({
      to: '/apps/$app/sessions/$sid',
      params: { app, sid: s.sid },
      search: (prev) => ({ ...prev, at: Date.parse(s.start) }),
      // Its page draws the layout it will have (replay or not) while it loads.
      state: (prev) => ({ ...prev, replay: s.replay }),
    });
  return (
    <>
      <PageHeader
        title="Sessions"
        description="Visits to the stage’s pages. Open one for its timeline and replay."
      />
      <Filters
        key={`${app}/${stage}`}
        app={app}
        stage={stage}
        time={time.search}
        f={f}
        onChange={setFilters}
      />
      <Panel
        flush
        title="Newest first"
        // Always a line (how many, or that there are more), held while the first answer loads, so the
        // table doesn't move when it arrives.
        description={
          result._tag === 'Failure' ? undefined : !value ? (
            <Skeleton className="my-1 h-3 w-40" />
          ) : value.sessions.length >= LIMIT ? (
            `The newest ${fmtNum(LIMIT)} that match; narrow the range or filters for the rest.`
          ) : (
            countLine(value.sessions.length, filtered)
          )
        }
        // Always read from logs: the note holds its line while the first answer loads, and goes on failure.
        footer={result._tag === 'Failure' ? undefined : sourceNote('insights', value?.sampled)}
      >
        <Loaded result={result} loading={<TableLoading rows={12} rowHeight={ROW_HEIGHT} />}>
          {(r) => (
            <SessionsTable
              app={app}
              sessions={r.sessions}
              onOpen={open}
              empty={
                filtered ? (
                  <EmptyState
                    icon={<MonitorPlay />}
                    title="No sessions match these filters"
                    className="py-16"
                    action={
                      <Button variant="outline" size="sm" onClick={() => setFilters({})}>
                        Clear filters
                      </Button>
                    }
                  />
                ) : (
                  <EmptyState icon={<MonitorPlay />} title="No sessions in this range" className="py-16" />
                )
              }
            />
          )}
        </Loaded>
      </Panel>
    </>
  );
}

function Filters({
  app,
  stage,
  time,
  f,
  onChange,
}: {
  app: string;
  stage: string;
  time: TimeSearch;
  f: SessionFilters;
  onChange: (f: SessionFilters) => void;
}) {
  const pages = useKnown(app, stage, time, 'page');
  const countries = useKnown(app, stage, time, 'country');
  const [user, setUser] = useState(f.user ?? '');
  // Another link (or Clear) changes the filter under the field: the field follows it.
  const [shownUser, setShownUser] = useState(f.user);
  if (shownUser !== f.user) {
    setShownUser(f.user);
    setUser(f.user ?? '');
  }
  const commitUser = () => {
    const next = user.trim() || undefined;
    if (next !== f.user) onChange({ ...f, user: next });
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="flex items-center gap-2 pr-1">
        <Switch
          id="sessions-errors"
          size="sm"
          checked={f.errors ?? false}
          onCheckedChange={(on) => onChange({ ...f, errors: on || undefined })}
        />
        <Label htmlFor="sessions-errors" className="font-normal">
          With errors
        </Label>
      </div>
      <div className="flex items-center gap-2 pr-1">
        <Switch
          id="sessions-replay"
          size="sm"
          checked={f.replay ?? false}
          onCheckedChange={(on) => onChange({ ...f, replay: on || undefined })}
        />
        <Label htmlFor="sessions-replay" className="font-normal">
          With replay
        </Label>
      </div>
      <Choice
        label="Page"
        any="Any page"
        value={f.page}
        options={(f.page && !pages.includes(f.page) ? [f.page, ...pages] : pages).map((p) => ({
          value: p,
          label: p,
          mono: true,
        }))}
        onChange={(page) => onChange({ ...f, page })}
      />
      <Choice
        label="Country"
        any="Any country"
        value={f.country}
        options={(f.country && !countries.includes(f.country) ? [f.country, ...countries] : countries).map(
          (c) => ({
            value: c,
            label: `${countryFlag(c)} ${countryName(c)}`.trim(),
          }),
        )}
        onChange={(country) => onChange({ ...f, country })}
      />
      <Choice
        label="Device"
        any="Any device"
        value={f.device}
        options={DEVICES.map((d) => ({ value: d, label: capitalized(d) }))}
        onChange={(device) => onChange({ ...f, device })}
      />
      <form
        className="max-sm:basis-full"
        onSubmit={(e) => {
          e.preventDefault();
          commitUser();
        }}
      >
        <InputGroup size="sm" className="w-56 max-sm:w-full">
          <InputGroupAddon>
            <Search />
          </InputGroupAddon>
          <InputGroupInput
            aria-label="User hash"
            placeholder="User hash"
            value={user}
            onValueChange={setUser}
            onBlur={commitUser}
            className="font-mono text-[12px] placeholder:font-sans placeholder:text-[13px]"
          />
        </InputGroup>
      </form>
      {Object.keys(f).length > 0 && (
        <Button variant="ghost" size="sm" onClick={() => onChange({})}>
          <X />
          Clear filters
        </Button>
      )}
    </div>
  );
}

/** The values the window saw of a dimension, busiest first: what a filter offers. */
function useKnown(app: string, stage: string, time: TimeSearch, by: 'page' | 'country'): string[] {
  const result = useAtomValue(breakdownAtom({ app, stage, time, by, f: undefined }));
  return Option.getOrUndefined(AsyncResult.value(result))?.rows.map((r) => r.value) ?? [];
}

/** A select with "any" first, for one of a filter's values. */
function Choice({
  label,
  any,
  value,
  options,
  onChange,
}: {
  label: string;
  any: string;
  value: string | undefined;
  options: ReadonlyArray<{ value: string; label: string; mono?: boolean }>;
  onChange: (value: string | undefined) => void;
}) {
  const items = [{ value: '', label: any }, ...options.map((o) => ({ value: o.value, label: o.label }))];
  return (
    <Select items={items} value={value ?? ''} onValueChange={(v) => v !== null && onChange(v || undefined)}>
      <SelectTrigger size="sm" aria-label={label} className="max-w-56 min-w-32">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="">{any}</SelectItem>
        {options.map((o) => (
          <SelectItem key={o.value} value={o.value}>
            <span className={cn('truncate', o.mono && 'font-mono text-[12.5px]')}>{o.label}</span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

const col = columns<SessionSummary>();

/** Columns a phone leaves out: a row keeps when, where it entered, its errors and whether it was recorded. */
const WIDE_ONLY = { className: 'max-sm:hidden', headerClassName: 'max-sm:hidden' };
/** Counts the page leaves out until it's wide enough for every column (the table never scrolls sideways). */
const WIDEST_ONLY = { className: '@max-[64rem]:hidden', headerClassName: '@max-[64rem]:hidden' };

function sessionColumns(app: string, utc: boolean) {
  const when = timeFormat(utc, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const day = timeFormat(utc, { month: 'short', day: 'numeric' });
  const clock = timeFormat(utc, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return col.columns([
    col.accessor('start', {
      header: 'Started',
      cell: ({ row, getValue }) => (
        // The row opens the session on a click; the link is its way in from the keyboard.
        <Link
          to="/apps/$app/sessions/$sid"
          params={{ app, sid: row.original.sid }}
          search={(prev) => ({ ...prev, at: Date.parse(getValue()) })}
          state={(prev) => ({ ...prev, replay: row.original.replay })}
          onClick={(e) => e.stopPropagation()}
          // One name, whichever of the two layouts shows.
          aria-label={when(getValue())}
          className="rounded-sm whitespace-nowrap text-muted-foreground tabular outline-hidden hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid"
        >
          <span className="max-sm:hidden">{when(getValue())}</span>
          {/* On a phone the time over the day, as narrow as the column can be. */}
          <span className="flex flex-col sm:hidden">
            <span>{clock(getValue())}</span>
            <span className="text-xs">{day(getValue())}</span>
          </span>
        </Link>
      ),
    }),
    col.accessor('entry', {
      header: 'Entry',
      // On a phone it takes the room the other columns leave, and truncates there.
      meta: { className: 'max-sm:w-full max-sm:max-w-0' },
      cell: ({ row }) => (
        <span className="flex min-w-0 flex-col">
          <Mono className="max-w-64 truncate">{row.original.entry}</Mono>
          {/* The second line holds its height when there's nothing to say, so every row is as tall. */}
          <span className="truncate text-xs text-muted-foreground">
            {row.original.ref ??
              (row.original.ch ? <ValueText dim="channel" value={row.original.ch} /> : '\u200b')}
          </span>
        </span>
      ),
    }),
    col.accessor('pages', {
      header: 'Pages',
      meta: { numeric: true, ...WIDEST_ONLY },
      cell: ({ getValue }) => fmtNum(getValue()),
    }),
    col.accessor('durationMs', {
      header: 'Duration',
      meta: { numeric: true, ...WIDE_ONLY },
      cell: ({ getValue }) => <span className="whitespace-nowrap">{fmtSpan(getValue())}</span>,
    }),
    col.accessor((s) => s.country ?? '', {
      id: 'where',
      header: 'Where',
      meta: WIDE_ONLY,
      cell: ({ row }) => {
        const s = row.original;
        return (
          <span className="flex min-w-0 flex-col text-[13px]">
            {s.country ? (
              <ValueText dim="country" value={s.country} />
            ) : (
              <span className="text-subtle">Unknown</span>
            )}
            <span className="truncate text-xs text-muted-foreground">
              {[s.dev && capitalized(s.dev), s.br, s.os].filter(Boolean).join(' · ')}
            </span>
          </span>
        );
      },
    }),
    col.accessor((s) => s.user ?? '', {
      id: 'user',
      header: 'User',
      meta: WIDE_ONLY,
      cell: ({ getValue }) =>
        getValue() ? (
          <Mono className="text-muted-foreground" title={getValue()}>
            {getValue().slice(0, 10)}
          </Mono>
        ) : (
          <span className="text-subtle">Anonymous</span>
        ),
    }),
    col.accessor('errors', {
      header: 'Errors',
      meta: { numeric: true },
      cell: ({ getValue }) => (
        <Flagged tone={getValue() > 0 ? 'bad' : undefined}>{fmtNum(getValue())}</Flagged>
      ),
    }),
    col.accessor('events', {
      header: 'Events',
      meta: { numeric: true, ...WIDEST_ONLY },
      cell: ({ getValue }) => fmtNum(getValue()),
    }),
    col.accessor((s) => (s.replay ? 1 : 0), {
      id: 'replay',
      header: () => <span className="sr-only">Replay</span>,
      meta: { className: 'w-0' },
      cell: ({ row }) =>
        row.original.replay ? (
          <span title="Recorded" className="inline-flex text-muted-foreground">
            <MonitorPlay aria-label="Recorded" className="size-4" />
          </span>
        ) : null,
    }),
  ]);
}

function SessionsTable({
  app,
  sessions,
  onOpen,
  empty,
}: {
  app: string;
  sessions: readonly SessionSummary[];
  onOpen: (s: SessionSummary) => void;
  empty: ReactNode;
}) {
  const { utc } = usePrefs();
  const tableColumns = useMemo(() => sessionColumns(app, utc), [app, utc]);
  return (
    <DataTable
      columns={tableColumns}
      data={sessions}
      getRowId={(s) => s.sid}
      onRowClick={onOpen}
      dense
      empty={empty}
    />
  );
}
