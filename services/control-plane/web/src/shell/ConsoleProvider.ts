/**
 * The owner of the viewer's preferences: it shares them under `ConsoleKey`, and
 * saves a change in this browser. They start from what this browser saved
 * (`initialPrefs`, read by the entry module).
 */
import { Effect, Schema } from 'effect';
import { Command } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { COLOR_SCHEME_KEY, Prefs, PREFS_KEY } from '#domain/prefs';
import { ConsoleKey, ConsoleMessage } from './ConsoleKey.ts';

/** Storage can be unavailable (a private window); the choice still holds for this tab. */
const SavePrefs = Command.make('SavePrefs', { args: { prefs: Prefs } }, ({ prefs }) =>
  Effect.sync(() => {
    const { scheme, ...rest } = prefs;
    // The stylesheet reads the scheme from `<html>`; the script in index.html set it at load.
    globalThis.document?.documentElement.setAttribute('data-color-scheme', scheme);
    try {
      globalThis.localStorage?.setItem(COLOR_SCHEME_KEY, scheme);
      globalThis.localStorage?.setItem(PREFS_KEY, JSON.stringify(rest));
    } catch {
      // Not saved: see above.
    }
  }),
);

export const ConsoleProvider = Html.component({
  name: 'ConsoleProvider',
  props: Schema.Struct({ initialPrefs: Prefs }),
  model: Prefs,
  message: ConsoleMessage,
  shares: { key: ConsoleKey, value: ({ model }) => model, schema: Prefs, receives: ['ChangedPrefs'] },
}).make({
  init: ($) => $.props.initialPrefs,
  update: ($, { prefs }) => $.set(prefs).run(SavePrefs.make({ prefs }).pipe(Command.asNoop)),
});
