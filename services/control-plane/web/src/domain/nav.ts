/**
 * An app's pages, grouped by what they're for. A page about a part of the
 * stage (jobs, email, a database…) appears only when the stage's live
 * deployment declares it (`stageFeatures`), so a small app gets a short
 * navigation, and a stage without it says how to add it.
 */
import type { StageFeature } from '@ericminassian/platform-core';
import type { IconName } from '../ui/icons.ts';

/** The pages listed in the navigation (a detail page is listed as its list's). */
export type AppNavTag =
  | 'Overview'
  | 'Deployments'
  | 'Logs'
  | 'Traces'
  | 'Metrics'
  | 'Errors'
  | 'Vitals'
  | 'Alerts'
  | 'Analytics'
  | 'Events'
  | 'Sessions'
  | 'Flags'
  | 'Jobs'
  | 'Email'
  | 'Realtime'
  | 'Database'
  | 'Storage'
  | 'Secrets'
  | 'Cost'
  | 'Settings';

export interface NavItem {
  readonly tag: AppNavTag;
  readonly label: string;
  readonly icon: IconName;
  /** The part of the stage the page is about: listed only when the live deployment declares it. */
  readonly feature?: StageFeature;
  /** How to add the part when the live deployment has none; `code` in backticks. */
  readonly absent?: string;
  /** What the page is, under its title when the stage has no such part; `code` in backticks. */
  readonly about?: string;
  /** More words ⌘K finds the page by (its views, what's on it). */
  readonly keywords?: readonly string[];
  /** The page's views (its `tab`s) that ⌘K opens directly. */
  readonly views?: readonly {
    readonly tab: 'funnels' | 'retention';
    readonly label: string;
    readonly keywords?: readonly string[];
  }[];
}

export interface NavGroup {
  readonly label?: string;
  readonly items: readonly NavItem[];
}

/** What a stage without analytics shows on its browser pages. */
const ANALYTICS =
  'Set `analytics: true` in `plat.config.ts` and deploy to measure the stage’s pages in browsers.';

export const APP_NAV: readonly NavGroup[] = [
  {
    items: [
      { tag: 'Overview', label: 'Overview', icon: 'grid-view' },
      { tag: 'Deployments', label: 'Deployments', icon: 'layers' },
    ],
  },
  {
    label: 'Observe',
    items: [
      { tag: 'Logs', label: 'Logs', icon: 'script' },
      { tag: 'Traces', label: 'Traces', icon: 'waterfall' },
      { tag: 'Metrics', label: 'Metrics', icon: 'line-chart' },
      { tag: 'Errors', label: 'Errors', icon: 'bug' },
      {
        tag: 'Vitals',
        label: 'Vitals',
        keywords: ['web vitals', 'lcp', 'inp', 'cls'],
        icon: 'gauge',
        feature: 'analytics',
        about: 'Core Web Vitals at the 75th percentile of page loads, rated by Google’s thresholds.',
        absent: ANALYTICS,
      },
      { tag: 'Alerts', label: 'Alerts', icon: 'notification' },
    ],
  },
  {
    label: 'Product',
    items: [
      {
        tag: 'Analytics',
        label: 'Analytics',
        keywords: ['visitors', 'page views'],
        icon: 'pulse',
        feature: 'analytics',
        about: 'Visitors and page views, measured in the browsers that load this stage’s pages.',
        absent: ANALYTICS,
      },
      {
        tag: 'Events',
        label: 'Events',
        keywords: ['trends'],
        views: [
          { tab: 'funnels', label: 'Funnels', keywords: ['conversion'] },
          { tab: 'retention', label: 'Retention', keywords: ['cohort', 'cohorts', 'returning'] },
        ],
        icon: 'pointer',
        feature: 'analytics',
        about: 'What people do in the app: the events it tracks, the funnels they make, and who comes back.',
        absent: ANALYTICS,
      },
      {
        tag: 'Sessions',
        label: 'Sessions',
        keywords: ['replay', 'recordings'],
        icon: 'play',
        feature: 'analytics',
        about: 'Visits to the stage’s pages. Open one for its timeline and replay.',
        absent: ANALYTICS,
      },
      {
        tag: 'Flags',
        label: 'Flags',
        keywords: ['feature flags', 'experiments'],
        icon: 'flag',
        feature: 'flags',
        about:
          'Declared in `plat.config.ts`. Changes here reach the stage’s servers and browsers within 30 seconds, without a deploy.',
        absent:
          "Declare them in `plat.config.ts`, as `flags: { 'new-board': flag() }`, and deploy. Who gets what is then set here, without a deploy.",
      },
    ],
  },
  {
    label: 'Run',
    items: [
      {
        tag: 'Jobs',
        label: 'Jobs',
        icon: 'checklist',
        feature: 'jobs',
        about: 'Queue, event, cron and invoke runs.',
        absent: 'Declare `queues`, `events` or `crons` in `plat.config.ts` and deploy.',
      },
      {
        tag: 'Email',
        label: 'Email',
        icon: 'envelope',
        feature: 'email',
        about: 'Mail the app sends, and what became of it.',
        absent: 'Set `email` in `plat.config.ts` and deploy.',
      },
      {
        tag: 'Realtime',
        label: 'Realtime',
        icon: 'broadcast',
        feature: 'realtime',
        about: 'AppSync Events activity of the stage’s channels.',
        absent: 'Declare `realtime` channels in `plat.config.ts` and deploy.',
      },
    ],
  },
  {
    label: 'Data',
    items: [
      {
        tag: 'Database',
        label: 'Database',
        icon: 'database',
        feature: 'db',
        about: 'Read-only view of the stage’s table.',
        absent: 'Set `db: true` in `plat.config.ts` and deploy.',
      },
      {
        tag: 'Storage',
        label: 'Storage',
        icon: 'folder',
        feature: 'storage',
        about: 'Read-only view of the stage’s file stores.',
        absent: 'Declare `storage` in `plat.config.ts` and deploy.',
      },
    ],
  },
  {
    label: 'Configure',
    items: [
      // Short words: ⌘K matches letters in order, and a long phrase would catch others ("events").
      { tag: 'Secrets', label: 'Secrets', keywords: ['env', 'env vars', 'api key', 'keys'], icon: 'key' },
      { tag: 'Cost', label: 'Cost', keywords: ['billing', 'spend', 'aws bill'], icon: 'coin' },
      { tag: 'Settings', label: 'Settings', icon: 'settings' },
    ],
  },
];

export const NAV_ITEMS: readonly NavItem[] = APP_NAV.flatMap((group) => group.items);

/** The page a route tag is listed as: a detail page belongs to its list. */
export const navTagOf = (tag: string): AppNavTag | undefined => {
  const listed = (
    { Deployment: 'Deployments', Trace: 'Traces', Session: 'Sessions', Flag: 'Flags' } as const
  )[tag as 'Deployment'];
  if (listed !== undefined) return listed;
  return NAV_ITEMS.some((item) => item.tag === tag) ? (tag as AppNavTag) : undefined;
};

export const navItemOf = (tag: string): NavItem | undefined => {
  const listed = navTagOf(tag);
  return listed === undefined ? undefined : NAV_ITEMS.find((item) => item.tag === listed);
};

/** The pages of the parts a stage has. */
export const pagesOf = (features: readonly StageFeature[]): readonly AppNavTag[] =>
  NAV_ITEMS.filter((item) => item.feature !== undefined && features.includes(item.feature)).map(
    (item) => item.tag,
  );

/**
 * The pages listed before the first one that depends on the deployment: their rows never move.
 * Until a first visit knows the stage's pages, the navigation lists these alone, so nothing drawn
 * then shifts under the pointer when the rest arrive.
 */
export const STABLE_PAGES: ReadonlySet<AppNavTag> = new Set(
  NAV_ITEMS.slice(
    0,
    NAV_ITEMS.findIndex((item) => item.feature !== undefined),
  ).map((item) => item.tag),
);

/** The pages a stage's navigation lists, given what's known of its parts (`undefined`: not yet). */
export function listedPages(
  shown: readonly AppNavTag[] | undefined,
  current: AppNavTag | undefined,
): ReadonlyArray<{ readonly label: string | undefined; readonly items: readonly NavItem[] }> {
  return APP_NAV.map((group) => ({
    label: group.label,
    items: group.items.filter((item) =>
      shown === undefined
        ? STABLE_PAGES.has(item.tag)
        : item.feature === undefined ||
          shown.includes(item.tag) ||
          // The page on screen is listed even when its part is missing, so the navigation shows where you are.
          item.tag === current,
    ),
  })).filter((group) => group.items.length > 0);
}
