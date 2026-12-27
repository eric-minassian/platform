import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { Story } from 'effect/ui/testing';
import type { ApiStatus } from '../api/ApiActivity.ts';
import { FocusPage, RetryKey, RetryMessage } from '../ui/Retry.ts';
import { ReadsNotice, ReadsNoticeMessage } from './ReadsNotice.ts';

const failing: ApiStatus = {
  busy: false,
  failing: 'server',
  dataFrom: null,
  reached: true,
  reads: [
    { name: 'Traffic', why: 'server' },
    { name: 'Routes', why: 'server' },
  ],
};
const clear: ApiStatus = { ...failing, failing: null, reads: [] };

/** The list open on two failed reads, Retry pressed and its reads answered while others still load. */
const retried = Effect.gen(function* () {
  const s = (yield* Story.make(ReadsNotice, { status: failing })).shared(RetryKey, false);
  s.send(ReadsNoticeMessage.Showed()).send(ReadsNoticeMessage.RequestedOpen());
  s.send(ReadsNoticeMessage.ClickedRetry()).sent(RetryKey, RetryMessage.Pressed()).shared(RetryKey, true);
  s.props({ status: { ...failing, busy: true } });
  return s.shared(RetryKey, false);
});

describe('ReadsNotice', () => {
  it.effect('Retry keeps the list open while the reads go again, and waits for them to settle', () =>
    Effect.gen(function* () {
      const s = (yield* Story.make(ReadsNotice, { status: failing })).shared(RetryKey, false);
      expect(s.subscriptions).toContain('showed');
      s.send(ReadsNoticeMessage.Showed()).send(ReadsNoticeMessage.RequestedOpen());
      s.send(ReadsNoticeMessage.ClickedRetry()).sent(RetryKey, RetryMessage.Pressed());
      s.shared(RetryKey, true);
      expect(s.model).toMatchObject({ open: true, retry: 'asking', retried: failing });
      s.props({ status: { ...failing, busy: true } });
      s.shared(RetryKey, false);
      expect(s.model.retry).toBe('answered');
      // Nothing settles while reads are still loading.
      expect(s.subscriptions).not.toContain('settled');
    }),
  );

  it.effect('a Retry pressed on the page is waited for here too, and isn’t this list’s to speak of', () =>
    Effect.gen(function* () {
      const s = (yield* Story.make(ReadsNotice, { status: failing })).shared(RetryKey, true);
      s.send(ReadsNoticeMessage.ClickedRetry());
      s.shared(RetryKey, false);
      expect(s.model).toMatchObject({ retry: 'idle', retried: null, recovered: false });
    }),
  );

  it.effect('a Retry that leaves a read failing keeps the list open, with focus in it', () =>
    Effect.gen(function* () {
      const s = yield* retried;
      s.props({ status: { ...failing, reads: [{ name: 'Routes', why: 'server' }] } });
      expect(s.subscriptions).toContain('settled');
      s.send(ReadsNoticeMessage.SettledRetry()).expectNone();
      expect(s.model).toMatchObject({ open: true, retry: 'idle', retried: null, recovered: false });
    }),
  );

  it.effect('a Retry that loads every read closes the list as it was, and the page takes focus', () =>
    Effect.gen(function* () {
      const s = yield* retried;
      s.props({ status: clear });
      s.send(ReadsNoticeMessage.SettledRetry()).expectExact(FocusPage);
      // The list fades out showing what it showed; the control goes once it has.
      expect(s.model).toMatchObject({ open: false, retry: 'idle', retried: failing, recovered: true });
      expect(s.subscriptions).not.toContain('cleared');
      s.resolve(FocusPage, undefined);
      s.send(ReadsNoticeMessage.SettledPopover({ open: false }));
      expect(s.subscriptions).toContain('cleared');
      s.send(ReadsNoticeMessage.Cleared()).expectExact(FocusPage).resolve(FocusPage, undefined);
      expect(s.model).toMatchObject({ shown: false, retried: null, recovered: true });
      // Said until a read fails again.
      s.props({ status: failing });
      expect(s.subscriptions).toContain('failedAgain');
      s.send(ReadsNoticeMessage.FailedAgain());
      expect(s.model.recovered).toBe(false);
    }),
  );

  it.effect('reads that answer by themselves close a list left open, so the next failure opens closed', () =>
    Effect.gen(function* () {
      const s = (yield* Story.make(ReadsNotice, { status: failing })).shared(RetryKey, false);
      s.send(ReadsNoticeMessage.Showed()).send(ReadsNoticeMessage.RequestedOpen());
      s.props({ status: clear });
      expect(s.subscriptions).toContain('cleared');
      s.send(ReadsNoticeMessage.Cleared()).expectExact(FocusPage).resolve(FocusPage, undefined);
      expect(s.model).toMatchObject({ open: false, shown: false, recovered: false });
    }),
  );
});
