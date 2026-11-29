/**
 * The ways the request in TelemetryLine can go, shared by the build step that
 * runs the platform's code for each (TelemetryLine.astro) and the island.
 */

export interface TelemetryCase {
  /** It answered 500. */
  readonly failed: boolean;
  /** It took over a second. */
  readonly slow: boolean;
  /** Its trace id is one `traceSampled` keeps. */
  readonly sampled: boolean;
}

export const TELEMETRY_CASES: readonly TelemetryCase[] = [false, true].flatMap((failed) =>
  [false, true].flatMap((slow) => [false, true].map((sampled) => ({ failed, slow, sampled }))),
);

export const caseKey = (c: TelemetryCase) => `${+c.failed}${+c.slow}${+c.sampled}`;
export type CaseKey = ReturnType<typeof caseKey>;

/** What the platform made of one case. Every leaf is a string (string-table.ts). */
export type TelemetryReadout = {
  readonly trace: string;
  /** What the server wrote to stdout, in order; `forwarded` is `yes` for lines the subscription filter sends on. */
  readonly lines: ReadonlyArray<{ readonly kind: string; readonly json: string; readonly forwarded: string }>;
  /** Each line as the console's log search shows it (`toLogLine`). */
  readonly logs: ReadonlyArray<{ readonly time: string; readonly level: string; readonly message: string }>;
  /** The rollup rows the telemetry processor adds to; `add` is JSON. */
  readonly rollups: ReadonlyArray<{ readonly pk: string; readonly sk: string; readonly add: string }>;
  readonly errors: ReadonlyArray<{ readonly pk: string; readonly sk: string; readonly name: string }>;
  /** What `plat traces <id>` prints. */
  readonly printed: string;
  readonly root: { readonly dur: string; readonly status: string };
  /** The span lines written, if any. */
  readonly spans: ReadonlyArray<{
    readonly op: string;
    readonly name: string;
    readonly start: string;
    readonly dur: string;
    readonly status: string;
  }>;
};
