/** A stack trace as the console shows it: the message and the app's own frames in full, the rest faded. */
import type { Html } from 'effect/ui/html';

/** A stack's lines, the message and the app's own frames marked (node internals and dependencies fade). */
export function stackFrames(stack: string): Array<{ key: string; frame: string; own: boolean }> {
  const seen = new Map<string, number>();
  return stack.split('\n').map((frame, i) => {
    const n = seen.get(frame) ?? 0;
    seen.set(frame, n + 1);
    return { key: `${frame}#${n}`, frame, own: i === 0 || !/node:internal|node_modules/.test(frame) };
  });
}

export const StackTrace = <M>(h: Html.H<M>, stack: string) =>
  h.pre.class('code-block').children(
    stackFrames(stack).map(({ key, frame, own }) =>
      h.span
        .key(key)
        .class('block', !own && 't-secondary opacity-70')
        .children(frame),
    ),
  );
