/**
 * What's known of a channel without listening to it: what published to it over the range, from the
 * calls the stage's own code reported, and what kinds of event its schema declares. AppSync counts
 * neither messages nor subscribers by channel.
 */
import { parseNodeId, type Use, type UsesResponse } from '@ericminassian/platform-core';
import { Predicate } from 'effect';
import { fmtNum } from '#domain/format';
import { channelCovers } from '#domain/nodes';
import { alternativesOf, propertiesOf, shapeOf } from '#domain/shapes';
import { countedMinutes } from '#domain/uses';

export interface Publishing {
  /** What published to it, the most calls first. */
  readonly from: ReadonlyArray<Use>;
  readonly calls: number;
  readonly errors: number;
  readonly ms: number;
  /** Its calls spread over the range, or since they're counted. */
  readonly perMinute: number;
}

/**
 * What published to a channel, or to any a pattern covers. A call names the declared channel, so for
 * one channel of a pattern it's everything published to the pattern.
 */
export const publishingTo = (
  channel: string,
  read: Pick<UsesResponse, 'from' | 'to' | 'sdk' | 'uses'>,
): Publishing => {
  const from = read.uses
    .filter((use) => {
      const to = parseNodeId(use.to);
      return to?.kind === 'channel' && (channelCovers(channel, to.name) || channelCovers(to.name, channel));
    })
    .toSorted((a, b) => b.calls - a.calls);
  const sum = (of: (use: Use) => number) => from.reduce((n, use) => n + of(use), 0);
  const calls = sum((use) => use.calls);
  const minutes = countedMinutes(read);
  return {
    from,
    calls,
    errors: sum((use) => use.errors),
    ms: sum((use) => use.ms),
    perMinute: minutes > 0 ? calls / minutes : 0,
  };
};

/** A rate as a figure: `42`, `3.7`, and `<0.1` where it rounds to nothing but isn't. */
export const fmtRate = (rate: number): string =>
  rate === 0
    ? '0'
    : rate < 0.1
      ? '<0.1'
      : rate < 10
        ? String(Number(rate.toFixed(1)))
        : fmtNum(Math.round(rate));

/** The fields an app may tell its events apart by, the likeliest first. */
const TYPE_FIELDS = ['type', '_tag', 'kind', 'event'] as const;

/** The kinds of event a channel's schema declares, in its order; none where it doesn't tell them apart. */
export const eventTypes = (schema: unknown): ReadonlyArray<string> => {
  if (schema === undefined) return [];
  const shape = shapeOf(schema, schema);
  const types = (shape.kind === 'union' ? alternativesOf(shape, schema) : [shape]).flatMap((member) => {
    const fields = propertiesOf(member, schema);
    const field = TYPE_FIELDS.flatMap((name) => fields.filter((each) => each.name === name))[0];
    return (field?.shape.choices ?? []).filter(Predicate.isString);
  });
  return [...new Set(types)];
};

/** What an event says it is: the first of the fields apps say it in. */
export const typeOfEvent = (event: unknown): string | undefined => named(event, TYPE_FIELDS)?.[1];

/** Who an event says it's from. */
export const senderOf = (event: unknown): string | undefined => named(event, SENDER_FIELDS)?.[1];

/** What an event says beside its type and who it's from, for a row that has a column for each. */
export const besideNamed = (event: unknown): unknown => {
  const told = new Set([named(event, TYPE_FIELDS)?.[0], named(event, SENDER_FIELDS)?.[0]]);
  return Predicate.isObject(event) && !Array.isArray(event)
    ? Object.fromEntries(Object.entries(event).filter(([field]) => !told.has(field)))
    : event;
};

const SENDER_FIELDS = ['user', 'from', 'by', 'author'];

const named = (event: unknown, names: ReadonlyArray<string>): readonly [string, string] | undefined => {
  if (!Predicate.isObject(event)) return undefined;
  const fields = event as Readonly<Record<string, unknown>>;
  for (const name of names) {
    const value = fields[name];
    if (Predicate.isString(value) && value !== '') return [name, value];
  }
  return undefined;
};
