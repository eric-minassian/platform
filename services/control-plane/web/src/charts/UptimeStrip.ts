/**
 * Whether a stage answered, over a window: a mark for each run of checks, in time order, red where
 * one failed. Its label says how many did.
 */
import './charts.css';
import type { UptimePoint } from '@ericminassian/platform-core';
import type { Html } from 'effect/ui/html';
import { fmtNum } from '#domain/format';

/** Half an hour each over a day of a check every 5 minutes. */
const MARKS = 48;

export const UptimeStrip = <M>(
  h: Html.H<M>,
  points: ReadonlyArray<UptimePoint>,
  options: { readonly when: (iso: string) => string },
) => {
  const per = Math.max(1, Math.ceil(points.length / MARKS));
  const runs = Array.from({ length: Math.ceil(points.length / per) }, (_, i) =>
    points.slice(i * per, (i + 1) * per),
  );
  const down = points.filter((p) => !p.ok).length;
  return h.div
    .class('uptime-strip')
    .attrs({
      role: 'img',
      'aria-label':
        points.length === 0
          ? 'No checks in this window'
          : down === 0
            ? `Up at every one of ${fmtNum(points.length)} checks`
            : `Down at ${fmtNum(down)} of ${fmtNum(points.length)} checks`,
    })
    .children(
      runs.map((run) => {
        const failed = run.filter((p) => !p.ok).length;
        const first = run[0]!;
        return h.span.key(first.ts).attrs({
          'data-state': failed === 0 ? 'up' : 'down',
          title: `${options.when(first.ts)} · ${failed === 0 ? 'Up' : `Down at ${failed} of ${run.length}`}`,
        });
      }),
    );
};
