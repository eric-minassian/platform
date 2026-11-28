/**
 * Frustration signals, the only clicks the agent reports (no autocapture):
 *
 * - a rage click is 3 clicks, each within 30 px and 1 s of the one before
 *   (PostHog's rule); a longer burst counts once;
 * - a dead click is a click on a link, button or `[role=button]` after which
 *   nothing happens for 1 s: no DOM change, navigation, request, scroll or
 *   form submit. Clicks that open another tab or a download don't count.
 */
import type { AgentEnv, ElementLike } from './env.ts';

export const RAGE_CLICKS = 3;
export const RAGE_PX = 30;
export const RAGE_MS = 1_000;
export const DEAD_MS = 1_000;

const INTERACTIVE = 'a,button,[role=button]';

/** A CSS selector for an element, as web-vitals' attribution builds them: `main>ul.todos>li#t1`. */
export function selectorOf(el: ElementLike | null | undefined): string {
  let sel = '';
  for (let depth = 0; el && el.nodeType === 1 && depth < 5; depth++) {
    const classes = el.classList ? Array.from(el.classList).slice(0, 3) : [];
    const part = `${el.localName ?? ''}${el.id ? `#${el.id}` : classes.length ? `.${classes.join('.')}` : ''}`;
    sel = sel ? `${part}>${sel}` : part;
    if (el.id || sel.length > 100) break;
    el = el.parentElement;
  }
  return sel;
}

export interface ClickLike {
  readonly target?: unknown;
  readonly clientX: number;
  readonly clientY: number;
  readonly button?: number;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly shiftKey?: boolean;
  readonly altKey?: boolean;
}

export interface ClickWatcher {
  click(event: ClickLike): void;
  /** Something happened in the page (a request, navigation, scroll, submit): a pending click wasn't dead. */
  activity(): void;
}

export function watchClicks(
  env: Pick<AgentEnv, 'now' | 'setTimeout' | 'clearTimeout' | 'watchMutations'>,
  onRage: (selector: string) => void,
  onDead: (selector: string) => void,
): ClickWatcher {
  let burst: Array<{ x: number; y: number; t: number }> = [];
  let pending: { timer: unknown; stop: () => void } | undefined;

  const settle = () => {
    if (!pending) return;
    env.clearTimeout(pending.timer);
    pending.stop();
    pending = undefined;
  };

  return {
    activity: settle,
    click(e) {
      const el = e.target as ElementLike | null | undefined;
      const t = env.now();
      const last = burst[burst.length - 1];
      if (
        last &&
        t - last.t < RAGE_MS &&
        Math.abs(e.clientX - last.x) + Math.abs(e.clientY - last.y) < RAGE_PX
      )
        burst.push({ x: e.clientX, y: e.clientY, t });
      else burst = [{ x: e.clientX, y: e.clientY, t }];
      if (burst.length === RAGE_CLICKS) onRage(selectorOf(el));

      // One check at a time: clicking a dead button again is the same dead click (or a rage click).
      if (pending || e.button || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      const target = el?.closest?.(INTERACTIVE);
      if (!target) return;
      const href = target.getAttribute?.('href');
      if (
        target.localName === 'a' &&
        (target.getAttribute?.('target') === '_blank' ||
          (target.getAttribute?.('download') ?? null) !== null ||
          (href && /^(mailto|tel|sms):/i.test(href)))
      )
        return;
      const stop = env.watchMutations(settle);
      pending = {
        stop,
        timer: env.setTimeout(() => {
          settle();
          onDead(selectorOf(target));
        }, DEAD_MS),
      };
    },
  };
}
