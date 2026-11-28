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
import { MonitorPlay, Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import { ValueText } from '../../components/analytics/filters.tsx';
import { RequiresAnalytics } from '../../components/analytics/gate.tsx';
import { columns, DataTable } from '../../components/data-table.tsx';
import {
  EmptyState,
  ErrorNotice,
  Mono,
  PageHeader,
  Panel,
  StatusPill,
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

export function SessionsPage() {
  const { app } = sessionsRoute.useParams();
  const stage = useStage();
  return (
    <RequiresAnalytics app={app} stage={stage} title="Sessions">
      <Sessions app={app} stage={stage} />
    </RequiresAnalytics>
  );
}

function Sessions({ app, stage }: { app: string; stage: string }) {
  const search = sessionsRoute.useSearch();
  const navigate = useNavigate({ from: sessionsRoute.fullPath });
  const time = useTime();
  const f: SessionFilters = useMemo(() => search.f ?? {}, [search.f]);
  const setFilters = (next: SessionFilters) => {
    const clean = Object.fromEntries(
      Object.entries(next).filter(([, v]) => v !== undefined && v !== '' && v !== false),
    );
    void navigate({ search: (prev) => ({ ...prev, f: Object.keys(clean).length ? clean : undefined }) });
  };
  const atom = sessionsAtom({ app, stage, time: time.search, f });
  useAutoRefresh(atom, time.search.from === undefined);
  const result = useSticky(useAtomValue(atom));
  const value = AsyncResult.isSuccess(result) ? result.value : undefined;
  const open = (s: SessionSummary) =>
    void navigate({
      to: '/apps/$app/sessions/$sid',
      params: { app, sid: s.sid },
      search: (prev) => ({ ...prev, at: Date.parse(s.start) }),
    });
  return (
    <>
      <PageHeader
        title="Sessions"
        description="Visits to this stage’s pages, newest first. Open one for its timeline and replay."
      />
      <Filters app={app} stage={stage} time={time.search} f={f} onChange={setFilters} />
      <Panel flush footer={value?.sampled !== undefined ? sourceNote('insights', value.sampled) : undefined}>
        {result._tag === 'Failure' && <ErrorNotice error={result.cause} className="m-4" />}
        {value ? (
          <div className={cn('transition-opacity', result.waiting && 'opacity-70')}>
            <SessionsTable app={app} sessions={value.sessions} onOpen={open} />
          </div>
        ) : (
          result._tag !== 'Failure' && <TableLoading rows={12} rowHeight={53} />
        )}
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
  const any = Object.keys(f).length > 0;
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
        options={DEVICES.map((d) => ({ value: d, label: d[0]!.toUpperCase() + d.slice(1) }))}
        onChange={(device) => onChange({ ...f, device })}
      />
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onChange({ ...f, user: user.trim() || undefined });
        }}
      >
        <InputGroup size="sm" className="w-56">
          <InputGroupAddon>
            <Search />
          </InputGroupAddon>
          <InputGroupInput
            aria-label="User"
            placeholder="User hash"
            value={user}
            onValueChange={setUser}
            onBlur={() => onChange({ ...f, user: user.trim() || undefined })}
            className="font-mono text-[12px] placeholder:font-sans placeholder:text-[13px]"
          />
        </InputGroup>
      </form>
      {any && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            setUser('');
            onChange({});
          }}
        >
          Clear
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

function sessionColumns(app: string, utc: boolean) {
  const when = timeFormat(utc, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  return col.columns([
    col.accessor('start', {
      header: 'Started',
      cell: ({ row, getValue }) => (
        // The row opens the session on a click; the link is its way in from the keyboard.
        <Link
          to="/apps/$app/sessions/$sid"
          params={{ app, sid: row.original.sid }}
          search={(prev) => ({ ...prev, at: Date.parse(getValue()) })}
          onClick={(e) => e.stopPropagation()}
          className="rounded-sm whitespace-nowrap text-muted-foreground tabular outline-hidden hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid"
        >
          {when(getValue())}
        </Link>
      ),
    }),
    col.accessor('entry', {
      header: 'Entry',
      cell: ({ row }) => (
        <span className="flex min-w-0 flex-col">
          <Mono className="max-w-64 truncate">{row.original.entry}</Mono>
          {(row.original.ref || row.original.ch) && (
            <span className="truncate text-xs text-muted-foreground">
              {row.original.ref ?? <ValueText dim="channel" value={row.original.ch ?? ''} />}
            </span>
          )}
        </span>
      ),
    }),
    col.accessor('pages', {
      header: 'Pages',
      meta: { numeric: true },
      cell: ({ getValue }) => fmtNum(getValue()),
    }),
    col.accessor('durationMs', {
      header: 'Time',
      meta: { numeric: true },
      cell: ({ getValue }) => <span className="whitespace-nowrap">{fmtSpan(getValue())}</span>,
    }),
    col.accessor((s) => s.country ?? '', {
      id: 'where',
      header: 'Where',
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
              {[s.dev && s.dev[0]!.toUpperCase() + s.dev.slice(1), s.br, s.os].filter(Boolean).join(' · ')}
            </span>
          </span>
        );
      },
    }),
    col.accessor((s) => s.user ?? '', {
      id: 'user',
      header: 'User',
      cell: ({ getValue }) =>
        getValue() ? (
          <Mono className="text-muted-foreground">{getValue().slice(0, 10)}</Mono>
        ) : (
          <span className="text-subtle">Anonymous</span>
        ),
    }),
    col.accessor('errors', {
      header: 'Errors',
      meta: { numeric: true },
      cell: ({ getValue }) =>
        getValue() > 0 ? (
          <StatusPill tone="bad">{fmtNum(getValue())}</StatusPill>
        ) : (
          <span className="text-subtle">0</span>
        ),
    }),
    col.accessor('events', {
      header: 'Events',
      meta: { numeric: true },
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
}: {
  app: string;
  sessions: readonly SessionSummary[];
  onOpen: (s: SessionSummary) => void;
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
      empty={<EmptyState icon={<MonitorPlay />} title="No sessions in this range" className="py-16" />}
    />
  );
}
