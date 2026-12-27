import { channel, defineApp, event, flag, queue, tracked } from '@ericminassian/platform/config';
import { Schema } from 'effect';

export const EmailJob = Schema.Struct({ to: Schema.String });
export type EmailJob = typeof EmailJob.Type;
/** Sent and received as a `DateTime.Utc`; an ISO string on the wire. */
export const Reminder = Schema.Struct({ at: Schema.DateTimeUtcFromString });
export type Reminder = typeof Reminder.Type;
export const TodoCreated = Schema.Struct({ id: Schema.String });
export type TodoCreated = typeof TodoCreated.Type;
export const BoardEvent = Schema.Struct({ stroke: Schema.Array(Schema.Finite) });
export type BoardEvent = typeof BoardEvent.Type;
export const Cursor = Schema.Struct({ x: Schema.Finite, y: Schema.Finite });
export type Cursor = typeof Cursor.Type;
export const Notice = Schema.Struct({ text: Schema.String });
export type Notice = typeof Notice.Type;

const app = defineApp({
  name: 'todo',
  queues: { emails: queue(EmailJob, { maxAttempts: 2 }), reminders: queue(Reminder), plain: {} },
  events: { 'todo.created': event(TodoCreated) },
  crons: { cleanup: '0 3 * * *' },
  storage: { uploads: {}, snapshots: { public: true, expireAfterDays: 7 } },
  secrets: { STRIPE_KEY: { description: 'Charges cards' } },
  web: { server: 'src/server.ts' },
  auth: true,
  email: { name: 'Todo', dailyLimit: 500 },
  analytics: {
    events: {
      'list.shared': tracked<{ size: number }>(),
      signup: tracked(),
      'list.renamed': tracked<{ to?: string }>(),
    },
    replay: 0.5,
  },
  flags: { 'new-board': flag(), pricing: flag({ variants: ['control', 'cheap'] }) },
  realtime: {
    subscribe: 'signed-in',
    channels: {
      board: channel(BoardEvent),
      'boards/*': channel(BoardEvent),
      'boards/cursors/*': channel(Cursor),
      'user/*': channel(Notice),
    },
  },
});
export default app;

declare module '@ericminassian/platform/config' {
  interface Register {
    app: typeof app;
  }
}
