/**
 * An app's destinations, as its sidebar, ⌘K, the `G` keys and Help list them:
 * Overview, Issues, Deployments, Activity and Logs on their own, then what the
 * stage has (Resources), what it does (Observe) and who uses it (Product), and
 * at the foot its Settings. A page about a part of the stage (jobs, email, a
 * database…) is listed only when the stage's live deployment declares it
 * (`stageFeatures`), so a small app gets a short sidebar; opened without it, a
 * page says how to add it.
 */
import type { StageFeature } from '@ericminassian/platform-core';
import type { IconName } from '../ui/icons.ts';

/** The pages the sidebar lists (an item's page is listed as its list's). */
export const NAV_TAGS = [
  'Overview',
  'Issues',
  'Deployments',
  'Activity',
  'Logs',
  'Database',
  'Storage',
  'Jobs',
  'Email',
  'Realtime',
  'Metrics',
  'Map',
  'Cost',
  'Traffic',
  'Events',
  'Sessions',
  'Flags',
  'Settings',
] as const;
export type AppNavTag = (typeof NAV_TAGS)[number];

/** The Settings page's tabs, each a page of the sidebar's Settings section. */
export type SettingsTab = 'general' | 'domains' | 'access' | 'secrets';

/** A page's tab that ⌘K opens on its own. */
export interface NavView {
  readonly tab: string;
  readonly label: string;
  readonly keywords?: readonly string[];
}

export interface NavItem {
  readonly tag: AppNavTag;
  readonly label: string;
  readonly icon: IconName;
  /** The tab of the page this is, for the Settings section's items. */
  readonly tab?: SettingsTab;
  /** The letter that opens it after `G`. */
  readonly key?: string;
  /** The part of the stage the page is about: listed only when the live deployment declares it. */
  readonly feature?: StageFeature;
  /** How to add the part when the live deployment has none; `code` in backticks. */
  readonly absent?: string;
  /** What the page has once the app is deployed, after "Deploy the app to see". */
  readonly shows?: string;
  /** More words ⌘K finds the page by (what's on it, what it used to be called). */
  readonly keywords?: readonly string[];
  readonly views?: readonly NavView[];
}

/** A page of its own, or a section of several that opens in place. */
export interface NavSection {
  readonly id: string;
  readonly label: string;
  readonly icon: IconName;
  readonly items: readonly NavItem[];
  /** One page: its row is the link itself. */
  readonly alone?: true;
  /** Listed at the sidebar's foot, apart from the rest. */
  readonly foot?: true;
}

const page = (item: NavItem): NavSection => ({
  id: item.tag.toLowerCase(),
  label: item.label,
  icon: item.icon,
  items: [item],
  alone: true,
});

/** What a stage without analytics shows on its browser pages. */
const ANALYTICS =
  'Set `analytics: true` in `plat.config.ts` and deploy to measure the stage’s pages in browsers.';

export const APP_NAV: readonly NavSection[] = [
  page({ tag: 'Overview', label: 'Overview', icon: 'layout-dashboard', key: 'O' }),
  page({
    tag: 'Issues',
    label: 'Issues',
    icon: 'circle-dot',
    key: 'I',
    keywords: ['errors', 'exceptions', 'dead letters', 'alerts firing'],
  }),
  page({ tag: 'Deployments', label: 'Deployments', icon: 'layers', key: 'D' }),
  page({
    tag: 'Activity',
    label: 'Activity',
    icon: 'clock-arrow-up',
    key: 'A',
    keywords: ['audit', 'changes', 'history'],
  }),
  page({
    tag: 'Logs',
    label: 'Logs',
    icon: 'logs',
    key: 'L',
    keywords: ['requests', 'traces'],
    shows: 'its requests and what it logs',
  }),
  {
    id: 'resources',
    label: 'Resources',
    icon: 'box',
    items: [
      {
        tag: 'Database',
        label: 'Database',
        icon: 'database',
        key: 'B',
        keywords: ['collections', 'documents', 'dynamodb'],
        feature: 'db',
        absent: 'Set `db: true` in `plat.config.ts` and deploy.',
        shows: 'its collections and the documents in them',
      },
      {
        tag: 'Storage',
        label: 'Storage',
        icon: 'hard-drive',
        key: 'S',
        keywords: ['files', 'stores', 'buckets'],
        feature: 'storage',
        absent: 'Declare `storage` in `plat.config.ts` and deploy.',
        shows: 'its stores and the files in them',
      },
      {
        tag: 'Jobs',
        label: 'Jobs',
        icon: 'list-checks',
        key: 'J',
        keywords: ['queues', 'crons', 'events'],
        feature: 'jobs',
        absent: 'Declare `queues`, `events` or `crons` in `plat.config.ts` and deploy.',
        shows: 'its queues, events and crons, and how they run',
      },
      {
        tag: 'Email',
        label: 'Email',
        icon: 'mail',
        feature: 'email',
        absent: 'Set `email` in `plat.config.ts` and deploy.',
        shows: 'the messages it sends',
      },
      {
        tag: 'Realtime',
        label: 'Realtime',
        icon: 'radio-tower',
        keywords: ['channels'],
        feature: 'realtime',
        absent: 'Declare `realtime` channels in `plat.config.ts` and deploy.',
        shows: 'its channels and who is connected',
      },
    ],
  },
  {
    id: 'observe',
    label: 'Observe',
    icon: 'activity',
    items: [
      {
        tag: 'Metrics',
        label: 'Metrics',
        icon: 'chart-line',
        key: 'E',
        views: [{ tab: 'rules', label: 'Alert rules', keywords: ['alerts', 'notifications'] }],
        shows: 'its requests, latency and errors as charts',
      },
      {
        tag: 'Map',
        label: 'Map',
        icon: 'waypoints',
        key: 'M',
        keywords: ['architecture', 'topology'],
        shows: 'its parts and the calls between them',
      },
      {
        tag: 'Cost',
        label: 'Cost',
        icon: 'coins',
        key: 'C',
        keywords: ['billing', 'spend', 'aws bill'],
        shows: 'what it costs',
      },
    ],
  },
  {
    id: 'product',
    label: 'Product',
    icon: 'chart-column',
    items: [
      {
        tag: 'Traffic',
        label: 'Traffic',
        icon: 'chart-column',
        key: 'T',
        keywords: ['analytics', 'visitors', 'page views'],
        views: [{ tab: 'speed', label: 'Speed', keywords: ['web vitals', 'lcp', 'inp', 'cls'] }],
        feature: 'analytics',
        absent: ANALYTICS,
        shows: 'who visits it and how fast it loads',
      },
      {
        tag: 'Events',
        label: 'Events',
        icon: 'mouse-pointer-click',
        keywords: ['trends'],
        views: [
          { tab: 'funnels', label: 'Funnels', keywords: ['conversion'] },
          { tab: 'retention', label: 'Retention', keywords: ['cohort', 'cohorts', 'returning'] },
        ],
        feature: 'analytics',
        absent: ANALYTICS,
        shows: 'what its visitors do',
      },
      {
        tag: 'Sessions',
        label: 'Sessions',
        icon: 'circle-play',
        keywords: ['replay', 'recordings'],
        feature: 'analytics',
        absent: ANALYTICS,
        shows: 'its visits, page by page',
      },
      {
        tag: 'Flags',
        label: 'Flags',
        icon: 'flag',
        key: 'F',
        keywords: ['feature flags', 'experiments'],
        feature: 'flags',
        absent:
          "Declare them in `plat.config.ts`, as `flags: { 'new-board': flag() }`, and deploy. Who gets what is then set here, without a deploy.",
        shows: 'its flags and who gets them',
      },
    ],
  },
  {
    id: 'settings',
    label: 'Settings',
    icon: 'settings',
    foot: true,
    items: [
      {
        tag: 'Settings',
        tab: 'general',
        label: 'General',
        icon: 'settings',
        key: ',',
        keywords: ['settings', 'repo', 'delete'],
      },
      {
        tag: 'Settings',
        tab: 'domains',
        label: 'Domains',
        icon: 'globe',
        keywords: ['dns', 'hosts', 'certificate'],
      },
      {
        tag: 'Settings',
        tab: 'access',
        label: 'Access',
        icon: 'lock',
        keywords: ['protect', 'private', 'password', 'sign-in'],
      },
      // Short words: ⌘K matches letters in order, and a long phrase would catch others ("events").
      {
        tag: 'Settings',
        tab: 'secrets',
        label: 'Secrets',
        icon: 'key-round',
        keywords: ['env', 'env vars', 'api key', 'keys'],
      },
    ],
  },
];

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

/** An item's page, and the page that lists it. */
const LISTED_AS: Readonly<Record<string, AppNavTag>> = {
  Issue: 'Issues',
  Deployment: 'Deployments',
  Compare: 'Deployments',
  Trace: 'Logs',
  Collection: 'Database',
  Store: 'Storage',
  Job: 'Jobs',
  Channel: 'Realtime',
  Session: 'Sessions',
  Flag: 'Flags',
};

/** The page a route is listed as: an item's page belongs to its list. */
export const navTagOf = (tag: string): AppNavTag | undefined =>
  LISTED_AS[tag] ?? NAV_ITEMS.find((item) => item.tag === tag)?.tag;

/** The item a route is listed as; `tab` tells Settings' pages apart. */
export const navItemOf = (tag: string, tab?: string): NavItem | undefined => {
  const listed = navTagOf(tag);
  return NAV_ITEMS.find(
    (item) => item.tag === listed && (item.tab === undefined || item.tab === (tab ?? 'general')),
  );
};

/** The pages of the parts a stage has. */
export const pagesOf = (features: readonly StageFeature[]): readonly AppNavTag[] =>
  NAV_ITEMS.filter((item) => item.feature !== undefined && features.includes(item.feature)).map(
    (item) => item.tag,
  );

/** A destination as the sidebar lists it; `pending`: it depends on the stage's parts, not known yet. */
export interface ListedSection extends NavSection {
  readonly pending?: boolean;
}

/**
 * The sections a stage's sidebar lists, given what's known of its parts (`undefined`: not yet).
 * Until they're known, a section that depends on them is `pending`, drawn as a placeholder row of
 * its size, so the rows after it never move when its parts arrive. The section of the page on
 * screen lists the pages of that page's part with it from the start (Events beside Sessions): a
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
        // The page on screen is listed even when its part is missing, so the sidebar shows where you are.
        item.tag === current ||
        (part !== undefined && item.feature === part),
    );
    if (items.length > 0) return [{ ...section, items }];
    return shown === undefined ? [{ ...section, items: [], pending: true }] : [];
  });
}
