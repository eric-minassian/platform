/** Focus the console handles itself: what Tab reaches, keeping it in a sheet, and giving focus back. */
import { Effect } from 'effect';

/** What Tab reaches, before whether it's shown. */
export const TABBABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * What Tab reaches in `root`, itself included, in order: shown, and not in an inert part (a closing dialog).
 */
export const tabbablesIn = (root: HTMLElement | Element): HTMLElement[] =>
  [root, ...root.querySelectorAll(TABBABLE)]
    .filter((el): el is HTMLElement => el instanceof HTMLElement && el.matches(TABBABLE))
    .filter((el) => el.tabIndex >= 0 && el.getClientRects().length > 0 && el.closest('[inert]') === null);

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
        const to = target();
        if (to != null) focusOn(to);
      }
      resume(Effect.void);
    });
    return Effect.sync(() => cancelAnimationFrame(frame));
  });

/**
 * Focus to `target`, which what a dialog confirmed has made: two frames on, once the dialog has given
 * focus back to what opened it.
 */
export const focusMade = (target: () => HTMLElement | null): Effect.Effect<void> =>
  Effect.suspend(() => {
    if (globalThis.document === undefined) return Effect.void;
    const frame = Effect.callback<void>((resume) => {
      const id = requestAnimationFrame(() => resume(Effect.void));
      return Effect.sync(() => cancelAnimationFrame(id));
    });
    return frame.pipe(
      Effect.andThen(frame),
      Effect.andThen(Effect.sync(() => target()?.focus({ preventScroll: true }))),
    );
  });

/**
 * Focus to the first control of `part`, from a bar of queued changes that's gone or about to go: the
 * bar gives it up before it closes, or the page would put it wherever the bar was.
 */
export const focusFromBar = (part: () => Element | null | undefined): Effect.Effect<void> =>
  Effect.suspend(() => {
    if (globalThis.document === undefined) return Effect.void;
    const control = () => {
      const at = part();
      return at == null ? null : tabbablesIn(at)[0];
    };
    if (document.activeElement?.closest('.changebar') == null) return focusBack(document, control);
    control()?.focus({ preventScroll: true });
    return Effect.void;
  });

/**
 * Tab and Shift+Tab go round inside `root`, a sheet over the page. In the bubble phase, after a menu
 * open in it has handled its own Tab. Returns what stops it.
 */
export const trapTab = (root: HTMLElement): (() => void) => {
  const document = root.ownerDocument;
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Tab' || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey)
      return;
    const items = tabbablesIn(root);
    const first = items[0];
    const last = items.at(-1);
    if (first === undefined || last === undefined) return;
    const active = document.activeElement;
    const outside = active === null || !root.contains(active) || active === root;
    const to = event.shiftKey
      ? outside || active === first
        ? last
        : undefined
      : outside || active === last
        ? first
        : undefined;
    if (to === undefined) return;
    event.preventDefault();
    to.focus();
  };
  document.addEventListener('keydown', onKeyDown);
  return () => document.removeEventListener('keydown', onKeyDown);
};

/** Focus on a heading, to be read out and to start Tab from: focusable by script only, drawn with no ring. */
export const focusHeading = (heading: HTMLElement) => {
  heading.setAttribute('tabindex', '-1');
  heading.focus({ preventScroll: true });
};

/** Focus on a control or, where there's none to have it, a heading. */
export const focusOn = (target: HTMLElement) => {
  if (target.matches('h1, h2, h3')) focusHeading(target);
  else target.focus({ preventScroll: true });
};
