/**
 * An app's pages, gathered into nine destinations: Overview, Deployments, Logs,
 * Flags and Cost on their own, the rest as sections of a few pages each
 * (Observability, Analytics, Resources, Settings). A page about a part of the stage (jobs,
 * email, a database…) is listed only when the stage's live deployment declares
 * it (`stageFeatures`), so a small app gets a short navigation, and a stage
 * without it says how to add it.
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

/** A tab of the Settings page that the navigation lists as a page of its own. */
export type SettingsTab = 'general' | 'access';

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

/** A destination: one page, or a section of several. */
export interface NavSection {
  readonly id: string;
  readonly label: string;
  readonly icon: IconName;
  readonly items: readonly NavItem[];
}

/** What a stage without analytics shows on its browser pages. */
const ANALYTICS =
  "Set `analytics: true` in `plat.config.ts` and deploy to measure the stage's pages in browsers.";

export const APP_NAV: readonly NavSection[] = [
  {
    id: 'overview',
    label: 'Overview',
    icon: 'grid-view',
    items: [{ tag: 'Overview', label: 'Overview', icon: 'grid-view' }],
  },
  {
    id: 'deployments',
    label: 'Deployments',
    icon: 'layers',
    items: [{ tag: 'Deployments', label: 'Deployments', icon: 'layers' }],
  },
  {
    id: 'logs',
    label: 'Logs',
    icon: 'logs',
    items: [{ tag: 'Logs', label: 'Logs', icon: 'logs' }],
  },
  {
    id: 'observability',
    label: 'Observability',
    icon: 'activity',
    items: [
      { tag: 'Traces', label: 'Traces', icon: 'waterfall' },
      { tag: 'Metrics', label: 'Metrics', icon: 'line-chart' },
      { tag: 'Errors', label: 'Errors', icon: 'bug' },
      { tag: 'Alerts', label: 'Alerts', icon: 'notification' },
    ],
  },
  {
    id: 'analytics',
    label: 'Analytics',
    icon: 'bar-chart',
    items: [
      {
        tag: 'Analytics',
        label: 'Traffic',
        keywords: ['analytics', 'visitors', 'page views'],
        icon: 'bar-chart',
        feature: 'analytics',
        about: "Visitors and page views, measured in the browsers that load this stage's pages.",
        absent: ANALYTICS,
      },
      {
        tag: 'Vitals',
        label: 'Speed',
        keywords: ['vitals', 'web vitals', 'lcp', 'inp', 'cls'],
        icon: 'gauge',
        feature: 'analytics',
        about: "Core Web Vitals at the 75th percentile of page loads, rated by Google's thresholds.",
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
        about: "Visits to the stage's pages. Open one for its timeline and replay.",
        absent: ANALYTICS,
      },
    ],
  },
  {
    id: 'flags',
    label: 'Flags',
    icon: 'flag',
    items: [
      {
        tag: 'Flags',
        label: 'Flags',
        keywords: ['feature flags', 'experiments'],
        icon: 'flag',
        feature: 'flags',
        about:
          "Declared in `plat.config.ts`. Changes here reach the stage's servers and browsers within 30 seconds, without a deploy.",
        absent:
          "Declare them in `plat.config.ts`, as `flags: { 'new-board': flag() }`, and deploy. Who gets what is then set here, without a deploy.",
      },
    ],
  },
  {
    id: 'resources',
    label: 'Resources',
    icon: 'box',
    items: [
      {
        tag: 'Database',
        label: 'Database',
        icon: 'database',
        feature: 'db',
        about: "Read-only view of the stage's table.",
        absent: 'Set `db: true` in `plat.config.ts` and deploy.',
      },
      {
        tag: 'Storage',
        label: 'Storage',
        icon: 'folder',
        feature: 'storage',
        about: "Read-only view of the stage's file stores.",
        absent: 'Declare `storage` in `plat.config.ts` and deploy.',
      },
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
        about: "AppSync Events activity of the stage's channels.",
        absent: 'Declare `realtime` channels in `plat.config.ts` and deploy.',
      },
    ],
  },
  {
    id: 'cost',
    label: 'Cost',
    icon: 'coin',
    items: [{ tag: 'Cost', label: 'Cost', keywords: ['billing', 'spend', 'aws bill'], icon: 'coin' }],
  },
  {
    id: 'settings',
    label: 'Settings',
    icon: 'settings',
    items: [
      { tag: 'Settings', label: 'General', keywords: ['settings', 'repo', 'delete'], icon: 'settings' },
      // Short words: ⌘K matches letters in order, and a long phrase would catch others ("events").
      { tag: 'Secrets', label: 'Secrets', keywords: ['env', 'env vars', 'api key', 'keys'], icon: 'key' },
    ],
  },
];

/** The Settings page's Access tab, listed in the Settings section after General. */
export const ACCESS_ITEM = {
  label: 'Access',
  icon: 'lock-private',
  keywords: ['protect', 'private', 'password', 'sign-in'],
} as const;

export const NAV_ITEMS: readonly NavItem[] = APP_NAV.flatMap((section) => section.items);

/** What a part of the stage is called in a sentence ("atlas has no file stores on prod"). */
export const FEATURE_NOUN: Readonly<Record<StageFeature, string>> = {
  analytics: 'analytics',
  flags: 'flags',
  jobs: 'jobs',
  email: 'email',
  realtime: 'realtime channels',
  db: 'database',
  storage: 'file stores',
};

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

/** The section a page is in. */
export const sectionOf = (tag: string): NavSection | undefined => {
  const listed = navTagOf(tag);
  return listed === undefined ? undefined : APP_NAV.find((s) => s.items.some((item) => item.tag === listed));
};

/** The pages of the parts a stage has. */
export const pagesOf = (features: readonly StageFeature[]): readonly AppNavTag[] =>
  NAV_ITEMS.filter((item) => item.feature !== undefined && features.includes(item.feature)).map(
    (item) => item.tag,
  );

/** A destination as the navigation lists it; `pending`: it depends on the stage's parts, not known yet. */
export interface ListedSection extends NavSection {
  readonly pending?: boolean;
}

/**
 * The sections a stage's navigation lists, given what's known of its parts (`undefined`: not yet).
 * Until they're known, a section that depends on them is `pending`, drawn as a placeholder row of
 * its size, so the rows after it never move when its parts arrive. The section of the page on
 * screen lists the pages of that page's part with it from the start (Speed beside Sessions): a
 * stage that has the part has them all, so the page's row stays where it is when the parts land.
 */
export function listedPages(
  shown: readonly AppNavTag[] | undefined,
  current: AppNavTag | undefined,
): readonly ListedSection[] {
  const part = shown === undefined ? NAV_ITEMS.find((item) => item.tag === current)?.feature : undefined;
  return APP_NAV.flatMap((section): ListedSection[] => {
    const items = section.items.filter(
      (item) =>
        item.feature === undefined ||
        shown?.includes(item.tag) === true ||
        // The page on screen is listed even when its part is missing, so the navigation shows where you are.
        item.tag === current ||
        (part !== undefined && item.feature === part),
    );
    if (items.length > 0) return [{ ...section, items }];
    return shown === undefined ? [{ ...section, items: [], pending: true }] : [];
  });
}
