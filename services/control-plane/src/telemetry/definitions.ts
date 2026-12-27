/**
 * How a stage's collections are defined, as its deployments reported them (`coll` lines, core's
 * collections.ts): a `telemetryKeys.collections` row each, which keeps the live deployment's report
 * and the newest of the others'. A deployment's processes run before it goes live and for a while
 * after another does, and theirs is not how the live one keys its documents.
 */
import { CollectionDefinition } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import type { Row } from '../repos/telemetry.ts';

/** What one deployment said of a collection. */
const reportOf = <S extends Schema.Constraint>(def: S) =>
  Schema.Struct({ rev: Schema.String, at: Schema.Finite, def });

/** A collection's row as it's written: each definition as the JSON it was reported in. */
export const ReportedRow = Schema.Struct({
  /** Raised by each write, whose condition is that no other came first. */
  v: Schema.Finite,
  said: Schema.Array(reportOf(Schema.String)),
  ttl: Schema.Finite,
});
export type ReportedRow = typeof ReportedRow.Type;
export type Report = ReportedRow['said'][number];

/** The row as it's read (`definitionNow`). */
export const DefinitionRow = Schema.Struct({
  sk: Schema.String,
  said: Schema.Array(reportOf(Schema.fromJsonString(CollectionDefinition))),
});

/** Deployment ids sort by time. */
const newestFirst = <R extends { readonly rev: string }>(said: ReadonlyArray<R>) =>
  said.toSorted((a, b) => (a.rev < b.rev ? 1 : a.rev > b.rev ? -1 : 0));

/** `said` with `report` in it: the live deployment's and the newest other's (pure). */
export const withReport = (
  said: ReadonlyArray<Report>,
  report: Report,
  live: string | undefined,
): ReadonlyArray<Report> => {
  const all = newestFirst([report, ...said.filter((r) => r.rev !== report.rev)]);
  return [...all.filter((r) => r.rev === live), ...all.filter((r) => r.rev !== live)].slice(0, 2);
};

/**
 * The live deployment's report; without one, the newest there is, and that it isn't the live one's (pure).
 */
export const definitionNow = (said: (typeof DefinitionRow.Type)['said'], live: string | undefined) => {
  const all = newestFirst(said);
  const its = all.find((r) => r.rev === live);
  const report = its ?? all[0];
  return report && { def: report.def, rev: report.rev, live: its !== undefined };
};

/** A row that holds one deployment's definition of a collection. */
export const reportedRow = (
  key: { readonly pk: string; readonly sk: string },
  report: Report,
  ttl: number,
): Row => ({ ...key, v: 1, said: [report], ttl });
