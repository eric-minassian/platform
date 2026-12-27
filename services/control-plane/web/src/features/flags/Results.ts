/**
 * What an experiment has measured: each variant's conversion, how far it is from the control's with
 * its 95% interval, drawn on one scale so they compare by eye, and the same in a sentence. A
 * difference whose interval holds zero is said to be one that can't be told from none.
 */
import type { ExperimentOutcome, FlagState, VariantResult } from '@ericminassian/platform-core';
import type { Html } from 'effect/ui/html';
import { fmtNum, fmtPct } from '#domain/format';
import { CATEGORICAL } from '#domain/series';
import { linearAxis } from '../../charts/axis.ts';
import { variantLabel } from './settings.ts';

/** `+1.3`: a difference of two rates, in percentage points. */
const points = (d: number) => `${d > 0 ? '+' : d < 0 ? '−' : ''}${Math.abs(d * 100).toFixed(1)}`;

const rangeText = ({ low, high }: { readonly low: number; readonly high: number }) =>
  `${points(low)} to ${points(high)}`;

/**
 * A variant's colour, the same in every chart of the flag. What it does without anyone's help is
 * neutral, off lighter than a variant's default since it's most of a rollout; what's tried has a
 * colour where there's more than one thing to tell apart.
 */
export const variantColor = (flag: Pick<FlagState, 'variants'>, variant: string): string => {
  if (flag.variants === undefined) return variant === 'true' ? 'var(--chart-1)' : 'var(--muted-edge)';
  const at = flag.variants.indexOf(variant);
  return at < 0
    ? 'var(--data-other)'
    : at === 0
      ? 'var(--chart-1)'
      : CATEGORICAL[(at - 1) % CATEGORICAL.length]!;
};

/** Fewer in a variant than this say little whatever they did (`ExperimentOutcome.decided`). */
const ENOUGH = 100;

/** The intervals' shared scale, in rate differences: zero and every end, out to round numbers past them. */
const scaleOf = (variants: ReadonlyArray<VariantResult>) => {
  const intervals = variants.flatMap((v) => (v.interval === null ? [] : [v.interval]));
  // In points, where round numbers are whole or tenths.
  const low = Math.min(0, ...intervals.map((i) => i.low)) * 100;
  const high = Math.max(0, ...intervals.map((i) => i.high)) * 100;
  const pad = Math.max(high - low, 0.1) * 0.06;
  const round = (v: number) => linearAxis(v, { intervals: 1 }).domain[1];
  const from = (low < 0 ? -round(-low + pad) : -pad) / 100;
  const to = (high > 0 ? round(high + pad) : pad) / 100;
  return (difference: number) => ((difference - from) / (to - from)) * 100;
};

/** The chance's words: the approximation behind it reaches 0 and 1 long before the truth does. */
const chance = (p: number) => (p > 0.99 ? '> 99%' : p < 0.01 ? '< 1%' : fmtPct(p));

export const ResultsTable = <M>(
  h: Html.H<M>,
  options: {
    readonly outcome: Pick<ExperimentOutcome, 'control' | 'variants'>;
    readonly flag: Pick<FlagState, 'variants'>;
  },
) => {
  const { outcome, flag } = options;
  const at = scaleOf(outcome.variants);
  const control = outcome.variants.find((v) => v.variant === outcome.control);
  const none = () => h.span.class('t-secondary').children('—');
  return h.div.class('table-frame flag-results-frame').children(
    h.table
      .class('tbl flag-results')
      .attr('aria-label', 'Results by variant')
      .children(
        h.thead.children(
          h.tr.children(
            h.th.attr('scope', 'col').children('Variant'),
            h.th.attrs({ scope: 'col', 'data-numeric': '', 'data-cell': 'exposed' }).children('Exposed'),
            h.th.attrs({ scope: 'col', 'data-numeric': '' }).children('Conversion'),
            h.th.attr('scope', 'col').children('Difference, 95% interval'),
            h.th
              .attrs({ scope: 'col', 'data-numeric': '' })
              .children(`Chance to beat ${variantLabel(flag, outcome.control)}`),
          ),
        ),
        h.tbody.children(
          outcome.variants.map((v) => {
            const { interval } = v;
            const apart = control === undefined ? 0 : v.rate - control.rate;
            return h.tr.key(v.variant).children(
              h.td.children(
                h.span.class('flag-variant').children(
                  h.i
                    .class('legend-swatch')
                    .attr('aria-hidden', 'true')
                    .style({ background: variantColor(flag, v.variant) }),
                  h.span
                    .class(flag.variants === undefined ? '' : 'mono')
                    .children(variantLabel(flag, v.variant)),
                  v.variant === outcome.control ? h.span.class('t-secondary').children('control') : null,
                ),
              ),
              h.td.attrs({ 'data-numeric': '', 'data-cell': 'exposed' }).children(fmtNum(v.exposed)),
              h.td.attr('data-numeric', '').children(
                // No one exposed has no rate yet, not a rate of nothing.
                v.exposed === 0
                  ? none()
                  : [
                      fmtPct(v.rate),
                      h.span
                        .key('of')
                        .class('t-secondary flag-results-of')
                        .children(
                          h.span.class('flag-results-dot').children(' · '),
                          `${fmtNum(v.converted)} of ${fmtNum(v.exposed)}`,
                        ),
                    ],
              ),
              h.td.children(
                interval === null
                  ? none()
                  : h.span.class('flag-interval').children(
                      h.b.children(`${points(apart)} pts`),
                      h.span
                        .class('flag-interval-track')
                        .attr('aria-hidden', 'true')
                        .children(
                          h.i.class('flag-interval-zero').style({ left: `${at(0)}%` }),
                          h.i.class('flag-interval-bar').style({
                            left: `${at(interval.low)}%`,
                            width: `${Math.max(at(interval.high) - at(interval.low), 0.5)}%`,
                          }),
                          h.i.class('flag-interval-at').style({ left: `${at(apart)}%` }),
                        ),
                      h.span.class('t-secondary').children(rangeText(interval)),
                    ),
              ),
              h.td
                .attr('data-numeric', '')
                .children(v.chanceToBeatControl === null ? none() : chance(v.chanceToBeatControl)),
            );
          }),
        ),
      ),
  );
};

/** What the interval lets it say of a difference. */
const verdict = (interval: { readonly low: number; readonly high: number }, control: string, over: boolean) =>
  interval.low > 0
    ? `higher than with ${control}`
    : interval.high < 0
      ? `lower than with ${control}`
      : `${over ? 'not' : 'not yet'} distinguishable from zero`;

/** The results in words: a line for each variant beside the control, and what holds them back. */
export const ResultsText = <M>(
  h: Html.H<M>,
  options: {
    readonly outcome: Pick<ExperimentOutcome, 'control' | 'variants' | 'sampled'>;
    readonly flag: Pick<FlagState, 'variants'>;
    /** It has stopped: nothing will change it. */
    readonly over: boolean;
  },
) => {
  const { outcome, flag, over } = options;
  const control = outcome.variants.find((v) => v.variant === outcome.control);
  const said = (variant: string) => variantLabel(flag, variant);
  const few = outcome.variants.some((v) => v.exposed < ENOUGH);
  if (outcome.variants.every((v) => v.exposed === 0))
    return h.div
      .class('flag-verdict')
      .children(h.p.children(over ? 'It reached nobody while it ran.' : 'It has reached nobody yet.'));
  return h.div.class('flag-verdict').children(
    outcome.variants
      // What's missing for want of people is said once, for all of them, under these.
      .filter((v) => v.variant !== outcome.control && (v.interval !== null || !few))
      .map((v) =>
        h.p
          .key(v.variant)
          .children(
            ...(v.interval === null || control === undefined
              ? [`Nothing to compare for ${said(v.variant)} yet.`]
              : [
                  `Conversion with ${said(v.variant)} `,
                  h.b.children(`${points(v.rate - control.rate)} pts`),
                  ` (${rangeText(v.interval)}), ${verdict(v.interval, said(outcome.control), over)}.`,
                ]),
          ),
      ),
    few
      ? h.p.children(
          `Fewer than ${ENOUGH} users and sessions in a variant${over ? '' : ' so far'}: too few to go by.`,
        )
      : null,
    outcome.sampled !== undefined && outcome.sampled < 1
      ? h.p.children(`From a sample of ${fmtPct(outcome.sampled)} of sessions.`)
      : null,
  );
};
