/**
 * The viewer's preferences, shared from the root (`ConsoleProvider`) with every
 * component that reads them: whether times read in UTC, the auto-refresh pace
 * and the navigation's fold. Readers name this key, not the provider, so they
 * don't import the root.
 */
import { Component, UiSchema } from 'effect/ui';
import { Prefs } from '#domain/prefs';

export const ConsoleMessage = UiSchema.TaggedEnum({
  /** A reader changed a preference: the provider saves it in this browser. */
  ChangedPrefs: { prefs: Prefs },
});

export const ConsoleKey = Component.sharedKey({
  name: 'ConsoleProvider',
  schema: Prefs,
  message: ConsoleMessage,
  receives: ['ChangedPrefs'],
});
