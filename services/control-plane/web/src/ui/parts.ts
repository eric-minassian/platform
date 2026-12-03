/**
 * The design system's stateless parts, as view functions of `h`: each returns
 * its root builder, so the caller chains handlers and children on it, and
 * styles come from `index.css` (the tokens in `tokens.css`; no colour here).
 */
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import type { Tone } from '#domain/format';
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

/** A link, always underlined; `plain` for one that lists a name (a table's first column), underlined on hover. */
export const Link = <M>(h: Html.H<M>, href: string, options: { readonly plain?: boolean | undefined } = {}) =>
  h.a.class('link').attrs({ href, 'data-plain': options.plain ? '' : undefined });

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
 * a newer result loads over what's shown.
 */
export const Panel = <M, C extends View.Children<M>, A extends View.Children<M> = []>(
  h: Html.H<M>,
  options: {
    readonly title?: string | undefined;
    readonly count?: number | string | undefined;
    readonly description?: string | undefined;
    readonly actions?: A | undefined;
    readonly flush?: boolean | undefined;
    readonly dimmed?: boolean | undefined;
    readonly label?: string | undefined;
    readonly children: C;
  },
) =>
  h.section
    .class('panel')
    .attrs({
      'aria-label': options.title === undefined ? options.label : undefined,
      'aria-busy': options.dimmed ? 'true' : undefined,
      'data-dimmed': options.dimmed ? '' : undefined,
    })
    .children(
      options.title === undefined && options.actions === undefined
        ? null
        : h.header
            .class('panel-header')
            .children(
              h.div
                .class('panel-heading')
                .children(
                  options.title === undefined
                    ? null
                    : h.h2
                        .class('panel-title')
                        .children(
                          options.title,
                          options.count === undefined
                            ? null
                            : h.span.class('count').children(` (${options.count})`),
                        ),
                  options.description === undefined
                    ? null
                    : h.p.class('panel-description').children(options.description),
                ),
              options.actions === undefined
                ? null
                : h.div.class('flex items-center gap-2').children(options.actions),
            ),
      h.div
        .class('panel-body')
        .attr('data-flush', options.flush ? '' : undefined)
        .children(options.children),
    );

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
        options.description === undefined
          ? null
          : h.p.class('t-secondary max-w-[80ch]').children(options.description),
        options.about === undefined ? null : h.p.class('t-secondary max-w-[80ch]').children(options.about),
      ),
    options.actions === undefined
      ? null
      : h.div.class('flex flex-wrap items-center gap-2').children(options.actions),
  );

/** Nothing to show, and why; `children` says what to do about it. */
export const EmptyState = <M, C extends View.Children<M> = []>(
  h: Html.H<M>,
  options: {
    readonly icon?: IconName | undefined;
    readonly title: string;
    readonly children?: C | undefined;
  },
) =>
  h.div
    .class('empty')
    .children(
      options.icon === undefined ? null : Icon(h, options.icon, 'l'),
      h.p.class('empty-title').children(options.title),
      options.children === undefined
        ? null
        : h.div.class('max-w-[60ch] text-pretty').children(options.children),
    );

/** A keyboard key, as text a sighted reader sees (the control names its shortcut for others). */
export const Kbd = <M>(h: Html.H<M>, key: string) => h.kbd.class('kbd').children(key);

/** Where something will be: a shimmer of its size. */
export const Skeleton = <M>(h: Html.H<M>, className: string) =>
  h.div.class('skeleton', className).attr('aria-hidden', 'true');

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
