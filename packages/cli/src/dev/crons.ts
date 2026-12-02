import { CronExpressionParser } from 'cron-parser';
import { Clock, Effect } from 'effect';

/**
 * Local stand-in for EventBridge Scheduler (the emulator creates schedules but
 * never fires them). Same expressions as plat.config.ts: 5-field cron in UTC
 * (or the cron's timezone) or `rate(n unit)`.
 */
export interface LocalCron {
  name: string;
  schedule: string;
  timezone?: string;
}

export function nextRun(cron: LocalCron, from = new Date()): Date {
  const rate = /^rate\(\s*(\d+)\s+(minute|minutes|hour|hours|day|days)\s*\)$/.exec(cron.schedule.trim());
  if (rate) {
    const unit = rate[2]!.startsWith('minute')
      ? 60_000
      : rate[2]!.startsWith('hour')
        ? 3_600_000
        : 86_400_000;
    return new Date(from.getTime() + Number(rate[1]) * unit);
  }
  return CronExpressionParser.parse(cron.schedule, { currentDate: from, tz: cron.timezone ?? 'UTC' })
    .next()
    .toDate();
}

export interface CronScheduler {
  next(name: string): Date | undefined;
}

/**
 * Fires each cron at its times for as long as the current scope: a fiber per
 * cron, sleeping until its next run. `fire` reports its own failures; a run
 * that fails doesn't stop the next.
 */
export const forkCrons = Effect.fn('forkCrons')(function* (
  crons: LocalCron[],
  fire: (name: string) => Effect.Effect<void>,
) {
  const nexts = new Map<string, Date>();
  for (const c of crons) {
    // Can't throw past the first run: the same expression already parsed when it was armed.
    const at = Effect.map(Clock.currentTimeMillis, (now) => {
      const next = nextRun(c, new Date(now));
      nexts.set(c.name, next);
      return { now, next };
    });
    nexts.set(c.name, nextRun(c, new Date(yield* Clock.currentTimeMillis)));
    yield* Effect.gen(function* () {
      const { now, next } = yield* at;
      yield* Effect.sleep(next.getTime() - now);
      yield* fire(c.name);
    }).pipe(Effect.forever, Effect.forkScoped);
  }
  const scheduler: CronScheduler = { next: (name) => nexts.get(name) };
  return scheduler;
});
