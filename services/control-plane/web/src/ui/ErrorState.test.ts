import { describe, expect, it } from '@effect/vitest';
import { Effect, Layer } from 'effect';
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing';
import { TestHost } from 'effect/ui/testing';
import { ApiFailure } from '#domain/errors';
import { RetryReads } from '../queries/refresh.ts';
import { ErrorState, ReloadConsole } from './ErrorState.ts';

const shown = (failure: ApiFailure, inline = false) =>
  HtmlPlay.make(ErrorState, { title: "Couldn't load errors", failure, inline }).pipe(
    Effect.provide(Layer.merge(TestHost.layer(), RetryReads.layer)),
  );

describe('ErrorState', () => {
  it.live("an answer the console can't read offers Reload: asking again would get the same answer", () =>
    Effect.gen(function* () {
      const unreadable = new ApiFailure({
        kind: 'invalid',
        code: 'unreadable',
        message: 'Unexpected response from the platform. Reload the console.',
      });
      for (const inline of [false, true]) {
        const play = yield* shown(unreadable, inline);
        yield* play.expect(HtmlLocator.role('button', { name: 'Retry' })).toBeAbsent();
        yield* play.click(HtmlLocator.role('button', { name: 'Reload' }));
        const ran = play.root
          .log()
          .filter((entry) => entry._tag === 'CommandStarted' && entry.name === ReloadConsole.name);
        expect(ran).toHaveLength(1);
      }
    }).pipe(Effect.scoped),
  );

  it.live('any other failure offers Retry', () =>
    Effect.gen(function* () {
      const failed = new ApiFailure({
        kind: 'server',
        status: 500,
        message: 'The platform ran into a problem. Try again in a moment.',
      });
      for (const inline of [false, true]) {
        const play = yield* shown(failed, inline);
        yield* play.expect(HtmlLocator.role('button', { name: 'Retry' })).toExist();
        yield* play.expect(HtmlLocator.role('button', { name: 'Reload' })).toBeAbsent();
      }
    }).pipe(Effect.scoped),
  );

  it.live('a row whose card asks its read again itself hands Retry to the card, and reads nothing else', () =>
    Effect.gen(function* () {
      const failed = new ApiFailure({ kind: 'unreachable', message: "Couldn't reach the platform." });
      const play = yield* HtmlPlay.make(ErrorState, {
        title: "Couldn't load older lines",
        failure: failed,
        inline: true,
        own: true,
      }).pipe(Effect.provide(Layer.merge(TestHost.layer(), RetryReads.layer)));
      yield* play.click(HtmlLocator.role('button', { name: 'Retry' }));
      const log = play.root.log();
      const emitted = log.flatMap((entry) => (entry._tag === 'Update' ? entry.events : []));
      expect(emitted).toEqual([expect.objectContaining({ _tag: 'Retried' })]);
      const reads = log.filter((entry) => entry._tag === 'CommandStarted' && entry.name === RetryReads.name);
      expect(reads).toHaveLength(0);
    }).pipe(Effect.scoped),
  );

  it.live("a card's row keeps the card's room, and sits in the middle of it", () =>
    Effect.gen(function* () {
      const failed = new ApiFailure({
        kind: 'server',
        status: 500,
        message: 'The platform ran into a problem.',
      });
      const play = yield* HtmlPlay.make(ErrorState, {
        title: "Couldn't load the pages",
        failure: failed,
        inline: true,
        height: 240,
      }).pipe(Effect.provide(Layer.merge(TestHost.layer(), RetryReads.layer)));
      yield* play.expect(HtmlLocator.role('alert')).toHaveAttribute('style', /min-height:\s*240px/);
      yield* play.expect(HtmlLocator.role('button', { name: 'Retry' })).toExist();
    }).pipe(Effect.scoped),
  );
});
