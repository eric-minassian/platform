/** Commands that only ask reads again: the toolbar's refresh, and Retry when the API stopped answering. */
import { Effect } from 'effect';
import { Command } from 'effect/ui';
import { ConsoleTag, WindowTag } from './window.ts';

/** Reads every read over the page's window again. */
export class RefreshWindow extends Command.Service<RefreshWindow>()('console/RefreshWindow', {
  invalidates: () => [WindowTag],
}) {
  static readonly layer = this.toLayer(() => Effect.void);
}

/** Reads everything on screen again. */
export class RetryReads extends Command.Service<RetryReads>()('console/RetryReads', {
  invalidates: () => [ConsoleTag],
}) {
  static readonly layer = this.toLayer(() => Effect.void);
}
