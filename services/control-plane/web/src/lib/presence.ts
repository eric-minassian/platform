/**
 * Whether someone is looking: a console tab left open shouldn't keep asking
 * the API for figures nobody reads. Auto-refresh and windows that move with
 * now stop while the tab is hidden or after 10 minutes without input, and
 * catch up on the next input, focus or return to the tab.
 */

export const IDLE_AFTER_MS = 10 * 60_000;

const INPUT_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'focus'] as const;

let lastInput = Date.now();
let hidden = false;
let listening = false;
const returns = new Set<() => void>();

function returned(): void {
  for (const callback of returns) callback();
}

function onInput(): void {
  const wasIdle = Date.now() - lastInput > IDLE_AFTER_MS;
  lastInput = Date.now();
  if (wasIdle) returned();
}

function onVisibility(): void {
  const nowHidden = document.visibilityState !== 'visible';
  if (nowHidden === hidden) return;
  hidden = nowHidden;
  if (!hidden) {
    // Coming back to the tab counts as input.
    lastInput = Date.now();
    returned();
  }
}

function listen(): void {
  if (listening || typeof window === 'undefined') return;
  listening = true;
  hidden = document.visibilityState !== 'visible';
  for (const type of INPUT_EVENTS) window.addEventListener(type, onInput, { capture: true, passive: true });
  document.addEventListener('visibilitychange', onVisibility);
}

/** True while the tab is hidden or nobody has touched it for `IDLE_AFTER_MS`. */
export function isAway(): boolean {
  listen();
  return document.visibilityState !== 'visible' || Date.now() - lastInput > IDLE_AFTER_MS;
}

/** Calls `onReturn` when someone comes back to the tab, or touches it after being idle. */
export function onReturn(callback: () => void): () => void {
  listen();
  returns.add(callback);
  return () => {
    returns.delete(callback);
  };
}
