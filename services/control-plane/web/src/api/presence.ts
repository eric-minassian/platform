/**
 * Whether someone is looking: a console tab left open shouldn't keep asking
 * the API for figures nobody reads. The query cache takes this as its
 * `Visibility`: while the tab is hidden or nobody has touched it for ten
 * minutes, polls and auto-refresh stop; on the next input, focus or return to
 * the tab, whatever went stale is read again.
 */
import { Effect, Layer } from 'effect';
import { Query } from 'effect/ui';

export const IDLE_AFTER_MS = 10 * 60_000;

const INPUT_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'focus'] as const;

/**
 * The rule, apart from the browser: present while visible and touched within `IDLE_AFTER_MS`. The
 * browser tells it of input, of the tab's visibility changing, and asks it to look again now and then.
 */
export const makePresence = (host: { readonly now: () => number; readonly visible: () => boolean }) => {
  let lastInput = host.now();
  const present = () => host.visible() && host.now() - lastInput <= IDLE_AFTER_MS;
  const signal = Query.makeSignal(present());
  return {
    signal: signal as Query.Signal,
    input: () => {
      lastInput = host.now();
      signal.set(present());
    },
    // Coming back to the tab counts as input.
    visibility: () => {
      if (host.visible()) lastInput = host.now();
      signal.set(present());
    },
    // Idleness has no event: the browser looks once in a while.
    check: () => signal.set(present()),
  };
};

/** `Query.Visibility` for the browser: the document is visible and was touched lately. Elsewhere, always present. */
export const PresenceLive: Layer.Layer<never> = Layer.effect(
  Query.Visibility,
  Effect.gen(function* () {
    if (typeof document === 'undefined' || typeof window === 'undefined') return Query.makeSignal(true);
    const presence = makePresence({ now: Date.now, visible: () => document.visibilityState === 'visible' });
    const onInput = presence.input;
    const onVisibility = presence.visibility;
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        for (const type of INPUT_EVENTS)
          window.addEventListener(type, onInput, { capture: true, passive: true });
        document.addEventListener('visibilitychange', onVisibility);
        return window.setInterval(presence.check, 30_000);
      }),
      (timer) =>
        Effect.sync(() => {
          window.clearInterval(timer);
          for (const type of INPUT_EVENTS) window.removeEventListener(type, onInput, { capture: true });
          document.removeEventListener('visibilitychange', onVisibility);
        }),
    );
    return presence.signal;
  }),
);
