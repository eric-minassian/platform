/**
 * Where the stepped pieces' steps happen in the code: a repo path and,
 * optionally, text on the line a link should point at. scripts/generate/architecture.ts
 * finds each line (a gap if its text is gone) and writes the GitHub links to
 * src/generated/architecture.json under `<piece>:<step>`, so a moved function
 * fails the docs build instead of leaving a stale link.
 */

export interface CodeRef {
  readonly path: string;
  /** Text on the line the link points at; the first line containing it. */
  readonly find?: string;
}

const EDGE_FN = 'packages/core/src/cloudfront-function.ts';

/** A request's hops (RequestJourney), by the hop's id. */
export const REQUEST_REFS = {
  lookup: [
    { path: EDGE_FN, find: 'async function handler(event)' },
    { path: 'packages/core/src/router/decide.js', find: 'export function decide' },
  ],
  static: [{ path: EDGE_FN, find: "if (d.t === 'static') {" }],
  missing: [{ path: 'foundation/src/not-found.ts', find: 'export async function answer' }],
  server: [
    { path: EDGE_FN, find: "if (rec.c === 'r') {" },
    { path: 'packages/sdk/src/runtime/lambda-http.ts', find: 'export async function fromEdge' },
  ],
  realtime: [{ path: EDGE_FN, find: 'async function realtime(req, rec)' }],
  storage: [{ path: EDGE_FN, find: "if (d.t === 'storage') {" }],
  agent: [{ path: EDGE_FN, find: "if (d.t === 'agent') {" }],
  beacon: [
    { path: EDGE_FN, find: 'async function beacon(req, rec)' },
    { path: 'packages/engine/src/analytics/ingest.ts', find: 'export function createIngest' },
  ],
  health: [{ path: EDGE_FN, find: 'function health(rec)' }],
  serverHealth: [{ path: 'packages/sdk/src/runtime/server.ts', find: 'if (url.pathname === HEALTH_PATH)' }],
  notfound: [{ path: EDGE_FN, find: 'function notFound()' }],
} as const satisfies Record<string, readonly CodeRef[]>;
export type RequestRef = keyof typeof REQUEST_REFS;

/** A failing job's steps (JobRetries), by the step's kind. */
export const JOB_REFS = {
  send: [{ path: 'packages/sdk/src/runtime/jobs.ts', find: 'export async function deliver(' }],
  arrive: [{ path: 'packages/core/src/jobs.ts', find: 'export function toJob(' }],
  run: [{ path: 'packages/sdk/src/runtime/worker.ts', find: 'await runJob(job.kind' }],
  retry: [
    { path: 'packages/sdk/src/runtime/jobs.ts', find: 'export async function afterFailure(' },
    { path: 'packages/core/src/jobs.ts', find: 'export function retryDelaySeconds(' },
  ],
  dead: [{ path: 'packages/sdk/src/runtime/jobs.ts', find: 'export async function deadLetter(' }],
  redrive: [
    { path: 'services/control-plane/src/jobs/queues.ts', find: "Effect.fn('AppQueues.redrive')" },
    { path: 'packages/core/src/jobs.ts', find: 'export function readDeadLetter(' },
  ],
} as const satisfies Record<string, readonly CodeRef[]>;
export type JobRef = keyof typeof JOB_REFS;
