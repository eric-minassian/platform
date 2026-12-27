/**
 * Long values as a review shows them. A review isn't where a megabyte is read, but it has to show what
 * changes, wherever in the value that is.
 */

/** Never half of a character that's two units long. */
const boundary = (text: string, at: number): number =>
  at > 0 && at < text.length && /[\uDC00-\uDFFF]/.test(text[at]!) ? at - 1 : at;
const slice = (text: string, from: number, to: number) =>
  text.slice(boundary(text, from), boundary(text, to));

/** At most about `most` characters of `text`: those from `from` to `to`, and some around them. */
const part = (text: string, from: number, to: number, most: number): string => {
  if (text.length <= most) return text;
  const around = Math.floor(most / 5);
  const start = Math.max(0, from - around);
  const before = start > 0 ? '…' : '';
  if (to - start <= most) {
    const end = Math.min(text.length, start + most);
    return `${before}${slice(text, start, end)}${end < text.length ? '…' : ''}`;
  }
  // More of it changed than there's room for: how that begins, and how it ends.
  const half = Math.floor(most / 2);
  const end = Math.min(text.length, to + around);
  return `${before}${slice(text, start, start + half)} … ${slice(text, end - half, end)}${end < text.length ? '…' : ''}`;
};

/** One value, from its start. */
export const excerpt = (text: string, most: number): string => part(text, 0, 0, most);

/** Versions of one value: of each, the part where they differ. */
export function excerpts(texts: ReadonlyArray<string>, most: number): ReadonlyArray<string> {
  const [first = '', ...others] = texts;
  if (texts.every((text) => text.length <= most)) return texts;
  if (others.every((text) => text === first)) return texts.map((text) => excerpt(text, most));
  const shortest = Math.min(...texts.map((text) => text.length));
  let same = 0;
  while (same < shortest && others.every((text) => text[same] === first[same])) same++;
  let alike = 0;
  while (
    alike < shortest - same &&
    others.every((text) => text[text.length - 1 - alike] === first[first.length - 1 - alike])
  )
    alike++;
  return texts.map((text) => part(text, same, text.length - alike, most));
}
