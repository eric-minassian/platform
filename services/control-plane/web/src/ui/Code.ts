/**
 * Code and data as they're read: JSON (a document, a payload, a log line), the
 * app's `plat.config.ts`, a file's first lines, coloured from the syntax palette.
 * Colour only helps the eye: a value never needs it to be told apart.
 *
 *   Json(h, item)                             a value, or text that should be JSON
 *   Code(h, { text, language: 'ts', numbered: true })
 */
import { Option, Schema } from 'effect';
import type { Html } from 'effect/ui/html';

export type Language = 'json' | 'ts' | 'xml' | 'text';

type Kind = 'key' | 'string' | 'number' | 'comment' | 'tag' | 'word';

const PATTERN: Record<Exclude<Language, 'text'>, RegExp> = {
  // A name before its colon, then strings, numbers and the three words JSON has.
  json: /(?<key>"(?:[^"\\]|\\.)*"(?=\s*:))|(?<string>"(?:[^"\\]|\\.)*")|(?<number>-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|(?<word>\b(?:true|false|null)\b)/g,
  ts: /(?<comment>\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(?<string>'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`)|(?<number>\b\d[\d_]*(?:\.\d+)?\b)|(?<word>\b(?:import|export|default|from|const|let|return|async|await|function|new|type|interface|as|true|false|null|undefined)\b)|(?<key>\b[A-Za-z_$][\w$]*(?=\s*:))/g,
  // XML and HTML: a tag's own marks and name, its attributes, and their values.
  xml: /(?<comment><!--[\s\S]*?(?:-->|$))|(?<tag><[/?!]?[A-Za-z][\w:.-]*|[/?]?>)|(?<word>[\w:.-]+(?==["']))|(?<string>(?<==)(?:"[^"]*"|'[^']*'))/g,
};

/** The text cut at what has a colour. */
const tokens = (
  text: string,
  language: Language,
): ReadonlyArray<{ readonly kind?: Kind; readonly text: string }> => {
  if (language === 'text') return [{ text }];
  const out: Array<{ readonly kind?: Kind; readonly text: string }> = [];
  let at = 0;
  for (const match of text.matchAll(PATTERN[language])) {
    if (match.index > at) out.push({ text: text.slice(at, match.index) });
    const kind = Object.entries(match.groups ?? {}).find(([, value]) => value !== undefined)?.[0] as Kind;
    out.push({ kind, text: match[0] });
    at = match.index + match[0].length;
  }
  if (at < text.length) out.push({ text: text.slice(at) });
  return out;
};

const coloured = <M>(h: Html.H<M>, text: string, language: Language) =>
  tokens(text, language).map((token, i) =>
    token.kind === undefined
      ? token.text
      : h.span.key(String(i)).class('syn').attr('data-kind', token.kind).children(token.text),
  );

export const Code = <M>(
  h: Html.H<M>,
  options: {
    readonly text: string;
    readonly language?: Language | undefined;
    /** Each line with its number. */
    readonly numbered?: boolean | undefined;
    /** Long lines wrap rather than scroll sideways. */
    readonly wrap?: boolean | undefined;
    readonly label?: string | undefined;
  },
) => {
  const { text, language = 'text', numbered, wrap } = options;
  const block = h.pre.class('code').attrs({
    'data-wrap': wrap ? '' : undefined,
    'aria-label': options.label,
    // What scrolls sideways can be scrolled from the keyboard.
    tabindex: wrap ? undefined : '0',
  });
  if (!numbered) return block.children(coloured(h, text, language));
  return block.children(
    text.split('\n').map((line, i) => {
      const at = String(i + 1);
      return h.span
        .key(at)
        .class('code-line')
        .attr('data-line', at)
        .children(coloured(h, line, language), '\n');
    }),
  );
};

const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/** A value as JSON, two spaces to a level; text that isn't JSON as it is. */
export const Json = <M>(
  h: Html.H<M>,
  value: unknown,
  options: { readonly label?: string | undefined } = {},
) => {
  const read = typeof value === 'string' ? parsed(value) : Option.some(value);
  return Option.match(read, {
    onNone: () => Code(h, { text: String(value), wrap: true, label: options.label }),
    onSome: (json) =>
      Code(h, {
        text: JSON.stringify(json, null, 2) ?? '',
        language: 'json',
        wrap: true,
        label: options.label,
      }),
  });
};
