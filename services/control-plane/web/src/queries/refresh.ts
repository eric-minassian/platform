/** Asks reads again: Retry, when the API stopped answering. */
import { Effect } from 'effect';
import { Command } from 'effect/ui';
import { ConsoleTag } from './window.ts';

/** Reads everything on screen again. */
export class RetryReads extends Command.Service<RetryReads>()('console/RetryReads', {
  invalidates: () => [ConsoleTag],
}) {
  static readonly layer = this.toLayer(() => Effect.void);
}

export const RefreshLive = RetryReads.layer;
