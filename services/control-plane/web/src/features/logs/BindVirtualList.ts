/**
 * A mount for a kit `VirtualList`'s viewport that has the list find its
 * viewport before the browser's first resize notification.
 *
 * The kit's list (effect 4.2) binds on its first sync, and its first sync
 * comes from its own ResizeObserver: in that callback it starts observing the
 * viewport and the content beside the list, nearer the root than the list.
 * The browser can't deliver those notifications in the same pass and reports
 * "ResizeObserver loop completed with undelivered notifications". The list
 * also syncs on a change to its `style` attribute (a mutation, so a
 * microtask), so rewriting that attribute as it is, before the frame's
 * resize step, binds it there instead.
 */
import { Effect } from 'effect';
import { Mount } from 'effect/ui';

export const BindVirtualList = Mount.make('BindVirtualList', { args: {} }, (viewport: HTMLElement) =>
  Effect.gen(function* () {
    const touch = () => {
      const list = viewport.querySelector<HTMLElement>('[data-virtual-list-item]')?.parentElement;
      // A table's list is its <tbody>, the item rows' parent, as a <div> list is.
      if (list instanceof HTMLElement) list.setAttribute('style', list.getAttribute('style') ?? '');
    };
    // Now, in case the list's own mount is already watching; and before the next frame's resize
    // step, in case it wasn't yet.
    queueMicrotask(touch);
    const frame = requestAnimationFrame(touch);
    yield* Effect.addFinalizer(() => Effect.sync(() => cancelAnimationFrame(frame)));
    return yield* Effect.never;
  }),
);
