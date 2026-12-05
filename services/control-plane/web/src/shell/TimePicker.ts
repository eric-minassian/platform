/**
 * The page's time window: presets from 15 minutes to 30 days, a custom range
 * to the minute (an ISO day and a 24-hour time for each end, as the console
 * writes times), times in UTC, zoom out and back to 24 hours. It writes the
 * URL, so a link and Back keep the window. A popover under its button; on a
 * phone, a sheet from the bottom with room for the custom range, and with zoom
 * out, which the phone's bar has no room for.
 */
import { Clock, DateTime, Option, Schema } from 'effect';
import { Command, Router, UiSchema, type View } from 'effect/ui';
import { Html, HtmlCommand, HtmlSubscription } from 'effect/ui/html';
import { Drawer, ListNavigation, Popover, TimeOfDay } from 'effect/ui/kit';
import {
  DEFAULT_RANGE,
  describeTime,
  RANGE_PRESETS,
  rangeShort,
  resolveWindow,
  type TimeSearch,
  timeFormat,
  zoomOut,
  zoomTo,
} from '#domain/time';
import { timeOf } from '../links.ts';
import { TimedRoute } from '../routes.ts';
import { Icon } from '../ui/Icon.ts';
import { Button, IconButton } from '../ui/parts.ts';
import { ConsoleKey, ConsoleMessage } from './ConsoleKey.ts';

/** An instant as the custom range keeps it (`2026-11-28T14:30`), in local time or UTC. */
export function toInput(ms: number, utc: boolean): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  const [y, mo, da, h, mi] = utc
    ? [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes()]
    : [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes()];
  return `${y}-${pad(mo)}-${pad(da)}T${pad(h)}:${pad(mi)}`;
}

export const fromInput = (value: string, utc: boolean): number => Date.parse(utc ? `${value}:00Z` : value);

/** The window in a few characters, for a phone's toolbar. */
const shortTime = (search: TimeSearch, utc: boolean): string => {
  if (search.from === undefined || search.to === undefined) return rangeShort(search.range ?? DEFAULT_RANGE);
  const sameDay = toInput(search.from, utc).slice(0, 10) === toInput(search.to, utc).slice(0, 10);
  const format = timeFormat(
    utc,
    sameDay ? { hour: '2-digit', minute: '2-digit' } : { month: 'short', day: 'numeric' },
  );
  return `${format(search.from)}–${format(search.to)}`;
};

/** The custom range's four fields: each end's day and time. */
const RangeField = Schema.Literals(['fromDay', 'fromTime', 'toDay', 'toTime']);
type RangeField = typeof RangeField.Type;

/** A typed day, `2026-12-02`, when it's one the calendar has. */
const dayOf = (text: string): string | undefined => {
  const day = text.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return undefined;
  // `Date` rolls Feb 31 over to Mar 3; a day that doesn't read back the same doesn't exist.
  const parsed = DateTime.make(`${day}T00:00:00Z`);
  return Option.isSome(parsed) && DateTime.formatIsoDate(parsed.value) === day ? day : undefined;
};

/**
 * A typed time on a 24-hour clock, as `HH:MM`: `14:30`, and the `9:30`, `0930` or bare hour `9` a
 * person types for it.
 */
const clockOf = (text: string): TimeOfDay | undefined => {
  const parts = /^(\d{1,2})(?::?(\d{2}))?$/.exec(text.trim());
  return parts === null
    ? undefined
    : Option.getOrUndefined(
        Schema.decodeOption(TimeOfDay)(`${parts[1]!.padStart(2, '0')}:${parts[2] ?? '00'}`),
      );
};

/** One end of the custom range as typed, as an instant, when both its fields read. */
const endOf = (day: string, time: string, utc: boolean): number | undefined => {
  const d = dayOf(day);
  const t = clockOf(time);
  return d === undefined || t === undefined ? undefined : fromInput(`${d}T${t}`, utc);
};

/** What time it is: the custom range starts from the window shown, which needs now. */
const ReadClock = Command.make('ReadClock', {}, () => Clock.currentTimeMillis);

const TimePickerMessage = UiSchema.TaggedEnum({
  RequestedOpenPicker: {},
  RequestedClosePicker: {},
  ChangedPhone: { phone: Schema.Boolean },
  CompletedReadClock: { now: Schema.Finite },
  ClickedPreset: { range: Schema.String },
  PressedPresetKey: { range: Schema.String, key: Schema.String },
  TypedField: { field: RangeField, value: Schema.String },
  LeftField: { field: RangeField },
  SubmittedCustomRange: {},
  ToggledUtc: { utc: Schema.Boolean },
  ClickedZoomOut: { now: Schema.Finite },
  ClickedReset: {},
});
type Message = typeof TimePickerMessage.Type;

/** A preset's button, for the arrow keys to move focus along the grid. */
const PresetOption = Html.ref('TimePreset', 'button');

/**
 * Where an arrow key, Home or End moves from the preset at `at` in the two-column grid: Left and
 * Right along the list, Up and Down a row, stopping at the ends.
 */
const presetTarget = (at: number, key: string): number | undefined => {
  const last = RANGE_PRESETS.length - 1;
  if (key === 'ArrowUp') return at - 2 < 0 ? at : at - 2;
  if (key === 'ArrowDown') return at + 2 > last ? at : at + 2;
  return ListNavigation.target(key, { at, last, orientation: 'horizontal', loop: 'none' });
};

interface Model extends Record<RangeField, string> {
  readonly checked: ReadonlyArray<RangeField>;
}

/** The fields of an end that don't read, among those that say so (`checked`). */
const problemOf = (model: Model, end: 'from' | 'to'): string | undefined => {
  const shown = (field: RangeField) => model.checked.includes(field);
  const day = end === 'from' ? 'fromDay' : 'toDay';
  const time = end === 'from' ? 'fromTime' : 'toTime';
  const badDay = shown(day) && dayOf(model[day]) === undefined;
  const badTime = shown(time) && clockOf(model[time]) === undefined;
  return badDay && badTime
    ? 'Use YYYY-MM-DD and HH:MM'
    : badDay
      ? 'Use YYYY-MM-DD'
      : badTime
        ? 'Use HH:MM'
        : undefined;
};

export const TimePicker = Html.component({
  name: 'TimePicker',
  props: Schema.Struct({ route: TimedRoute }),
  model: Schema.Struct({
    open: Schema.Boolean,
    /** Narrower than 640px: the picker is a sheet from the bottom. */
    phone: Schema.Boolean,
    /** The custom range's fields as typed: what doesn't read stays, and says so. */
    fromDay: Schema.String,
    fromTime: Schema.String,
    toDay: Schema.String,
    toTime: Schema.String,
    /** The fields left at least once (all of them after an Apply): only these say what's wrong with them. */
    checked: Schema.Array(RangeField),
    /** The custom range was changed since the picker opened: Apply becomes the primary action. */
    edited: Schema.Boolean,
    /** The preset holding the grid's one tab stop, once an arrow moved it off the one in use. */
    cursor: Schema.NullOr(Schema.String),
  }),
  message: TimePickerMessage,
  reads: { prefs: ConsoleKey },
  restore: (model) => ({ ...model, open: false, edited: false }),
}).make({
  init: () => ({
    open: false,
    phone: false,
    fromDay: '',
    fromTime: '',
    toDay: '',
    toTime: '',
    checked: [],
    edited: false,
    cursor: null,
  }),
  update: {
    RequestedOpenPicker: ($) =>
      $.evolve({ open: true, cursor: null }).run(
        ReadClock.make().pipe(Command.map((now) => TimePickerMessage.CompletedReadClock({ now }))),
      ),
    RequestedClosePicker: ($) => $.evolve({ open: false }),
    ChangedPhone: ($, { phone }) => $.evolve({ phone }),
    // The custom range starts from what the view shows.
    CompletedReadClock: ($, { now }) => {
      const utc = $.reads.prefs.utc;
      const window = resolveWindow(timeOf($.props.route), now);
      const from = toInput(window.from, utc);
      const to = toInput(window.to, utc);
      return $.evolve({
        fromDay: from.slice(0, 10),
        fromTime: from.slice(11),
        toDay: to.slice(0, 10),
        toTime: to.slice(11),
        checked: [],
        edited: false,
      });
    },
    ClickedPreset: ($, { range }) =>
      $.evolve({ open: false }).run(
        Router.patchSearch(TimedRoute, $.props.route, { range, from: undefined, to: undefined }).pipe(
          Command.asNoop,
        ),
      ),
    // The grid is one tab stop; the arrows, Home and End move it, and focus with it.
    PressedPresetKey: ($, { range, key }) => {
      const at = RANGE_PRESETS.findIndex((p) => p.value === range);
      const next = RANGE_PRESETS[presetTarget(at, key) ?? at];
      if (next === undefined || next.value === range) return $.model;
      return $.evolve({ cursor: next.value }).run(
        HtmlCommand.Focus.make({ ref: PresetOption.at(next.value) }).pipe(Command.asNoop),
      );
    },
    TypedField: ($, { field, value }) => $.evolve({ [field]: value, edited: true }),
    // Leaving a field shows what's wrong with it, and writes a time that reads as the console does.
    LeftField: ($, { field }) => {
      const checked = $.model.checked.includes(field) ? $.model.checked : [...$.model.checked, field];
      const text = $.model[field];
      const read = field === 'fromTime' || field === 'toTime' ? clockOf(text) : dayOf(text);
      return $.evolve({ checked, [field]: read ?? text });
    },
    SubmittedCustomRange: ($) => {
      const utc = $.reads.prefs.utc;
      const from = endOf($.model.fromDay, $.model.fromTime, utc);
      const to = endOf($.model.toDay, $.model.toTime, utc);
      if (from === undefined || to === undefined || from >= to)
        return $.evolve({ checked: RangeField.literals });
      return $.evolve({ open: false }).run(
        Router.patchSearch(TimedRoute, $.props.route, zoomTo(from, to), { history: 'push' }).pipe(
          Command.asNoop,
        ),
      );
    },
    // The typed range keeps its instants; only how they read changes. An end that doesn't read stays as typed.
    ToggledUtc: ($, { utc }) => {
      const was = $.reads.prefs.utc;
      const shift = (day: 'fromDay' | 'toDay', time: 'fromTime' | 'toTime') => {
        const at = endOf($.model[day], $.model[time], was);
        if (at === undefined) return {};
        const text = toInput(at, utc);
        return { [day]: text.slice(0, 10), [time]: text.slice(11) };
      };
      return $.evolve({ ...shift('fromDay', 'fromTime'), ...shift('toDay', 'toTime') }).send(
        ConsoleKey,
        ConsoleMessage.ChangedPrefs({ prefs: { ...$.reads.prefs, utc } }),
      );
    },
    // From the bar, or from the phone's sheet, which closes as a preset closes it.
    ClickedZoomOut: ($, { now }) =>
      $.evolve({ open: false }).run(
        Router.patchSearch(TimedRoute, $.props.route, zoomOut(resolveWindow(timeOf($.props.route), now)), {
          history: 'push',
        }).pipe(Command.asNoop),
      ),
    ClickedReset: ($) =>
      $.evolve({ open: false }).run(
        Router.patchSearch(TimedRoute, $.props.route, {
          range: undefined,
          from: undefined,
          to: undefined,
        }).pipe(Command.asNoop),
      ),
  },
  subscriptions: () => [
    HtmlSubscription.onMediaQuery('(max-width: 639px)', (phone) => TimePickerMessage.ChangedPhone({ phone })),
  ],
  view: (h, model) => {
    const utc = h.reads.prefs.utc;
    const time = timeOf(h.props.route);
    const absolute = time.from !== undefined && time.to !== undefined;
    const current = time.range ?? (absolute ? null : DEFAULT_RANGE);
    const described = describeTime(time, utc);
    const customFrom = endOf(model.fromDay, model.fromTime, utc);
    const customTo = endOf(model.toDay, model.toTime, utc);
    const backwards = customFrom !== undefined && customTo !== undefined && customFrom >= customTo;
    const customValid = customFrom !== undefined && customTo !== undefined && !backwards;
    const triggerLabel = [
      Icon(h, 'calendar'),
      h.span.class('tabular md:hidden').children(shortTime(time, utc)),
      h.span.class('tabular max-md:hidden').children(described),
      Icon(h, 'angle-down', 's'),
    ];
    const triggerAttrs = { type: 'button', 'data-variant': 'link', 'aria-label': `Time range: ${described}` };
    // The grid's one tab stop: where the arrows left it, or the preset in use, or the first.
    const stop =
      RANGE_PRESETS.find((p) => p.value === model.cursor)?.value ??
      RANGE_PRESETS.find((p) => p.value === current)?.value ??
      RANGE_PRESETS[0]!.value;
    const presets = (initialFocus: View.Part<string, []>) => presetList(h, current, stop, initialFocus);
    const range = rangeFields(h, model, utc, backwards);
    // Quiet until the range is changed: with the window as it is, the presets are what's being picked.
    const apply = Button(h, {
      variant: model.edited ? 'primary' : undefined,
      type: 'submit',
      disabled: !customValid,
    }).children('Apply range');
    const utcToggle = (className: string) =>
      h.label.class(`flex items-center justify-between gap-3 ${className}`).children(
        h.span('Show times in UTC'),
        h.input
          .class('toggle')
          .attrs({ type: 'checkbox', role: 'switch' })
          .checked(utc)
          .on('change', ({ checked }) => TimePickerMessage.ToggledUtc({ utc: checked })),
      );
    return h.div.class('flex items-center gap-1').children(
      // A phone's bar holds the trigger alone: beside the app and the drawers there's no room for
      // more, so zoom out is in the sheet, in words, and back to 24 hours is its preset. Hidden by
      // the width too, so the first paint, before the media query answers, draws them nowhere.
      absolute && !model.phone
        ? [
            IconButton(h, { icon: 'zoom-out', label: 'Zoom out' })
              .key('zoom-out')
              .class('max-sm:hidden')
              .on('click', TimePickerMessage.ClickedZoomOut({ now: time.to ?? 0 })),
            IconButton(h, { icon: 'close', label: 'Back to the last 24 hours' })
              .key('reset')
              .class('max-sm:hidden')
              .on('click', TimePickerMessage.ClickedReset()),
          ]
        : null,
      model.phone
        ? // A sheet over the page's bottom: presets two by two, the range at full width under them,
          // and Apply always in reach under the fields, above the keyboard.
          Drawer(h, {
            key: 'sheet',
            props: { open: model.open, swipeDirection: 'down', virtualKeyboard: true },
            onEmit: {
              RequestedOpen: () => TimePickerMessage.RequestedOpenPicker(),
              RequestedClose: () => TimePickerMessage.RequestedClosePicker(),
              Settled: () => undefined,
              Snapped: () => undefined,
            },
            view: (drawer) =>
              h.div.class('contents').children(
                drawer.trigger(h.button.class('btn time-trigger').attrs(triggerAttrs)).children(triggerLabel),
                drawer.portal(h.div)?.children(
                  drawer.backdrop(h.div.class('dlg-backdrop')),
                  drawer.viewport(h.div.class('time-sheet-viewport')).children(
                    drawer.popup(h.div.class('time-sheet')).children(
                      h.form
                        .class('time-sheet-form')
                        .on('submit', TimePickerMessage.SubmittedCustomRange())
                        .children(
                          h.header.class('time-sheet-header').children(
                            drawer.title(h.h2.class('drawer-title')).children('Time range'),
                            drawer
                              .close(
                                h.button.class('btn').attrs({
                                  type: 'button',
                                  'data-variant': 'icon',
                                  'aria-label': 'Close the time range',
                                }),
                              )
                              .children(Icon(h, 'close')),
                          ),
                          drawer.content(h.div.class('time-sheet-body')).children(
                            // A window of its own: what it is, and Zoom out from it. Back to 24
                            // hours is the preset of that name, just below.
                            absolute
                              ? h.div.class('time-sheet-back').children(
                                  h.p.class('tabular t-secondary min-w-0').children(described),
                                  Button(h, { icon: 'zoom-out' })
                                    .class('flex-none')
                                    .on('click', TimePickerMessage.ClickedZoomOut({ now: time.to ?? 0 }))
                                    .children('Zoom out'),
                                )
                              : null,
                            presets(drawer.initialFocus),
                            h.div.class('grid gap-3').children(range),
                            utcToggle('py-1'),
                          ),
                          h.footer.class('time-sheet-footer').children(apply.class('w-full')),
                        ),
                    ),
                  ),
                ),
              ),
          })
        : Popover(h, {
            key: 'popover',
            props: { open: model.open, align: 'end', side: 'bottom', sideOffset: 4 },
            onEmit: {
              RequestedOpen: () => TimePickerMessage.RequestedOpenPicker(),
              RequestedClose: () => TimePickerMessage.RequestedClosePicker(),
              Settled: () => undefined,
            },
            view: (popover) =>
              h.div.class('contents').children(
                popover
                  .trigger({ element: h.button.class('btn time-trigger').attrs(triggerAttrs) })
                  .children(triggerLabel),
                popover.portal(h.div)?.children(
                  popover.positioner(h.div).children(
                    popover.popup(h.div.class('pop time-pop')).children(
                      popover.title(h.h2.class('sr-only')).children('Time range'),
                      // As the phone's sheet has it: the presets two by two, the range under
                      // them at full width. Beside the presets' long column, the range left
                      // half its own column empty.
                      presets(popover.initialFocus),
                      h.form
                        .class('grid gap-3 border-t p-3')
                        .on('submit', TimePickerMessage.SubmittedCustomRange())
                        .children(range, apply),
                      utcToggle('border-t px-3 py-2.5'),
                    ),
                  ),
                ),
              ),
          }),
    );
  },
});

/**
 * The presets two by two, the one in use checked: one tab stop (`stop`), which the picker focuses
 * as it opens; the arrow keys, Home and End move along the grid, and Enter or Space applies.
 */
const presetList = (
  h: Html.H<Message>,
  current: string | null,
  stop: string,
  initialFocus: View.Part<string, []>,
) =>
  h.div
    .class('time-presets')
    .attrs({ role: 'listbox', 'aria-label': 'Time range' })
    .children(
      RANGE_PRESETS.map((p) => {
        const button = h.button
          .key(p.value)
          .ref(PresetOption.at(p.value))
          .class('menu-item')
          .attrs({
            type: 'button',
            role: 'option',
            'aria-selected': p.value === current ? 'true' : 'false',
            tabindex: p.value === stop ? '0' : '-1',
          })
          .on('click', TimePickerMessage.ClickedPreset({ range: p.value }))
          .on(
            'keydown',
            (key) =>
              ListNavigation.isKey(key, 'vertical') || ListNavigation.isKey(key, 'horizontal')
                ? TimePickerMessage.PressedPresetKey({ range: p.value, key: key.key })
                : undefined,
            { preventDefault: true },
          )
          .children(
            h.span.class('flex-1 truncate').children(p.label),
            // The label says it in words; read out, the short form would run into it ("hours24h").
            h.span
              .class('mono t-secondary text-[12px]')
              .attr('aria-hidden', 'true')
              .children(rangeShort(p.value)),
            p.value === current ? Icon(h, 'check', 's') : h.span.class('w-3'),
          );
        return p.value === stop ? initialFocus(button) : button;
      }),
    );

/** The custom range's heading, its two ends and what's wrong with them. */
const rangeFields = (h: Html.H<Message>, model: Model, utc: boolean, backwards: boolean) => [
  h.p.class('t-small font-semibold t-secondary').children(`Custom range${utc ? ' (UTC)' : ''}`),
  endFields(h, model, 'from', 'From'),
  endFields(h, model, 'to', 'To'),
  backwards ? h.p.class('field-error').attr('role', 'alert').children('The start is after the end.') : null,
];

/**
 * One end of the custom range: its day and its time on a 24-hour clock, as text fields that keep
 * what's typed. The kit's day and time fields put back their last value when what's typed doesn't
 * read, which left a "99:99" looking accepted; here it stays, marked, with what's wanted under it.
 */
const endFields = (h: Html.H<Message>, model: Model, end: 'from' | 'to', label: string) => {
  const problem = problemOf(model, end);
  const errorId = `time-range-${end}-error`;
  const field = (name: RangeField, part: string, valid: boolean, className: string, placeholder: string) =>
    h.input
      .key(name)
      .class(`ctl tabular ${className}`)
      .attrs({
        type: 'text',
        'aria-label': `${label} ${part}`,
        placeholder,
        autocomplete: 'off',
        spellcheck: 'false',
        'aria-invalid': model.checked.includes(name) && !valid ? 'true' : undefined,
        'aria-describedby': problem === undefined ? undefined : errorId,
      })
      .value(model[name])
      .on('input', ({ value }) => TimePickerMessage.TypedField({ field: name, value }))
      .on('blur', TimePickerMessage.LeftField({ field: name }));
  const day = end === 'from' ? 'fromDay' : 'toDay';
  const time = end === 'from' ? 'fromTime' : 'toTime';
  return h.div
    .key(end)
    .class('field')
    .attrs({ role: 'group', 'aria-label': label })
    .children(
      h.span.class('field-hint').attr('aria-hidden', 'true').children(label),
      h.div
        .class('flex gap-2')
        .children(
          field(day, 'day', dayOf(model[day]) !== undefined, 'min-w-0 flex-1', 'yyyy-mm-dd'),
          field(time, 'time', clockOf(model[time]) !== undefined, 'w-[72px] flex-none', 'hh:mm'),
        ),
      problem === undefined ? null : h.p.id(errorId).class('field-error').children(problem),
    );
};
