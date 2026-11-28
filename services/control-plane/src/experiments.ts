/**
 * An experiment's results from its counts (pure): each variant's conversion
 * rate, its lift over the control, a 95% interval of the difference in rate
 * and its chance to beat the control, all from the normal approximation to
 * two independent proportions.
 */
import type { Experiment, ExperimentResults, VariantResult } from '@ericminassian/platform-core';

/** Units a variant needs (each of them) before an experiment can be called. */
export const DECIDE_MIN_UNITS = 100;
/** A chance to beat the control above this (or below 1 minus it) decides an experiment. */
export const DECIDE_CHANCE = 0.95;
/** The two-sided 95% z value. */
const Z95 = 1.959963984540054;

export interface VariantCounts {
  /** Units exposed to it (first exposure since the experiment started). */
  readonly exposed: number;
  /** Of those, units that reached the goal after their first exposure. */
  readonly converted: number;
}

/**
 * Φ(z), the standard normal CDF (Abramowitz and Stegun 7.1.26 for erf,
 * accurate to 1.5e-7, which is far finer than these results are shown).
 */
export function normalCdf(z: number): number {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-x * x);
  return z >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

const rateOf = (c: VariantCounts) => (c.exposed > 0 ? Math.min(1, c.converted / c.exposed) : 0);
const round = (v: number, digits = 6) => Number(v.toFixed(digits));

/** One variant against the control. */
export function compare(variant: VariantCounts, control: VariantCounts): Omit<VariantResult, 'variant'> {
  const rate = rateOf(variant);
  const base = rateOf(control);
  const exposedBoth = variant.exposed > 0 && control.exposed > 0;
  const diff = rate - base;
  const se = Math.sqrt(
    (variant.exposed > 0 ? (rate * (1 - rate)) / variant.exposed : 0) +
      (control.exposed > 0 ? (base * (1 - base)) / control.exposed : 0),
  );
  // With no spread (both at 0% or 100%), the difference is certain either way, or there is none.
  const chance = se > 0 ? normalCdf(diff / se) : diff > 0 ? 1 : diff < 0 ? 0 : 0.5;
  return {
    exposed: variant.exposed,
    converted: Math.min(variant.converted, variant.exposed),
    rate: round(rate),
    lift: base > 0 ? round(diff / base) : null,
    interval: exposedBoth ? { low: round(diff - Z95 * se), high: round(diff + Z95 * se) } : null,
    chanceToBeatControl: exposedBoth ? round(chance, 4) : null,
  };
}

/**
 * The results of an experiment from its counts per variant (missing ones
 * count 0). The control is the flag's default: its first variant, or `false`.
 */
export function experimentResults(
  experiment: Experiment,
  counts: Readonly<Record<string, VariantCounts>>,
  sampled?: number,
): ExperimentResults {
  const zero: VariantCounts = { exposed: 0, converted: 0 };
  const [control = 'false', ...rest] = experiment.variants;
  const base = counts[control] ?? zero;
  const variants: VariantResult[] = [
    {
      variant: control,
      exposed: base.exposed,
      converted: Math.min(base.converted, base.exposed),
      rate: round(rateOf(base)),
      lift: null,
      interval: null,
      chanceToBeatControl: null,
    },
    ...rest.map((variant) => ({ variant, ...compare(counts[variant] ?? zero, base) })),
  ];
  const enough = variants.every((v) => v.exposed >= DECIDE_MIN_UNITS);
  const decided =
    enough &&
    variants.some(
      (v) =>
        v.chanceToBeatControl !== null &&
        (v.chanceToBeatControl > DECIDE_CHANCE || v.chanceToBeatControl < 1 - DECIDE_CHANCE),
    );
  return {
    experiment,
    control,
    variants,
    decided,
    ...(sampled !== undefined && sampled < 1 ? { sampled } : {}),
  };
}
