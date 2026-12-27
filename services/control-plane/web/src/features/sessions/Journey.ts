/**
 * The visit page by page, under its replay: when each page was opened, how long it was open (and how
 * much of that nothing was done), and what went wrong on it: its errors, rage clicks and poor vitals.
 */
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { countOf, fmtOffset, fmtVital, VITAL_LABELS } from '#domain/analytics';
import { heldRows, HoldsHeights } from '../../ui/held.ts';
import { Section, SkeletonText, Status } from '../../ui/parts.ts';
import type { Leg } from './moments.ts';

/** Idle for less than this on a page is only reading it. */
const IDLE_SAID_MS = 30_000;

const section = <M, C extends View.Input<M>>(
  h: Html.H<M>,
  note: View.Input<M>,
  held: { readonly key: string; readonly reading: boolean },
  rows: C,
) =>
  Section(h, {
    title: 'Journey',
    note,
    children: [
      h.div.class('ses-legs').children(
        h.div
          .class('ses-leg-head')
          .attr('aria-hidden', 'true')
          .children(h.span('At'), h.span('Page'), h.span('Time on page'), h.span('Problems')),
        h.ol
          .class('ses-leg-list')
          .onMount(HoldsHeights({ ...held, parts: '.ses-leg-list > li' }))
          .children(rows),
      ),
    ],
  }).key('journey');

export const Journey = <M>(
  h: Html.H<M>,
  options: {
    /** What its rows' heights are kept under, for the ones that stand in for them. */
    readonly held: string;
    readonly legs: ReadonlyArray<Leg>;
    readonly start: number;
    /** The replay's moment; null where there's none. */
    readonly now: number | null;
    /** Plays the replay from a page; undefined where the session wasn't recorded. */
    readonly onPlay: ((ts: number, opener: string) => M) | undefined;
  },
) => {
  const { legs, start, now, onPlay } = options;
  const current = now === null ? -1 : legs.findLastIndex(({ page }) => page.ts <= now);
  return section(
    h,
    countOf(legs.length, 'page', 'pages'),
    { key: `session-legs:${options.held}`, reading: false },
    legs.map((leg, i) => {
      const id = `session-page-${i}`;
      const cells = [
        h.span.class('ses-leg-at tabular').children(fmtOffset(leg.page.ts - start)),
        h.span.class('ses-leg-path mono').attr('title', leg.page.path).children(leg.page.path),
        h.span
          .class('ses-leg-time tabular')
          .children(
            fmtOffset(leg.end - leg.page.ts),
            leg.idle < IDLE_SAID_MS
              ? null
              : h.span.class('ses-leg-idle').children(` · ${fmtOffset(leg.idle)} idle`),
          ),
        h.span.class('ses-leg-trouble').children(problems(h, leg)),
      ] as const;
      return h.li
        .key(String(i))
        .attr('aria-current', i === current ? 'step' : undefined)
        .children(
          onPlay === undefined
            ? h.div.class('ses-leg').children(cells)
            : h.button
                .class('ses-leg')
                .attrs({ id, type: 'button', title: 'Play from here' })
                .on('click', onPlay(leg.page.ts, id))
                .children(cells),
        );
    }),
  );
};

const problems = <M>(h: Html.H<M>, leg: Leg): View.Input<M> => {
  const { errors, failed, rage, poor } = leg;
  const [first] = errors;
  const said = [
    ...(first === undefined
      ? []
      : [Status(h, 'bad', errors.length === 1 ? first.name : `${errors.length} errors`).key('errors')]),
    ...(failed === 0 ? [] : [Status(h, 'bad', countOf(failed, 'failed call', 'failed calls')).key('failed')]),
    ...(rage === 0 ? [] : [Status(h, 'bad', rage === 1 ? 'Rage click' : `${rage} rage clicks`).key('rage')]),
    ...(poor.length === 0
      ? []
      : [
          Status(
            h,
            'bad',
            poor
              .map((vital) => `${VITAL_LABELS[vital]} ${fmtVital(vital, leg.page.vitals[vital])}`)
              .join(' · '),
          ).key('poor'),
        ]),
  ];
  return said.length === 0 ? h.span.class('ses-leg-none').children('—') : said;
};

/** The journey while the session is read. */
export const JourneyLoading = <M>(h: Html.H<M>, held: string) =>
  section(
    h,
    SkeletonText(h, '4 pages'),
    { key: `session-legs:${held}`, reading: true },
    heldRows(`session-legs:${held}`, 3).map((room, i) => {
      const path = PATHS[i % PATHS.length]!;
      return h.li
        .key(String(i))
        .style(room)
        .attr('aria-busy', 'true')
        .children(
          h.div
            .class('ses-leg')
            .children(
              h.span.class('ses-leg-at').children(SkeletonText(h, '0:00')),
              h.span.class('ses-leg-path mono').children(SkeletonText(h, path)),
              h.span.class('ses-leg-time').children(SkeletonText(h, '1:20')),
              h.span.class('ses-leg-trouble').children(SkeletonText(h, 'None')),
            ),
        );
    }),
  );
const PATHS = ['/collections/:id', '/search', '/items/:id'];
