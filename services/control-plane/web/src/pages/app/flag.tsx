/**
 * One flag on one stage: its switch, its last day's exposures by variant, its
 * rules (how much of the stage is rolled out, the variant they get, the users
 * it pins), and its experiments: starting one with a goal, a split and a
 * rollout, each variant's results against the control, stopping one by
 * shipping a variant or turning the flag off, and the past ones.
 */
import { useAtom, useAtomMount, useAtomValue } from '@effect/atom-react';
import type {
  AnalyticsStep,
  Experiment,
  ExperimentResults,
  FlagState,
  FlagSummary,
  ListedExperiment,
  UpdateFlagRequest,
  VariantResult,
} from '@ericminassian/platform-core';
import { Link, useNavigate } from '@tanstack/react-router';
import { Exit, Option } from 'effect';
import { AsyncResult, Atom } from 'effect/reactivity';
import { Flag, FlaskConical, Plus, X } from 'lucide-react';
import { type ReactNode, useMemo, useRef, useState } from 'react';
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
import { StepSelect, useStepOptions } from '../../components/analytics/step-select.tsx';
import { linearAxis, tickLabel } from '../../components/charts/axis.ts';
import { columns, DataTable } from '../../components/data-table.tsx';
import {
  BackLink,
  EmptyState,
  ErrorNotice,
  Flagged,
  Loaded,
  LoadError,
  Mono,
  Notice,
  Loading,
  PageHeader,
  Panel,
  PanelLoading,
  Stat,
  Stats,
  StatsLoading,
  StatusPill,
  TableLoading,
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
import { flagRoute } from '../../router.tsx';

export function FlagPage() {
  const { app, flag } = flagRoute.useParams();
  const stage = useStage();
  return (
    <>
      <BackLink
        to="/apps/$app/flags"
        params={{ app }}
        search={(prev: Record<string, unknown>) => ({ ...prev, experiment: undefined })}
      >
        Flags
      </BackLink>
      <FlagView app={app} stage={stage} name={flag} />
    </>
  );
}

/** Stands in for the results read while there's no experiment to read them for. */
const noResults = Atom.make(AsyncResult.initial<ExperimentResults>());

function FlagView({ app, stage, name }: { app: string; stage: string; name: string }) {
  const search = flagRoute.useSearch();
  const result = useSticky(useAtomValue(flagsAtom({ app, stage })));
  // The experiments are read alongside the flags rather than after them, the running ones with
  // their results; a past one the link names has its results read alongside too.
  useAtomMount(experimentsAtom({ app, stage }));
  const found = Option.getOrUndefined(AsyncResult.value(result))?.flags.find((f) => f.name === name);
  const linked = search.experiment !== found?.state.experiment?.id ? search.experiment : undefined;
  useAtomMount(linked ? experimentAtom({ app, stage, id: linked }) : noResults);
  return (
    <Loaded
      result={result}
      loading={<FlagLoading name={name} />}
      renderFailure={(error) => (
        <div className="flex flex-col gap-5">
          <PageHeader title={<Mono className="truncate text-2xl font-semibold">{name}</Mono>} />
          <Panel>
            <LoadError error={error} />
          </Panel>
        </div>
      )}
    >
      {(r) => {
        const flag = r.flags.find((f) => f.name === name);
        // Its own column: what `Loaded` wraps it in isn't the page's.
        return flag ? (
          <div className="flex flex-col gap-5">
            <FlagDetail app={app} stage={stage} flag={flag} />
          </div>
        ) : (
          <div className="flex flex-col gap-5">
            <PageHeader title={<Mono className="truncate text-2xl font-semibold">{name}</Mono>} />
            <Panel>
              <EmptyState
                icon={<Flag />}
                title={`No flag ${name} on ${stage}`}
                action={
                  <Button
                    variant="outline"
                    size="sm"
                    render={
                      <Link
                        to="/apps/$app/flags"
                        params={{ app }}
                        search={(prev) => ({ ...prev, experiment: undefined })}
                      />
                    }
                  >
                    All flags
                  </Button>
                }
              >
                Its stage’s live deployment doesn’t declare it, and it has no rules kept.
              </EmptyState>
            </Panel>
          </div>
        );
      }}
    </Loaded>
  );
}

/** The flag page's shape while its stage's flags load: header, exposures, rules and experiments. */
function FlagLoading({ name }: { name: string }) {
  return (
    <div aria-busy className="flex flex-col gap-5">
      <PageHeader
        title={<Mono className="truncate text-2xl font-semibold">{name}</Mono>}
        description={
          <span className="flex items-center">
            {'\u200b'}
            <Skeleton className="h-3.5 w-72 max-w-full" />
          </span>
        }
        actions={<Skeleton className="h-6 w-16" />}
      />
      <StatsLoading count={3} />
      <PanelLoading rows={4} />
      <PanelLoading rows={3} />
    </div>
  );
}

function FlagDetail({ app, stage, flag }: { app: string; stage: string; flag: FlagSummary }) {
  const variants = variantsOf(flag);
  return (
    <>
      <PageHeader
        title={
          <>
            <Mono className="min-w-0 truncate text-2xl font-semibold">{flag.name}</Mono>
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
      <ExposureFigures flag={flag} />
      <Rules
        key={`${flag.updatedAt ?? ''}:${JSON.stringify(flag.state)}`}
        app={app}
        stage={stage}
        flag={flag}
      />
      <Experiments app={app} stage={stage} flag={flag} variants={variants} />
    </>
  );
}

/**
 * The last day's exposures: how many users and sessions read the flag, split by variant
 * (the bar), then each variant's count and share, in the flag's own colors.
 */
function ExposureFigures({ flag }: { flag: FlagSummary }) {
  const variants = variantsOf(flag);
  // A variant the flag no longer declares can still have been read in the last day.
  const known = [...variants, ...Object.keys(flag.exposures).filter((v) => !variants.includes(v))];
  const total = known.reduce((n, v) => n + (flag.exposures[v] ?? 0), 0);
  return (
    // Two variants on a phone: the total on a row of its own, the two side by side under it.
    <Stats
      className={
        known.length === 2
          ? 'grid-cols-2 @min-[30rem]:grid-cols-3 [&>*:first-child]:col-span-2 @min-[30rem]:[&>*:first-child]:col-span-1'
          : undefined
      }
    >
      <Stat
        label="Exposures, 24 hours"
        value={fmtNum(total)}
        note={
          total ? (
            <span className="flex h-4 items-center">
              <Exposures variants={known} exposures={flag.exposures} legend={false} className="w-full" />
            </span>
          ) : (
            'Not read in 24 hours'
          )
        }
      />
      {known.map((v, i) => {
        const n = flag.exposures[v] ?? 0;
        return (
          <Stat
            key={v}
            label={
              <span className="inline-flex max-w-full items-center gap-1.5">
                <span
                  aria-hidden
                  className="size-2 shrink-0 rounded-[2px]"
                  style={{ background: variantColor(known, v) }}
                />
                <span className="truncate font-mono text-[12.5px] text-foreground">{v}</span>
                {i === 0 && <span className="shrink-0">· default</span>}
              </span>
            }
            value={fmtNum(n)}
            // Nothing read: the 0 says it, and the first figure says why.
            note={total ? `${fmtPct(n / total)} of exposures` : undefined}
          />
        );
      })}
    </Stats>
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

/**
 * How the flag's rules can change: by hand; only its pinned users while a running experiment sets
 * the rollout and split; not at all while the live deployment doesn't declare it (they're kept,
 * not served, until it's declared again or deleted).
 */
type RulesMode = 'edit' | 'experiment' | 'kept';

/** An experiment's split as shares of 100: `list 50 · cards 50`. */
function sharesText(split: Readonly<Record<string, number>>): string {
  const weighted = Object.entries(split).filter(([, w]) => w > 0);
  const total = weighted.reduce((a, [, w]) => a + w, 0);
  return weighted.map(([v, w]) => `${v} ${Math.round((w / total) * 100)}`).join(' · ');
}

function Rules({ app, stage, flag }: { app: string; stage: string; flag: FlagSummary }) {
  const s = flag.state;
  const variants = variantsOf(flag);
  const [draft, setDraft] = useState<Draft>(() => draftOf(s));
  const [update, save] = useAtom(updateFlagAtom, { mode: 'promiseExit' });
  const changes = changesOf(s, draft);
  const changed = Object.keys(changes).length > 0;
  const mode: RulesMode = !flag.declared ? 'kept' : s.experiment ? 'experiment' : 'edit';
  return (
    <Panel
      title="Rules"
      // Without controls, the line under Rollout says who gets what.
      description={mode === 'edit' ? rulesText(s) : undefined}
      footer={
        mode === 'kept' ? undefined : (
          <>
            <span className="mr-auto">
              {mode === 'experiment'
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
              {update.waiting ? 'Saving…' : 'Save rules'}
            </ConfirmAction>
          </>
        )
      }
    >
      {/* Who's rolled out beside who's pinned, once the page has room for both. */}
      <div className="grid grid-cols-1 gap-x-10 gap-y-6 @min-[52rem]:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
        {mode === 'edit' ? (
          <div className="flex flex-col gap-5">
            <Field>
              <FieldLabel>Rollout</FieldLabel>
              <NumberInput
                aria-label="Rollout"
                min={0}
                max={100}
                step={5}
                largeStep={25}
                format={{ style: 'unit', unit: 'percent' }}
                value={draft.rollout}
                onValueChange={(v) => setDraft({ ...draft, rollout: Math.max(0, Math.min(100, v ?? 0)) })}
              />
              <FieldDescription>
                Share of users and sessions in the rollout; the rest get <Mono>{variants[0]}</Mono>.
              </FieldDescription>
            </Field>
            {flag.variants && (
              <Field>
                <FieldLabel>The rollout gets</FieldLabel>
                <Select
                  items={variants.map((v) => ({ value: v, label: v }))}
                  value={draft.serve}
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
              </Field>
            )}
          </div>
        ) : (
          // One line in place of the controls: what the experiment (or the kept rules) serve.
          <section aria-label="Rollout" className="flex min-w-0 flex-col gap-1">
            <h3 className="text-[13px] font-medium">Rollout</h3>
            {mode === 'experiment' && s.experiment && s.split ? (
              <>
                <p className="text-sm">
                  Split by <Mono>{s.experiment.id}</Mono>: {sharesText(s.split)}
                </p>
                {s.rollout < 100 && (
                  <p className="text-[13px] text-muted-foreground">
                    {fmtNum(s.rollout)}% of users and sessions are in it; the rest get{' '}
                    <Mono>{variants[0]}</Mono>.
                  </p>
                )}
              </>
            ) : (
              <p className="text-sm">{rulesText(s)}</p>
            )}
          </section>
        )}
        <Overrides
          variants={variants}
          users={draft.users}
          readOnly={mode === 'kept'}
          onChange={(users) => setDraft({ ...draft, users })}
        />
      </div>
    </Panel>
  );
}

function Overrides({
  variants,
  users,
  readOnly,
  onChange,
}: {
  variants: readonly string[];
  users: Readonly<Record<string, string>>;
  /** Kept rules: listed as they are, with nothing to change. */
  readOnly: boolean;
  onChange: (users: Readonly<Record<string, string>>) => void;
}) {
  const [who, setWho] = useState('');
  const [variant, setVariant] = useState(variants[1] ?? variants[0]!);
  const field = useRef<HTMLInputElement>(null);
  const entries = Object.entries(users);
  const key = who.trim().includes('@') ? who.trim().toLowerCase() : who.trim();
  const add = () => {
    if (!key) return;
    onChange({ ...users, [key]: variant });
    setWho('');
    // Emptied, the field disables Pin: focus goes back to it for the next one, not to the page.
    field.current?.focus();
  };
  return (
    <section aria-label="Pinned users" className="flex min-w-0 flex-col gap-2">
      <div>
        <h3 className="text-[13px] font-medium">Pinned users</h3>
        <p className="text-[13px] text-muted-foreground">
          {readOnly && entries.length === 0
            ? 'None'
            : 'They get their variant whatever the rollout, by email or by user hash.'}
        </p>
      </div>
      {/* The field first, so a pin adds its row below: nothing under the pointer moves. */}
      {!readOnly && (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            add();
          }}
        >
          <Input
            ref={field}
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
      )}
      {entries.length > 0 && (
        <ul className="flex flex-col rounded-lg border">
          {entries.map(([u, v]) => (
            <li key={u} className="flex min-h-10 items-center gap-2 border-b px-3 py-1.5 last:border-0">
              <Mono className="min-w-0 flex-1 truncate" title={u}>
                {u}
              </Mono>
              {readOnly ? (
                <Mono className="text-muted-foreground">{v}</Mono>
              ) : (
                <>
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
                </>
              )}
            </li>
          ))}
        </ul>
      )}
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

const goalText = stepLabel;

const EXPERIMENTS_NOTE =
  'Split users and sessions between variants and measure which one reaches a goal more often.';

function Experiments({
  app,
  stage,
  flag,
  variants,
}: {
  app: string;
  stage: string;
  flag: FlagSummary;
  variants: readonly string[];
}) {
  const search = flagRoute.useSearch();
  const navigate = useNavigate({ from: flagRoute.fullPath });
  const result = useSticky(useAtomValue(experimentsAtom({ app, stage })));
  const list = Option.getOrUndefined(AsyncResult.value(result))?.experiments;
  const all = (list ?? [])
    .filter((x) => x.flag === flag.name)
    .toSorted((a, b) => b.startedAt.localeCompare(a.startedAt));
  const running = all.find((x) => x.status === 'running');
  const shown = all.find((x) => x.id === search.experiment) ?? running;
  const past = all.filter((x) => x.status === 'stopped');
  const select = (id: string | undefined) =>
    void navigate({ search: (prev) => ({ ...prev, experiment: id }), replace: true });
  // Whether one is running isn't known until they're read: the button waits for that.
  const start = list !== undefined && !running && flag.declared && (
    <StartExperiment app={app} stage={stage} flag={flag} onStarted={(id) => select(id)} />
  );
  if (list === undefined)
    return (
      <Panel
        flush
        title="Experiments"
        description={result._tag === 'Failure' ? EXPERIMENTS_NOTE : <PendingLine />}
      >
        {result._tag === 'Failure' ? (
          <LoadError error={result.cause} />
        ) : (
          <Loading rows={variants.length + 1} />
        )}
      </Panel>
    );
  return (
    <>
      {shown ? (
        <Results app={app} stage={stage} flag={flag} experiment={shown} start={start} />
      ) : flag.declared ? (
        <Panel title="Experiments" description={EXPERIMENTS_NOTE} actions={start}>
          <EmptyState icon={<FlaskConical />} title="No experiment running">
            Starting one reshuffles who gets what and turns the flag on.
          </EmptyState>
        </Panel>
      ) : (
        // Nothing can be started here: one line says why.
        <Panel title="Experiments">
          <p className="text-[13px] text-muted-foreground">Only a declared flag can run one.</p>
        </Panel>
      )}
      {past.length > 0 && <PastExperiments experiments={past} selected={shown?.id} onSelect={select} />}
    </>
  );
}

/** A description's line while what it says loads: its own line box, so the header keeps its height. */
function PendingLine() {
  return (
    <span aria-busy className="flex items-center">
      {'\u200b'}
      <Skeleton className="h-3 w-64 max-w-full" />
    </span>
  );
}

/** The variant to ship once an experiment is decided: the best of those sure to beat the control. */
function winnerOf(results: ExperimentResults | undefined): string | undefined {
  if (!results?.decided) return undefined;
  const sure = results.variants.filter((v) => (v.chanceToBeatControl ?? 0) > 0.95);
  return sure.toSorted((a, b) => b.rate - a.rate)[0]?.variant;
}

function Results({
  app,
  stage,
  flag,
  experiment: x,
  start,
}: {
  app: string;
  stage: string;
  flag: FlagSummary;
  experiment: ListedExperiment;
  /** Start experiment, when none is running and this one is past. */
  start: ReactNode;
}) {
  // A running one's results came with the list; a past one's are read when it's shown.
  const read = useAtomValue(x.results ? noResults : experimentAtom({ app, stage, id: x.id }));
  const listed = useMemo(() => x.results && AsyncResult.success({ experiment: x, ...x.results }), [x]);
  const result = useSticky(listed ?? read);
  const value = Option.getOrUndefined(AsyncResult.value(result));
  // The control is the flag's default; its name holds the note's place until the results say it.
  const control = value?.control ?? x.variants[0] ?? variantsOf(flag)[0]!;
  return (
    <Panel
      flush
      title={
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate">Experiments</span>
          <StatusPill tone={x.status === 'running' ? 'info' : 'muted'}>
            {x.status === 'running' ? 'Running' : 'Stopped'}
          </StatusPill>
          {/* Decided or not comes with the results: its place is held until then. */}
          {value ? (
            <StatusPill tone={value.decided ? 'ok' : 'muted'} className="animate-fade-in">
              {value.decided ? 'Decided' : 'Not decided yet'}
            </StatusPill>
          ) : result._tag === 'Failure' ? null : (
            <Skeleton aria-busy className="h-5 w-20 rounded-full" />
          )}
        </span>
      }
      description={
        <>
          <Mono>{x.id}</Mono> · goal{' '}
          {x.goal.kind === 'event' ? <Mono>{goalText(x.goal)}</Mono> : goalText(x.goal)} · started{' '}
          {relTime(x.startedAt)} by {x.startedBy}
          {x.stoppedAt &&
            ` · stopped ${relTime(x.stoppedAt)}${x.shipped ? `, shipped ${x.shipped}` : ', flag turned off'}`}
          {' · '}
          {fmtNum(x.rollout)}% of users and sessions
        </>
      }
      actions={
        x.status === 'running' ? (
          <StopExperiment app={app} stage={stage} flag={flag} experiment={x} winner={winnerOf(value)} />
        ) : (
          start
        )
      }
      footer={`Conversions count from each user’s or session’s first exposure. Decided when a variant’s chance to beat ${control} passes 95% or falls under 5%, with at least 100 users and sessions in each.${value?.sampled !== undefined && value.sampled < 1 ? ` Sampled: ${fmtPct(value.sampled)} of sessions.` : ''}`}
    >
      <Loaded result={result} loading={<TableLoading rows={x.variants.length || 2} />}>
        {(r) => <ResultsTable results={r} variants={variantsOf(flag)} />}
      </Loaded>
    </Panel>
  );
}

const resultCol = columns<VariantResult>();

/** `+1.2 pts`: a difference of two rates, in percentage points. */
const points = (d: number) => `${d >= 0 ? '+' : '−'}${Math.abs(d * 100).toFixed(1)}`;

/** A scale's end in points, without padding zeros: `+2`, `−0.5`. */
const pointsTick = tickLabel(points);

/**
 * The intervals' shared scale, in rate differences: zero and every end, out
 * to round numbers a little past them, which are labelled (`label`: the
 * side the data reaches) under the column's name.
 */
interface Domain {
  readonly lo: number;
  readonly hi: number;
  readonly label: { readonly lo: boolean; readonly hi: boolean };
  /** The widest interval's figures, in `ch`: every row's bar gets the same room beside them. */
  readonly textCh: number;
}

function intervalDomain(results: ExperimentResults): Domain {
  const intervals = results.variants.flatMap((v) => (v.interval ? [v.interval] : []));
  // In points, where round numbers are whole or tenths.
  const low = Math.min(0, ...intervals.map((i) => i.low)) * 100;
  const high = Math.max(0, ...intervals.map((i) => i.high)) * 100;
  const pad = Math.max(high - low, 0.1) * 0.06;
  const round = (v: number) => linearAxis(v, { intervals: 1 }).domain[1];
  const lo = low < 0 ? -round(-low + pad) : -pad;
  const hi = high > 0 ? round(high + pad) : pad;
  return {
    lo: lo / 100,
    hi: hi / 100,
    label: { lo: low < 0, hi: high > 0 },
    textCh: Math.max(0, ...intervals.map((i) => `${points(i.low)} to ${points(i.high)}`.length)),
  };
}

/** Each variant's results against the control; every interval is drawn on `domain`, so they compare by eye. */
function resultColumns(control: string, variants: readonly string[], domain: Domain) {
  const x = (d: number) => ((d - domain.lo) / (domain.hi - domain.lo)) * 100;
  // The figures' room, the same in every row and the header, so the bars and the scale line up.
  const figures = { width: `${domain.textCh}ch` };
  // An end's label stays off zero's: a quarter of the bar apart at least.
  const apart = (end: number) => Math.abs(x(end) - x(0)) >= 25;
  return resultCol.columns([
    resultCol.accessor('variant', {
      header: 'Variant',
      cell: ({ getValue }) => (
        <span className="flex items-center gap-2 whitespace-nowrap">
          <span
            aria-hidden
            className="size-2 shrink-0 rounded-[2px]"
            style={{ background: variantColor(variants, getValue()) }}
          />
          <Mono className="font-medium">{getValue()}</Mono>
          {/* A phone keeps the column narrow: the control is the default, listed first. */}
          {getValue() === control && (
            <StatusPill tone="muted" className="max-sm:hidden">
              Control
            </StatusPill>
          )}
        </span>
      ),
    }),
    resultCol.accessor('exposed', {
      header: 'Exposed',
      meta: { numeric: true, className: 'max-sm:hidden', headerClassName: 'max-sm:hidden' },
      cell: ({ getValue }) => fmtNum(getValue()),
    }),
    resultCol.accessor('converted', {
      header: 'Converted',
      meta: { numeric: true, className: 'max-sm:hidden', headerClassName: 'max-sm:hidden' },
      cell: ({ getValue }) => fmtNum(getValue()),
    }),
    resultCol.accessor('rate', {
      header: 'Rate',
      meta: { numeric: true },
      cell: ({ getValue }) => fmtPct(getValue()),
    }),
    resultCol.accessor((v) => v.lift ?? 0, {
      id: 'lift',
      header: 'Lift',
      meta: { numeric: true },
      cell: ({ row }) => {
        const { lift, interval } = row.original;
        if (lift === null) return <span className="text-subtle">—</span>;
        // A dot only once the interval clears zero: a lift that could still be noise stays plain.
        const tone = interval ? (interval.low > 0 ? 'ok' : interval.high < 0 ? 'bad' : undefined) : undefined;
        return (
          <Flagged tone={tone}>
            {lift > 0 ? '+' : lift < 0 ? '−' : ''}
            {fmtPct(Math.abs(lift))}
          </Flagged>
        );
      },
    }),
    resultCol.display({
      id: 'interval',
      // The name, and under it the bars' scale: zero, and the round number each side reaches.
      header: () => (
        <span className="flex flex-col gap-0.5">
          95% interval, pts
          {domain.textCh > 0 && (
            <span aria-hidden className="flex gap-3 text-[11px] leading-3 font-normal tabular">
              <span className="relative h-3 min-w-24 flex-1">
                <span className="absolute -translate-x-1/2" style={{ left: `${x(0)}%` }}>
                  0
                </span>
                {domain.label.lo && apart(domain.lo) && (
                  <span className="absolute left-0">{pointsTick(domain.lo)}</span>
                )}
                {domain.label.hi && apart(domain.hi) && (
                  <span className="absolute right-0">{pointsTick(domain.hi)}</span>
                )}
              </span>
              <span className="shrink-0 text-[13px]" style={figures} />
            </span>
          )}
        </span>
      ),
      // The widest column: the bars fill it.
      meta: { className: 'w-[34%] @max-[44rem]:hidden', headerClassName: '@max-[44rem]:hidden' },
      cell: ({ row }) => {
        const i = row.original.interval;
        if (!i) return <span className="text-subtle">—</span>;
        const tone = i.low > 0 ? 'bg-ok-mark' : i.high < 0 ? 'bg-bad-mark' : 'bg-subtle';
        return (
          <span className="flex items-center gap-3">
            <span aria-hidden className="relative h-4 min-w-24 flex-1">
              {/* No difference: an interval that crosses it could still be noise. */}
              <span className="absolute inset-y-0 w-px bg-border-strong" style={{ left: `${x(0)}%` }} />
              <span
                className={`absolute top-1/2 h-1.5 -translate-y-1/2 rounded-full ${tone}`}
                style={{ left: `${x(i.low)}%`, width: `${Math.max(x(i.high) - x(i.low), 0.5)}%` }}
              />
            </span>
            <span
              className="shrink-0 text-[13px] whitespace-nowrap text-muted-foreground tabular"
              style={figures}
            >
              {points(i.low)} to {points(i.high)}
            </span>
          </span>
        );
      },
    }),
    resultCol.accessor((v) => v.chanceToBeatControl ?? -1, {
      id: 'chance',
      header: () => (
        <>
          {/* Shorter on a phone, where the full name stays for screen readers. */}
          <span className="max-sm:sr-only">Chance to beat control</span>
          <span aria-hidden className="sm:hidden">
            To beat control
          </span>
        </>
      ),
      meta: { numeric: true },
      cell: ({ row }) => {
        const p = row.original.chanceToBeatControl;
        if (p === null) return <span className="text-subtle">—</span>;
        // The normal approximation reaches 0 and 1 long before the truth does.
        const text = p > 0.99 ? '> 99%' : p < 0.01 ? '< 1%' : fmtPct(p);
        return <Flagged tone={p > 0.95 ? 'ok' : p < 0.05 ? 'bad' : undefined}>{text}</Flagged>;
      },
    }),
  ]);
}

function ResultsTable({ results, variants }: { results: ExperimentResults; variants: readonly string[] }) {
  // One scale for every interval, from the lowest end to the highest, always with zero in it.
  const tableColumns = useMemo(
    () => resultColumns(results.control, variants, intervalDomain(results)),
    [results, variants],
  );
  return <DataTable columns={tableColumns} data={results.variants} getRowId={(v) => v.variant} />;
}

const pastCol = columns<Experiment>();

function pastColumns() {
  return pastCol.columns([
    pastCol.accessor('id', { header: 'Experiment', cell: ({ getValue }) => <Mono>{getValue()}</Mono> }),
    pastCol.accessor((x) => goalText(x.goal), {
      id: 'goal',
      header: 'Goal',
      meta: { className: 'max-sm:hidden', headerClassName: 'max-sm:hidden' },
    }),
    pastCol.accessor('startedAt', {
      header: 'Started',
      meta: { className: 'max-sm:hidden', headerClassName: 'max-sm:hidden' },
      cell: ({ getValue }) => <span className="whitespace-nowrap">{relTime(getValue())}</span>,
    }),
    pastCol.accessor((x) => x.stoppedAt ?? '', {
      id: 'stopped',
      header: 'Stopped',
      cell: ({ getValue }) => <span className="whitespace-nowrap">{relTime(getValue() || undefined)}</span>,
    }),
    pastCol.accessor((x) => x.shipped ?? '', {
      id: 'outcome',
      header: 'Outcome',
      cell: ({ row }) =>
        row.original.shipped ? (
          <span className="whitespace-nowrap">
            Shipped <Mono>{row.original.shipped}</Mono>
          </span>
        ) : (
          <span className="whitespace-nowrap text-muted-foreground">Flag turned off</span>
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
    <Panel flush title="Past experiments" description="Open one for its results">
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
          A new salt reshuffles who gets what on {stage}, and the flag turns on. Results count each user and
          session from its first exposure.
        </DialogDescription>
      </DialogHeader>
      <DialogBody className="flex flex-col gap-5">
        <Field>
          <FieldLabel>Goal</FieldLabel>
          <StepSelect label="Goal" value={goal} options={goals} onChange={setGoal} className="w-full" />
          <FieldDescription>
            A conversion is this event, or a view of this page, after a user’s or session’s first exposure.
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
          <FieldDescription>
            Share of users and sessions; the rest get <Mono>{variants[0]}</Mono>.
          </FieldDescription>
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
  winner,
}: {
  app: string;
  stage: string;
  flag: FlagSummary;
  experiment: Experiment;
  /** The variant that won, once it's decided: what stopping ships unless told otherwise. */
  winner: string | undefined;
}) {
  const [ship, setShip] = useState<string>('');
  const [stopping, stop] = useAtom(stopExperimentAtom, { mode: 'promiseExit' });
  return (
    <ConfirmAction
      trigger={<Button variant="outline" size="sm" />}
      disabled={stopping.waiting}
      destructive={false}
      title={
        <>
          Stop <Mono className="text-base">{x.id}</Mono>?
        </>
      }
      description={
        <>
          Results stay on this page. After stopping, <Mono>{flag.name}</Mono>:
        </>
      }
      onOpenChange={(open) => open && setShip(winner ?? '')}
      body={
        <RadioGroup aria-label="After it stops" value={ship} onValueChange={(v) => setShip(v ?? '')}>
          {x.variants.map((v) => (
            <Label key={v} className="text-sm font-normal">
              <Radio value={v} />
              <span>
                Ships <Mono>{v}</Mono> to everyone
                {v === winner && <span className="text-muted-foreground"> · the winner</span>}
              </span>
            </Label>
          ))}
          <Label className="text-sm font-normal">
            <Radio value="" />
            <span>
              Turns off: everyone gets <Mono>{variantsOf(flag)[0]}</Mono>
            </span>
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
