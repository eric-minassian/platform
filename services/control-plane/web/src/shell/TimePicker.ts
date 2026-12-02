/**
 * The page's time window: presets from 15 minutes to 30 days, a custom range
 * to the minute, times in UTC, zoom out and back to 24 hours. It writes the
 * URL, so a link and Back keep the window.
 *
 * `atLeast`: the view reads at least this span (Retention's cohorts). The
 * picker then offers only spans that long, says why, and while the chosen
 * window is shorter, shows the span the view reads as the one picked.
 */
import { Clock, Schema } from 'effect';
import { Command, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Popover } from 'effect/ui/kit';
import {
  DEFAULT_RANGE,
  describeTime,
  RANGE_PRESETS,
  rangeLabel,
  rangeMs,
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

export const AtLeastSchema = Schema.Struct({
  range: Schema.String,
  presets: Schema.Array(Schema.String),
  reason: Schema.String,
});

/** A `datetime-local` value (`2026-11-28T14:30`) for an instant, in local time or UTC. */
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

/** What time it is: the custom range starts from the window shown, which needs now. */
const ReadClock = Command.make('ReadClock', {}, () => Clock.currentTimeMillis);

const TimePickerMessage = UiSchema.TaggedEnum({
  RequestedOpenPicker: {},
  RequestedClosePicker: {},
  CompletedReadClock: { now: Schema.Finite },
  ClickedPreset: { range: Schema.String },
  UpdatedFrom: { value: Schema.String },
  UpdatedTo: { value: Schema.String },
  SubmittedCustomRange: {},
  ToggledUtc: { utc: Schema.Boolean },
  ClickedZoomOut: { now: Schema.Finite },
  ClickedReset: {},
});

export const TimePicker = Html.component({
  name: 'TimePicker',
  props: Schema.Struct({
    route: TimedRoute,
    atLeast: Schema.optional(AtLeastSchema),
  }),
  model: Schema.Struct({
    open: Schema.Boolean,
    from: Schema.String,
    to: Schema.String,
    today: Schema.String,
  }),
  message: TimePickerMessage,
  reads: { prefs: ConsoleKey },
  restore: (model) => ({ ...model, open: false }),
}).make({
  init: () => ({ open: false, from: '', to: '', today: '' }),
  update: {
    RequestedOpenPicker: ($) =>
      $.evolve({ open: true }).run(
        ReadClock.make().pipe(Command.map((now) => TimePickerMessage.CompletedReadClock({ now }))),
      ),
    RequestedClosePicker: ($) => $.evolve({ open: false }),
    // The custom range starts from what the view shows: the span it reads, when that's longer.
    CompletedReadClock: ($, { now }) => {
      const utc = $.reads.prefs.utc;
      const window = resolveWindow(timeOf($.props.route), now);
      const least = $.props.atLeast ? (rangeMs($.props.atLeast.range) ?? 0) : 0;
      const from = window.to - window.from < least ? window.to - least : window.from;
      return $.evolve({
        from: toInput(from, utc),
        to: toInput(window.to, utc),
        today: toInput(now, utc).slice(0, 10),
      });
    },
    ClickedPreset: ($, { range }) =>
      $.evolve({ open: false }).run(
        Router.patchSearch(TimedRoute, $.props.route, { range, from: undefined, to: undefined }).pipe(
          Command.asNoop,
        ),
      ),
    UpdatedFrom: ($, { value }) => $.evolve({ from: value }),
    UpdatedTo: ($, { value }) => $.evolve({ to: value }),
    SubmittedCustomRange: ($) => {
      const utc = $.reads.prefs.utc;
      const from = fromInput($.model.from, utc);
      const to = fromInput($.model.to, utc);
      if (!(Number.isFinite(from) && Number.isFinite(to) && from < to)) return $.model;
      return $.evolve({ open: false }).run(
        Router.patchSearch(TimedRoute, $.props.route, zoomTo(from, to), { history: 'push' }).pipe(
          Command.asNoop,
        ),
      );
    },
    // The typed range keeps its instants; only how they read changes.
    ToggledUtc: ($, { utc }) => {
      const was = $.reads.prefs.utc;
      const from = fromInput($.model.from, was);
      const to = fromInput($.model.to, was);
      return $.evolve({
        from: Number.isFinite(from) ? toInput(from, utc) : $.model.from,
        to: Number.isFinite(to) ? toInput(to, utc) : $.model.to,
      }).send(ConsoleKey, ConsoleMessage.ChangedPrefs({ prefs: { ...$.reads.prefs, utc } }));
    },
    ClickedZoomOut: ($, { now }) =>
      $.run(
        Router.patchSearch(TimedRoute, $.props.route, zoomOut(resolveWindow(timeOf($.props.route), now)), {
          history: 'push',
        }).pipe(Command.asNoop),
      ),
    ClickedReset: ($) =>
      $.run(
        Router.patchSearch(TimedRoute, $.props.route, {
          range: undefined,
          from: undefined,
          to: undefined,
        }).pipe(Command.asNoop),
      ),
  },
  view: (h, model) => {
    const utc = h.reads.prefs.utc;
    const time = timeOf(h.props.route);
    const absolute = time.from !== undefined && time.to !== undefined;
    const atLeast = h.props.atLeast;
    const least = atLeast ? (rangeMs(atLeast.range) ?? 0) : 0;
    const span =
      time.from !== undefined && time.to !== undefined
        ? time.to - time.from
        : (rangeMs(time.range ?? DEFAULT_RANGE) ?? 0);
    const widened = atLeast && span < least ? atLeast : undefined;
    const presets = atLeast
      ? atLeast.presets.map((value) => ({ value, label: rangeLabel(value) }))
      : RANGE_PRESETS;
    const current = widened ? widened.range : (time.range ?? (absolute ? null : DEFAULT_RANGE));
    const described = widened ? rangeLabel(widened.range) : describeTime(time, utc);
    const customFrom = fromInput(model.from, utc);
    const customTo = fromInput(model.to, utc);
    const customValid = Number.isFinite(customFrom) && Number.isFinite(customTo) && customFrom < customTo;
    return h.div.class('flex items-center gap-1').children(
      absolute
        ? [
            IconButton(h, { icon: 'zoom-out', label: 'Zoom out' })
              .key('zoom-out')
              .on('click', TimePickerMessage.ClickedZoomOut({ now: time.to ?? 0 })),
            IconButton(h, { icon: 'close', label: 'Back to the last 24 hours' })
              .key('reset')
              .on('click', TimePickerMessage.ClickedReset()),
          ]
        : null,
      Popover(h, {
        props: { open: model.open, align: 'end', side: 'bottom', sideOffset: 4 },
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
                  'aria-label': `Time range: ${described}`,
                }),
              })
              .children(
                Icon(h, 'calendar'),
                h.span
                  .class('tabular md:hidden')
                  .children(widened ? rangeShort(widened.range) : shortTime(time, utc)),
                h.span.class('tabular max-md:hidden').children(described),
                Icon(h, 'angle-down', 's'),
              ),
            popover.portal(h.div)?.children(
              popover.positioner(h.div).children(
                popover.popup(h.div.class('pop p-0 max-w-none')).children(
                  popover.title(h.h2.class('sr-only')).children('Time range'),
                  h.div.class('flex flex-col sm:flex-row').children(
                    h.div.class('grid content-start gap-px p-1 sm:w-52').children(
                      atLeast === undefined
                        ? null
                        : h.p
                            .id(h.id('at-least'))
                            .class('t-secondary t-small px-2 pb-2 pt-1')
                            .children(atLeast.reason),
                      h.div
                        .attrs({
                          role: 'listbox',
                          'aria-label': 'Time range',
                          // Why only these spans are offered (Retention reads at least 8 weeks).
                          'aria-describedby': atLeast === undefined ? undefined : h.id('at-least'),
                        })
                        .children(
                          presets.map((p) =>
                            h.button
                              .key(p.value)
                              .class('menu-item')
                              .attrs({
                                type: 'button',
                                role: 'option',
                                'aria-selected': p.value === current ? 'true' : 'false',
                              })
                              .on('click', TimePickerMessage.ClickedPreset({ range: p.value }))
                              .children(
                                h.span.class('flex-1').children(p.label),
                                h.span.class('mono t-secondary text-[12px]').children(rangeShort(p.value)),
                                p.value === current ? Icon(h, 'check', 's') : h.span.class('w-3'),
                              ),
                          ),
                        ),
                    ),
                    h.form
                      .class('grid content-start gap-3 border-t p-3 sm:w-72 sm:border-t-0 sm:border-l')
                      .on('submit', TimePickerMessage.SubmittedCustomRange())
                      .children(
                        h.p
                          .class('t-small font-semibold t-secondary')
                          .children(`Custom range${utc ? ' (UTC)' : ''}`),
                        h.label.class('field').children(
                          h.span.class('field-hint').children('From'),
                          h.input
                            .class('ctl')
                            .attrs({ type: 'datetime-local', step: '60', max: model.to || undefined })
                            .value(model.from)
                            .on('input', ({ value }) => TimePickerMessage.UpdatedFrom({ value })),
                        ),
                        h.label.class('field').children(
                          h.span.class('field-hint').children('To'),
                          h.input
                            .class('ctl')
                            .attrs({ type: 'datetime-local', step: '60', min: model.from || undefined })
                            .value(model.to)
                            .on('input', ({ value }) => TimePickerMessage.UpdatedTo({ value })),
                        ),
                        Button(h, { variant: 'primary', type: 'submit', disabled: !customValid }).children(
                          'Apply range',
                        ),
                      ),
                  ),
                  h.label.class('flex items-center justify-between gap-3 border-t px-3 py-2.5').children(
                    h.span('Show times in UTC'),
                    h.input
                      .class('toggle')
                      .attrs({ type: 'checkbox', role: 'switch' })
                      .checked(utc)
                      .on('change', ({ checked }) => TimePickerMessage.ToggledUtc({ utc: checked })),
                  ),
                ),
              ),
            ),
          ),
      }),
    );
  },
});
