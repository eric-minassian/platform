/**
 * A payload to read. It can hold anything and be any size (a job's is up to 240 KB), so it's text,
 * never markup, and only its start is drawn: the browser would lay out every line of it. Copy has it all.
 */
import './form.css';
import type { Html } from 'effect/ui/html';
import { fmtNum } from '#domain/format';
import { Code } from '../../ui/Code.ts';
import { CopyButton } from '../../ui/CopyButton.ts';

/** The most of a payload drawn. */
export const PAYLOAD_SHOWN_CHARS = 6_000;

/** JSON as it reads best: indented, when it's whole; a cut or other text as it is. */
export const payloadText = (payload: unknown): { readonly text: string; readonly json: boolean } => {
  if (typeof payload !== 'string') return { text: JSON.stringify(payload, null, 2) ?? '', json: true };
  try {
    return { text: JSON.stringify(JSON.parse(payload), null, 2), json: true };
  } catch {
    return { text: payload, json: false };
  }
};

export const PayloadCode = <M>(
  h: Html.H<M>,
  options: {
    /** JSON as text (a log line's), or the value itself. */
    readonly payload: unknown;
    /** The text given is itself only the start of it. */
    readonly cut?: boolean | undefined;
    /** Why it has only that; a run's line keeps no more. */
    readonly whyCut?: string | undefined;
  },
) => {
  const { text, json } = payloadText(options.payload);
  const over = text.length > PAYLOAD_SHOWN_CHARS;
  return h.div.class('min-w-0').children(
    Code(h, {
      text: over ? `${text.slice(0, PAYLOAD_SHOWN_CHARS)}…` : text,
      language: json || options.cut ? 'json' : 'text',
      wrap: true,
      label: 'Payload',
    }),
    over || options.cut
      ? h.div.class('payload-cut').children(
          options.cut
            ? (options.whyCut ?? 'Only its start was logged')
            : `The first ${fmtNum(PAYLOAD_SHOWN_CHARS)} of ${fmtNum(text.length)} characters`,
          options.cut
            ? null
            : CopyButton(h, {
                key: 'copy',
                props: { text, what: 'all of it', label: 'Copy all', size: 'xs', quiet: true },
              }),
        )
      : null,
  );
};
