/** A stack trace: what was thrown, then its frames, the app's own in ink and the first of them marked. */
import type { Html } from 'effect/ui/html';

/** Past these, the rest are behind a press: the app's frames are almost always among the first. */
const FRAMES_SHOWN = 12;

export interface StackFrame {
  readonly text: string;
  /** The app's own code, rather than a dependency's or the runtime's. */
  readonly own: boolean;
}

/** A stack's lines: what was thrown (it can run over several), and the frames. */
export const framesOf = (
  stack: string,
): { readonly thrown: string | undefined; readonly frames: ReadonlyArray<StackFrame> } => {
  const lines = stack.split('\n').filter((line) => line.trim() !== '');
  // V8 writes `at fn (file:1:2)` after the message; Firefox and Safari `fn@file:1:2`, without one.
  const first = lines.findIndex((line) => /^\s*at |@\S+:\d+:\d+$/.test(line));
  const at = first === -1 ? lines.length : first;
  return {
    thrown: at === 0 ? undefined : lines.slice(0, at).join('\n'),
    frames: lines.slice(at).map((line) => ({
      text: line.trim(),
      own: !/node:|node_modules|<anonymous>|react-dom/.test(line),
    })),
  };
};

/** Where a frame points, as an editor opens it: `src/search/rank.ts:61:9`. */
export const placeOf = (frame: string): string | undefined =>
  /(?:\(|@|at )(?<place>[^()@\s]+:\d+:\d+)\)?$/.exec(frame)?.groups?.place;

export const StackBox = <M>(h: Html.H<M>, options: { readonly stack: string; readonly thrown: string }) => {
  const { thrown = options.thrown, frames } = framesOf(options.stack);
  const first = frames.findIndex((frame) => frame.own);
  const row = (frame: StackFrame, i: number) =>
    h.li
      .key(`${i}:${frame.text}`)
      .class('issue-frame')
      .attrs({ 'data-own': frame.own ? '' : undefined, 'data-first': i === first ? '' : undefined })
      .children(
        h.span.class('mono').attr('title', frame.text).children(frame.text),
        i === first ? h.span.class('issue-frame-tag').children('First app frame') : null,
      );
  const rest = frames.slice(FRAMES_SHOWN);
  return h.div
    .class('issue-stack')
    .children(
      h.p.class('issue-stack-head mono').children(thrown),
      h.ol.class('issue-frames').attr('aria-label', 'Stack').children(frames.slice(0, FRAMES_SHOWN).map(row)),
      rest.length === 0
        ? null
        : h.details.children(
            h.summary.children(`${rest.length} more ${rest.length === 1 ? 'frame' : 'frames'}`),
            h.ol.class('issue-frames').children(rest.map((frame, i) => row(frame, i + FRAMES_SHOWN))),
          ),
    );
};
