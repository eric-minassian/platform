/**
 * The owner of what someone has under way (`WorkKey`): what's queued and not saved, and what can still
 * be undone, by its toast's Undo or by Ctrl+Z. It sits above every page and performs the undoing itself,
 * so a toast works from wherever you are by the time you press it, on what it was offered for.
 *
 * Ctrl+Z takes back the newest thing: what a toast on screen offers, or, on a collection's documents,
 * the last edit queued there. Ctrl+Shift+Z makes an edit taken back again, until another is made.
 */
import { absurd, Effect, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command } from 'effect/ui';
import { Html, HtmlSubscription } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { editedField, isNew, newId, nextNew } from '#domain/change';
import { failureMessage } from '#domain/errors';
import { stageOf } from '../links.ts';
import { GetMe } from '../queries/session.ts';
import { DataTag } from '../queries/window.ts';
import { AppRoute, isAppPage } from '../routes.ts';
import {
  bothOf,
  changesIn,
  KeepQueued,
  placeOf,
  type Places,
  readQueued,
  typingKey,
  withAccess,
  withChanges,
  withFlag,
  withoutFlags,
} from './queued.ts';
import { BeginSession, ChangeSession } from './session.ts';
import { onUndoToast, undoToast, undoToastId } from './Toasts.ts';
import { PerformUndo, Undo } from './undo.ts';
import { RECEIVES, WorkKey, WorkMessage, Work as Shared } from './WorkKey.ts';

/** Edits kept to step back to. */
const STEPS = 100;

/** Reads the documents again a moment after a change to them, once every copy of the table has it. */
export class RereadData extends Command.Service<RereadData>()('console/data/RereadData', {
  invalidates: () => [DataTag],
}) {
  static readonly layer = this.toLayer(() => Effect.sleep('1500 millis'));
}

const Step = Undo.cases.StepsBack;
type Step = typeof Step.Type;

const Offer = Schema.Struct({
  id: Schema.String,
  undo: Undo,
  done: Schema.String,
  /** It's being undone. It keeps its place until that's known to have worked. */
  undoing: Schema.optional(Schema.Boolean),
});

/** The collection whose documents are on screen: what Ctrl+Z steps back through. */
const documentsOn = (route: AppRoute) =>
  isAppPage(route) && route._tag === 'Collection' && (route.search.tab ?? 'data') === 'data'
    ? { place: placeOf(route.params.app, stageOf(route)), collection: route.params.collection }
    : undefined;

type Documents = { readonly place: string; readonly collection: string };
const sameDocuments = (a: Documents, b: Documents | undefined): boolean =>
  a.place === b?.place && a.collection === b.collection;

/** The newest of what can be undone from here. */
const newest = (offers: ReadonlyArray<typeof Offer.Type>, route: AppRoute) => {
  const here = documentsOn(route);
  return offers.findLast(
    ({ undo, undoing }) => undoing !== true && (undo._tag !== 'StepsBack' || sameDocuments(undo, here)),
  );
};
/** The offer being undone by this id, and not another made under it since. */
const isUndoing = (offer: typeof Offer.Type, id: string): boolean =>
  offer.id === id && offer.undoing === true;
/** The edit last taken back here, to be made again. */
const lastUndone = (undone: ReadonlyArray<Step>, route: AppRoute) => {
  const here = documentsOn(route);
  return undone.findLast((step) => sameDocuments(step, here));
};

/** Ctrl+Z's rows: with Shift, or Caps Lock on, some systems report the capital. */
const onZ = (row: { readonly shift: boolean; readonly message: typeof WorkMessage.Type }) =>
  ['z', 'Z'].map((key) => ({ ...row, key, mod: true }));

/** A step without these documents, whose changes are over; none when it was of them alone. */
const stepWithout = (step: Step, ids: ReadonlyArray<string>): ReadonlyArray<Step> => {
  const before = step.before.filter((b) => !ids.includes(b.id));
  return before.length === 0 ? [] : [{ ...step, before }];
};

export const Work = Html.component({
  name: 'Work',
  props: Schema.Struct({ route: AppRoute }),
  model: Schema.Struct({
    /** Who this is; `null` until the session's been read, and what this tab kept isn't theirs until then. */
    login: Schema.NullOr(Schema.String),
    shared: Shared,
    /** What can be undone, newest last: by a toast that still shows, or one step at a time. */
    offers: Schema.Array(Offer),
    /** Edits Ctrl+Z took back, newest last, each as the step that makes it again. */
    redos: Schema.Array(Step),
    /** How many edits could ever be taken back, for their ids. */
    offered: Schema.Finite,
  }),
  message: WorkMessage,
  shares: { key: WorkKey, value: ({ model }) => model.shared, schema: Shared, receives: RECEIVES },
  queries: {
    me: {
      query: GetMe,
      args: () => ({}),
      onChange: (me) => (AsyncResult.isSuccess(me) ? WorkMessage.ReadSession() : undefined),
    },
  },
  // This tab's storage keeps it, once for every page.
  restore: false,
}).make({
  init: () => ({
    login: null,
    shared: { places: {}, typing: {}, undone: [], rereads: 0, stepped: null },
    offers: [],
    redos: [],
    offered: 0,
  }),
  subscriptions: ({ props, model }) => [
    onUndoToast<typeof WorkMessage.Type>({
      pressed: (id) => WorkMessage.PressedUndo({ id }),
      dismissed: (id) => WorkMessage.DismissedToast({ id }),
    }),
    // A field being typed in keeps Ctrl+Z for its own text.
    HtmlSubscription.shortcuts([
      ...(newest(model.offers, props.route) === undefined
        ? []
        : onZ({ shift: false, message: WorkMessage.PressedUndoKey() })),
      ...(lastUndone(model.redos, props.route) === undefined
        ? []
        : [
            ...onZ({ shift: true, message: WorkMessage.PressedRedoKey() }),
            // Windows' own key for it: never ⌘Y, which opens a browser's history.
            { key: 'y', ctrl: true, message: WorkMessage.PressedRedoKey() },
          ]),
    ]),
  ],
  update: ($, message) => {
    const { login, shared, offers, redos } = $.model;
    const { places } = shared;
    /** The places as they are now, kept by this tab once it's known whose they are. */
    const queued = (next: Places, more: Partial<Shared> = {}) => {
      const step = $.evolve({ shared: { ...shared, places: next, ...more } });
      return login === null ? step : step.run(KeepQueued.make({ login, places: next }).pipe(Command.asNoop));
    };
    /** A new document's place in the queue is another's once it's gone: what's typed on it goes with it. */
    const typingWithout = (place: string, collection: string, ids: ReadonlyArray<string>) => {
      const gone = new Set(ids.filter(isNew).map((id) => typingKey(place, collection, id)));
      return gone.size === 0
        ? shared.typing
        : Object.fromEntries(Object.entries(shared.typing).filter(([key]) => !gone.has(key)));
    };
    /** An edit made by hand, which Ctrl+Z can take back. */
    const edited = ({
      place,
      collection,
      changes,
      dropped,
    }: Extract<typeof WorkMessage.Type, { _tag: 'EditedDocuments' }>) => {
      const was = changesIn(places, place, collection);
      const next = withChanges(places, place, collection, { ids: dropped, changes });
      const now = changesIn(next, place, collection);
      const ids = [...new Set([...changes.map((c) => c.id), ...dropped])];
      const before = ids.flatMap((id) => {
        const change = was.find((c) => c.id === id) ?? null;
        return change === (now.find((c) => c.id === id) ?? null) ? [] : [{ id, change }];
      });
      const [first] = before;
      if (first === undefined) return $.model;
      const field = editedField(first.change, now.find((c) => c.id === first.id) ?? null) ?? null;
      const undo = Undo.StepsBack({ place, collection, before, field });
      const steps = offers.filter((offer) => offer.undo._tag === 'StepsBack').length;
      const oldest = steps < STEPS ? -1 : offers.findIndex((offer) => offer.undo._tag === 'StepsBack');
      const n = $.model.offered + 1;
      return queued(next, { typing: typingWithout(place, collection, dropped), stepped: null }).evolve({
        offers: [...offers.filter((_, i) => i !== oldest), { id: `step:${n}`, undo, done: '' }],
        redos: redos.filter((step) => !sameDocuments(step, { place, collection })),
        offered: n,
      });
    };
    /** The documents' changes as a step has them, and the step that puts them back as they are now. */
    const stepped = ({ place, collection, before, field }: Step) => {
      const now = changesIn(places, place, collection);
      const [first] = before;
      const gone = before.filter((b) => b.change === null).map((b) => b.id);
      const n = $.model.offered + 1;
      return {
        n,
        back: Undo.StepsBack({
          place,
          collection,
          field,
          before: before.map(({ id }) => ({ id, change: now.find((c) => c.id === id) ?? null })),
        }),
        taken: queued(
          withChanges(places, place, collection, {
            ids: gone,
            changes: before.flatMap((b) => b.change ?? []),
          }),
          {
            typing: typingWithout(place, collection, gone),
            stepped: first === undefined ? null : { place, collection, id: first.id, field, n },
          },
        ).evolve({ offered: n }),
      };
    };
    const toast = (id: string, title: string, problem?: string) => ({
      _tag: 'RequestedAdd' as const,
      toast: {
        id: `undone:${id}`,
        title,
        type: problem === undefined ? 'success' : 'error',
        ...(problem === undefined ? {} : { description: problem }),
      },
    });
    const undo = (offer: typeof Offer.Type | undefined) => {
      if (offer === undefined || offer.undoing === true) return $.model;
      const { id, done } = offer;
      const left = offers.filter((each) => each !== offer);
      const step = offer.undo;
      if (step._tag === 'StepsBack') {
        const { taken, back } = stepped(step);
        return taken.evolve({ offers: left, redos: [...redos, back] });
      }
      const close = { _tag: 'RequestedClose' as const, id: undoToastId(id) };
      if (step._tag === 'Requeues') {
        const { place, collection, changes } = step;
        const now = changesIn(places, place, collection);
        const since = new Set(now.map((c) => c.id));
        const from = nextNew([...now, ...changes]);
        const next = withChanges(places, place, collection, {
          changes: changes.flatMap((c, i) =>
            !since.has(c.id)
              ? [c]
              : // Another new document has its place by now; a stored one's later change stays.
                c.kind === 'insert'
                ? [{ ...c, id: newId(from + i) }]
                : [],
          ),
        });
        return queued(next, { stepped: null })
          .evolve({ offers: left })
          .send(ToastProvider, close)
          .send(ToastProvider, toast(id, done));
      }
      return $.evolve({ offers: offers.map((each) => (each === offer ? { ...each, undoing: true } : each)) })
        .run(
          PerformUndo.make({ undo: step }).pipe(
            Command.match({
              onSuccess: () => WorkMessage.Undone({ id, undo: step, done }),
              onFailure: (failure) => WorkMessage.FailedUndo({ id, reason: failureMessage(failure) }),
            }),
          ),
        )
        .send(ToastProvider, close);
    };
    const reread = () => RereadData.make().pipe(Command.map(() => WorkMessage.Reread()));

    switch (message._tag) {
      case 'EditedDocuments':
        return edited(message);
      case 'TypedDocument': {
        const key = typingKey(message.place, message.collection, message.id);
        const { [key]: _, ...others } = shared.typing;
        return $.evolve({
          shared: {
            ...shared,
            typing: message.typing === null ? others : { ...others, [key]: message.typing },
          },
        });
      }
      case 'SettledChanges': {
        const { place, collection, ids, changes, stored } = message;
        const step = queued(withChanges(places, place, collection, { ids, changes }), {
          typing: typingWithout(place, collection, ids),
          stepped: null,
        }).evolve({
          offers: offers.flatMap((offer) => {
            const steps = offer.undo;
            return steps._tag !== 'StepsBack' || !sameDocuments(steps, message)
              ? [offer]
              : stepWithout(steps, ids).map((left) => ({ ...offer, undo: left }));
          }),
          redos: redos.flatMap((redo) => (sameDocuments(redo, message) ? stepWithout(redo, ids) : [redo])),
        });
        return stored ? step.run(reread()) : step;
      }
      case 'QueuedFlag':
        return queued(withFlag(places, message.place, message.flag, message.change));
      case 'DroppedFlags':
        return queued(withoutFlags(places, message.place, message.flags));
      case 'DraftedAccess':
        return queued(withAccess(places, message.place, message.draft));
      case 'Offered': {
        const { id, title, done } = message;
        return $.evolve({
          offers: [...offers.filter((offer) => offer.id !== id), { id, undo: message.undo, done }],
        }).send(ToastProvider, undoToast(id, title));
      }
      case 'Withdrew':
        return $.evolve({ offers: offers.filter((offer) => offer.id !== message.id) }).send(ToastProvider, {
          _tag: 'RequestedClose',
          id: undoToastId(message.id),
        });
      case 'ReadSession': {
        const { me } = $.queries;
        if (!AsyncResult.isSuccess(me) || me.value.github === login) return $.model;
        // Signed in as someone else, in another tab: none of what's here is theirs.
        if (login !== null) return $.run(ChangeSession.make().pipe(Command.asNoop));
        const now = me.value.github;
        // What was queued while the session was still being read was theirs as well.
        const next = bothOf(readQueued(now), places);
        return $.evolve({ login: now, shared: { ...shared, places: next } }).run(
          BeginSession.make({ login: now }).pipe(Command.asNoop),
          KeepQueued.make({ login: now, places: next }).pipe(Command.asNoop),
        );
      }
      case 'PressedUndo':
        return undo(offers.find((offer) => offer.id === message.id));
      case 'DismissedToast':
        return $.evolve({ offers: offers.filter((offer) => offer.id !== message.id) });
      case 'PressedUndoKey':
        return undo(newest(offers, $.props.route));
      case 'PressedRedoKey': {
        const redo = lastUndone(redos, $.props.route);
        if (redo === undefined) return $.model;
        const { taken, back, n } = stepped(redo);
        return taken.evolve({
          offers: [...offers, { id: `step:${n}`, undo: back, done: '' }],
          redos: redos.filter((each) => each !== redo),
        });
      }
      case 'Undone': {
        const said = $.evolve({ offers: offers.filter((offer) => !isUndoing(offer, message.id)) }).send(
          ToastProvider,
          toast(message.id, message.done),
        );
        const undone = message.undo;
        return undone._tag === 'Reverts' && undone.stored
          ? said.evolve({ shared: { ...shared, undone: [...shared.undone, undone.activity] } }).run(reread())
          : said;
      }
      case 'FailedUndo':
        // It's still there to undo, for as long as this says so: Ctrl+Z mustn't go on to what was before it.
        return offers.some((offer) => isUndoing(offer, message.id))
          ? $.evolve({
              offers: offers.map((offer) =>
                isUndoing(offer, message.id) ? { ...offer, undoing: false } : offer,
              ),
            }).send(ToastProvider, undoToast(message.id, 'Couldn’t undo it', message.reason))
          : $.send(ToastProvider, toast(message.id, 'Couldn’t undo it', message.reason));
      case 'Reread':
        return $.evolve({ shared: { ...shared, rereads: shared.rereads + 1 } });
      default:
        return absurd<never>(message);
    }
  },
});
