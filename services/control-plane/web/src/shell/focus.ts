/** Focus the shell handles itself: what Tab reaches (the drawers' order, the phone's sheet), and giving focus back. */
import { Effect } from 'effect';

const TABBABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** What Tab reaches inside `root`, in order: shown, and not in an inert part (a closing dialog). */
export const tabbablesIn = (root: ParentNode): HTMLElement[] =>
  [...root.querySelectorAll<HTMLElement>(TABBABLE)].filter(
    (el) => el.tabIndex >= 0 && el.getClientRects().length > 0 && el.closest('[inert]') === null,
  );

/**
 * Focus to `target` as something closes, a frame on, once the render that closed it has committed
 * and what was behind it has lost `inert`. Only when focus went with it: to the page's body, onto
 * something now inert (a closing dialog, the phone's sheet), or still inside `from`. Focus that
 * something else has taken since (the palette's field) stays.
 */
export const focusBack = (
  document: Document,
  target: () => HTMLElement | null | undefined,
  from?: Element,
): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    const frame = requestAnimationFrame(() => {
      const active = document.activeElement;
      if (
        active === null ||
        active === document.body ||
        active.closest('[inert]') !== null ||
        (from?.contains(active) ?? false)
      ) {
        target()?.focus({ preventScroll: true });
      }
      resume(Effect.void);
    });
    return Effect.sync(() => cancelAnimationFrame(frame));
  });
