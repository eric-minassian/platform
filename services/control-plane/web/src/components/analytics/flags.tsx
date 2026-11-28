/**
 * What the flags pages share: a flag's on/off switch and its delete (both ask
 * first: they change what a stage's users get at once), how its rules read,
 * and its last day's exposures by variant.
 */
import { useAtomSet } from '@effect/atom-react';
import { BOOLEAN_VARIANTS, type FlagState, type FlagSummary } from '@ericminassian/platform-core';
import { useNavigate } from '@tanstack/react-router';
import { Trash2 } from 'lucide-react';
import { useId } from 'react';
import { flagsChanged, removeFlagAtom, updateFlagAtom } from '../../data/analytics.ts';
import { fmtNum } from '../../format.ts';
import { countOf } from '../../lib/analytics.ts';
import { CATEGORICAL } from '../../lib/series.ts';
import { cn } from '../../lib/utils.ts';
import { ConfirmAction } from '../actions/confirm-action.tsx';
import { report } from '../actions/report.ts';
import { Button } from '../ui/button.tsx';
import { confirm } from '../ui/overlays.tsx';
import { Switch } from '../ui/switch.tsx';

/** A flag's variants, the default first: `false`, `true` for an on/off flag. */
export const variantsOf = (f: Pick<FlagState, 'variants'>): readonly string[] =>
  f.variants ?? BOOLEAN_VARIANTS;

/** What a unit in the rollout gets without a split: `serve`, else `true` or the second variant. */
export function servedOf(s: FlagState): string {
  const variants = variantsOf(s);
  return s.serve && variants.includes(s.serve) ? s.serve : (variants[1] ?? variants[0]!);
}

/** `100% get cards`, `50/50 split`, or who gets the default when it's off. */
export function rulesText(s: FlagState): string {
  const fallback = variantsOf(s)[0]!;
  if (!s.enabled) return `Everyone gets ${fallback}`;
  const split = s.split && Object.entries(s.split).filter(([, w]) => w > 0);
  if (split?.length) {
    const total = split.reduce((a, [, w]) => a + w, 0);
    const shares = split.map(([v, w]) => `${v} ${Math.round((w / total) * 100)}`).join(' · ');
    return `${s.rollout < 100 ? `${fmtNum(s.rollout)}% split ` : 'Split '}${shares}`;
  }
  if (s.rollout <= 0) return `Nobody in the rollout: everyone gets ${fallback}`;
  return `${fmtNum(s.rollout)}% get ${servedOf(s)}`;
}

/**
 * Turns a flag on or off after asking; switching on a flag nobody is rolled out to rolls it out to
 * everyone. When it can't be switched, it says why beside it (under it, `stacked`, in a table).
 */
export function FlagSwitch({
  app,
  stage,
  flag,
  size = 'default',
  stacked = false,
}: {
  app: string;
  stage: string;
  flag: FlagSummary;
  size?: 'sm' | 'default';
  stacked?: boolean;
}) {
  const update = useAtomSet(updateFlagAtom, { mode: 'promiseExit' });
  const s = flag.state;
  const running = s.experiment !== undefined;
  const onChange = async (on: boolean) => {
    const everyone = on && s.rollout <= 0;
    const yes = await confirm({
      title: `Turn ${flag.name} ${on ? 'on' : 'off'} on ${stage}?`,
      description: on
        ? everyone
          ? `Every user and session gets ${servedOf(s)}, within 30 seconds.`
          : `${fmtNum(s.rollout)}% of users and sessions get ${servedOf(s)}, the rest ${variantsOf(s)[0]}, within 30 seconds.`
        : `Everyone gets ${variantsOf(s)[0]} within 30 seconds. Its rollout and overrides are kept.`,
      confirmLabel: on ? `Turn ${flag.name} on` : `Turn ${flag.name} off`,
      destructive: !on,
    });
    if (!yes) return;
    await report(
      update({
        params: { app, flag: flag.name },
        query: { stage },
        payload: everyone ? { enabled: true, rollout: 100 } : { enabled: on },
        reactivityKeys: flagsChanged(app, stage),
      }),
      `${flag.name} is ${on ? 'on' : 'off'} on ${stage}`,
    );
  };
  // Why it can't be switched: an undeclared flag's rules aren't served; an experiment holds it on.
  const held = !flag.declared ? 'Not served' : running ? 'Held on by its experiment' : undefined;
  const id = useId();
  return (
    <span
      className={cn('inline-grid items-center gap-x-2', stacked ? 'grid-cols-[auto_auto]' : 'grid-flow-col')}
    >
      <Switch
        size={size}
        aria-label={`${flag.name} on`}
        aria-describedby={held ? id : undefined}
        checked={s.enabled}
        disabled={held !== undefined}
        onCheckedChange={(on) => void onChange(on)}
        // In a clickable row, a press on the switch is only the switch's.
        onClick={(e) => e.stopPropagation()}
      />
      {/* A switch that can't be used reads as quietly as it looks. */}
      <span
        className={cn(
          'text-[13px] whitespace-nowrap',
          s.enabled && !held ? 'text-foreground' : 'text-muted-foreground',
        )}
      >
        {s.enabled ? 'On' : 'Off'}
        {held && !stacked && <span id={id}> · {held}</span>}
      </span>
      {held && stacked && (
        // A phone's row says it by the name ("Experiment running", "Not declared").
        <span id={id} className="col-start-2 text-xs whitespace-nowrap text-subtle max-sm:hidden">
          {held}
        </span>
      )}
    </span>
  );
}

/** Deletes the kept rules of a flag the live deployment no longer declares. */
export function DeleteFlag({
  app,
  stage,
  name,
  size = 'xs',
  after,
}: {
  app: string;
  stage: string;
  name: string;
  size?: 'xs' | 'sm';
  /** Where to go once it's gone (its own page has nothing left to show). */
  after?: 'list';
}) {
  const remove = useAtomSet(removeFlagAtom, { mode: 'promiseExit' });
  const navigate = useNavigate();
  return (
    <ConfirmAction
      trigger={<Button variant="outline" size={size} aria-label={`Delete ${name}`} />}
      title={`Delete ${name}’s rules on ${stage}?`}
      description="The live deployment no longer declares it. Declaring it again starts it off, with new rules."
      confirmLabel="Delete rules"
      onConfirm={async () => {
        const ok = await report(
          remove({ params: { app, flag: name }, query: { stage }, reactivityKeys: flagsChanged(app, stage) }),
          `Deleted ${name}’s rules`,
        );
        if (ok && after === 'list')
          void navigate({ to: '/apps/$app/flags', params: { app }, search: (prev) => prev });
        return ok;
      }}
    >
      <Trash2 />
      Delete
    </ConfirmAction>
  );
}

/** A variant's color: by its place in the flag's variants, so it's the same everywhere. */
export const variantColor = (variants: readonly string[], variant: string): string =>
  CATEGORICAL[Math.max(0, variants.indexOf(variant)) % CATEGORICAL.length]!;

/** The last day's exposures as one bar split by variant, with each one's count. */
export function Exposures({
  variants,
  exposures,
  legend = true,
  className,
}: {
  variants: readonly string[];
  exposures: Readonly<Record<string, number>>;
  legend?: boolean;
  className?: string;
}) {
  const known = [...variants, ...Object.keys(exposures).filter((v) => !variants.includes(v))];
  const total = known.reduce((a, v) => a + (exposures[v] ?? 0), 0);
  if (total === 0) return <span className={cn('text-[13px] text-subtle', className)}>None in 24 hours</span>;
  return (
    <div className={cn('flex min-w-0 flex-col gap-1.5', className)}>
      <span className="sr-only">{known.map((v) => `${v} ${fmtNum(exposures[v] ?? 0)}`).join(', ')}</span>
      <div aria-hidden className="flex h-1.5 w-full gap-px overflow-hidden rounded-full bg-accent">
        {known.map((v) =>
          exposures[v] ? (
            <span
              key={v}
              className="h-full"
              style={{ width: `${(exposures[v] / total) * 100}%`, background: variantColor(known, v) }}
            />
          ) : null,
        )}
      </div>
      {legend && (
        <ul aria-hidden className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
          {known.map((v) => (
            <li key={v} className="flex items-center gap-1.5">
              <span className="size-2 rounded-[2px]" style={{ background: variantColor(known, v) }} />
              <span className="font-mono text-[11.5px] text-foreground">{v}</span>
              <span className="tabular">{fmtNum(exposures[v] ?? 0)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** `2 users`, the overrides a flag pins. */
export const overridesText = (s: FlagState): string => {
  const n = Object.keys(s.users ?? {}).length;
  return n ? countOf(n, 'user pinned', 'users pinned') : 'No users pinned';
};
