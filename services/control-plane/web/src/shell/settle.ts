/**
 * Where focus and the page's scroll go after a navigation. The router sees to
 * the window; the console's pages scroll inside their panel on a desktop
 * (`.frame-body`), and announce themselves by their heading, so it does both
 * itself.
 */
import { Effect, Schema, Stream } from 'effect';
import { Component, Mount } from 'effect/ui';
import { focusHeading, focusOn, TABBABLE, tabbablesIn } from '../ui/focus.ts';

/** An open layer over the page: focus in one stays there. A closing one is already inert. */
const OPEN_LAYER = '[role="dialog"], [role="alertdialog"], [role="menu"], [popover]';

/**
 * Places focus after a navigation, while it settles: from the commit until the first key or press,
 * the next navigation, or ten seconds. A new page's heading takes it (focusable by script only, and
 * drawn with no ring), which a screen reader reads out as where you are, and Tab goes on into the
 * page. It waits for the page to draw one, and takes focus back from a closing layer that returns it
 * to what opened it (⌘K, a switcher, the phone's sheet). Focus the page took for itself, or that a
 * dialog it opened holds, stays. Within a page (a tab, a filter, another of Settings' pages), only
 * the link `followed` gets it back, when the router let go of it.
 */
const settleFocus = (main: HTMLElement, newPage: boolean, followed: HTMLAnchorElement | undefined) =>
  Effect.callback<void>((resume) => {
    const document = main.ownerDocument;
    const place = () => {
      const active = document.activeElement;
      const inPage = active !== null && active !== main && main.contains(active);
      const inLayer = active?.closest(OPEN_LAYER) != null && active.closest('[inert]') === null;
      if (inPage || inLayer) return;
      if (newPage) {
        const heading = main.querySelector<HTMLElement>('h1');
        if (heading !== null) focusHeading(heading);
        return;
      }
      if (active !== null && active !== document.body && active !== main) return;
      if (followed?.isConnected) followed.focus({ preventScroll: true });
    };
    // The router moves focus once the navigation settles, and a closing dialog gives it back as it
    // goes: look again after each of those, and as the page draws.
    let pending: ReturnType<typeof setTimeout> | undefined;
    const placeSoon = () => {
      clearTimeout(pending);
      pending = setTimeout(place, 0);
    };
    const observer = new MutationObserver(place);
    const stop = () => {
      cleanup();
      resume(Effect.void);
    };
    const cleanup = () => {
      observer.disconnect();
      clearTimeout(pending);
      document.removeEventListener('focusout', placeSoon, true);
      document.removeEventListener('focusin', placeSoon, true);
      document.removeEventListener('keydown', stop, true);
      document.removeEventListener('pointerdown', stop, true);
    };
    observer.observe(document.body, { childList: true, subtree: true });
    document.addEventListener('focusout', placeSoon, true);
    document.addEventListener('focusin', placeSoon, true);
    document.addEventListener('keydown', stop, true);
    document.addEventListener('pointerdown', stop, true);
    place();
    return Effect.sync(cleanup);
  }).pipe(Effect.timeoutOption('10 seconds'));

/** A box around what has focus, and where it stood: which of its parent's children it was. */
interface Place {
  readonly box: Element;
  readonly parent: Element;
  readonly index: number;
  /** It held nothing else to press: the wrapper of a menu's button, a row of one link. */
  readonly alone: boolean;
}

/** One of many alike, whose next one takes its place. */
const ITEM = 'li, tr, article, [role="row"], [role="listitem"], [role="option"]';

const HEADING = 'h1, h2, h3';

/** What `box` has to press, itself included, leaving out the menus it could open. */
const controlsIn = (box: Element): number =>
  [box, ...box.querySelectorAll(TABBABLE)].filter(
    (el) => el.matches(TABBABLE) && el.closest('[popover]') === null,
  ).length;

/** Whether `box` is `control` and no more, as a menu's wrapper is, and not a field with its label. */
const isOnly = (control: HTMLElement, box: Element): boolean =>
  box.getBoundingClientRect().height <= control.getBoundingClientRect().height + 8;

/**
 * Keeps focus on the page when an action takes away what it was on, as someone would look for it:
 *
 * 1. The control drawn in its place, or the one beside it: Mute becomes Unmute, a filter's × goes.
 * 2. The next of a list, or the last, when its own item went: a deleted row.
 * 3. The heading of the smallest part it was in that's still there, which says where you are and
 *    where Tab goes on from: Resolve takes the header's buttons with it, a list has emptied.
 *
 * It's never what merely comes next on the page: that has nothing to do with what was pressed. Focus
 * someone put down themselves, by a press beside the controls, stays down.
 */
const keepFocus = (main: HTMLElement) =>
  Effect.callback<never>(() => {
    const document = main.ownerDocument;
    /** What focus was last on, the boxes around it from the inside out, and the layer they're in. */
    interface Held {
      readonly on: Element;
      readonly trail: ReadonlyArray<Place>;
      readonly layer: Element | null;
    }
    let held: Held | undefined;
    /** The last of them on the page itself: what a dialog or a menu was opened from. */
    let under: Held | undefined;
    const hold = (target: Element) => {
      const trail: Place[] = [];
      let alone = true;
      for (let box = target; box !== main;) {
        const parent = box.parentElement;
        if (parent === null) return;
        alone &&= controlsIn(box) <= 1;
        trail.push({ box, parent, index: [...parent.children].indexOf(box), alone });
        box = parent;
      }
      held = { on: target, trail, layer: target.closest(OPEN_LAYER) };
      if (held.layer === null) under = held;
    };
    const onFocusIn = ({ target }: Event) => {
      if (target instanceof Element) hold(target);
    };
    /** What takes focus in place of what's gone; undefined when nothing left says where that was. */
    const instead = (trail: ReadonlyArray<Place>): HTMLElement | undefined => {
      const from = trail.findIndex(({ parent }) => parent.isConnected);
      const gone = trail[from];
      if (gone === undefined) return undefined;
      const { box, parent, index, alone } = gone;
      const now = parent.children[Math.min(index, parent.children.length - 1)];
      if (now !== undefined && (alone || box.matches(ITEM))) {
        const controls = tabbablesIn(now);
        if (box.matches(ITEM) ? now.matches(ITEM) : controls.length === 1 && isOnly(controls[0]!, now))
          return controls[0];
      }
      for (const { parent: part } of trail.slice(from)) {
        const heading = part.querySelector<HTMLElement>(HEADING);
        // One drawn after the place heads something else.
        const heads =
          heading !== null &&
          (now === undefined ||
            now.contains(heading) ||
            (heading.compareDocumentPosition(now) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0);
        if (heads) return heading;
      }
      return undefined;
    };
    const place = () => {
      const active = document.activeElement;
      if (active !== null && active !== document.body) return;
      const layer = held?.layer;
      const open = layer != null && layer.getClientRects().length > 0 && layer.closest('[inert]') === null;
      const lost = open ? held : under;
      if (lost === undefined) return;
      const { on, trail } = lost;
      if (on.isConnected) {
        // What it was opened from is still there, and the layer closed without giving focus back.
        if (layer != null && !open && on instanceof HTMLElement) on.focus({ preventScroll: true });
        return;
      }
      // "Show more" moves it on to the rows it brought itself (`ui/ShowMore.ts`).
      if (trail[0]?.parent.closest('.show-more') != null) return;
      // An inspector that closed gives focus back to its row itself, a frame on (`ui/Inspector.ts`).
      // One that shows something else now is read out by its title; one whose page went with it isn't.
      if (
        trail.some(({ box, parent }) => box.matches('.inspector') && !box.isConnected && parent.isConnected)
      ) {
        const title = main.querySelector<HTMLElement>('.inspector:not([data-leaving]) h2');
        return title === null ? undefined : focusHeading(title);
      }
      // Outside the page's own frame it's another page now: its heading, as after any navigation. On
      // the page's heading, it goes to the one drawn in its place.
      const inPage = trail.some(({ parent }) => parent.isConnected && parent.closest('.frame') !== null);
      const next = inPage && !on.matches('h1') ? instead(trail) : undefined;
      const to = next ?? main.querySelector<HTMLElement>('h1');
      if (to === null) return;
      focusOn(to);
    };
    const onFocusOut = () => {
      setTimeout(place, 0);
    };
    // A press on a control holds it, for one that opens a menu never has focus itself. Beside the
    // controls it puts focus down, and only there: a dialog leaves it on the body too, for a moment
    // as it opens.
    const onPress = ({ target }: Event) => {
      if (!(target instanceof Element) || target.closest(OPEN_LAYER) !== null) return;
      const control = target.closest(TABBABLE);
      if (control !== null && main.contains(control)) return hold(control);
      setTimeout(() => {
        if (document.activeElement === document.body) held = under = undefined;
      }, 0);
    };
    const observer = new MutationObserver(place);
    observer.observe(main, { childList: true, subtree: true });
    // The page behind a dialog takes focus only once it's no longer inert, which can be after the
    // dialog has gone.
    observer.observe(document.body, { attributes: true, attributeFilter: ['inert'], subtree: true });
    main.addEventListener('focusin', onFocusIn);
    main.addEventListener('mousedown', onPress);
    document.addEventListener('focusout', onFocusOut);
    return Effect.sync(() => {
      observer.disconnect();
      main.removeEventListener('focusin', onFocusIn);
      main.removeEventListener('mousedown', onPress);
      document.removeEventListener('focusout', onFocusOut);
    });
  });

/** What says someone has taken over the scroll themselves. */
const HANDS = ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const;

/**
 * Scrolls the page's body back to `top`, where Back or Forward left it. The page draws what it read
 * before at once, and the rest as it's read: it follows as the page grows tall enough, until someone
 * scrolls, or three seconds.
 */
const scrollBack = (main: HTMLElement, top: number) =>
  Effect.callback<void>((resume) => {
    const document = main.ownerDocument;
    const observer = new ResizeObserver(() => place());
    let watched: Element | undefined;
    const place = () => {
      const body = main.querySelector('.frame-body');
      if (body === null) return;
      body.scrollTop = top;
      if (Math.abs(body.scrollTop - top) <= 1) return stop();
      const page = body.firstElementChild;
      if (page === null || page === watched) return;
      watched = page;
      observer.observe(page);
    };
    const drawn = new MutationObserver(place);
    const cleanup = () => {
      observer.disconnect();
      drawn.disconnect();
      for (const type of HANDS) document.removeEventListener(type, stop, true);
    };
    const stop = () => {
      cleanup();
      resume(Effect.void);
    };
    for (const type of HANDS) document.addEventListener(type, stop, { capture: true, passive: true });
    drawn.observe(main, { childList: true, subtree: true });
    place();
    return Effect.sync(cleanup);
  }).pipe(Effect.timeoutOption('3 seconds'));

/**
 * Settles focus and scroll after each navigation the console didn't open on (`settleFocus`,
 * `scrollBack`). Pages are keyed by path, so a new one starts at its top; a link followed within a
 * page (a tab) starts at the top too, and Back returns to where each was left. The router has reset
 * focus before a change gets here, so the link followed is the last one clicked (Enter clicks too),
 * when it leads where the console now is. Between navigations it keeps focus on the page
 * (`keepFocus`).
 */
export const SettleNavigation = Mount.make(
  'SettleNavigation',
  { args: { path: Schema.String, url: Schema.String } },
  (main: HTMLElement, initial, changes) => {
    const document = main.ownerDocument;
    const view = document.defaultView;
    /** Where each address was scrolled to when it was left. */
    const left = new Map<string, number>();
    let at = initial.url;
    let clicked: HTMLAnchorElement | undefined;
    let popped = false;
    const onClick = (event: MouseEvent) => {
      const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
      clicked = link instanceof HTMLAnchorElement ? link : undefined;
    };
    const onScroll = ({ target }: Event) => {
      if (target instanceof Element && target.matches('.frame-body')) left.set(at, target.scrollTop);
    };
    const onPop = () => {
      popped = true;
    };
    const followedTo = (url: string) => {
      const link = clicked;
      clicked = undefined;
      return link !== undefined && link.pathname + link.search === url ? link : undefined;
    };
    const settle = (url: string, newPage: boolean) =>
      Effect.suspend(() => {
        const back = popped;
        popped = false;
        const followed = followedTo(url);
        at = url;
        if (!back && !newPage && followed !== undefined)
          main.querySelector('.frame-body')?.scrollTo({ top: 0 });
        return Effect.all(
          [settleFocus(main, newPage, followed), back ? scrollBack(main, left.get(url) ?? 0) : Effect.void],
          { concurrency: 'unbounded', discard: true },
        );
      });
    return Effect.sync(() => {
      document.addEventListener('click', onClick, true);
      main.addEventListener('scroll', onScroll, { capture: true, passive: true });
      view?.addEventListener('popstate', onPop);
    }).pipe(
      Effect.andThen(
        changes.pipe(
          Stream.drop(1),
          Stream.mapAccum(
            () => initial.path,
            (last, next) => [next.path, [{ url: next.url, newPage: next.path !== last }]] as const,
          ),
          Stream.switchMap(({ url, newPage }) => Stream.fromEffect(settle(url, newPage))),
          Stream.runDrain,
          Effect.raceFirst(keepFocus(main)),
        ),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          document.removeEventListener('click', onClick, true);
          main.removeEventListener('scroll', onScroll, true);
          view?.removeEventListener('popstate', onPop);
        }),
      ),
      Effect.as(Component.noop),
    );
  },
);
