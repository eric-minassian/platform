/**
 * The page's time window: five presets, or a custom range to the minute (an
 * ISO day and a 24-hour time for each end, as the console writes times). What
 * belongs to times on every page is at its foot: whether they read in UTC, and
 * how often a window that moves with now reads again. It writes the URL, so a
 * link and Back keep the window. A popover under its button; on a phone, a
 * sheet from the bottom, whose range stays in reach above the keyboard.
 */
import { Clock, DateTime, Option, Schema } from 'effect';
import { Command, Router, UiSchema, type View } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { ListNavigation, Popover, TimeOfDay } from 'effect/ui/kit';
import { REFRESH_INTERVALS, RefreshMs } from '#domain/prefs';
import {
  DEFAULT_RANGE,
  describeTime,
  RANGE_PRESETS,
  resolveWindow,
  type TimeSearch,
  zoomOut,
  zoomTo,
} from '#domain/time';
import { timeOf } from '../links.ts';
import { TimedRoute } from '../routes.ts';
import { Segments } from '../ui/Filters.ts';
import { HoldsKeys } from '../ui/HoldsKeys.ts';
import { Icon } from '../ui/Icon.ts';
import { Button } from '../ui/parts.ts';
import { PhoneSheet } from '../ui/PhoneSheet.ts';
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

/** What the picker offers; the rest of the presets still read from a link. */
const OFFERED: ReadonlySet<string> = new Set(['1h', '6h', '24h', '7d', '30d']);

/** The presets the picker lists: what it offers, and the one a link came with. */
const offeredPresets = (current: string | null) =>
  RANGE_PRESETS.filter((preset) => OFFERED.has(preset.value) || preset.value === current);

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
  CompletedReadClock: { now: Schema.Finite },
  ClickedPreset: { range: Schema.String },
  PressedPresetKey: { range: Schema.String, key: Schema.String },
  TypedField: { field: RangeField, value: Schema.String },
  LeftField: { field: RangeField },
  SubmittedCustomRange: {},
  ToggledUtc: { utc: Schema.Boolean },
  PickedRefresh: { refreshMs: RefreshMs },
  ClickedZoomOut: {},
});
type Message = typeof TimePickerMessage.Type;

/** A preset's button, for the arrow keys to move focus along the list. */
const PresetOption = Html.ref('TimePreset', 'button');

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
  props: Schema.Struct({ route: TimedRoute, phone: Schema.Boolean }),
  model: Schema.Struct({
    open: Schema.Boolean,
    /** The custom range's fields as typed: what doesn't read stays, and says so. */
    fromDay: Schema.String,
    fromTime: Schema.String,
    toDay: Schema.String,
    toTime: Schema.String,
    /** The fields left at least once (all of them after an Apply): only these say what's wrong with them. */
    checked: Schema.Array(RangeField),
    /** The custom range was changed since the picker opened: Apply becomes the primary action. */
    edited: Schema.Boolean,
    /** The preset holding the list's one tab stop, once an arrow moved it off the one in use. */
    cursor: Schema.NullOr(Schema.String),
  }),
  message: TimePickerMessage,
  reads: { prefs: ConsoleKey },
  restore: (model) => ({ ...model, open: false, edited: false }),
}).make({
  init: () => ({
    open: false,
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
    // The list is one tab stop; the arrows, Home and End move it, and focus with it.
    PressedPresetKey: ($, { range, key }) => {
      const presets = offeredPresets(currentPreset(timeOf($.props.route)));
      const at = presets.findIndex((p) => p.value === range);
      const to = ListNavigation.target(key, {
        at,
        last: presets.length - 1,
        orientation: 'vertical',
        loop: 'none',
      });
      const next = presets[to ?? at];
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
    // Offered on a window of its own (a chart zoomed into, a custom range): twice as wide around it.
    ClickedZoomOut: ($) => {
      const time = timeOf($.props.route);
      return $.evolve({ open: false }).run(
        Router.patchSearch(TimedRoute, $.props.route, zoomOut(resolveWindow(time, time.to ?? 0)), {
          history: 'push',
        }).pipe(Command.asNoop),
      );
    },
    PickedRefresh: ($, { refreshMs }) =>
      $.send(ConsoleKey, ConsoleMessage.ChangedPrefs({ prefs: { ...$.reads.prefs, refreshMs } })),
  },
  view: (h, model) => {
    const { utc, refreshMs } = h.reads.prefs;
    const time = timeOf(h.props.route);
    const current = currentPreset(time);
    const described = describeTime(time, utc);
    const changed = (current ?? 'custom') !== DEFAULT_RANGE;
    const label = `Time range: ${described}`;
    // The list's one tab stop: where the arrows left it, or the preset in use, or the first.
    const presets = offeredPresets(current);
    const stop =
      presets.find((p) => p.value === model.cursor)?.value ??
      presets.find((p) => p.value === current)?.value ??
      presets[0]!.value;
    const title = `Time range · ${utc ? 'UTC' : 'local time'}`;
    const body = (initialFocus: View.Part<string, []>) => [
      h.div.key('label').class('menu-label').attr('aria-hidden', 'true').children(title),
      presetList(h, presets, current, stop, initialFocus),
      h.div.key('sep').class('menu-sep'),
      customRange(h, model, utc, current === null),
      h.div.key('sep-2').class('menu-sep'),
      h.div
        .key('prefs')
        .class('range-prefs')
        .children(
          h.label.class('range-pref').children(
            h.span('Times in UTC'),
            h.input
              .class('toggle')
              .attrs({ type: 'checkbox', role: 'switch' })
              .checked(utc)
              .on('change', ({ checked }) => TimePickerMessage.ToggledUtc({ utc: checked })),
          ),
          h.div.class('range-pref').children(
            h.span('Refresh'),
            Segments(h, {
              label: 'Refresh every',
              value: String(refreshMs),
              choices: REFRESH_INTERVALS.map((r) => ({ value: String(r.value), label: r.label })),
              onPick: (value) =>
                TimePickerMessage.PickedRefresh({
                  refreshMs: REFRESH_INTERVALS.find((r) => String(r.value) === value)?.value ?? 0,
                }),
            }),
          ),
        ),
    ];
    if (h.props.phone) {
      return PhoneSheet(h, {
        key: 'sheet',
        open: model.open,
        onOpen: TimePickerMessage.RequestedOpenPicker(),
        onClose: TimePickerMessage.RequestedClosePicker(),
        typing: true,
        holds: (sheet) => [
          sheet.title(h.h2.class('sr-only')).children('Time range'),
          sheet.content(h.div.class('psheet-body range-body')).children(body(sheet.initialFocus)),
        ],
        view: (sheet, panel) =>
          h.div.class('contents').children(
            sheet
              .trigger(
                h.button.class('btn').attrs({
                  type: 'button',
                  'data-variant': 'icon',
                  'aria-label': label,
                  'data-changed': changed ? '' : undefined,
                }),
              )
              .children(Icon(h, 'calendar')),
            panel,
          ),
      });
    }
    return Popover(h, {
      key: 'popover',
      props: { open: model.open, align: 'end', side: 'bottom', sideOffset: 6, collisionPadding: 8 },
      onEmit: {
        RequestedOpen: () => TimePickerMessage.RequestedOpenPicker(),
        RequestedClose: () => TimePickerMessage.RequestedClosePicker(),
        Settled: () => undefined,
      },
      view: (popover) =>
        h.div.class('contents').children(
          popover
            .trigger({
              element: h.button.class('btn').attrs({
                type: 'button',
                'data-variant': 'link',
                'data-size': 's',
                'aria-label': label,
                title: described,
                'data-changed': changed ? '' : undefined,
              }),
            })
            .children(
              Icon(h, 'calendar'),
              h.span.class('tb-label tabular').children(described),
              Icon(h, 'chevron-down', 's'),
            ),
          popover
            .portal(h.div)
            ?.children(
              popover
                .positioner(h.div)
                .children(
                  popover
                    .popup(h.div.class('pop range-pop range-body').onMount(HoldsKeys()))
                    .children(
                      popover.title(h.h2.class('sr-only')).children('Time range'),
                      body(popover.initialFocus),
                    ),
                ),
            ),
        ),
    });
  },
});

/** The preset the window is, or `null` for a range of its own. */
const currentPreset = (time: TimeSearch): string | null =>
  time.range ?? (time.from !== undefined && time.to !== undefined ? null : DEFAULT_RANGE);

/**
 * The presets, the one in use checked: one tab stop (`stop`), which the picker focuses as it opens;
 * the arrow keys, Home and End move along the list, and Enter or Space applies.
 */
const presetList = (
  h: Html.H<Message>,
  presets: typeof RANGE_PRESETS,
  current: string | null,
  stop: string,
  initialFocus: View.Part<string, []>,
) =>
  h.div
    .key('presets')
    .attrs({ role: 'listbox', 'aria-label': 'Time range' })
    .children(
      presets.map((p) => {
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
              ListNavigation.isKey(key, 'vertical')
                ? TimePickerMessage.PressedPresetKey({ range: p.value, key: key.key })
                : undefined,
            { preventDefault: true },
          )
          .children(
            h.span.class('flex-1 truncate').children(p.label),
            p.value === current ? Icon(h, 'check') : null,
          );
        return p.value === stop ? initialFocus(button) : button;
      }),
    );

/** The custom range: its two ends, what's wrong with them, and Apply. */
const customRange = (
  h: Html.H<Message>,
  model: Model & { readonly edited: boolean },
  utc: boolean,
  /** The window shown is a range of its own. */
  absolute: boolean,
) => {
  const from = endOf(model.fromDay, model.fromTime, utc);
  const to = endOf(model.toDay, model.toTime, utc);
  const backwards = from !== undefined && to !== undefined && from >= to;
  return h.form
    .key('custom')
    .class('range-custom')
    .on('submit', TimePickerMessage.SubmittedCustomRange())
    .children(
      h.div.class('menu-label').children('Custom'),
      endFields(h, model, 'from', 'From'),
      endFields(h, model, 'to', 'To'),
      backwards
        ? h.p.class('field-error').attr('role', 'alert').children('The start is after the end.')
        : null,
      h.div.class('range-apply').children(
        absolute
          ? Button(h, { variant: 'link', size: 's', icon: 'zoom-out' })
              .on('click', TimePickerMessage.ClickedZoomOut())
              .children('Zoom out')
          : null,
        // Quiet until the range is changed: with the window as it is, the presets are what's being picked.
        Button(h, {
          variant: model.edited ? 'primary' : undefined,
          size: 's',
          type: 'submit',
          disabled: from === undefined || to === undefined || backwards,
        }).children('Apply'),
      ),
    );
};

/**
 * One end of the custom range: its day and its time on a 24-hour clock, as text fields that keep
 * what's typed. The kit's day and time fields put back their last value when what's typed doesn't
 * read, which left a "99:99" looking accepted; here it stays, marked, with what's wanted under it.
 */
const endFields = (h: Html.H<Message>, model: Model, end: 'from' | 'to', label: string) => {
  const problem = problemOf(model, end);
  const errorId = `time-range-${end}-error`;
  const field = (name: RangeField, part: string, valid: boolean, placeholder: string) =>
    h.input
      .key(name)
      .class('ctl tabular')
      .attrs({
        type: 'text',
        'data-size': 's',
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
    .class('range-row')
    .attrs({ role: 'group', 'aria-label': label })
    .children(
      h.span.attr('aria-hidden', 'true').children(label),
      field(day, 'day', dayOf(model[day]) !== undefined, 'yyyy-mm-dd'),
      field(time, 'time', clockOf(model[time]) !== undefined, 'hh:mm'),
      problem === undefined ? null : h.p.id(errorId).class('field-error range-problem').children(problem),
    );
};
