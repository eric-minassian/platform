/**
 * Telemetry processor I/O: a batch's rollup rows, error groups and collection
 * definitions, one write each (the processor decides which are due:
 * `batch.ts`), alerts on new (or regressed) error groups, and the trace list's
 * rows.
 */
import { Cause, Context, Effect, Layer, Option } from 'effect';
import { AlertsTopic } from '../alerts/topic.ts';
import type { AwsError } from '../aws/error.ts';
import { Settings } from '../config.ts';
import { GitHub } from '../github.ts';
import { Apps } from '../repos/apps.ts';
import { Stages } from '../repos/stages.ts';
import { TelemetryTable } from '../repos/telemetry.ts';
import {
  type DefinitionUpdate,
  type ErrorGroupUpdate,
  maxFollowUps,
  type RollupUpdate,
  rollupUpdateInput,
} from './aggregate.ts';
import { ReportedRow, withReport } from './definitions.ts';
import {
  markTracesListed,
  type TraceListItem,
  traceListGaps,
  writeListGaps,
  writeTraceList,
} from './lists.ts';
import { lateMark, type UsesDay } from './uses.ts';

/** Where the console shows an error group. */
export function errorGroupUrl(consoleUrl: string, g: Pick<ErrorGroupUpdate, 'app' | 'stage' | 'sk'>): string {
  return `${consoleUrl}/apps/${g.app}/errors?stage=${encodeURIComponent(g.stage)}&fp=${g.sk}`;
}

/** How old an unchanged report gets before it's written again, so its row's `ttl` moves on. */
const DEFINITION_FRESH_MS = 86_400_000;
/** Times a definition is written while other batches write the same collection's. */
const DEFINITION_TRIES = 5;

/**
 * DynamoDB's refusal to grow a row past 400 KB, which only an hour's calls could reach: a stage whose
 * callers are made-up paths by the thousand (`MAX_PAIRS` a batch).
 */
const isFull = (e: AwsError) => e.code === 'ValidationException' && /item size/i.test(e.message);

export class TelemetryWriter extends Context.Service<
  TelemetryWriter,
  {
    /**
     * Adds a rollup row's counters and labels, then raises its maxima. Fails only when the add does:
     * once it's in, the row holds the batch's counts, and a maximum it couldn't raise is logged. So
     * is an add to a row that's full, which no retry would fit, or it would hold up its whole batch.
     */
    rollup(update: RollupUpdate): Effect.Effect<void, AwsError>;
    /**
     * Adds to an error group; true when it is new, or was resolved and comes back (reopened, unless
     * that write fails, which is logged: the group's next occurrence reopens it).
     */
    group(group: ErrorGroupUpdate): Effect.Effect<boolean, AwsError>;
    /**
     * Keeps a deployment's definition of a collection beside the live deployment's (`withReport`).
     * Every process start reports its own, so the row is read first, and written only when this
     * deployment's report is new or a day old.
     */
    definition(definition: DefinitionUpdate): Effect.Effect<void, AwsError>;
    /** Marks a day whose hours a batch added to after it ended (`uses.ts`), so it's added up again. */
    late(day: UsesDay): Effect.Effect<void, AwsError>;
    /** Emails the alerts topic about a new or regressed group, and opens its issue; a failure is logged. */
    alert(group: ErrorGroupUpdate): Effect.Effect<void>;
    /**
     * Puts a batch's trace list rows (`traceListItems`). Never fails, so it can't fail a batch
     * whose rollups are in: rows it couldn't put make their days gaps (`traceListGaps`), whose
     * reads ask Logs Insights, and a gap it couldn't record is logged.
     */
    list(items: ReadonlyArray<TraceListItem>): Effect.Effect<void>;
  }
>()('@ericminassian/platform-control-plane/TelemetryWriter') {
  static readonly layer: Layer.Layer<
    TelemetryWriter,
    never,
    AlertsTopic | Apps | GitHub | Settings | Stages | TelemetryTable
  > = Layer.effect(
    TelemetryWriter,
    Effect.gen(function* () {
      const alerts = yield* AlertsTopic;
      const telemetry = yield* TelemetryTable;
      const settings = yield* Settings;
      const appRepo = yield* Apps;
      const github = yield* GitHub;
      const stages = yield* Stages;

      const group = Effect.fnUntraced(function* (g: ErrorGroupUpdate) {
        const old = yield* telemetry.update({
          Key: { pk: g.pk, sk: g.sk },
          UpdateExpression:
            'ADD #count :c SET #lastSeen = :ls, #firstSeen = if_not_exists(#firstSeen, :fs), #name = :n, ' +
            '#message = :m, #source = :src, #sample = :sample, #stage = :stage, #app = :app, ' +
            '#status = if_not_exists(#status, :open)',
          ExpressionAttributeNames: {
            '#count': 'count',
            '#lastSeen': 'lastSeen',
            '#firstSeen': 'firstSeen',
            '#name': 'name',
            '#message': 'message',
            '#source': 'source',
            '#sample': 'sample',
            '#stage': 'stage',
            '#app': 'app',
            '#status': 'status',
          },
          ExpressionAttributeValues: {
            ':c': g.count,
            ':ls': g.lastSeen,
            ':fs': g.firstSeen,
            ':n': g.name,
            ':m': g.message,
            ':src': g.source,
            ':sample': g.sample,
            ':stage': g.stage,
            ':app': g.app,
            ':open': 'open',
          },
          ReturnValues: 'ALL_OLD',
        });
        if (Option.isNone(old)) return true;
        if (old.value.status !== 'resolved') return false;
        // A resolved error came back: reopen it and alert again.
        yield* telemetry
          .update({
            Key: { pk: g.pk, sk: g.sk },
            UpdateExpression: 'SET #status = :open',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: { ':open': 'open' },
          })
          .pipe(
            Effect.catchTag('AwsError', (e) =>
              Effect.logWarning('a regressed error group was not reopened', Cause.fail(e)).pipe(
                Effect.annotateLogs({ group: `${g.pk} ${g.sk}`, code: e.code }),
              ),
            ),
          );
        return true;
      });

      const notify = Effect.fn('TelemetryWriter.alert')(function* (g: ErrorGroupUpdate) {
        const url = errorGroupUrl(settings.consoleUrl, g);
        const text = [
          `${g.name}: ${g.message}`,
          `App: ${g.app} (${g.stage})  Source: ${g.source}${g.sample.route ? `  Route: ${g.sample.route}` : ''}${g.sample.job ? `  Job: ${g.sample.job}` : ''}`,
          `First seen: ${g.firstSeen}`,
          '',
          g.sample.stack ?? '(no stack)',
          '',
          url,
        ].join('\n');

        yield* alerts.publish(`[platform] ${g.app}/${g.stage}: ${g.name}`.slice(0, 99), text);

        // Prod errors also become an issue in the app's repo, so an agent can pick them up.
        if (g.stage !== 'prod') return;
        const [ghApp, appRecord] = yield* Effect.all([settings.githubApp, appRepo.get(g.app)], {
          concurrency: 'unbounded',
        });
        if (Option.isNone(ghApp) || Option.isNone(appRecord)) return;
        yield* github.openIssue(ghApp.value, appRecord.value.repo, {
          title: `[error] ${g.name}: ${g.message}`.slice(0, 200),
          body: `Reported automatically by the platform.\n\n\`\`\`\n${text}\n\`\`\`\n\nLogs, traces and occurrences: ${url}\n\nInvestigate with \`plat errors ${g.app} --stage ${g.stage}\` and \`plat traces ${g.app} <trace>\`.`,
          labels: ['platform-error'],
        });
      });

      const rollup = Effect.fnUntraced(function* (u: RollupUpdate) {
        const row = yield* telemetry
          .update(rollupUpdateInput(u))
          .pipe(
            Effect.catchIf(isFull, () =>
              Effect.as(
                Effect.logWarning('a rollup row is full: a batch’s counts of it are lost').pipe(
                  Effect.annotateLogs({ row: `${u.pk} ${u.sk}` }),
                ),
                Option.none(),
              ),
            ),
          );
        // A concurrent batch that raised it further already wrote the larger value.
        yield* Effect.forEach(
          maxFollowUps(u, Option.getOrUndefined(row)),
          (input) =>
            telemetry.update(input).pipe(
              Effect.catchTags({
                ConditionFailed: () => Effect.void,
                AwsError: (e) =>
                  Effect.logWarning('a rollup maximum was not raised', Cause.fail(e)).pipe(
                    Effect.annotateLogs({ row: `${u.pk} ${u.sk}`, code: e.code }),
                  ),
              }),
            ),
          { discard: true },
        );
      });

      const definition = Effect.fnUntraced(function* ({
        pk,
        sk,
        app,
        stage,
        ttl,
        ...report
      }: DefinitionUpdate) {
        for (let attempt = 0; attempt < DEFINITION_TRIES; attempt++) {
          const row = yield* telemetry.get(ReportedRow, pk, sk, { consistent: attempt > 0 });
          const { v, said, ttl: until } = Option.getOrElse(row, () => ({ v: 0, said: [], ttl: 0 }));
          const known = said.find((r) => r.rev === report.rev);
          if (
            known &&
            (known.at >= report.at ||
              (known.def === report.def && report.at - known.at < DEFINITION_FRESH_MS))
          )
            return;
          const live = Option.getOrUndefined(yield* stages.get(app, stage))?.currentDeployment;
          const kept = withReport(said, report, live);
          if (!kept.includes(report)) return;
          const done = yield* telemetry
            .put({
              Item: { pk, sk, v: v + 1, said: kept, ttl: Math.max(until, ttl) },
              ConditionExpression: 'attribute_not_exists(pk) OR v = :v',
              ExpressionAttributeValues: { ':v': v },
            })
            .pipe(
              Effect.as(true),
              Effect.catchTag('ConditionFailed', () => Effect.succeed(false)),
            );
          if (done) return;
        }
        yield* Effect.logWarning(
          'a collection’s definition was not kept: other batches kept writing it',
        ).pipe(Effect.annotateLogs({ row: `${pk} ${sk}`, rev: report.rev }));
      });

      const late = (day: UsesDay) => telemetry.put({ Item: lateMark(day) });

      const alert = (g: ErrorGroupUpdate) =>
        notify(g).pipe(Effect.catchCause((cause) => Effect.logWarning('error alert failed', cause)));

      // Whether this instance knows the trace list's `since` is written.
      let listed = false;
      const list = Effect.fn('TelemetryWriter.list')(
        function* (items: ReadonlyArray<TraceListItem>) {
          if (items.length === 0) return;
          // Rows written before `since` is are harmless: a later batch tries again.
          if (!listed)
            listed = yield* markTracesListed(telemetry).pipe(
              Effect.as(true),
              Effect.catchTag('AwsError', (e) =>
                Effect.as(
                  Effect.logWarning('the trace list’s start not recorded', Cause.fail(e)).pipe(
                    Effect.annotateLogs({ code: e.code }),
                  ),
                  false,
                ),
              ),
            );
          const { unwritten, error } = yield* writeTraceList(telemetry, items);
          if (unwritten.length === 0) return;
          const gaps = traceListGaps(unwritten);
          yield* Effect.logWarning('trace list rows not written; their days read Logs Insights').pipe(
            Effect.annotateLogs({ rows: unwritten.length, days: gaps.length, code: error?.code ?? '' }),
          );
          yield* writeListGaps(telemetry, gaps).pipe(
            Effect.catchTag('AwsError', (e) =>
              Effect.logError(
                'trace list gaps not recorded: those days of the list miss rows',
                Cause.fail(e),
              ).pipe(
                Effect.annotateLogs({ days: gaps.map((g) => `${g.pk} ${g.sk}`).join(', '), code: e.code }),
              ),
            ),
          );
        },
        // Nor can anything else in it.
        Effect.catchCause((cause) => Effect.logError('trace list write failed', cause)),
      );

      return TelemetryWriter.of({ rollup, group, definition, late, alert, list });
    }),
  );
}
