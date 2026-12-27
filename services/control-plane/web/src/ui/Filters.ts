/**
 * What narrows a list: a field that filters as you type, menus of choices,
 * and the conditions in force as chips. "Clear filters" is the one wording for
 * taking them all away, beside the filters while there are some and in the
 * empty state they led to (`NoMatches`).
 *
 * The page keeps its filters in its address, so a filtered list can be sent to
 * someone: each change replaces the address (`Router.patchSearch`, `history:
 * 'replace'`), and Back leaves the page rather than undoing a letter.
 */
import type { Html } from 'effect/ui/html';
import { Icon, type IconName } from './Icon.ts';
import { Button, EmptyState, StageName } from './parts.ts';

/** A field that filters what's under it with each letter. */
export const FilterField = <M>(
  h: Html.H<M>,
  options: {
    readonly value: string;
    /** What it filters, as its name and its placeholder: "Filter collections". */
    readonly label: string;
    readonly placeholder?: string | undefined;
    readonly onInput: (value: string) => M;
  },
) =>
  h.div.class('ctl-wrap filter-field').children(
    Icon(h, 'search'),
    h.input
      .class('ctl')
      .attrs({
        type: 'search',
        'data-size': 's',
        'aria-label': options.label,
        placeholder: options.placeholder ?? options.label,
        autocomplete: 'off',
        spellcheck: 'false',
      })
      .value(options.value)
      .on('input', ({ value }) => options.onInput(value)),
  );

/** One condition in force, `field` then `value`, with a button that drops it. */
export const FilterChip = <M>(
  h: Html.H<M>,
  options: {
    readonly field: string;
    readonly value: string;
    /** The value is an identifier (a path). */
    readonly mono?: boolean | undefined;
    /** Kept, but nothing in view is narrowed by it, and why: drawn struck off. */
    readonly idle?: string | undefined;
    readonly onRemove: M;
  },
) =>
  h.span
    .class('filter-chip')
    .attrs({ 'data-idle': options.idle === undefined ? undefined : '', title: options.idle })
    .children(
      h.span.class('filter-chip-field').children(options.field),
      h.span
        .class('filter-chip-value', options.mono && 'mono')
        .attr('title', options.idle ?? options.value)
        .children(options.value),
      options.idle === undefined ? null : h.span.class('sr-only').children(`, ${options.idle}`),
      h.button
        .class('filter-chip-remove')
        .attrs({ type: 'button', 'aria-label': `Remove ${options.field} ${options.value}` })
        .on('click', options.onRemove)
        .children(Icon(h, 'x', 's')),
    );

/** A filter that's on or off, in the look of the menus beside it (`MenuButton`'s `filter`). */
export const FilterToggle = <M>(
  h: Html.H<M>,
  options: { readonly label: string; readonly icon: IconName; readonly on: boolean; readonly onPress: M },
) =>
  h.button
    .class('filter-pick')
    .attrs({
      type: 'button',
      'aria-pressed': options.on ? 'true' : 'false',
      'data-on': options.on ? '' : undefined,
    })
    .on('click', options.onPress)
    .children(Icon(h, options.icon, 's'), options.label);

/** Takes every filter away; drawn only while there are some. */
export const ClearFilters = <M>(h: Html.H<M>, onClear: M, options: { readonly quiet?: boolean } = {}) =>
  Button(h, { size: 's', variant: options.quiet === false ? 'normal' : 'link' })
    .attr('aria-label', 'Clear filters')
    .on('click', onClear)
    .children('Clear', h.span.class('clear-what').children(' filters'));

/** The filters left nothing: what was asked, and the way out of it, in place of the toolbar's own. */
export const NoMatches = <M>(
  h: Html.H<M>,
  options: {
    /** "No collections match “src”". */
    readonly title: string;
    readonly onClear: M;
  },
) =>
  EmptyState(h, {
    icon: 'search',
    title: options.title,
    action: [ClearFilters(h, options.onClear, { quiet: false })],
  });

/** A choice of a few, one always on: a raised chip on a sunken track. */
export const Segments = <M, V extends string>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly value: V;
    readonly choices: ReadonlyArray<{
      readonly value: V;
      readonly label: string;
      readonly icon?: IconName | undefined;
      /** The icon stands for it, and the label is its name and title. */
      readonly bare?: boolean | undefined;
      /** The label is a stage's name: its dot goes before it. */
      readonly stage?: boolean | undefined;
      /** How many it holds, after its label. */
      readonly count?: string | undefined;
      /** Something there wants attention, said in a few words: a dot after its label. */
      readonly mark?: string | undefined;
      /** It can't be picked, and why. */
      readonly why?: string | undefined;
    }>;
    readonly onPick: (value: V) => M;
  },
) =>
  h.div
    .class('seg')
    .attrs({ role: 'group', 'aria-label': options.label })
    .children(
      options.choices.map((choice) =>
        h.button
          .key(choice.value)
          .class('seg-item')
          .attrs({
            type: 'button',
            'aria-pressed': choice.value === options.value ? 'true' : 'false',
            'data-icon': choice.bare ? '' : undefined,
            'aria-label': choice.bare ? choice.label : undefined,
            title: choice.why ?? (choice.bare ? choice.label : undefined),
            'aria-disabled': choice.why === undefined ? undefined : 'true',
            'aria-description': choice.why,
          })
          .on('click', () =>
            choice.value === options.value || choice.why !== undefined
              ? undefined
              : options.onPick(choice.value),
          )
          .children(
            choice.icon === undefined ? null : Icon(h, choice.icon),
            choice.bare ? null : choice.stage ? StageName(h, choice.label) : choice.label,
            choice.count === undefined ? null : h.span.class('count').children(choice.count),
            choice.mark === undefined
              ? null
              : h.span
                  .class('seg-mark')
                  .attr('title', choice.mark)
                  .children(h.span.class('sr-only').children(choice.mark)),
          ),
      ),
    );
