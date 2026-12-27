/**
 * What the map's view does with the pointer, the keys and its own size: it says how much room it has
 * and what's under the pointer or in focus, pans when its background is dragged, zooms on a pinch or
 * Ctrl and the wheel, and steps between parts with the arrows. A new selection scrolls in when it's out
 * of sight; otherwise the view stays where it was left.
 */
import { Effect, Queue, Schema, Stream } from 'effect';
import { Mount, UiSchema } from 'effect/ui';

/** The pinch and the wheel report small steps; a key is a whole one. */
const ZOOM_KEYS: Readonly<Record<string, number>> = { '+': 1.25, '=': 1.25, '-': 0.8, '0': 0 };

export const MapEvents = UiSchema.TaggedEnum({
  /** The room for the map and the inspector together. */
  Resized: { width: Schema.Finite, height: Schema.Finite },
  /** The part or wire under the pointer or in focus; null for none. */
  Traced: { part: Schema.NullOr(Schema.String) },
  /** Closer or farther by a factor; 0 for the whole map. */
  Zoomed: { by: Schema.Finite },
});

const Shown = Schema.Struct({
  /** The selection: a new one scrolls in. */
  key: Schema.String,
  left: Schema.Finite,
  right: Schema.Finite,
  top: Schema.Finite,
  bottom: Schema.Finite,
  /** Where to start instead, where the layout says so (`foldMap`). */
  start: Schema.optional(Schema.Finite),
});

type Arrow = 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight';
const isArrow = (key: string): key is Arrow => key.startsWith('Arrow');

/** The part nearest in an arrow's direction: straight ahead counts for more than off to a side. */
const nextPart = (view: HTMLElement, from: HTMLElement, key: Arrow): HTMLElement | undefined => {
  const at = from.getBoundingClientRect();
  const across = key === 'ArrowLeft' || key === 'ArrowRight';
  const sign = key === 'ArrowLeft' || key === 'ArrowUp' ? -1 : 1;
  const middle = (box: DOMRect) => [box.left + box.width / 2, box.top + box.height / 2] as const;
  const [x, y] = middle(at);
  return [...view.querySelectorAll<HTMLElement>('a[data-part]:not(.map-label)')]
    .filter((part) => part !== from)
    .flatMap((part) => {
      const [px, py] = middle(part.getBoundingClientRect());
      const ahead = (across ? px - x : py - y) * sign;
      const aside = Math.abs(across ? py - y : px - x);
      // Up and down stay in the lane; left and right go to another.
      if (ahead < 4 || (!across && aside > at.width)) return [];
      return [{ part, far: ahead + aside * 2 }];
    })
    .toSorted((a, b) => a.far - b.far)[0]?.part;
};

export const HoldMap = Mount.makeStream(
  'HoldMap',
  {
    args: {
      scale: Schema.Finite,
      shown: Schema.NullOr(Shown),
      /** How much of the view's right side the inspector lies over. */
      cover: Schema.Finite,
    },
  },
  (view: HTMLElement, initial, changes) =>
    Stream.callback<typeof MapEvents.Type>((queue) =>
      Effect.gen(function* () {
        const send = (event: typeof MapEvents.Type) => void Queue.offerUnsafe(queue, event);
        const page = view.ownerDocument.defaultView ?? window;
        // The frame's width, not the view's: that changes only as an inspector opens beside it, which
        // the page knows before it's drawn.
        const frame = view.closest<HTMLElement>('.frame-rest') ?? view;
        let size = '';
        const measure = () => {
          const [width, height] = [frame.clientWidth, view.offsetHeight];
          if (width > 0 && size !== `${width},${height}`) {
            size = `${width},${height}`;
            send(MapEvents.Resized({ width, height }));
          }
          view.toggleAttribute(
            'data-pan',
            view.scrollWidth > view.clientWidth + 1 || view.scrollHeight > view.clientHeight + 1,
          );
        };

        let traced: string | null = null;
        const trace = (part: string | null) => {
          if (part === traced) return;
          traced = part;
          send(MapEvents.Traced({ part }));
        };
        const partOf = (target: EventTarget | null) =>
          target instanceof page.Element
            ? (target.closest('[data-part]')?.getAttribute('data-part') ?? null)
            : null;
        const onOver = (event: PointerEvent) => {
          if (event.pointerType !== 'touch') trace(partOf(event.target));
        };
        const onLeave = () => trace(partOf(view.ownerDocument.activeElement));
        const onFocus = (event: FocusEvent) => trace(partOf(event.target));
        const onBlur = (event: FocusEvent) => {
          if (!(event.relatedTarget instanceof Node) || !view.contains(event.relatedTarget)) trace(null);
        };

        let drag: { x: number; y: number; left: number; top: number } | null = null;
        const onDown = (event: PointerEvent) => {
          if (event.button !== 0 || event.pointerType === 'touch' || !view.hasAttribute('data-pan')) return;
          if (event.target instanceof page.Element && event.target.closest('a, button, [data-part]')) return;
          drag = { x: event.clientX, y: event.clientY, left: view.scrollLeft, top: view.scrollTop };
          view.setPointerCapture(event.pointerId);
          view.setAttribute('data-drag', '');
        };
        const onMove = (event: PointerEvent) => {
          if (drag === null) return;
          view.scrollLeft = drag.left - (event.clientX - drag.x);
          view.scrollTop = drag.top - (event.clientY - drag.y);
        };
        const onUp = () => {
          drag = null;
          view.removeAttribute('data-drag');
        };
        const onWheel = (event: WheelEvent) => {
          // A trackpad's pinch arrives as the wheel with Ctrl.
          if (!event.ctrlKey) return;
          event.preventDefault();
          send(MapEvents.Zoomed({ by: Math.exp(-Math.max(-60, Math.min(60, event.deltaY)) / 200) }));
        };
        const onKey = (event: KeyboardEvent) => {
          if (event.altKey || event.ctrlKey || event.metaKey || !(event.target instanceof page.HTMLElement))
            return;
          const zoom = ZOOM_KEYS[event.key];
          if (zoom !== undefined) {
            event.preventDefault();
            send(MapEvents.Zoomed({ by: zoom }));
          } else if (isArrow(event.key) && event.target.matches('a[data-part]')) {
            const next = nextPart(view, event.target, event.key);
            event.preventDefault();
            next?.focus();
          }
        };

        /** Scrolls a new selection in, keeping the view where it is when all of it shows already. */
        const show = (args: typeof initial) => {
          const { shown, scale } = args;
          if (shown === null) return;
          const room = view.clientWidth - args.cover;
          const [left, right] = [shown.left * scale, shown.right * scale];
          if (shown.start !== undefined) view.scrollLeft = shown.start * scale;
          if (left < view.scrollLeft || right > view.scrollLeft + room)
            view.scrollLeft = (left + right) / 2 - room / 2;
          const [top, bottom] = [shown.top * scale, shown.bottom * scale];
          if (top < view.scrollTop || bottom > view.scrollTop + view.clientHeight)
            view.scrollTop = (top + bottom) / 2 - view.clientHeight / 2;
        };

        const listening = new AbortController();
        const { signal } = listening;
        view.addEventListener('pointerover', onOver, { signal });
        view.addEventListener('pointerleave', onLeave, { signal });
        view.addEventListener('focusin', onFocus, { signal });
        view.addEventListener('focusout', onBlur, { signal });
        view.addEventListener('pointerdown', onDown, { signal });
        view.addEventListener('pointermove', onMove, { signal });
        view.addEventListener('pointerup', onUp, { signal });
        view.addEventListener('pointercancel', onUp, { signal });
        view.addEventListener('keydown', onKey, { signal });
        view.addEventListener('wheel', onWheel, { signal, passive: false });
        const observer = new ResizeObserver(measure);
        observer.observe(view);
        observer.observe(frame);
        let drawn = 0;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            listening.abort();
            observer.disconnect();
            cancelAnimationFrame(drawn);
          }),
        );
        measure();

        // A frame on, once what the change drew is laid out.
        let last = initial;
        let key: string | undefined;
        const settle = (args: typeof initial) => {
          cancelAnimationFrame(drawn);
          drawn = requestAnimationFrame(() => {
            measure();
            if (args.scale !== last.scale) {
              // The middle of the view stays in the middle.
              const by = args.scale / last.scale;
              view.scrollLeft = (view.scrollLeft + view.clientWidth / 2) * by - view.clientWidth / 2;
              view.scrollTop = (view.scrollTop + view.clientHeight / 2) * by - view.clientHeight / 2;
            }
            // Folding, or a resize, can put the same selection elsewhere: it scrolls in again.
            const next = args.shown === null ? undefined : `${args.shown.key} ${args.shown.start ?? ''}`;
            if (next !== key) show(args);
            key = next;
            last = args;
          });
        };
        settle(initial);
        yield* changes.pipe(
          Stream.runForEach((args) => Effect.sync(() => settle(args))),
          Effect.forkScoped,
        );
        return yield* Effect.never;
      }),
    ),
);
