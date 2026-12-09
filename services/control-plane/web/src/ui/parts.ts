/**
 * The design system's stateless parts, as view functions of `h`: each returns
 * its root builder, so the caller chains handlers and children on it, and
 * styles come from `index.css` (the tokens in `tokens.css`; no colour here).
 */
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { fmtPct, type Tone } from '#domain/format';
import { DEFAULT_RANGE, rangeLabel, type TimeSearch } from '#domain/time';
import { Icon, type IconName } from './Icon.ts';

export type ButtonVariant = 'normal' | 'primary' | 'link' | 'icon' | 'danger';

export interface ButtonOptions {
  readonly variant?: ButtonVariant | undefined;
  readonly size?: 's' | undefined;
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
    .children(text, h.span.class('sr-only').children(' (opens in a new tab)'), Icon(h, 'external', 's'));

/**
 * A status: a dot in the status colour beside the words, which say it, never the colour alone.
 * Something in flight spins instead; `icon` puts a 12px icon where the dot is.
 */
export const StatusChip = <M>(h: Html.H<M>, tone: Tone | 'loading', text: string, icon?: IconName) =>
  h.span
    .class('chip')
    .attr('data-tone', tone === 'muted' ? undefined : tone)
    .children(
      icon !== undefined
        ? Icon(h, icon, 's')
        : tone === 'loading'
          ? Icon(h, 'status-in-progress', 's')
          : h.span.class('dot').attr('aria-hidden', 'true'),
      h.span(text),
    );

/** A pale pill: a count, a kind, a mark. */
export const Badge = <M>(h: Html.H<M>, text: string, tone?: Tone) =>
  h.span
    .class('badge')
    .attr('data-tone', tone === undefined || tone === 'muted' ? undefined : tone)
    .children(text);

/** A firing count beside a nav item or a trigger: named for screen readers. */
export const CountBadge = <M>(h: Html.H<M>, count: number, what: string) =>
  h.span
    .class('badge')
    .attr('data-count', '')
    .children(
      h.span.attr('aria-hidden', 'true').children(String(count)),
      h.span.class('sr-only').children(`, ${count} ${what}`),
    );

const FLASH_ICON: Record<Exclude<Tone, 'muted'>, IconName> = {
  ok: 'status-positive',
  warn: 'status-warning',
  bad: 'status-negative',
  info: 'status-info',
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
 * A card: the surface with a hairline border and 12px corners. The header has the title (with a count),
 * a description and actions; `flush` lets a table reach its edges. `dimmed` fades the body while
 * a newer result loads over what's shown. `more` is a quiet link to the page with the rest, which
 * stays on the title's line however narrow the card, shortened to `short` ("All") on a phone.
 */
export const Panel = <M, C extends View.Children<M>, A extends View.Children<M> = []>(
  h: Html.H<M>,
  options: {
    /** The card's name; null while it's read (a store's or a collection's), its line held by a shimmer. */
    readonly title?: string | null | undefined;
    readonly count?: number | string | undefined;
    /**
     * Muted words on the title's line after the count, cut short where they don't fit: what a
     * summary couldn't check. Null while there are none (the title keeps its node when they come).
     */
    readonly note?: View.Input<M> | undefined;
    /** What the card shows; null while it's read, its line held by a shimmer. */
    readonly description?: string | null | undefined;
    readonly actions?: A | undefined;
    readonly more?:
      | {
          readonly href: string;
          readonly text: string;
          readonly short?: string | undefined;
          /** Its accessible name, when the text alone doesn't say where it goes. */
          readonly label?: string | undefined;
        }
      | undefined;
    readonly flush?: boolean | undefined;
    readonly dimmed?: boolean | undefined;
    readonly label?: string | undefined;
    readonly children: C;
  },
) =>
  h.section
    .class('panel')
    .attrs({
      'aria-label': options.title === undefined || options.title === null ? options.label : undefined,
      'aria-busy': options.dimmed ? 'true' : undefined,
      'data-dimmed': options.dimmed ? '' : undefined,
    })
    .children(
      options.title === undefined && options.actions === undefined && options.more === undefined
        ? null
        : h.header.class('panel-header').children(
            h.div
              .class('panel-heading')
              .children(
                options.title === undefined
                  ? null
                  : options.title === null
                    ? h.div.class('panel-title').children(Skeleton(h, 'my-1 h-3 w-24'))
                    : options.note !== undefined
                      ? h.div
                          .class('panel-title-line')
                          .children(panelTitle(h, options.title, options.count), options.note)
                      : panelTitle(h, options.title, options.count),
                options.description === undefined
                  ? null
                  : options.description === null
                    ? h.div.class('panel-description').children(Skeleton(h, 'my-[3px] h-3 w-24'))
                    : h.p.class('panel-description').children(options.description),
              ),
            options.actions === undefined
              ? null
              : h.div.class('flex items-center gap-2').children(options.actions),
            options.more === undefined
              ? null
              : h.a
                  .class('btn panel-more')
                  .attrs({
                    'data-variant': 'link',
                    'data-size': 's',
                    href: options.more.href,
                    'aria-label': options.more.label ?? options.more.text,
                  })
                  .children(
                    h.span.class('panel-more-text').children(options.more.text),
                    h.span.class('panel-more-short').children(options.more.short ?? 'All'),
                    Icon(h, 'angle-right', 's'),
                  ),
          ),
      h.div
        .class('panel-body')
        .attr('data-flush', options.flush ? '' : undefined)
        .children(options.children),
    );

const panelTitle = <M>(h: Html.H<M>, title: string, count: number | string | undefined) =>
  h.h2
    .class('panel-title')
    .children(title, count === undefined ? null : h.span.class('count').children(` (${count})`));

/** A page's header: its title, what it is, and its actions. */
export const PageHeader = <M, A extends View.Children<M> = [], D extends View.Children<M> = []>(
  h: Html.H<M>,
  options: {
    readonly title: string;
    readonly description?: string | undefined;
    /** A description with more than text in it (`code`, a link). */
    readonly about?: D | undefined;
    readonly actions?: A | undefined;
  },
) =>
  h.header.class('flex flex-wrap items-end gap-x-4 gap-y-2').children(
    h.div
      // The title keeps room for itself: on a phone the actions wrap under it rather than squeeze it.
      .class('grid min-w-0 flex-[1_1_min(100%,20rem)] gap-0.5')
      .children(
        h.h1.class('t-heading-xl break-words').children(options.title),
        // Descriptions wrap to balanced lines: never one word alone on the last.
        options.description === undefined
          ? null
          : h.p.class('t-secondary max-w-[80ch] text-pretty').children(options.description),
        options.about === undefined
          ? null
          : h.p.class('t-secondary max-w-[80ch] text-pretty').children(options.about),
      ),
    options.actions === undefined
      ? null
      : h.div.class('flex flex-wrap items-center gap-2').children(options.actions),
  );

/**
 * Nothing to show, always in one shape: an icon, a title, a line saying why or what to do, and the
 * action when there is one (a button or a link).
 */
export const EmptyState = <M, C extends View.Children<M> = [], A extends View.Children<M> = []>(
  h: Html.H<M>,
  options: {
    readonly icon: IconName;
    /** A state that's good news ("Nothing needs attention") says so in the icon's colour. */
    readonly tone?: 'ok' | undefined;
    readonly title: string;
    /** The page's own heading: a page that is only this state (an app that doesn't exist). */
    readonly heading?: boolean | undefined;
    readonly children?: C | undefined;
    readonly action?: A | undefined;
  },
) =>
  h.div
    .class('empty')
    .children(
      h.span.class('empty-icon').attr('data-tone', options.tone).children(Icon(h, options.icon)),
      options.heading
        ? h.h1.class('empty-title').children(options.title)
        : h.p.class('empty-title').children(options.title),
      options.children === undefined ? null : h.div.class('empty-body').children(options.children),
      options.action === undefined ? null : h.div.class('empty-action').children(options.action),
    );

/**
 * An empty state's place while it's read, where the card was empty last time: its mark and lines
 * as shimmers, as tall as the state (with its line under the title when `body`; the line's own
 * words, when it's known, wrap as it will; `lines` when it has more than words in it, a command,
 * drawn in shimmers), and its button's room when it has `action`.
 */
export const EmptyLoading = <M, C extends View.Children<M> = []>(
  h: Html.H<M>,
  options: {
    readonly body?: boolean | string | undefined;
    /** The line drawn in parts, for a line with more than words in it. */
    readonly lines?: C | undefined;
    readonly action?: boolean | undefined;
  } = {},
) =>
  h.div
    // Its own node, not the state's: the state's lines take their own places as they come.
    .key('empty-loading')
    .class('empty')
    .attr('aria-busy', 'true')
    .children(
      Skeleton(h, 'mb-2 size-9 rounded-[10px]'),
      h.div.class('flex h-5 items-center').children(Skeleton(h, 'h-3 w-32')),
      options.lines !== undefined
        ? h.div.class('empty-body').children(options.lines)
        : typeof options.body === 'string'
          ? h.div.class('empty-body').children(SkeletonText(h, options.body))
          : options.body === true
            ? h.div.class('flex h-5 items-center').children(Skeleton(h, 'h-3 w-56 max-w-full'))
            : null,
      options.action === true ? h.div.class('empty-action').children(Skeleton(h, 'h-8 w-24')) : null,
    );

/**
 * A command as one types it, in code: it wraps between its words, never inside one (`--repo`,
 * `<owner/name>`), so a narrow card never shows half a flag. `loading`: each word's shimmer.
 */
export const CliCommand = <M>(h: Html.H<M>, text: string, loading = false) =>
  h.code
    .class('mono')
    .children(
      ...text
        .split(' ')
        .flatMap((word, i) => [
          i === 0 ? null : ' ',
          h.span.class('whitespace-nowrap').children(loading ? SkeletonText(h, word) : word),
        ]),
    );

/** A keyboard key, as text a sighted reader sees (the control names its shortcut for others). */
export const Kbd = <M>(h: Html.H<M>, key: string) => h.kbd.class('kbd').children(key);

/** Where something will be: a shimmer of its size. */
export const Skeleton = <M>(h: Html.H<M>, className: string) =>
  h.div.class('skeleton', className).attr('aria-hidden', 'true');

/**
 * The room a card's body took while it was read, for its failed read's row (`ErrorState`, `inline`):
 * `wide` px, and `narrow` under 40rem, where a table's narrow columns (a trend's sparkline among
 * them) drop out and its rows lose height. The row sits where `HeldRoom`'s does, 36px from the top,
 * where the first rows would be, so a failure is in one place on every card and on the first screen.
 */
export const FailedRoom = <M>(h: Html.H<M>, room: { readonly wide: number; readonly narrow: number }) =>
  h.div.class('failed-room').style({ '--room': `${room.wide}px`, '--room-narrow': `${room.narrow}px` });

/**
 * `FailedRoom` where the body's words wrap where they will, so no figure holds its height: the body
 * as it stood while it was read, unseen, is the room, with the failed read's row at its top, where
 * the first rows would be (under a table's header), not in its middle: a remembered list's room
 * can be a couple of screens tall, and its failure must be on the first.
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
 * Something while it's read whose size is known (a button, a chip): the thing itself, unseen, under
 * a shimmer of its size and shape, so what shares its line doesn't move when it lands.
 */
export const Ghost = <M, C extends View.Children<M>>(h: Html.H<M>, shape: string, children: C) =>
  h.span
    .class('relative inline-flex')
    .attr('aria-hidden', 'true')
    .children(
      h.span.class('invisible inline-flex').children(children),
      Skeleton(h, `absolute inset-0 ${shape}`),
    );

/**
 * Words while they're read, where the page knows them from last time: a shimmer in their shape, a
 * bar to a line, that wraps where they will, so what holds them is as tall as it will be.
 */
export const SkeletonText = <M>(h: Html.H<M>, text: string) =>
  h.span.class('skeleton-text').attr('aria-hidden', 'true').children(text);

/**
 * A figure while it's read: its label, and its value's and note's lines held by shimmers of their
 * height. A `note` that doesn't depend on the answer is drawn as it will be, wrapping as it will.
 */
export const StatLoading = <M>(h: Html.H<M>, label: string, note?: string) =>
  h.div
    .class('stat')
    .attr('aria-busy', 'true')
    .children(
      h.div.class('stat-label').children(label),
      h.div.class('stat-value').children(Skeleton(h, 'my-1 h-5 w-16')),
      h.div.class('stat-note').children(note ?? Skeleton(h, 'my-0.5 h-3 w-24')),
    );

/** A figure: its label, its value, and a note (a change, a comparison). */
export const Stat = <M>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly value: string;
    readonly note?: View.Input<M> | undefined;
    readonly title?: string | undefined;
    /** A value that's trouble reads in its tone. */
    readonly tone?: 'bad' | 'warn' | undefined;
  },
) =>
  h.div
    .class('stat')
    .children(
      h.div.class('stat-label').children(options.label),
      h.div
        .class('stat-value')
        .attrs({ title: options.title, 'data-tone': options.tone })
        .children(options.value),
      options.note === undefined ? null : h.div.class('stat-note').children(options.note),
    );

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

/** Pairs of a name and its value. */
export const KeyValues = <M>(
  h: Html.H<M>,
  pairs: ReadonlyArray<readonly [label: string, value: View.Input<M>]>,
) =>
  h.dl
    .class('kv')
    .children(
      pairs
        .filter(([, value]) => value !== null && value !== undefined && value !== false)
        .map(([label, value]) => h.div.key(label).children(h.dt(label), h.dd.children(value))),
    );

/** Something run on a line of its own in code type, wrapping. */
export const CodeBlock = <M>(h: Html.H<M>, text: string) => h.pre.class('code-block').children(text);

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
