/**
 * When a cron runs, as people say it: its schedule in words, and the runs ahead. A schedule is five
 * cron fields in the time zone its config gives (UTC without one), or `rate(…)`, which counts from
 * when it was deployed, so when it next runs isn't known.
 */
import { isRateExpression } from '@ericminassian/platform-core';
import { Cron, Result } from 'effect';

const DAYS = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'];
const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

const every = (n: number, unit: string) => (n === 1 ? `Every ${unit}` : `Every ${n} ${unit}s`);
const number = (field: string) => (/^\d+$/.test(field) ? Number(field) : undefined);
const step = (field: string) => (field === '*' ? 1 : number(/^\*\/(\d+)$/.exec(field)?.[1] ?? ''));

const dayOf = (field: string): number | undefined => {
  const n = number(field);
  if (n !== undefined) return n <= 7 ? n % 7 : undefined;
  const at = DAY_NAMES.indexOf(field.toLowerCase());
  return at === -1 ? undefined : at;
};

/** Which days, for a schedule that says no more than the weekday or the day of the month. */
const daysOf = (dom: string, month: string, dow: string): string | undefined => {
  if (month !== '*') return undefined;
  if (dom === '*' && dow === '*') return 'Every day';
  if (dom === '*') {
    if (dow === '1-5') return 'Weekdays';
    const day = dayOf(dow);
    return day === undefined ? undefined : DAYS[day];
  }
  const date = number(dom);
  return dow === '*' && date !== undefined ? `Day ${date} of each month` : undefined;
};

/** `0 7 * * *` as "Every day at 07:00 UTC"; one with more to it as it's written. */
export const scheduleWords = (schedule: string, timezone = 'UTC'): string => {
  const text = schedule.trim();
  if (isRateExpression(text)) {
    const [, n, unit] = /(\d+)\s+(minute|hour|day)/.exec(text)!;
    return every(Number(n), unit!);
  }
  const written = `${text} ${timezone}`;
  const [min, hour, dom, month, dow] = text.split(/\s+/);
  if (
    min === undefined ||
    hour === undefined ||
    dom === undefined ||
    month === undefined ||
    dow === undefined
  )
    return written;
  const days = daysOf(dom, month, dow);
  if (days === undefined) return written;
  const at = number(min);
  const minutes = step(min);
  if (days === 'Every day' && hour === '*' && minutes !== undefined) return every(minutes, 'minute');
  const hours = step(hour);
  if (days === 'Every day' && at !== undefined && hours !== undefined)
    return at === 0 ? every(hours, 'hour') : `${every(hours, 'hour')} at :${String(at).padStart(2, '0')}`;
  const on = number(hour);
  return at === undefined || on === undefined
    ? written
    : `${days} at ${String(on).padStart(2, '0')}:${String(at).padStart(2, '0')} ${timezone}`;
};

/** The next runs of a schedule after `now`, soonest first; none for `rate(…)`. */
export const runsAhead = (
  schedule: string,
  timezone: string | undefined,
  now: number,
  count: number,
): ReadonlyArray<number> => {
  const cron = Cron.parse(schedule, timezone ?? 'UTC');
  if (Result.isFailure(cron)) return [];
  const out: number[] = [];
  let at = new Date(now);
  while (out.length < count) {
    at = Cron.next(cron.success, at);
    out.push(at.getTime());
  }
  return out;
};

/** The schedule's runs from `from` up to `to`, `most` of them at most. */
export const runsBetween = (
  schedule: string,
  timezone: string | undefined,
  from: number,
  to: number,
  most: number,
): ReadonlyArray<number> => {
  const ahead = runsAhead(schedule, timezone, from - 1, most);
  return ahead.filter((at) => at <= to);
};

/** How far ahead a moment is: "in 15h", "in 3d". */
export const aheadText = (at: number, now: number): string => {
  const minutes = Math.round((at - now) / 60_000);
  if (minutes < 60) return `in ${Math.max(1, minutes)}m`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `in ${hours}h` : `in ${Math.round(hours / 24)}d`;
};
