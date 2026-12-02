/** What the Jobs page's parts share: a job's kind as a mark, counts in words, and a payload as it reads best. */
import { Option, Schema } from 'effect';
import type { Html } from 'effect/ui/html';
import { fmtNum } from '#domain/format';
import { Badge } from '../../ui/parts.ts';

/** "1 job", "12 jobs". */
export const plural = (n: number, one: string, many = `${one}s`) => `${fmtNum(n)} ${n === 1 ? one : many}`;

/** A job's kind (queue, event, cron, invoke, or unknown for a message the platform didn't write). */
export const KindBadge = <M>(h: Html.H<M>, kind: string) => Badge(h, kind);

/** A job's kind and name, as tables list it. */
export const JobName = <M>(h: Html.H<M>, kind: string, name: string) =>
  h.span
    .class('flex min-w-0 items-center gap-2 whitespace-nowrap')
    .children(KindBadge(h, kind), kind === 'unknown' ? null : h.span.class('mono truncate').children(name));

/** A count that's trouble when it isn't zero reads in the bad tone. */
export const Flagged = <M>(h: Html.H<M>, text: string, bad: boolean) =>
  h.span.class(bad ? 'text-[var(--bad)]' : '').children(text);

/** The payload indented when it's complete JSON; a cut preview stays as it came. */
export const prettyJson = (text: string): string =>
  Option.match(Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))(text), {
    onNone: () => text,
    onSome: (value) => JSON.stringify(value, null, 2),
  });
