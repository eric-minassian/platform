/**
 * One flag on one stage: its switch, its rules (how much of the stage is
 * rolled out, the variant they get, the users it pins), its last day's
 * exposures, and its experiments: starting one with a goal, a split and a
 * rollout, each variant's results against the control, stopping one by
 * shipping a variant or turning the flag off, and the past ones.
 */
import { useAtom, useAtomValue } from '@effect/atom-react';
import type {
  AnalyticsStep,
  Experiment,
  ExperimentResults,
  FlagState,
  FlagSummary,
  UpdateFlagRequest,
  VariantResult,
} from '@ericminassian/platform-core';
import { Link, useNavigate } from '@tanstack/react-router';
import { Exit, Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { FlaskConical, Plus, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { ConfirmAction } from '../../components/actions/confirm-action.tsx';
import { report } from '../../components/actions/report.ts';
import {
  DeleteFlag,
  Exposures,
  FlagSwitch,
  rulesText,
  servedOf,
  variantColor,
  variantsOf,
} from '../../components/analytics/flags.tsx';
import { RequiresAnalytics } from '../../components/analytics/gate.tsx';
import { eventLabel, StepSelect, useStepOptions } from '../../components/analytics/step-select.tsx';
import { columns, DataTable } from '../../components/data-table.tsx';
import {
  EmptyState,
  ErrorNotice,
  Loaded,
  Loading,
  Mono,
  Notice,
  PageHeader,
  Panel,
  StatusPill,
} from '../../components/page.tsx';
import { Button } from '../../components/ui/button.tsx';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog.tsx';
import { Field, FieldDescription, FieldLabel } from '../../components/ui/field.tsx';
import { Input } from '../../components/ui/input.tsx';
import { Label } from '../../components/ui/label.tsx';
import { NumberInput } from '../../components/ui/number-input.tsx';
import { Radio, RadioGroup } from '../../components/ui/radio.tsx';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/select.tsx';
import { Skeleton } from '../../components/ui/skeleton.tsx';
import { Tip } from '../../components/ui/tooltip.tsx';
import {
  experimentAtom,
  experimentsAtom,
  flagsAtom,
  flagsChanged,
  startExperimentAtom,
  stopExperimentAtom,
  updateFlagAtom,
} from '../../data/analytics.ts';
import { fmtNum, fmtPct, relTime } from '../../format.ts';
import { stepLabel } from '../../lib/analytics.ts';
import { useStage, useSticky, useTime } from '../../lib/hooks.ts';
import { cn } from '../../lib/utils.ts';
import { flagRoute } from '../../router.tsx';

export function FlagPage() {
  const { app, flag } = flagRoute.useParams();
  const stage = useStage();
  return (
    <RequiresAnalytics app={app} stage={stage} title={flag} flags>
      <FlagView app={app} stage={stage} name={flag} />
    </RequiresAnalytics>
  );
}

function FlagView({ app, stage, name }: { app: string; stage: string; name: string }) {
  const result = useSticky(useAtomValue(flagsAtom({ app, stage })));
  return (
    <Loaded
      result={result}
      loading={
        <>
          <PageHeader title={<Mono className="text-2xl">{name}</Mono>} description={'\u00a0'} />
          <Skeleton aria-busy className="h-72 rounded-xl" />
        </>
      }
    >
      {(r) => {
        const flag = r.flags.find((f) => f.name === name);
        return flag ? (
          <FlagDetail app={app} stage={stage} flag={flag} />
        ) : (
          <>
            <PageHeader title={<Mono className="text-2xl">{name}</Mono>} />
            <Panel>
              <EmptyState
                title={`No flag ${name} on ${stage}`}
                action={
                  <Button variant="outline" render={<Link to="/apps/$app/flags" params={{ app }} />}>
                    All flags
                  </Button>
                }
              />
            </Panel>
          </>
        );
      }}
    </Loaded>
  );
}

function FlagDetail({ app, stage, flag }: { app: string; stage: string; flag: FlagSummary }) {
  const variants = variantsOf(flag);
  return (
    <>
      <PageHeader
        title={
          <>
            <Mono className="truncate text-2xl font-semibold">{flag.name}</Mono>
            {!flag.declared && <StatusPill tone="warn">Not declared</StatusPill>}
          </>
        }
        description={
          <>
            {flag.variants ? 'Variants' : 'On or off'}:{' '}
            {variants.map((v, i) => (
              <span key={v}>
                {i > 0 && ', '}
                <Mono className="text-foreground">{v}</Mono>
                {i === 0 && ' (default)'}
              </span>
            ))}
            {flag.updatedAt && (
              <>
                {' '}
                · changed {relTime(flag.updatedAt)}
                {flag.updatedBy && ` by ${flag.updatedBy}`}
              </>
            )}
          </>
        }
        actions={
          <>
            <FlagSwitch app={app} stage={stage} flag={flag} />
            {!flag.declared && <DeleteFlag app={app} stage={stage} name={flag.name} size="sm" after="list" />}
          </>
        }
      />
      {!flag.declared && (
        <Notice tone="warn">
          The live deployment no longer declares this flag, so servers and browsers get its default. Its rules
          are kept until you delete them, in case it comes back.
        </Notice>
      )}
      <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <Rules
          key={`${flag.updatedAt ?? ''}:${JSON.stringify(flag.state)}`}
          app={app}
          stage={stage}
          flag={flag}
        />
        <Panel title="Exposures" description="Units that read it in the last 24 hours, by variant">
          <Exposures variants={variants} exposures={flag.exposures} />
        </Panel>
      </div>
      <ExperimentsSection app={app} stage={stage} flag={flag} />
    </>
  );
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

interface Draft {
  readonly rollout: number;
  readonly serve: string;
  readonly users: Readonly<Record<string, string>>;
}

const draftOf = (s: FlagState): Draft => ({ rollout: s.rollout, serve: servedOf(s), users: s.users ?? {} });

/** The fields of a draft that differ from the rules, as the API's change. */
function changesOf(s: FlagState, d: Draft): UpdateFlagRequest {
  const was = draftOf(s);
  return {
    ...(d.rollout !== was.rollout ? { rollout: d.rollout } : {}),
    ...(d.serve !== was.serve ? { serve: d.serve } : {}),
    ...(JSON.stringify(d.users) !== JSON.stringify(was.users) ? { users: { ...d.users } } : {}),
  };
}

/** The change in words, for the confirmation. */
function describeChanges(s: FlagState, c: UpdateFlagRequest): string {
  const parts: string[] = [];
  if (c.rollout !== undefined) parts.push(`rollout ${fmtNum(s.rollout)}% → ${fmtNum(c.rollout)}%`);
  if (c.serve !== undefined) parts.push(`the rollout gets ${c.serve}`);
  if (c.users !== undefined) {
    const n = Object.keys(c.users).length;
    parts.push(n ? `${n} ${n === 1 ? 'user' : 'users'} pinned` : 'no users pinned');
  }
  const text = parts.join(', ');
  return `${text[0]?.toUpperCase() ?? ''}${text.slice(1)}. It applies within 30 seconds${s.enabled ? '' : ', once the flag is on'}.`;
}

function Rules({ app, stage, flag }: { app: string; stage: string; flag: FlagSummary }) {
  const s = flag.state;
  const variants = variantsOf(flag);
  const [draft, setDraft] = useState<Draft>(() => draftOf(s));
  const [update, save] = useAtom(updateFlagAtom, { mode: 'promiseExit' });
  const changes = changesOf(s, draft);
  const changed = Object.keys(changes).length > 0;
  const running = s.experiment !== undefined;
  return (
    <Panel
      title="Rules"
      description={rulesText(s)}
      footer={
        <>
          <span className="mr-auto">
            {running
              ? 'Its running experiment sets the rollout and split until it stops.'
              : 'Changes apply without a deploy.'}
          </span>
          {changed && (
            <Button variant="ghost" size="sm" onClick={() => setDraft(draftOf(s))}>
              Discard
            </Button>
          )}
          <ConfirmAction
            trigger={<Button size="sm" />}
            disabled={!changed || update.waiting}
            destructive={false}
            title={`Change ${flag.name}’s rules on ${stage}?`}
            description={describeChanges(s, changes)}
            confirmLabel="Save rules"
            onConfirm={() =>
              report(
                save({
                  params: { app, flag: flag.name },
                  query: { stage },
                  payload: changes,
                  reactivityKeys: flagsChanged(app, stage),
                }),
                `Saved ${flag.name}’s rules`,
              )
            }
          >
            Save rules
          </ConfirmAction>
        </>
      }
    >
      <div className="flex flex-col gap-6">
        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
          <Field disabled={running}>
            <FieldLabel>Rollout</FieldLabel>
            <NumberInput
              aria-label="Rollout"
              min={0}
              max={100}
              step={5}
              largeStep={25}
              format={{ style: 'unit', unit: 'percent' }}
              value={draft.rollout}
              disabled={running}
              onValueChange={(v) => setDraft({ ...draft, rollout: Math.max(0, Math.min(100, v ?? 0)) })}
            />
            <FieldDescription>
              Share of users and sessions in it; the rest get {variants[0]}.
            </FieldDescription>
          </Field>
          {flag.variants && (
            <Field disabled={running}>
              <FieldLabel>The rollout gets</FieldLabel>
              <Select
                items={variants.map((v) => ({ value: v, label: v }))}
                value={draft.serve}
                disabled={running}
                onValueChange={(v) => v !== null && setDraft({ ...draft, serve: v })}
              >
                <SelectTrigger aria-label="The rollout gets" className="w-full font-mono text-[13px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {variants.map((v) => (
                    <SelectItem key={v} value={v}>
                      <span className="font-mono text-[13px]">{v}</span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {s.split && (
                <FieldDescription>
                  Split by its experiment:{' '}
                  {Object.entries(s.split)
                    .map(([v, w]) => `${v} ${fmtNum(w)}`)
                    .join(', ')}
                </FieldDescription>
              )}
            </Field>
          )}
        </div>
        <Overrides
          variants={variants}
          users={draft.users}
          onChange={(users) => setDraft({ ...draft, users })}
        />
      </div>
    </Panel>
  );
}

function Overrides({
  variants,
  users,
  onChange,
}: {
  variants: readonly string[];
  users: Readonly<Record<string, string>>;
  onChange: (users: Readonly<Record<string, string>>) => void;
}) {
  const [who, setWho] = useState('');
  const [variant, setVariant] = useState(variants[1] ?? variants[0]!);
  const entries = Object.entries(users);
  const key = who.trim().includes('@') ? who.trim().toLowerCase() : who.trim();
  const add = () => {
    if (!key) return;
    onChange({ ...users, [key]: variant });
    setWho('');
  };
  return (
    <section aria-label="Pinned users" className="flex flex-col gap-2">
      <div>
        <h3 className="text-[13px] font-medium">Pinned users</h3>
        <p className="text-[13px] text-muted-foreground">
          They get their variant whatever the rollout, by email or by user hash.
        </p>
      </div>
      {entries.length > 0 && (
        <ul className="flex flex-col rounded-lg border">
          {entries.map(([u, v]) => (
            <li key={u} className="flex items-center gap-2 border-b px-3 py-1.5 last:border-0">
              <Mono className="min-w-0 flex-1 truncate">{u}</Mono>
              <VariantSelect
                label={`Variant for ${u}`}
                variants={variants}
                value={v}
                onChange={(next) => onChange({ ...users, [u]: next })}
              />
              <Tip label="Unpin">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Unpin ${u}`}
                  onClick={() => onChange(Object.fromEntries(entries.filter(([x]) => x !== u)))}
                >
                  <X />
                </Button>
              </Tip>
            </li>
          ))}
        </ul>
      )}
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          add();
        }}
      >
        <Input
          size="sm"
          aria-label="Email or user hash"
          placeholder="Email or user hash"
          value={who}
          onValueChange={setWho}
          className="min-w-48 flex-1 font-mono text-[12.5px] placeholder:font-sans placeholder:text-[13px]"
        />
        <VariantSelect label="Variant to pin" variants={variants} value={variant} onChange={setVariant} />
        <Button type="submit" variant="outline" size="sm" disabled={!key}>
          <Plus />
          Pin
        </Button>
      </form>
    </section>
  );
}

function VariantSelect({
  label,
  variants,
  value,
  onChange,
}: {
  label: string;
  variants: readonly string[];
  value: string;
  onChange: (variant: string) => void;
}) {
  return (
    <Select
      items={variants.map((v) => ({ value: v, label: v }))}
      value={value}
      onValueChange={(v) => v !== null && onChange(v)}
    >
      <SelectTrigger size="sm" aria-label={label} className="min-w-24 font-mono text-[12.5px]">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {variants.map((v) => (
          <SelectItem key={v} value={v}>
            <span className="font-mono text-[12.5px]">{v}</span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

// ---------------------------------------------------------------------------
// Experiments
// ---------------------------------------------------------------------------

const goalText = (goal: AnalyticsStep) => (goal.kind === 'event' ? eventLabel(goal.name) : stepLabel(goal));

function ExperimentsSection({ app, stage, flag }: { app: string; stage: string; flag: FlagSummary }) {
  const search = flagRoute.useSearch();
  const navigate = useNavigate({ from: flagRoute.fullPath });
  const result = useSticky(useAtomValue(experimentsAtom({ app, stage })));
  const all = Option.getOrElse(AsyncResult.value(result), () => ({
    experiments: [] as readonly Experiment[],
  }))
    .experiments.filter((x) => x.flag === flag.name)
    .toSorted((a, b) => b.startedAt.localeCompare(a.startedAt));
  const running = all.find((x) => x.status === 'running');
  const shown = all.find((x) => x.id === search.experiment) ?? running;
  const past = all.filter((x) => x.status === 'stopped');
  const select = (id: string | undefined) =>
    void navigate({ search: (prev) => ({ ...prev, experiment: id }), replace: true });
  return (
    <section aria-label="Experiments" className="flex flex-col gap-4 pt-2">
      <header className="flex flex-wrap items-end gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-base font-semibold tracking-tight">Experiments</h2>
          <p className="mt-0.5 text-[13px] text-muted-foreground">
            Split units between variants and measure which one reaches a goal more often.
          </p>
        </div>
        {!running && flag.declared && (
          <StartExperiment app={app} stage={stage} flag={flag} onStarted={(id) => select(id)} />
        )}
      </header>
      {result._tag === 'Failure' && <ErrorNotice error={result.cause} />}
      {AsyncResult.isInitial(result) ? (
        <Skeleton aria-busy className="h-56 rounded-xl" />
      ) : shown ? (
        <Results app={app} stage={stage} flag={flag} experiment={shown} />
      ) : (
        <Panel>
          <EmptyState icon={<FlaskConical />} title="No experiment running">
            {flag.declared
              ? 'Starting one reshuffles who gets what and turns the flag on.'
              : 'Only a declared flag can run one.'}
          </EmptyState>
        </Panel>
      )}
      {past.length > 0 && <PastExperiments experiments={past} selected={shown?.id} onSelect={select} />}
    </section>
  );
}

function Results({
  app,
  stage,
  flag,
  experiment: x,
}: {
  app: string;
  stage: string;
  flag: FlagSummary;
  experiment: Experiment;
}) {
  const result = useSticky(useAtomValue(experimentAtom({ app, stage, id: x.id })));
  const value = AsyncResult.isSuccess(result) ? result.value : undefined;
  return (
    <Panel
      flush
      title={
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate">
            Goal: {x.goal.kind === 'event' ? <Mono>{goalText(x.goal)}</Mono> : goalText(x.goal)}
          </span>
          <StatusPill tone={x.status === 'running' ? 'info' : 'muted'}>
            {x.status === 'running' ? 'Running' : 'Stopped'}
          </StatusPill>
          {value && (
            <StatusPill tone={value.decided ? 'ok' : 'muted'}>
              {value.decided ? 'Decided' : 'Not decided yet'}
            </StatusPill>
          )}
        </span>
      }
      description={
        <>
          <Mono>{x.id}</Mono> · started {relTime(x.startedAt)} by {x.startedBy}
          {x.stoppedAt &&
            ` · stopped ${relTime(x.stoppedAt)}${x.shipped ? `, shipped ${x.shipped}` : ', flag turned off'}`}
          {' · '}
          {fmtNum(x.rollout)}% of units
        </>
      }
      actions={
        x.status === 'running' && <StopExperiment app={app} stage={stage} flag={flag} experiment={x} />
      }
      footer={
        value
          ? `Conversions after each unit’s first exposure since the start. Decided when a variant’s chance to beat ${value.control} passes 95% or falls under 5%, with at least 100 units in each.${value.sampled !== undefined && value.sampled < 1 ? ` Sampled: ${fmtPct(value.sampled, 0)} of sessions.` : ''}`
          : undefined
      }
    >
      {result._tag === 'Failure' && <ErrorNotice error={result.cause} className="mx-5 mb-3" />}
      {value ? (
        <div className={cn('transition-opacity', result.waiting && 'opacity-70')}>
          <ResultsTable results={value} variants={variantsOf(flag)} />
        </div>
      ) : (
        result._tag !== 'Failure' && <Loading rows={3} />
      )}
    </Panel>
  );
}

const resultCol = columns<VariantResult>();

/** `+1.2 pts`: a difference of two rates, in percentage points. */
const points = (d: number) => `${d >= 0 ? '+' : '−'}${Math.abs(d * 100).toFixed(1)}`;

/** Each variant's results against the control; `reach` is the widest interval's end, one scale for all. */
function resultColumns(control: string, variants: readonly string[], reach: number) {
  return resultCol.columns([
    resultCol.accessor('variant', {
      header: 'Variant',
      cell: ({ getValue }) => (
        <span className="flex items-center gap-2">
          <span
            aria-hidden
            className="size-2 rounded-[2px]"
            style={{ background: variantColor(variants, getValue()) }}
          />
          <Mono className="font-medium">{getValue()}</Mono>
          {getValue() === control && <StatusPill tone="muted">Control</StatusPill>}
        </span>
      ),
    }),
    resultCol.accessor('exposed', {
      header: 'Exposed',
      meta: { numeric: true },
      cell: ({ getValue }) => fmtNum(getValue()),
    }),
    resultCol.accessor('converted', {
      header: 'Converted',
      meta: { numeric: true },
      cell: ({ getValue }) => fmtNum(getValue()),
    }),
    resultCol.accessor('rate', {
      header: 'Rate',
      meta: { numeric: true },
      cell: ({ getValue }) => fmtPct(getValue(), 2),
    }),
    resultCol.accessor((v) => v.lift ?? 0, {
      id: 'lift',
      header: 'Lift',
      meta: { numeric: true },
      cell: ({ row }) => {
        const lift = row.original.lift;
        if (lift === null) return <span className="text-subtle">—</span>;
        return (
          <span className={cn(lift > 0 ? 'text-ok' : lift < 0 ? 'text-bad' : undefined)}>
            {lift > 0 ? '+' : lift < 0 ? '−' : ''}
            {fmtPct(Math.abs(lift), 1)}
          </span>
        );
      },
    }),
    resultCol.display({
      id: 'interval',
      header: '95% interval, pts',
      cell: ({ row }) => {
        const i = row.original.interval;
        if (!i) return <span className="text-subtle">—</span>;
        const x = (d: number) => `${50 + (d / reach) * 46}%`;
        const tone = i.low > 0 ? 'bg-ok-mark' : i.high < 0 ? 'bg-bad-mark' : 'bg-subtle';
        return (
          <span className="flex items-center gap-3">
            <span aria-hidden className="relative h-3 w-28 shrink-0">
              <span className="absolute inset-y-0 left-1/2 w-px bg-border-strong" />
              <span
                className={cn('absolute top-1/2 h-1 -translate-y-1/2 rounded-full', tone)}
                style={{ left: x(i.low), width: `calc(${x(i.high)} - ${x(i.low)})` }}
              />
            </span>
            <span className="text-[13px] whitespace-nowrap text-muted-foreground tabular">
              {points(i.low)} to {points(i.high)}
            </span>
          </span>
        );
      },
    }),
    resultCol.accessor((v) => v.chanceToBeatControl ?? -1, {
      id: 'chance',
      header: 'Chance to beat control',
      meta: { numeric: true },
      cell: ({ row }) => {
        const p = row.original.chanceToBeatControl;
        if (p === null) return <span className="text-subtle">—</span>;
        // The normal approximation reaches 0 and 1 long before the truth does.
        const text = p > 0.999 ? '> 99.9%' : p < 0.001 ? '< 0.1%' : fmtPct(p, 1);
        return (
          <span className={cn('font-medium', p > 0.95 ? 'text-ok' : p < 0.05 ? 'text-bad' : undefined)}>
            {text}
          </span>
        );
      },
    }),
  ]);
}

function ResultsTable({ results, variants }: { results: ExperimentResults; variants: readonly string[] }) {
  // One scale for every interval, so they compare by eye.
  const reach = Math.max(
    0.001,
    ...results.variants.flatMap((v) =>
      v.interval ? [Math.abs(v.interval.low), Math.abs(v.interval.high)] : [],
    ),
  );
  const tableColumns = useMemo(
    () => resultColumns(results.control, variants, reach),
    [results.control, variants, reach],
  );
  return <DataTable columns={tableColumns} data={results.variants} getRowId={(v) => v.variant} />;
}

const pastCol = columns<Experiment>();

function pastColumns() {
  return pastCol.columns([
    pastCol.accessor('id', { header: 'Experiment', cell: ({ getValue }) => <Mono>{getValue()}</Mono> }),
    pastCol.accessor((x) => goalText(x.goal), { id: 'goal', header: 'Goal' }),
    pastCol.accessor('startedAt', { header: 'Started', cell: ({ getValue }) => relTime(getValue()) }),
    pastCol.accessor((x) => x.stoppedAt ?? '', {
      id: 'stopped',
      header: 'Stopped',
      cell: ({ getValue }) => relTime(getValue() || undefined),
    }),
    pastCol.accessor((x) => x.shipped ?? '', {
      id: 'outcome',
      header: 'Outcome',
      cell: ({ row }) =>
        row.original.shipped ? (
          <span>
            Shipped <Mono>{row.original.shipped}</Mono>
          </span>
        ) : (
          <span className="text-muted-foreground">Flag turned off</span>
        ),
    }),
  ]);
}

function PastExperiments({
  experiments,
  selected,
  onSelect,
}: {
  experiments: readonly Experiment[];
  selected: string | undefined;
  onSelect: (id: string) => void;
}) {
  const tableColumns = useMemo(() => pastColumns(), []);
  return (
    <Panel flush title="Past experiments">
      <DataTable
        columns={tableColumns}
        data={experiments}
        getRowId={(x) => x.id}
        onRowClick={(x) => onSelect(x.id)}
        isSelected={(x) => x.id === selected}
      />
    </Panel>
  );
}

function StartExperiment({
  app,
  stage,
  flag,
  onStarted,
}: {
  app: string;
  stage: string;
  flag: FlagSummary;
  onStarted: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)}>
        <FlaskConical />
        Start experiment
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent width="32rem">
          {open && (
            <StartForm
              app={app}
              stage={stage}
              flag={flag}
              onDone={(id) => {
                setOpen(false);
                if (id) onStarted(id);
              }}
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

function StartForm({
  app,
  stage,
  flag,
  onDone,
}: {
  app: string;
  stage: string;
  flag: FlagSummary;
  onDone: (id?: string) => void;
}) {
  const time = useTime();
  const options = useStepOptions(app, stage, time.search);
  // Goals are the app's own events and pages, not the platform's frustration signals.
  const goals = useMemo(
    () => ({ ...options, events: options.events.filter((e) => !e.startsWith('$')) }),
    [options],
  );
  const variants = variantsOf(flag);
  const equal = Math.round(100 / variants.length);
  const [goal, setGoal] = useState<AnalyticsStep | undefined>(undefined);
  const [split, setSplit] = useState<Record<string, number>>(() =>
    Object.fromEntries(variants.map((v) => [v, equal])),
  );
  const [rollout, setRollout] = useState(100);
  const [start, starting] = useAtom(startExperimentAtom, { mode: 'promiseExit' });
  const weighted = variants.filter((v) => (split[v] ?? 0) > 0);
  const uneven = variants.some((v) => split[v] !== equal);
  const ok = goal !== undefined && weighted.length >= 2 && (split[variants[0]!] ?? 0) > 0 && rollout > 0;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!ok) return;
        const exit = starting({
          params: { app, flag: flag.name },
          query: { stage },
          payload: { goal, rollout, ...(uneven ? { split } : {}) },
          reactivityKeys: flagsChanged(app, stage),
        });
        void (async () => {
          const done = await report(exit, (x) => `Started ${x.id} on ${flag.name}`);
          const result = await exit;
          if (done && Exit.isSuccess(result)) onDone(result.value.id);
        })();
      }}
    >
      <DialogHeader>
        <DialogTitle>
          Start an experiment on <Mono className="text-base">{flag.name}</Mono>
        </DialogTitle>
        <DialogDescription>
          A new salt reshuffles who gets what on {stage}, and the flag turns on. Results count each unit from
          its first exposure.
        </DialogDescription>
      </DialogHeader>
      <DialogBody className="flex flex-col gap-5">
        <Field>
          <FieldLabel>Goal</FieldLabel>
          <StepSelect label="Goal" value={goal} options={goals} onChange={setGoal} className="w-full" />
          <FieldDescription>
            A conversion is this event, or a view of this page, after a unit’s first exposure.
          </FieldDescription>
        </Field>
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1 text-[13px] font-medium">Split</legend>
          <div className="grid grid-cols-2 gap-3">
            {variants.map((v, i) => (
              <label key={v} className="flex items-center gap-2 text-[13px]">
                <Mono className="w-24 truncate">
                  {v}
                  {i === 0 && <span className="font-sans text-muted-foreground"> · control</span>}
                </Mono>
                <NumberInput
                  aria-label={`Weight of ${v}`}
                  min={0}
                  max={100}
                  step={5}
                  value={split[v] ?? 0}
                  onValueChange={(w) => setSplit({ ...split, [v]: Math.max(0, w ?? 0) })}
                  className="w-28"
                />
              </label>
            ))}
          </div>
          <p className="text-[13px] text-muted-foreground">
            Weights, relative to each other; the control needs one.
          </p>
        </fieldset>
        <Field>
          <FieldLabel>In the experiment</FieldLabel>
          <NumberInput
            min={1}
            max={100}
            step={5}
            format={{ style: 'unit', unit: 'percent' }}
            value={rollout}
            onValueChange={(v) => setRollout(Math.max(0, Math.min(100, v ?? 0)))}
            className="w-36"
          />
          <FieldDescription>Share of users and sessions; the rest get {variants[0]}.</FieldDescription>
        </Field>
        {start._tag === 'Failure' && !start.waiting && <ErrorNotice error={start.cause} />}
      </DialogBody>
      <DialogFooter>
        <Button variant="outline" onClick={() => onDone()}>
          Cancel
        </Button>
        {/* An agent can fill this in, but starting it takes a person. */}
        <Button type="submit" disabled={!ok || start.waiting} data-agent-confirm="Start experiment">
          {start.waiting ? 'Starting…' : 'Start experiment'}
        </Button>
      </DialogFooter>
    </form>
  );
}

function StopExperiment({
  app,
  stage,
  flag,
  experiment: x,
}: {
  app: string;
  stage: string;
  flag: FlagSummary;
  experiment: Experiment;
}) {
  const [ship, setShip] = useState<string>('');
  const [stopping, stop] = useAtom(stopExperimentAtom, { mode: 'promiseExit' });
  return (
    <ConfirmAction
      trigger={<Button variant="outline" size="sm" />}
      disabled={stopping.waiting}
      destructive={false}
      title={`Stop ${x.id}?`}
      description={`Its results stay here. Then ${flag.name}:`}
      onOpenChange={(open) => open && setShip('')}
      body={
        <RadioGroup aria-label="After it stops" value={ship} onValueChange={(v) => setShip(v ?? '')}>
          {x.variants.map((v) => (
            <Label key={v} className="text-sm font-normal">
              <Radio value={v} />
              <span>
                Ships <Mono>{v}</Mono> to everyone
              </span>
            </Label>
          ))}
          <Label className="text-sm font-normal">
            <Radio value="" />
            <span>Turns off: everyone gets {variantsOf(flag)[0]}</span>
          </Label>
        </RadioGroup>
      }
      confirmLabel={ship ? `Stop and ship ${ship}` : 'Stop and turn off'}
      onConfirm={() =>
        report(
          stop({
            params: { app, id: x.id },
            query: { stage },
            payload: ship ? { ship } : {},
            reactivityKeys: flagsChanged(app, stage),
          }),
          ship ? `Stopped ${x.id}; everyone gets ${ship}` : `Stopped ${x.id}; ${flag.name} is off`,
        )
      }
    >
      Stop experiment
    </ConfirmAction>
  );
}
