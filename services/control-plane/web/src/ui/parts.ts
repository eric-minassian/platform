/**
 * The design system's stateless parts, as view functions of `h`: each returns
 * its root builder, so the caller chains handlers and children on it, and
 * styles come from `index.css` (the tokens in `tokens.css`; no colour here).
 */
import { PROD_STAGE } from '@ericminassian/platform-core';
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { fmtNum, fmtPct, type Tone } from '#domain/format';
import { DEFAULT_RANGE, rangeLabel, type TimeSearch } from '#domain/time';
import { heldBoxes, HoldsBoxes, heldSections, HoldsSections, sectionsOr, type UsualSection } from './held.ts';
import { Icon, type IconName } from './Icon.ts';

/**
 * `primary` is the next action, the one blue thing on a view. `link` is quiet, no box until pointed
 * at (Clear filters, Discard). `danger` opens something destructive; `danger-solid` is its last step,
 * in the review that asks.
 */
export type ButtonVariant = 'normal' | 'primary' | 'link' | 'icon' | 'danger' | 'danger-solid';

export interface ButtonOptions {
  readonly variant?: ButtonVariant | undefined;
  /** 32px, or `s` (28px, on a bar or in a card) or `xs` (24px, in a row or a toast). */
  readonly size?: 's' | 'xs' | undefined;
  readonly icon?: IconName | undefined;
  /** Spins the icon (a refresh in flight). */
  readonly spinning?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly type?: 'button' | 'submit' | undefined;
}

/**
 * A button. Its text is its children; an icon-only one (`variant: 'icon'`) is named by `label`
 * through `IconButton`. Disabled buttons stay focusable (`aria-disabled`) so they can explain
 * themselves; `update` ignores their clicks.
 */
export const Button = <M>(h: Html.H<M>, options: ButtonOptions = {}) => {
  const el = h.button.class('btn').attrs({
    type: options.type ?? 'button',
    'data-variant': options.variant === 'normal' ? undefined : options.variant,
    'data-size': options.size,
    'aria-disabled': options.disabled ? 'true' : undefined,
  });
  return options.icon === undefined
    ? el
    : el.children(
        h.span.class(options.spinning ? 'spin inline-flex' : 'inline-flex').children(Icon(h, options.icon)),
      );
};

/** An icon-only button, named by `label` (also its tooltip). */
export const IconButton = <M>(
  h: Html.H<M>,
  options: { readonly icon: IconName; readonly label: string } & Omit<ButtonOptions, 'icon' | 'variant'>,
) =>
  Button(h, { ...options, variant: 'icon', icon: options.icon }).attrs({
    'aria-label': options.label,
    title: options.label,
  });

/**
 * A link, always underlined; `plain` for one that lists a name (a table's first column), underlined on hover.
 * `server` for a path the server answers rather than a console page (`/llms.txt`, the API). The routes
 * end in a catch-all, so the router would follow such a link in the page, to Not found or, signed out,
 * back to sign-in; `rel="external"` has the browser load it instead.
 */
export const Link = <M>(
  h: Html.H<M>,
  href: string,
  options: { readonly plain?: boolean | undefined; readonly server?: boolean | undefined } = {},
) =>
  h.a.class('link').attrs({
    href,
    rel: options.server ? 'external' : undefined,
    'data-plain': options.plain ? '' : undefined,
  });

/** A link out of the console, in a new tab, marked as such. */
export const ExternalLink = <M>(h: Html.H<M>, href: string, text: string) =>
  h.a
    .class('link inline-flex items-center gap-1')
    .attrs({ href, target: '_blank', rel: 'noreferrer' })
    .children(
      text,
      h.span.class('sr-only').children(' (opens in a new tab)'),
      Icon(h, 'arrow-up-right', 's'),
    );

/**
 * How one thing stands, in a row or a title: a 6px dot and a word in ink ("Firing", "Retrying",
 * "Live"), the same everywhere. `muted` for one that's over. `live` rings the dot now and then.
 */
export const Status = <M>(
  h: Html.H<M>,
  tone: Tone | 'pending',
  text: string,
  options: { readonly live?: boolean | undefined; readonly muted?: boolean | undefined } = {},
) =>
  h.span
    .class('status')
    .attrs({ 'data-muted': options.muted ? '' : undefined, 'data-live': options.live ? '' : undefined })
    .children(
      h.span.class('dot').attrs({
        'aria-hidden': 'true',
        'data-tone': tone === 'muted' ? undefined : tone,
        'data-live': options.live ? '' : undefined,
      }),
      text,
    );

/** The dot that tells the production stage from a preview: filled in ink, or hollow. */
export const StageDot = <M>(h: Html.H<M>, stage: string) =>
  h.span
    .class('stage-dot')
    .attrs({ 'aria-hidden': 'true', 'data-preview': stage === PROD_STAGE ? undefined : '' });

/** A stage named in a row. */
export const StageName = <M>(h: Html.H<M>, stage: string) =>
  h.span.class('stage-txt').children(StageDot(h, stage), h.span.class('mono').children(stage));

/** A stage on its own, where nothing else on the line says it is one: a bar, a dialog. */
export const StagePill = <M>(h: Html.H<M>, stage: string) =>
  h.span.class('stage-pill').children(StageDot(h, stage), h.span.class('mono').children(stage));

/** A pale pill: a count, a kind, a mark. */
export const Badge = <M>(h: Html.H<M>, text: string, tone?: Tone) =>
  h.span
    .class('badge')
    .attr('data-tone', tone === undefined || tone === 'muted' ? undefined : tone)
    .children(text);

const FLASH_ICON: Record<Exclude<Tone, 'muted'>, IconName> = {
  ok: 'circle-check',
  warn: 'triangle-exclamation-point',
  bad: 'circle-x',
  info: 'info',
};

/**
 * A notification on a page: a tinted wash bordered in the status colour. `actions` sit at its
 * end (quiet buttons); `alert` makes a screen reader announce it.
 */
export const Flash = <M, C extends View.Children<M>, A extends View.Children<M> = []>(
  h: Html.H<M>,
  options: {
    readonly tone: Exclude<Tone, 'muted'>;
    readonly title?: string | undefined;
    readonly children: C;
    readonly actions?: A | undefined;
    readonly alert?: boolean | undefined;
  },
) =>
  h.div
    .class('flash')
    .attrs({ 'data-tone': options.tone, role: options.alert ? 'alert' : 'status' })
    .children(
      Icon(h, FLASH_ICON[options.tone]),
      h.div
        .class('flash-body')
        .children(
          options.title === undefined ? null : h.div.class('flash-title').children(options.title),
          h.div.children(options.children),
        ),
      options.actions === undefined ? null : h.div.class('flash-actions').children(options.actions),
    );

/**
 * A card: the surface with a hairline border and 12px corners. The header has the title (with a count)
 * and actions; `flush` lets a table reach its edges. Its count, note and way on (`more`)
 * read as a `Section`'s do.
 */
export const Panel = <M, C extends View.Children<M>, A extends View.Children<M> = []>(
  h: Html.H<M>,
  options: {
    readonly title: string;
    readonly count?: number | undefined;
    /** Muted words on the title's line after the count, cut short where they don't fit. */
    readonly note?: View.Input<M> | undefined;
    readonly actions?: A | undefined;
    /** A quiet link to where the rest is. It stays on the title's line however narrow the card. */
    readonly more?: { readonly href: string; readonly text: string } | undefined;
    readonly flush?: boolean | undefined;
    readonly children: C;
  },
) =>
  h.section.class('panel').children(
    h.header
      .class('panel-header')
      .children(
        h.div
          .class('panel-heading')
          .children(
            options.note === undefined
              ? panelTitle(h, options.title, options.count)
              : h.div
                  .class('panel-title-line')
                  .children(
                    panelTitle(h, options.title, options.count),
                    h.span.class('section-note').children(options.note),
                  ),
          ),
        options.actions === undefined
          ? null
          : h.div.class('flex items-center gap-2').children(options.actions),
        options.more === undefined
          ? null
          : h.span.class('panel-more').children(QuietLink(h, options.more.href, options.more.text)),
      ),
    h.div
      .class('panel-body')
      .attr('data-flush', options.flush ? '' : undefined)
      .children(options.children),
  );

const panelTitle = <M>(h: Html.H<M>, title: string, count: number | undefined) =>
  h.h2
    .class('panel-title')
    .children(title, count === undefined ? null : h.span.class('count').children(` ${fmtNum(count)}`));

/**
 * Nothing to show, always in one shape: an icon, a title, a line saying why or what to do, and the
 * action when there is one (a button or a link).
 */
export const EmptyState = <M, C extends View.Children<M> = [], A extends View.Children<M> = []>(
  h: Html.H<M>,
  options: {
    readonly icon: IconName;
    /** Its words, or them with an identifier among them. */
    readonly title: string | View.Children<M, never>;
    readonly children?: C | undefined;
    readonly action?: A | undefined;
  },
) =>
  h.div
    .class('empty')
    .children(
      h.span.class('empty-icon').children(Icon(h, options.icon)),
      h.p.class('empty-title').children(options.title),
      options.children === undefined ? null : h.div.class('empty-body').children(options.children),
      options.action === undefined ? null : h.div.class('empty-action').children(options.action),
    );

/**
 * An empty state's place while it's read, where the card was empty last time: its mark and lines
 * as shimmers, as tall as the state (`body` is the line under its title, whose words wrap as they
 * will), and its button's room when it has `action`.
 */
export const EmptyLoading = <M>(
  h: Html.H<M>,
  options: {
    readonly body?: string | undefined;
    readonly action?: boolean | undefined;
  } = {},
) =>
  h.div
    // Its own node, not the state's: the state's lines take their own places as they come.
    .key('empty-loading')
    .class('empty')
    .attr('aria-busy', 'true')
    .children(
      Skeleton(h, 'mb-1.5 size-5 rounded-md'),
      h.div.class('flex h-5 items-center').children(Skeleton(h, 'h-3 w-32')),
      options.body === undefined ? null : h.div.class('empty-body').children(SkeletonText(h, options.body)),
      options.action === true ? h.div.class('empty-action').children(Skeleton(h, 'h-8 w-24')) : null,
    );

/** A keyboard key, as text a sighted reader sees (the control names its shortcut for others). */
export const Kbd = <M>(h: Html.H<M>, key: string) => h.kbd.class('kbd').children(key);

/** Where something will be: a shimmer of its size. */
export const Skeleton = <M>(h: Html.H<M>, className: string) =>
  h.div.class('skeleton', className).attr('aria-hidden', 'true');

/**
 * The room a card's body took while it was read, for its failed read's row (`ErrorState`, `inline`): the
 * body as it stood, unseen, is the room, with the row at its top, where the first rows would be (under a
 * table's header), not in its middle: a remembered list's room can be a couple of screens tall, and its
 * failure must be on the first.
 */
export const HeldRoom = <M, L extends View.Children<M>, F extends View.Children<M>>(
  h: Html.H<M>,
  loading: L,
  failed: F,
) =>
  h.div
    .class('grid items-start justify-items-center *:col-start-1 *:row-start-1')
    .children(
      h.div
        .class('held invisible self-stretch justify-self-stretch')
        .attr('aria-hidden', 'true')
        .children(loading),
      h.div.class('pt-9').children(failed),
    );

/**
 * A button while what it does is read: the button itself, unseen, under a shimmer of its size, so what shares
 * its line doesn't move when it lands.
 */
export const Ghost = <M, C extends View.Children<M>>(h: Html.H<M>, children: C) =>
  h.span
    .class('relative inline-flex')
    .attr('aria-hidden', 'true')
    .children(
      h.span.class('invisible inline-flex').children(children),
      Skeleton(h, 'absolute inset-0 rounded-[var(--radius-control)]'),
    );

/**
 * Words while they're read, where the page knows them from last time: a shimmer in their shape, a
 * bar to a line, that wraps where they will, so what holds them is as tall as it will be.
 */
export const SkeletonText = <M>(h: Html.H<M>, text: string) =>
  h.span.class('skeleton-text').attr('aria-hidden', 'true').children(text);

/** A host's name, or text with one in it, whole: it wraps after a dot before it does inside a word. */
export const wrapsAtDots = <M>(h: Html.H<M>, text: string) =>
  text.split('.').flatMap((part, i, all) => (i < all.length - 1 ? [`${part}.`, h.wbr] : [part]));

/** What a change is against, after "vs": the previous 24 hours, or the period before a window picked by its ends. */
export const previousPeriod = (time: TimeSearch): string =>
  time.from !== undefined && time.to !== undefined
    ? 'the period before'
    : rangeLabel(time.range ?? DEFAULT_RANGE).replace(/^Last /, 'the previous ');

/**
 * A figure's change from the period before, the one way every page says it: an arrow and the size,
 * coloured only when it's news (a direction that matters for the figure, 3% and up), "No change"
 * when flat. What it's against is its tooltip and is read out after it. `points` reads a change of
 * shares (0–1) in percentage points, since "+12%" of a rate is ambiguous; whether it's news is
 * still judged relative to the earlier share.
 */
export const Delta = <M>(
  h: Html.H<M>,
  options: {
    readonly now: number | null;
    readonly before: number | null;
    /** Which way is good for the figure: `none` leaves either way uncoloured. */
    readonly better: 'up' | 'down' | 'none';
    readonly points?: boolean | undefined;
    /** What it's against: `previousPeriod(time)`. */
    readonly against: string;
  },
) => {
  const { now, before, points = false } = options;
  const vs = `vs ${options.against}`;
  const said = h.span.class('sr-only').children(` ${vs}`);
  if (now === null || before === null) return h.span.class('delta').children('No earlier data');
  if (before === 0 && !points) {
    return h.span
      .class('delta')
      .attr('title', vs)
      .children(now === 0 ? 'No change' : 'New', said);
  }
  const change = before === 0 ? (now === 0 ? 0 : Number.POSITIVE_INFINITY) : (now - before) / before;
  const pts = (now - before) * 100;
  if (points ? Math.abs(pts) < 0.05 : Math.abs(change) < 0.005) {
    return h.span.class('delta').attr('title', vs).children('No change', said);
  }
  const up = (points ? pts : change) > 0;
  const good =
    options.better === 'none' || Math.abs(change) < 0.03 ? undefined : up === (options.better === 'up');
  const size = points
    ? `${Math.abs(pts) < 10 ? Math.abs(pts).toFixed(1) : Math.abs(pts).toFixed(0)} pts`
    : fmtPct(Math.abs(change));
  return h.span
    .class('delta')
    .attrs({ 'data-tone': good === undefined ? undefined : good ? 'ok' : 'bad', title: vs })
    .children(
      Icon(h, up ? 'arrow-up' : 'arrow-down', 's'),
      h.span.class('sr-only').children(up ? 'Up ' : 'Down '),
      size,
      said,
    );
};

/** Text with `code` in backticks, as the nav's hints are written. */
export const WithCode = <M>(h: Html.H<M>, text: string) =>
  text
    .split('`')
    .map((part, i) =>
      i % 2 ? h.code.class('mono whitespace-nowrap text-[var(--heading)]').children(part) : part,
    );

/**
 * Names and their values, a row each, the names in one 120px column; `stacked` puts each value under
 * its name instead, side by side as they fit (an item's facts across a page).
 */
export const KeyValues = <M, R = never>(
  h: Html.H<M>,
  pairs: ReadonlyArray<readonly [label: string, value: View.Input<M, R>]>,
  options: {
    readonly stacked?: boolean | undefined;
    /**
     * Whose facts they are, and what others are like them, where some are read after the rest: an
     * `undefined` one is still read, and keeps its place where it had one last time.
     */
    readonly held?: { readonly key: string; readonly like?: string | undefined } | undefined;
  } = {},
) => {
  const { held } = options;
  const reading = held !== undefined && pairs.some(([, value]) => value === undefined);
  const had = reading ? heldSections(`facts:${held.key}`, held.like && `facts:${held.like}`) : null;
  const list = h.dl.class('kv').attr('data-stacked', options.stacked ? '' : undefined);
  return (
    held === undefined
      ? list
      : list.onMount(
          HoldsSections({
            key: `facts:${held.key}`,
            ...(held.like === undefined ? {} : { like: `facts:${held.like}` }),
            reading,
          }),
        )
  ).children(
    pairs.flatMap(([label, value]) => {
      const row = h.div.key(label);
      if (value === undefined && reading) {
        const last = had?.find((each) => each.title === label);
        return had !== null && last === undefined
          ? []
          : [
              row
                .style({ minHeight: last === undefined ? undefined : `${last.height}px` })
                .children(
                  h.dt(label),
                  h.dd.children(h.span.class('item-fact-loading').children(Skeleton(h, 'h-2.5 w-24'))),
                ),
            ];
      }
      // `NoInfer`: what the values need comes from them alone. A wrapper's children option says
      // `any`, which would otherwise be read back into a list of plain strings.
      return value === null || value === undefined || value === false
        ? []
        : [row.children(h.dt(label), h.dd.children(value as View.Input<M, NoInfer<R>>))];
    }),
  );
};

/**
 * A part of a page: its heading, what it's about in a few muted words, and a quiet way on or a
 * control at the line's end. Its body goes under it.
 */
export const Section = <
  M,
  C extends View.Children<M>,
  E extends View.Children<M> = [],
  T extends View.Children<M> = [],
  B extends View.Children<M> = [],
>(
  h: Html.H<M>,
  options: {
    readonly title: string;
    /** Drawn as the heading, where it's more than words: a choice of what the part lists, or a name in it. */
    readonly heading?: T | undefined;
    /** Right after the title: what it means (a `HelpTip`). */
    readonly beside?: B | undefined;
    /**
     * How many things it holds: undefined while that's read, null for none to say. What stands after
     * it is where it was last time from the first.
     */
    readonly count?: number | null | undefined;
    readonly note?: View.Input<M> | undefined;
    readonly end?: E | undefined;
    readonly children: C;
  },
) => {
  const { count } = options;
  const counted = 'count' in options;
  const key = `section:${globalThis.location?.pathname ?? ''}:${options.title}`;
  const reading = counted && count === undefined;
  const had = (reading && heldBoxes(key, options.title)) || [];
  const [title] = had;
  // A control at its end is taller than its words, and may be there only once it's read.
  const head = h.header
    .class('section-head')
    .style({ minHeight: had.length === 0 ? undefined : `${Math.max(...had.map(([, tall]) => tall))}px` });
  return h.section
    .class('section')
    .attr('aria-label', options.title)
    .children(
      (counted ? head.onMount(HoldsBoxes({ key, like: options.title, reading })) : head).children(
        h.h2
          .class('section-title')
          .style({ minWidth: title === undefined ? undefined : `${title[0]}px` })
          .children(
            options.heading === undefined
              ? options.title
              : h.span.class('section-pick').children(options.heading),
            count === undefined || count === null
              ? null
              : h.span.class('count').children(` ${fmtNum(count)}`),
          ),
        options.beside === undefined ? null : h.span.class('section-beside').children(options.beside),
        options.note === undefined ? null : h.span.class('section-note').children(options.note),
        options.end === undefined ? null : h.div.class('section-end').children(options.end),
      ),
      options.children,
    );
};

/**
 * A body's sections while what says which it has is read: those it had last time, each as tall as it
 * was, else the ones its kind usually has. In the body that `HoldsSections`.
 */
export const SectionFrames = <M>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly like?: string | undefined;
    readonly usual: ReadonlyArray<UsualSection>;
  },
) =>
  sectionsOr(options.usual, options.key, options.like).map(({ title, height }) => {
    // One no taller than its heading, a finger's height on a phone, is folded.
    const folded = height <= 40;
    return Section(h, {
      title,
      ...(folded ? { heading: [h.span.class('fold').children(Icon(h, 'chevron-right', 's'), title)] } : {}),
      children: folded
        ? []
        : [
            h.div
              .class('section-reading')
              .attr('aria-hidden', 'true')
              .children(Skeleton(h, 'h-2.5 w-4/5'), height < 90 ? null : Skeleton(h, 'h-2.5 w-3/5')),
          ],
    })
      .key(title)
      .style({ minHeight: `${height}px` });
  });

/** A way on, grey until pointed at: "Open on the map". */
export const QuietLink = <M>(h: Html.H<M>, href: string, text: string) =>
  h.a
    .class('link-quiet')
    .attr('href', href)
    .children(text, Icon(h, 'arrow-right', 's'));

/** A share of something, as a thin bar. */
export const Meter = <M>(h: Html.H<M>, share: number, label: string) =>
  h.div
    .class('meter')
    .attrs({
      role: 'meter',
      'aria-label': label,
      'aria-valuemin': '0',
      'aria-valuemax': '100',
      'aria-valuenow': String(Math.round(share * 100)),
    })
    .children(h.span.style({ width: `${Math.max(0, Math.min(1, share)) * 100}%` }));
