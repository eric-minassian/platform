/**
 * What each stage sent (`telemetryKeys.emailMessages`, kept `EMAIL_MESSAGE_DAYS`): rows the worker
 * writes from the events SES publishes about its messages.
 */
import {
  type EmailEventType,
  SentEmail,
  type SentEmailsResponse,
  telemetryKeys,
} from '@ericminassian/platform-core';
import { BadRequest } from '@ericminassian/platform-core/platform-api';
import { Context, Effect, Layer, Option, Schema } from 'effect';
import type { Key } from '../aws/dynamodb.ts';
import { TelemetryTable } from './telemetry.ts';

/** Messages a filtered read looks at before it answers with a cursor. */
const ROWS_READ_MAX = 1_000;
const PAGE_ROWS = 250;

const decodeRow = Schema.decodeUnknownOption(SentEmail);
/** A row's sort key: when it was sent, and SES's id. */
const CURSOR = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z#[\w.-]+$/;

export class SentEmails extends Context.Service<
  SentEmails,
  {
    /**
     * A page of a stage's messages, newest first: those to an address containing `to`, those whose
     * latest event is `status`.
     */
    list(
      app: string,
      stage: string,
      query: {
        /** Only those sent since (ISO 8601): the app that had the name before this one was someone else's. */
        readonly from: string;
        readonly to?: string | undefined;
        readonly status?: EmailEventType | undefined;
        readonly cursor?: string | undefined;
        readonly limit: number;
      },
    ): Effect.Effect<SentEmailsResponse, BadRequest>;
  }
>()('@ericminassian/platform-control-plane/SentEmails') {
  static readonly layer: Layer.Layer<SentEmails, never, TelemetryTable> = Layer.effect(
    SentEmails,
    Effect.gen(function* () {
      const telemetry = yield* TelemetryTable;

      const list = Effect.fn('SentEmails.list')(function* (
        app: string,
        stage: string,
        query: Parameters<SentEmails['Service']['list']>[2],
      ) {
        if (query.cursor !== undefined && !CURSOR.test(query.cursor))
          return yield* BadRequest.of('the cursor is not one this API gave out');
        const pk = telemetryKeys.emailMessages(app, stage);
        // Addresses as they were given: matched here, where case can be left out of it.
        const to = query.to?.trim().toLowerCase();
        const messages: SentEmail[] = [];
        let start: Key | undefined = query.cursor === undefined ? undefined : { pk, sk: query.cursor };
        for (let read = 0; read < ROWS_READ_MAX;) {
          const page = yield* telemetry
            .page(pk, query.from, '\uffff', { newestFirst: true, limit: PAGE_ROWS, start })
            .pipe(Effect.orDie);
          read += page.scanned;
          for (const item of page.items) {
            const row = Option.getOrUndefined(decodeRow(item));
            if (!row) continue;
            if (to && !row.to.toLowerCase().includes(to)) continue;
            if (query.status !== undefined && row.status !== query.status) continue;
            messages.push(row);
            if (messages.length === query.limit) return { messages, cursor: String(item.sk) };
          }
          if (Option.isNone(page.next)) return { messages };
          start = page.next.value;
        }
        return { messages, ...(start ? { cursor: String(start.sk) } : {}) };
      });

      return SentEmails.of({ list });
    }),
  );
}
