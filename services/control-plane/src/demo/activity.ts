/**
 * What people changed on the demo's apps before it started: weeks of edits, flags, rules, secrets
 * and runs, each agreeing with what the demo now shows, so those that can be put back are.
 */
import type { AlertRule, FlagState } from '@ericminassian/platform-core';
import { alertEvent, dataEvent, flagEvent } from '../api/changes.ts';
import type { DocumentChange } from '../data.ts';
import { issueId } from '../issues.ts';
import type { NewEvent } from '../repos/activity.ts';
import {
  demoFlagsAtStart,
  EXPERIMENT_START,
  HEALTH_SHOWN,
  PREVIEW_FLAGS,
  RANKING_RAISED,
} from './analytics.ts';
import { deploymentsOf, INCIDENT, ROLLED_BACK, T0 } from './data.ts';
import { documentKey, ITEMS, SOURCES } from './documents.ts';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

export interface PastEvent {
  readonly app: string;
  readonly at: number;
  readonly event: NewEvent;
}

type Document = Readonly<Record<string, unknown>>;

/** An edit of atlas's documents on prod. */
const edit = (
  collection: string,
  documents: ReadonlyArray<{ readonly before?: Document; readonly after?: Document }>,
) =>
  dataEvent(
    collection,
    documents.map(({ before, after }): DocumentChange => {
      const document = (after ?? before)!;
      return {
        name: String(document.id),
        key: documentKey('atlas', collection, document),
        ...(before ? { before } : {}),
        ...(after ? { after } : {}),
      };
    }),
  );

const flagNow = (app: string, name: string, stage = 'prod'): FlagState =>
  demoFlagsAtStart().find((f) => f.app === app && f.name === name && f.stage === stage)!.state;
/** What a declared flag is before anyone sets it. */
const unset = (state: FlagState): FlagState => {
  const { serve: _serve, users: _users, ...rest } = state;
  return { ...rest, enabled: false, rollout: 0 };
};

/** Everything recorded before the demo started, with `rules` as they now are. */
export function pastEvents(rules: ReadonlyArray<AlertRule>): PastEvent[] {
  const source = (id: string) => SOURCES.find((s) => s.id === id)!;
  const lee = {
    id: 'usr_01jf7kp2',
    prefs: { digest: 'off', tags: [], layout: 'compact' },
  };
  const ranking = flagNow('atlas', 'new-ranking');
  const health = flagNow('atlas', 'source-health');
  const onPreview = {
    ranking: flagNow('atlas', 'new-ranking', 'pr-41'),
    health: flagNow('atlas', 'source-health', 'pr-41'),
    layout: flagNow('atlas', 'search-layout', 'pr-41'),
  };
  /** Before anyone but the two who tried it had it. */
  const rankingOff = { ...ranking, enabled: false, rollout: 0 };
  const { users: _pinned, ...rankingNew } = rankingOff;
  const [indexed, webp] = deploymentsOf('atlas', 'prod').slice(-2);
  const rule = (id: string) => rules.find((r) => r.id === id)!;
  const slow = rule('a_p95');
  const slowAtFirst = { ...slow, condition: { ...slow.condition, threshold: 800 } };
  /** Items someone deleted: two copies of one entry, from a feed that sent it twice. */
  const twice = [1, 2].map((n) => ({
    ...ITEMS[4]!,
    id: `itm_dupe0${n}`,
    publishedAt: new Date(Date.parse(ITEMS[4]!.publishedAt) - n * 1_000).toISOString(),
  }));
  const by =
    (app: string) => (actor: string, at: number, event: Omit<NewEvent, 'actor'>, stage?: string) => ({
      app,
      at,
      event: { ...(stage ? { stage } : {}), ...event, actor },
    });
  const atlas = by('atlas');
  const notes = by('notes');
  const inbox = by('inbox');
  return [
    atlas('jo-marsh', T0 - 95 * MIN, { kind: 'job.send', target: 'refresh' }, 'prod'),
    atlas('demo', RANKING_RAISED, flagEvent('new-ranking', { ...ranking, rollout: 25 }, ranking), 'prod'),
    atlas(
      'jo-marsh',
      T0 - 5 * HOUR,
      edit(
        'items',
        twice.map((before) => ({ before })),
      ),
      'prod',
    ),
    atlas(
      'ci:example/atlas',
      T0 - 6 * HOUR + 4 * MIN,
      { kind: 'access.token', expiresAt: new Date(T0 - 5 * HOUR + 4 * MIN).toISOString() },
      'pr-41',
    ),
    atlas(
      'demo',
      T0 - 4 * HOUR - 8 * MIN,
      { kind: 'access.token', expiresAt: new Date(T0 - 4 * HOUR - 8 * MIN + 7 * DAY).toISOString() },
      'pr-41',
    ),
    // New keys, which ended the token before them.
    atlas('demo', T0 - 4 * HOUR - 26 * MIN, { kind: 'access.rotate' }),
    atlas(
      'jo-marsh',
      T0 - 5 * HOUR - 12 * MIN,
      { kind: 'access.token', expiresAt: new Date(T0 - 5 * HOUR - 12 * MIN + DAY).toISOString() },
      'pr-41',
    ),
    atlas(
      'demo',
      INCIDENT.to + 12 * MIN,
      {
        kind: 'issue.resolve',
        target: issueId.error('fp_feedurl'),
        note: "TypeError: Cannot read properties of undefined (reading 'feedUrl')",
        changes: [{ path: 'status', before: 'open', after: 'resolved' }],
      },
      'prod',
    ),
    atlas('demo', T0 - 26 * HOUR, { kind: 'dead.redrive', target: 'refresh', count: 3 }, 'prod'),
    atlas(
      'jo-marsh',
      T0 - 29 * HOUR,
      edit('sources', [{ after: { ...source('src_42'), itemCount: 0, lastFetchedAt: null, etag: null } }]),
      'prod',
    ),
    atlas(
      'demo',
      T0 - 2 * DAY - 3 * HOUR,
      flagEvent('new-ranking', rankingOff, { ...ranking, rollout: 25 }),
      'prod',
    ),
    atlas('demo', HEALTH_SHOWN, flagEvent('source-health', { ...health, enabled: false }, health), 'prod'),
    atlas(
      'demo',
      T0 - 2 * DAY - 4 * HOUR,
      edit('sources', [
        {
          before: { ...source('src_lobsters'), feedUrl: 'http://lobste.rs/rss' },
          after: source('src_lobsters'),
        },
      ]),
      'prod',
    ),
    atlas(
      'jo-marsh',
      T0 - 3 * DAY - HOUR,
      edit('users', [{ before: { ...lee, prefs: { ...lee.prefs, digest: 'daily' } }, after: lee }]),
      'prod',
    ),
    atlas('demo', T0 - 3 * DAY - 5 * HOUR, { kind: 'cron.run', target: 'digest' }, 'prod'),
    atlas(
      'demo',
      PREVIEW_FLAGS + 6 * MIN,
      flagEvent('search-layout', unset(onPreview.layout), onPreview.layout),
      'pr-41',
    ),
    atlas(
      'demo',
      PREVIEW_FLAGS + 4 * MIN,
      flagEvent('new-ranking', unset(onPreview.ranking), onPreview.ranking),
      'pr-41',
    ),
    atlas(
      'jo-marsh',
      PREVIEW_FLAGS,
      flagEvent('source-health', unset(onPreview.health), onPreview.health),
      'pr-41',
    ),
    atlas('platform', T0 - 3.5 * DAY, { kind: 'stage.destroy', note: 'No deploy for 7 days' }, 'pr-38'),
    atlas(
      'jo-marsh',
      T0 - 4 * DAY,
      { kind: 'storage.put', target: 'covers/defaults/og.png', note: '312 KB, replaced' },
      'prod',
    ),
    atlas('demo', T0 - 6 * DAY, alertEvent(slowAtFirst, slow)),
    ...[rule('a_5xx'), slowAtFirst, rule('a_jobs')].map((made, i) =>
      atlas('demo', T0 - 7 * DAY + i * 3 * MIN, alertEvent(undefined, made)),
    ),
    atlas('demo', T0 - 8 * DAY, { kind: 'storage.delete', target: 'feeds', count: 14 }, 'prod'),
    atlas(
      'demo',
      T0 - 9 * DAY - 2 * HOUR,
      edit('sources', [{ before: { ...source('src_31'), status: 'ok' }, after: source('src_31') }]),
      'prod',
    ),
    atlas('demo', T0 - 9 * DAY, flagEvent('source-health', health, { ...health, enabled: false }), 'prod'),
    atlas(
      'demo',
      EXPERIMENT_START,
      {
        kind: 'experiment.start',
        target: 'search-layout',
        changes: [
          { path: 'split', after: { list: 50, cards: 50 } },
          { path: 'rollout', before: 0, after: 100 },
        ],
      },
      'prod',
    ),
    atlas('demo', T0 - 11 * DAY, flagEvent('new-ranking', rankingNew, rankingOff), 'prod'),
    atlas('jo-marsh', T0 - 12 * DAY - HOUR, { kind: 'secret.set', target: 'RANKING_KEY' }, 'prod'),
    atlas('jo-marsh', T0 - 12 * DAY - 2 * HOUR, { kind: 'secret.set', target: 'FEED_TOKEN' }),
    atlas(
      'demo',
      T0 - 12 * DAY,
      {
        kind: 'experiment.stop',
        target: 'source-health',
        changes: [{ path: 'serve', after: 'true' }],
        note: 'Shipped true',
      },
      'prod',
    ),
    atlas(
      ROLLED_BACK.by,
      ROLLED_BACK.at,
      { kind: 'rollback', deployment: webp!.id, note: `Replaced ${indexed!.id}` },
      'prod',
    ),
    atlas('demo', T0 - 21 * DAY, {
      kind: 'access.update',
      changes: [{ path: 'protect', before: 'none', after: 'previews' }],
    }),
    atlas('demo', T0 - 26 * DAY, { kind: 'experiment.start', target: 'source-health' }, 'prod'),
    atlas('demo', T0 - 34 * DAY, {
      kind: 'app.update',
      changes: [
        {
          path: 'description',
          before: 'A feed reader',
          after: 'Reads feeds and keeps a searchable index of their items',
        },
      ],
    }),
    atlas('demo', T0 - 40 * DAY, { kind: 'secret.set', target: 'SENTRY_DSN' }),
    atlas('demo', T0 - 60 * DAY, { kind: 'app.create' }),

    notes(
      'sam-ferris',
      T0 - 2 * DAY,
      { kind: 'realtime.publish', target: 'announcements', note: '74 bytes' },
      'prod',
    ),
    notes(
      'rin-okada',
      T0 - 6 * DAY,
      flagEvent(
        'cursor-trails',
        { ...flagNow('notes', 'cursor-trails'), enabled: true, rollout: 100 },
        flagNow('notes', 'cursor-trails'),
      ),
      'prod',
    ),
    notes('rin-okada', T0 - 14 * DAY, {
      kind: 'access.update',
      changes: [
        { path: 'protect', before: 'none', after: 'all' },
        { path: 'emails', before: [], after: ['lena@example.net', '@example.org'] },
      ],
    }),
    notes('rin-okada', T0 - 60 * DAY, { kind: 'app.create' }),

    inbox('demo', T0 - 6 * DAY, { kind: 'email.unsuppress', target: 'm.garcia@example.org' }, 'prod'),
    inbox('demo', T0 - 20 * DAY, { kind: 'secret.set', target: 'UNSUBSCRIBE_KEY' }, 'prod'),
    inbox('demo', T0 - 60 * DAY, { kind: 'app.create' }),

    by('shortlinks')('demo', T0 - 60 * DAY, { kind: 'app.create' }),
    by('moodboard')('sam-ferris', T0 - 25 * MIN, { kind: 'app.create' }),
  ];
}
