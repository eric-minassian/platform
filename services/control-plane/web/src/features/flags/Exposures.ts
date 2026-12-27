/**
 * How often a stage read a flag over the last day and what each read got, by the hour, with the
 * changes to it marked where they took hold.
 */
import { FlagSummary, flagVariants } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Html } from 'effect/ui/html';
import { whoOf } from '#domain/activity';
import { fmtNum } from '#domain/format';
import { ChartLegend } from '../../charts/Legend.ts';
import { TimeChart } from '../../charts/TimeChart.ts';
import { ListActivity } from '../../queries/changes.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { HelpTip } from '../../ui/HelpTip.ts';
import { Section } from '../../ui/parts.ts';
import { variantColor } from './Results.ts';
import { variantLabel } from './settings.ts';
import { markOf } from './words.ts';

const HOUR = 3_600_000;
export const EXPOSURES_HEIGHT = 140;

export const FlagExposures = Html.component({
  name: 'FlagExposures',
  props: Schema.Struct({ app: AppName, stage: StageName, flag: FlagSummary }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { prefs: { owner: ConsoleKey, optional: true } },
  // The history's own read, which has the changes to mark.
  queries: {
    activity: {
      query: ListActivity,
      args: ({ props }) => ({ app: props.app, group: 'flags' as const, target: props.flag.name }),
    },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { stage, flag } = h.props;
    const hours = flag.exposureHours;
    const declared = flagVariants(flag.state);
    // What the last day read, its default at the bottom of the stack, under what the flag is for.
    const read = [
      ...declared,
      ...Object.keys(flag.exposures).filter((variant) => !declared.includes(variant)),
    ].filter((variant) => (flag.exposures[variant] ?? 0) > 0);
    const from = hours === undefined ? 0 : Date.parse(hours.from);
    const length = Math.max(0, ...Object.values(hours?.counts ?? {}).map((counts) => counts.length));
    const now = Date.now();
    const { activity } = h.queries;
    const events = AsyncResult.isSuccess(activity) ? activity.value.items : [];
    return Section(h, {
      title: `Exposures on ${stage}`,
      note: 'per hour · last 24 hours',
      beside: [
        HelpTip(h, {
          key: 'help',
          props: {
            label: 'What an exposure is',
            text: 'The first time a request or a page view reads the flag, with what it answered.',
          },
        }),
      ],
      children: [
        ChartLegend(h, {
          line: false,
          split: true,
          items: read.toReversed().map((variant) => ({
            id: variant,
            label: `${variantLabel(flag, variant)} ${fmtNum(flag.exposures[variant] ?? 0)}`,
            color: variantColor(flag, variant),
          })),
        }),
        TimeChart(
          h,
          {
            timestamps: Array.from({ length }, (_, i) => from + i * HOUR),
            stepMs: HOUR,
            series: read.map((variant) => ({
              key: variant,
              label: variantLabel(flag, variant),
              color: variantColor(flag, variant),
              values: Array.from({ length }, (_, i) => hours?.counts[variant]?.[i] ?? 0),
              counts: true,
            })),
            kind: 'bar',
            unit: 'count',
            log: false,
            height: EXPOSURES_HEIGHT,
            minTop: 4,
            ariaLabel: `Exposures of ${flag.name} on ${stage} by the hour: ${read.map((variant) => `${variantLabel(flag, variant)} ${fmtNum(flag.exposures[variant] ?? 0)}`).join(', ')}`,
            markers: events.flatMap((event) => {
              const ts = Date.parse(event.ts);
              const label = event.stage === stage ? markOf(event) : undefined;
              return label === undefined || ts < from || length === 0
                ? []
                : [{ ts, label, detail: `Set by ${whoOf(event.actor)}` }];
            }),
            utc: h.reads.prefs?.utc === true,
            window: { from, to: now },
            now,
            zoomable: false,
          },
          {
            empty: flag.declared
              ? `Nothing on ${stage} read it in the last 24 hours`
              : 'It isn’t declared any more, so nothing reads it',
          },
        ),
      ],
    });
  },
});
