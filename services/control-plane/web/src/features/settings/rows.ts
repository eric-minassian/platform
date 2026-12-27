/**
 * The frame of a Settings tab: one column of sections, each a list of rows that name a thing on the
 * left and show or set it on the right; and a box for what acts on the whole app (delete it, rotate
 * its keys), its words on the left and its button on the right.
 */
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { HoldsBoxes, Slots } from '../../ui/held.ts';
import { HelpTip } from '../../ui/HelpTip.ts';

/** The column every tab is drawn in. */
export const SettingsColumn = <M, C extends View.Children<M>>(h: Html.H<M>, children: C) =>
  h.div.class('settings').children(children);

/** `read`: rows that are only read, which stay side by side on a phone. */
export const SettingRows = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  children: C,
  options: { readonly read?: boolean | undefined } = {},
) =>
  h.dl
    .class('set-rows')
    .attr('data-read', options.read ? '' : undefined)
    .children(children);

export const SettingRow = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    /** What a reader may wonder once, behind a question mark. */
    readonly help?: string | undefined;
    readonly children: C;
  },
) =>
  h.div
    .key(options.label)
    .class('set-row')
    .children(
      h.dt.class('set-label').children(
        options.label,
        options.help === undefined
          ? null
          : HelpTip(h, {
              key: `help:${options.label}`,
              props: { label: `About ${options.label.toLowerCase()}`, text: options.help },
            }),
      ),
      h.dd.class('set-value').children(options.children),
    );

/**
 * After a section's title: a few words on what's in it, and its help. While the words are read
 * (undefined) the help is where it was last time.
 */
export const SettingMeta = <M>(
  h: Html.H<M>,
  options: {
    readonly held: string;
    /** `null` where it couldn't be read: what failed says so under it. */
    readonly words: View.Input<M> | null | undefined;
    /** What it usually says, or how wide that is in px, for the first visit's room. */
    readonly usual: string | number;
    readonly help: { readonly label: string; readonly text: string };
  },
) => {
  const key = `meta:${options.held}`;
  const { words } = options;
  return h.span
    .class('set-meta')
    .onMount(HoldsBoxes({ key, like: 'meta', reading: words === undefined || words === null }))
    .children(
      Slots(h, {
        key,
        like: 'meta',
        usual: [options.usual],
        items: [
          words === undefined || words === null ? words : h.span.children(words),
          h.span.class('contents').children(HelpTip(h, { key: 'help', props: options.help })),
        ],
      }),
    );
};

export const SettingBox = <M, C extends View.Children<M>, A extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly title: string;
    /** `h3` for one inside a section, which has a heading of its own. */
    readonly level?: 2 | 3 | undefined;
    readonly children: C;
    readonly action: A;
  },
) =>
  h.section
    .class('set-box')
    .attr('aria-label', options.title)
    .children(
      h.div
        .class('set-box-text')
        .children(
          (options.level === 3 ? h.h3 : h.h2).class('section-title').children(options.title),
          h.p.children(options.children),
        ),
      options.action,
    );
