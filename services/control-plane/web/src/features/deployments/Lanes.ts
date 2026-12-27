/**
 * An app's stages as lanes over the last days: what was deployed to each and when, when the live one has been
 * live, rollbacks between, and where a preview began. The chosen stage's lane is the one listed under it; a
 * lane is a link to its stage's list, and a mark to its deployment.
 */
import type { AppRecord, DeploymentRecord, StageRecord } from '@ericminassian/platform-core';
import type { Html } from 'effect/ui/html';
import { deploymentTitle, switchedWords } from '#domain/deployments';
import { momentFormat, relTime } from '#domain/format';
import { dayTicks, laneMarks, laneWindow, liveSpans, placeOf } from '#domain/lanes';
import { isProtected } from '#domain/status';
import { timeFormat } from '#domain/time';
import { Icon } from '../../ui/Icon.ts';
import { Skeleton, StageName } from '../../ui/parts.ts';
import { LinkItem } from '../../ui/rows.ts';
import { LaneMark } from './LaneMark.ts';
import { actorShort, deploymentName } from './parts.ts';

export const Lanes = <M>(
  h: Html.H<M>,
  options: {
    readonly app: AppRecord;
    /** One lane each, in order. */
    readonly stages: ReadonlyArray<StageRecord>;
    /** The one listed under the lanes. */
    readonly stage: string;
    /** Every stage's; undefined while they're read. */
    readonly deployments: ReadonlyArray<DeploymentRecord> | undefined;
    readonly utc: boolean;
    readonly now: number;
    readonly stageHref: (stage: string) => string;
    readonly deploymentHref: (deployment: DeploymentRecord) => string;
  },
) => {
  const { app, stages, deployments, utc, now } = options;
  const drawn = new Set(stages.map((stage) => stage.stage));
  const window = laneWindow(
    (deployments ?? []).filter((d) => drawn.has(d.stage)).map((d) => Date.parse(d.createdAt)),
    now,
  );
  const at = (moment: number) => `${placeOf(window, moment).toFixed(2)}%`;
  const ticks = deployments === undefined ? [] : dayTicks(window, utc);
  const day = timeFormat(utc, { month: 'short', day: 'numeric' });
  const when = momentFormat(utc, 'minute');
  return h.section
    .class('panel lanes')
    .attrs({
      'aria-label': `Deployments by stage, last ${window.days} days`,
      'aria-busy': deployments === undefined ? 'true' : undefined,
    })
    .children(
      h.div
        .class('lanes-axis')
        .attr('aria-hidden', 'true')
        .children(
          ticks.map((tick) =>
            h.span
              .key(String(tick.at))
              .attr('data-named', tick.named)
              .style({ left: at(tick.at) })
              .children(day(tick.at)),
          ),
          h.span
            .key('now')
            .attr('data-now', '')
            .style({ left: at(now) })
            .children('Now'),
        ),
      h.div
        .class('lanes-grid')
        .attr('aria-hidden', 'true')
        .children(
          ticks.map((tick) => h.i.key(String(tick.at)).style({ left: at(tick.at) })),
          h.i
            .key('now')
            .attr('data-now', '')
            .style({ left: at(now) }),
        ),
      h.ul.class('lanes-rows').children(
        stages.map((stage) => {
          const own = (deployments ?? []).filter((d) => d.stage === stage.stage);
          const live = own.find((d) => d.id === stage.currentDeployment);
          const spans = live === undefined ? [] : liveSpans(live, own, now);
          const born = stage.preview ? Date.parse(stage.createdAt) : Number.NaN;
          const marks = deployments === undefined ? [] : laneMarks(window, own, live?.id);
          return LinkItem(h)
            .key(stage.stage)
            .class('lane')
            .attr('data-selected', stage.stage === options.stage ? '' : undefined)
            .children(
              h.div.class('lane-head').children(
                h.div.class('lane-stage').children(
                  h.a
                    .class('lane-open')
                    .attrs({
                      href: options.stageHref(stage.stage),
                      'data-row-link': '',
                      'data-hit': '',
                      'aria-current': stage.stage === options.stage ? 'true' : undefined,
                      'aria-label': `Deployments to ${stage.stage}`,
                    })
                    .children(StageName(h, stage.stage)),
                  isProtected(app, stage.stage)
                    ? h.span
                        .class('lane-lock')
                        .attr('title', 'Protected: visitors sign in with an access token')
                        .children(Icon(h, 'lock', 's'), h.span.class('sr-only').children('Protected'))
                    : null,
                ),
                h.span.class('lane-host').attr('title', stage.host).children(stage.host),
              ),
              h.div.class('lane-track').children(
                // A preview's line starts when it was made.
                h.i
                  .key('line')
                  .class('lane-line')
                  .style({ left: born > window.from ? at(born) : '0' }),
                born > window.from
                  ? h.i
                      .key('born')
                      .class('lane-born')
                      .attr('title', `${stage.stage} created ${when(stage.createdAt)}`)
                      .style({ left: at(born) })
                  : null,
                spans
                  .filter((span) => span.to >= window.from)
                  .map((span) =>
                    h.i
                      .key(`live:${span.from}`)
                      .class('lane-live')
                      .attrs({
                        'data-switched': span.switched === undefined ? undefined : '',
                        title:
                          span.switched &&
                          live &&
                          `${switchedWords(span.switched, live.id)}${span.switched.by === undefined ? '' : ` · ${span.switched.by}`}, ${when(span.switched.at)}`,
                      })
                      .style({ left: at(span.from), width: `calc(${at(span.to)} - ${at(span.from)})` }),
                  ),
                // Live since before the lanes begin: its name goes where its line comes in.
                live !== undefined && Date.parse(live.createdAt) < window.from
                  ? h.a
                      .key('older')
                      .class('lane-older')
                      .attrs({
                        href: options.deploymentHref(live),
                        title: `${deploymentTitle(live)}, ${when(live.createdAt)}`,
                      })
                      .children(
                        h.span.class('mono').children(deploymentName(live)),
                        h.span.children(`Current, from ${relTime(live.createdAt)}`),
                      )
                  : null,
                marks.map((mark) =>
                  LaneMark(h, {
                    key: `mark:${mark.shown.id}`,
                    props: {
                      href: options.deploymentHref(mark.shown),
                      id: deploymentName(mark.shown),
                      at: mark.at,
                      live: mark.live,
                      failed: mark.shown.status === 'failed',
                      named: mark.named,
                      lines: mark.deployments
                        .map((d) => ({
                          id: deploymentName(d),
                          text: `${deploymentTitle(d)} · ${actorShort(d.actor)}, ${when(d.createdAt)}`,
                        }))
                        .toReversed(),
                    },
                  }),
                ),
              ),
            );
        }),
      ),
    );
};

/** The lanes while their stages are read, as tall as they were last time. */
export const LanesReading = <M>(h: Html.H<M>, height: string | undefined) =>
  h.div
    .class('panel lanes')
    .attr('aria-busy', 'true')
    .children(
      h.div.class('lanes-axis'),
      h.div.class('lanes-rows').children(
        Array.from({ length: Math.max(1, Math.round((parseInt(height ?? '164', 10) - 44) / 60)) }, (_, i) =>
          h.div
            .key(String(i))
            .class('lane')
            .children(h.div.class('lane-head').children(Skeleton(h, 'h-2.5 w-14'), Skeleton(h, 'h-2 w-32'))),
        ),
      ),
    );
