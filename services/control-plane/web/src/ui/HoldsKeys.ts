/**
 * Holds the page's shortcuts while a popover is open over it. The framework holds them behind a
 * dialog of its own accord; without this, a letter pressed on a button in a popover (J, K, G, /)
 * would act on the page behind it.
 */
import { Effect } from 'effect';
import { Component, Mount } from 'effect/ui';
import { HtmlSubscription } from 'effect/ui/html';

export const HoldsKeys = Mount.make('HoldsKeys', {}, (popup: Element) =>
  Effect.as(
    Effect.acquireRelease(
      Effect.sync(() => HtmlSubscription.holdModal(popup)),
      (release) => Effect.sync(release),
    ),
    Component.noop,
  ),
);
