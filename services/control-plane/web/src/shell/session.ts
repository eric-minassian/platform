/**
 * Which of this tab's history was written while the person now signed in was. A page left keeps what
 * it had read in its history entry, for Back to draw at once: after signing out, or signing in as
 * someone else, that isn't to be drawn again.
 */
import { Effect, Option, Schema } from 'effect';
import { Command } from 'effect/ui';
import { forgetQueued } from './queued.ts';

const KEY = 'console:session';
/** Who's signed in, and the first of the tab's entries that's theirs, where the browser numbers them. */
const Session = Schema.fromJsonString(
  Schema.Struct({ login: Schema.String, from: Schema.optional(Schema.Finite) }),
);

/** The parts of the browser it needs, for a test to stand in for. */
export interface Tab {
  readonly storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | undefined;
  readonly entry: () => number | undefined;
}

const thisTab = (): Tab => {
  const { navigation } = globalThis as {
    navigation?: { readonly currentEntry: { readonly index: number } | null };
  };
  let storage: Storage | undefined;
  try {
    storage = globalThis.sessionStorage;
  } catch {
    // None in a private window.
  }
  return { storage, entry: () => navigation?.currentEntry?.index };
};

const sessionIn = (tab: Tab) => {
  const text = tab.storage?.getItem(KEY) ?? null;
  return text === null ? undefined : Option.getOrUndefined(Schema.decodeOption(Session)(text));
};

/** `login` is signed in here, from this entry on unless they were already. */
export const beginSession = (login: string, tab: Tab = thisTab()): void => {
  if (sessionIn(tab)?.login === login) return;
  const from = tab.entry();
  try {
    tab.storage?.setItem(KEY, Schema.encodeSync(Session)({ login, ...(from === undefined ? {} : { from }) }));
  } catch {
    // Full: without it, pages come back as if signed out, read anew.
  }
};

/** Whether what this entry kept was read by whoever is signed in now, as far as this tab knows. */
export const isTheirs = (tab: Tab = thisTab()): boolean => {
  const session = sessionIn(tab);
  if (session === undefined) return false;
  const entry = tab.entry();
  return session.from === undefined || entry === undefined || entry >= session.from;
};

/** Signed out: nothing this tab kept is anyone's. */
export const endSession = (tab: Tab = thisTab()): void => {
  tab.storage?.removeItem(KEY);
  forgetQueued();
};

export const BeginSession = Command.make('BeginSession', { args: { login: Schema.String } }, ({ login }) =>
  Effect.sync(() => beginSession(login)),
);

/** Someone else has signed in here since: the console starts again, with nothing of what was read before. */
export const ChangeSession = Command.make('ChangeSession', {}, () =>
  Effect.sync(() => {
    endSession();
    globalThis.location?.reload();
  }),
);
