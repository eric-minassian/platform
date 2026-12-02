/** A page whose code is still loading: its frame, held, so nothing jumps when it arrives. */
import type { Html } from 'effect/ui/html';
import { Skeleton } from './parts.ts';

export const PageLoading = <M>(h: Html.H<M>) =>
  h.div
    .class('page')
    .attrs({ 'aria-busy': 'true', 'aria-label': 'Loading' })
    .children(Skeleton(h, 'h-8 w-48'), Skeleton(h, 'h-4 w-80'), Skeleton(h, 'h-48 w-full'));
