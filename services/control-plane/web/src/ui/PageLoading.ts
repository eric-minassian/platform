/**
 * A page whose code is still loading. Every page draws its own skeleton once its code is here, so
 * this draws nothing for a moment (a quick load goes straight to the page's own), then only the
 * place of the page's header: never a body of its own for the page's skeleton to replace.
 */
import type { Html } from 'effect/ui/html';
import { Skeleton } from './parts.ts';

export const PageLoading = <M>(h: Html.H<M>) =>
  h.div
    .class('page')
    .attrs({ 'aria-busy': 'true', 'aria-label': 'Loading' })
    .children(
      h.div
        .class('page-loading grid gap-0.5')
        .children(Skeleton(h, 'h-7 w-40'), h.div.class('py-0.5').children(Skeleton(h, 'h-4 w-72'))),
    );
