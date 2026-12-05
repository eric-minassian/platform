/**
 * What a trace's page showed, or what the list that listed it said, kept in this browser by trace:
 * what started it ("GET /api/search"), whether its spans were kept, and how many there are. The
 * page then draws its title and its shape (the waterfall, as long, beside its panel; or the note
 * that the spans weren't kept) from the first frame. A trace doesn't change once written.
 */
import { Schema } from 'effect';
import { Command } from 'effect/ui';
import { stageMemory } from '../../queries/remembered.ts';

export const SeenTrace = Schema.Struct({
  title: Schema.String,
  kept: Schema.Boolean,
  /** Its spans, once its page has counted them. */
  spans: Schema.optional(Schema.Finite),
});
export type SeenTrace = typeof SeenTrace.Type;

const memory = stageMemory('trace', SeenTrace);

export const seenKey = (app: string, stage: string, trace: string) => `${app}/${stage}/${trace}`;

export const readSeen = memory.read;

/** The spans a trace's waterfall holds room for when nothing better is known. */
export const SPANS_GUESS = 6;
/** A page view's, when nothing better is known: the view, and the call its page made. */
export const VIEW_SPANS_GUESS = 2;

/**
 * How many spans a kept trace that hasn't been counted likely has: as many as the latest counted of
 * the same request or job (`title`, as the list or the trace's page named it) on its stage, which
 * runs the same code; a page view's, where only that's known (`view`, from the link), as many as
 * the latest page view's there (a page and the calls it makes); else `SPANS_GUESS`, or a page
 * view's `VIEW_SPANS_GUESS`.
 */
export const guessSpans = (app: string, stage: string, title: string | undefined, view = false): number => {
  if (title === undefined && !view) return SPANS_GUESS;
  const prefix = seenKey(app, stage, '');
  const like = (t: SeenTrace) => (title === undefined ? t.title.startsWith('view ') : t.title === title);
  const same = memory
    .entries()
    .findLast(([key, t]) => key.startsWith(prefix) && t.kept && t.spans !== undefined && like(t));
  return (
    same?.[1].spans ?? (title === undefined || title.startsWith('view ') ? VIEW_SPANS_GUESS : SPANS_GUESS)
  );
};

/**
 * Remembers traces as seen, the newest last (the memory keeps the latest hundred). A trace doesn't
 * change, so what its page counted stays when the list names it again.
 */
export const rememberSeen = (seen: ReadonlyArray<{ readonly key: string; readonly trace: SeenTrace }>) =>
  memory.writeAll(
    seen.map(({ key, trace }) => ({
      key,
      shown: (was) => {
        const spans = trace.spans ?? (was?.kept === trace.kept ? was.spans : undefined);
        return spans === undefined ? trace : { ...trace, spans };
      },
    })),
  );

export const RememberSeen = Command.make(
  'RememberSeenTraces',
  { args: { seen: Schema.Array(Schema.Struct({ key: Schema.String, trace: SeenTrace })) } },
  ({ seen }) => rememberSeen(seen),
);
