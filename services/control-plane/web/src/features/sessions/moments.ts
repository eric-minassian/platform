/**
 * A session as what happened in it, in order: each page with how it loaded and went, the calls it
 * made, what went wrong, what was clicked and what the app tracked. A page's end is a line of its own
 * in the logs; here it's part of the page it ended.
 */
import type { SessionResponse, Vital } from '@ericminassian/platform-core';
import { ratingOf } from '#domain/analytics';
import { counted } from '#domain/format';
import type { Click, Idle } from '../replay/recording.ts';

type Line = SessionResponse['items'][number]['event'];
type LineOf<T extends Line['t']> = Extract<Line, { readonly t: T }>;

/** What the timeline can be narrowed to. */
export const KINDS = ['page', 'network', 'error', 'click'] as const;
export type Kind = (typeof KINDS)[number];

export type Moment =
  | {
      readonly kind: 'page';
      readonly ts: number;
      readonly path: string;
      /** Where the visit came from, on the page it entered by. */
      readonly entry: { readonly ref: string | undefined; readonly channel: string } | undefined;
      readonly vitals: Partial<Record<Vital, number>>;
      readonly scroll: number | undefined;
    }
  | { readonly kind: 'network'; readonly ts: number; readonly line: LineOf<'req'> | LineOf<'call'> }
  | { readonly kind: 'error'; readonly ts: number; readonly line: LineOf<'err'> }
  | {
      readonly kind: 'click';
      readonly ts: number;
      readonly target: string | undefined;
      /** Frustrated: many in a row in one place, or one that changed nothing. */
      readonly how: 'rage' | 'dead' | undefined;
    }
  | { readonly kind: 'event'; readonly ts: number; readonly line: LineOf<'track'> | LineOf<'exposure'> };

export type PageMoment = Extract<Moment, { readonly kind: 'page' }>;

const FRUSTRATED: Readonly<Record<string, 'rage' | 'dead'>> = {
  $rage_click: 'rage',
  $dead_click: 'dead',
};

/** A click this close to one the browser called frustrated is that one. */
const SAME_CLICK_MS = 1_500;

export const momentsOf = (
  items: SessionResponse['items'],
  clicks: ReadonlyArray<Click> = [],
): ReadonlyArray<Moment> => {
  const leaves = items.flatMap(({ event }) => (event.t === 'leave' ? [event] : []));
  const taken = new Set<LineOf<'leave'>>();
  const leaveOf = (view: LineOf<'view'>) => {
    const left = leaves.find(
      (leave) =>
        !taken.has(leave) &&
        leave.ts >= view.ts &&
        (leave.view !== undefined && view.span !== undefined
          ? leave.view === view.span
          : leave.path === view.path),
    );
    if (left !== undefined) taken.add(left);
    return left;
  };
  const moments = items.flatMap(({ event }): Moment[] => {
    const { ts } = event;
    switch (event.t) {
      case 'view': {
        const left = leaveOf(event);
        const vitals = {
          lcp: left?.lcp,
          inp: left?.inp,
          cls: left?.cls,
          fcp: event.fcp,
          ttfb: event.ttfb,
        };
        return [
          {
            kind: 'page',
            ts,
            path: event.path,
            entry: event.n === 1 ? { ref: event.ref, channel: event.ch } : undefined,
            vitals: Object.fromEntries(Object.entries(vitals).filter(([, value]) => value !== undefined)),
            scroll: left?.scroll,
          },
        ];
      }
      case 'req':
      case 'call':
        return [{ kind: 'network', ts, line: event }];
      case 'err':
        return [{ kind: 'error', ts, line: event }];
      case 'track': {
        const how = FRUSTRATED[event.name];
        if (how === undefined) return [{ kind: 'event', ts, line: event }];
        const el = event.props?.['el'];
        return [{ kind: 'click', ts, target: el === undefined ? undefined : String(el), how }];
      }
      case 'exposure':
        return [{ kind: 'event', ts, line: event }];
      // The page they belong to says them, or they say nothing of the visit.
      case 'leave':
      case 'replay':
      case 'job':
      case 'span':
      case 'log':
      case 'metric':
      case 'limit':
      case 'coll':
      case 'env':
        return [];
      default:
        return event satisfies never;
    }
  });
  const frustrated = moments.filter((moment) => moment.kind === 'click');
  const plain = clicks
    .filter(({ ts }) => !frustrated.some((each) => Math.abs(each.ts - ts) <= SAME_CLICK_MS))
    .map((click): Moment => ({ kind: 'click', ts: click.ts, target: click.target, how: undefined }));
  return [...moments, ...plain].toSorted((a, b) => a.ts - b.ts);
};

/** A page of the visit: when it was open, and what went wrong while it was. */
export interface Leg {
  readonly page: PageMoment;
  readonly end: number;
  /** Ms of it spent idle, where the recording says. */
  readonly idle: number;
  readonly errors: ReadonlyArray<LineOf<'err'>>;
  readonly failed: number;
  readonly rage: number;
  /** The vitals it was poor on. */
  readonly poor: ReadonlyArray<Vital>;
}

const POOR_OF: ReadonlyArray<Vital> = ['lcp', 'inp', 'cls', 'fcp', 'ttfb'];

export const journeyOf = (
  moments: ReadonlyArray<Moment>,
  end: number,
  idle: ReadonlyArray<Idle> = [],
): ReadonlyArray<Leg> => {
  const pages = moments.filter((moment) => moment.kind === 'page');
  return pages.map((page, i) => {
    const until = pages[i + 1]?.ts ?? end;
    // What was logged before the first page began (a call of its load) is that page's.
    const on = moments.filter(
      (each) => (i === 0 || each.ts >= page.ts) && (i === pages.length - 1 || each.ts < until),
    );
    return {
      page,
      end: until,
      idle: idle.reduce(
        (n, each) => n + Math.max(0, Math.min(each.to, until) - Math.max(each.from, page.ts)),
        0,
      ),
      errors: on.flatMap((each) => (each.kind === 'error' ? [each.line] : [])),
      failed: on.filter((each) => each.kind === 'network' && isFailed(each.line)).length,
      rage: on.filter((each) => each.kind === 'click' && each.how === 'rage').length,
      poor: POOR_OF.filter((vital) => ratingOf(vital, page.vitals[vital]) === 'poor'),
    };
  });
};

/** A call the visit didn't get its answer from. */
export const isFailed = (line: LineOf<'req'> | LineOf<'call'>): boolean =>
  line.t === 'call' || line.status >= 500;

/** `2 errors · rage click`: what went wrong in a visit, or undefined where nothing did. */
export const troubleOf = (errors: number, rage: number): string | undefined => {
  const said = [
    ...(errors === 0 ? [] : [counted(errors, 'error')]),
    ...(rage === 0 ? [] : [rage === 1 ? 'rage click' : `${rage} rage clicks`]),
  ];
  return said.length === 0 ? undefined : said.join(' · ');
};
