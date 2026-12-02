/**
 * The `platform` state table (single-table design), and what its
 * repositories share. The item layout lives in records.ts, which the
 * foundation also uses; repositories decode items with their schemas, so a
 * malformed item is a defect, not a value.
 */
import { Context, Effect, Layer, Schema } from 'effect';
import { Aws } from '../aws/clients.ts';
import type { Table } from '../aws/dynamodb.ts';
import { Settings } from '../config.ts';

export class StateTable extends Context.Service<StateTable, Table>()(
  '@ericminassian/platform-control-plane/StateTable',
) {
  static readonly layer: Layer.Layer<StateTable, never, Aws | Settings> = Layer.effect(
    StateTable,
    Effect.gen(function* () {
      const aws = yield* Aws;
      const settings = yield* Settings;
      return aws.ddb.table(Effect.map(settings.runtime, (r) => r.stateTable));
    }),
  );
}

/** `Apps.create` or `Orgs.create` found one with that name. */
export class AlreadyExists extends Schema.TaggedError<AlreadyExists, { readonly brand: unique symbol }>()(
  'AlreadyExists',
  {},
) {}

/** `Apps.create` found no org of the name it was given (deleted since it was read). */
export class OrgGone extends Schema.TaggedError<OrgGone, { readonly brand: unique symbol }>()(
  'OrgGone',
  {},
) {}

/** Fields to change; an `undefined` value removes the attribute. */
export type Patch<T> = { readonly [K in keyof T]?: T[K] | undefined };

/** Builds `SET #k0 = :v0, ... REMOVE #k1` for a partial update. */
export function setExpression(patch: Readonly<Record<string, unknown>>) {
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = {};
  const sets: string[] = [];
  const removes: string[] = [];
  Object.entries(patch).forEach(([k, v], i) => {
    names[`#k${i}`] = k;
    if (v === undefined) removes.push(`#k${i}`);
    else {
      values[`:v${i}`] = v;
      sets.push(`#k${i} = :v${i}`);
    }
  });
  const expr = [
    sets.length ? `SET ${sets.join(', ')}` : '',
    removes.length ? `REMOVE ${removes.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join(' ');
  return { expr, names, values };
}
