import { defineApp, event, flag, queue, tracked } from '@ericminassian/platform/config';
import { EmailJob, TodoCreated } from './src/domain.ts';

// Everything this app needs from the platform. `plat` evaluates this file and
// provisions what it declares; the SDK checks names and payload types in code
// against it (see `Register` below), and encodes and decodes queue and event
// payloads with their schemas.
const app = defineApp({
  name: 'template-app',
  description: 'A todo app on the platform',
  web: {
    server: 'src/server.ts',
    static: 'web/dist',
    build: 'vite build --config web/vite.config.ts',
    dev: { command: 'vite --config web/vite.config.ts' },
    spa: true,
  },
  auth: true,
  db: true,
  // What a job is given is written to the worker's log, which everyone who manages the app can read:
  // not an email, whose job has its recipient and its text.
  queues: { emails: queue(EmailJob, { logPayload: false }) },
  events: { 'todo.created': event(TodoCreated) },
  crons: { cleanup: '0 3 * * *' },
  storage: ['uploads'],
  email: { name: 'Todo' },
  // Page views, vitals, errors and sessions come without code; `events` are the app's own.
  analytics: { events: { 'todo.completed': tracked<{ open: number }>() } },
  flags: { 'open-count': flag() },
});

export default app;

declare module '@ericminassian/platform/config' {
  interface Register {
    app: typeof app;
  }
}
