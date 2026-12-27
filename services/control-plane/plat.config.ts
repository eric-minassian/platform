import { defineApp, queue } from '@ericminassian/platform/config';
import { StageJob } from './src/jobs/stage-job.ts';

const app = defineApp({
  name: 'platform',
  // What the public directory (and ericminassian.com) says about the platform.
  description: 'A personal platform that deploys, routes and observes every app listed here',
  web: {
    server: 'src/server.ts',
    static: 'web/dist',
    build: 'pnpm web:build',
    dev: { command: 'pnpm web:dev' },
    spa: true,
    // `/access` signs viewers of protected stages in (src/api/gate.ts).
    serverRoutes: ['/v1/', '/auth/', '/access/'],
    timeoutSeconds: 120,
    // Request mode: billed only while a request runs, where a Web Function bills an environment for
    // ~5 minutes after each visit. It ran in instance mode before because a Web Function scales on
    // its own vCPU quota, so the console kept answering when apps' request-mode servers and workers
    // used up the account's Lambda concurrency. Reserved concurrency keeps that: these 50 are the
    // console's alone. In request mode every request in flight needs an environment of its own, and
    // a console page fires ~15 API calls at once, so 50 leaves room for a few pages loading
    // together and CI polling deploys.
    compute: 'request',
    reservedConcurrency: 50,
    // A cold start is CPU-bound (Node's boot and the bundle's module code; nothing waits on the
    // network), and Lambda's CPU grows with memory: 1,024 MB took 690 ms (p50 of 8, November 2026).
    // The console's few thousand requests a day stay inside Lambda's free tier either way.
    memoryMb: 2048,
  },
  // The telemetry processor, crons and rollbacks: mostly waiting on DynamoDB and HTTP, so little
  // memory (Lambda bills GB-seconds). Below 512 MB this bundle's cold start, CPU-bound, drags.
  // Its invoke jobs' payloads stay out of its logs: SES's events hold apps' recipients and subjects.
  worker: { entry: 'src/worker.ts', timeoutSeconds: 300, memoryMb: 512, logPayload: false },
  queues: {
    // Deploys and destroys, in a function of their own: Lambda's full 15 minutes, and room for
    // artifacts. One run each: the watchdog fails a deploy whose run died, and a deploy is retried
    // by deploying again, never behind the author's back.
    stages: queue(StageJob, { memoryMb: 1024, timeoutSeconds: 900, maxAttempts: 1 }),
  },
  // The shared user pool's sign-in, for people who open a protected stage without being platform
  // members (src/api/gate.ts). The console's own sign-in is GitHub's.
  auth: true,
  crons: {
    pinger: '*/5 * * * *',
    watchdog: '*/5 * * * *',
    cost: '0 7 * * *',
    // Prices each prod server's traffic in both compute modes, and switches those due.
    compute: '30 7 * * *',
    reaper: '0 8 * * *',
    // Extends realtime's public subscribe key (AppSync keys last at most a year).
    'realtime-key': '0 9 * * *',
    // Deletes files of stores with `expireAfterDays`.
    'storage-expiry': '30 9 * * *',
    // Deletes the analytics ingest's visitor salts from before yesterday, once each UTC day starts.
    'analytics-salt': '5 0 * * *',
    // Evaluates alert rules; one read and done when there are none.
    alerts: '* * * * *',
  },
});

export default app;

declare module '@ericminassian/platform/config' {
  interface Register {
    app: typeof app;
  }
}
