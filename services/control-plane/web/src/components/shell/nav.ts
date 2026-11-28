import { useAtomValue } from '@effect/atom-react';
/**
 * The app sidebar's sections. A section that depends on a building block
 * appears only when the stage's live deployment declares it, so a small app
 * gets a short sidebar.
 */
import { type StageFeature, stageFeatures } from '@ericminassian/platform-core';
import { useRouterState } from '@tanstack/react-router';
import { Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import {
  Activity,
  Bell,
  ChartGantt,
  ChartSpline,
  CircleDollarSign,
  Database,
  Flag,
  Gauge,
  HardDrive,
  KeyRound,
  LayoutDashboard,
  Layers,
  ListChecks,
  type LucideIcon,
  Mail,
  MonitorPlay,
  MousePointerClick,
  Radio,
  ScrollText,
  Settings,
  TriangleAlert,
} from 'lucide-react';
import { useEffect } from 'react';
import { appsAtom } from '../../data/atoms.ts';
import { useAppSummary, useLiveManifestState } from '../../data/hooks.ts';

/** The app pages, as router paths. */
export type AppPage =
  | '/apps/$app'
  | '/apps/$app/logs'
  | '/apps/$app/traces'
  | '/apps/$app/metrics'
  | '/apps/$app/errors'
  | '/apps/$app/alerts'
  | '/apps/$app/vitals'
  | '/apps/$app/analytics'
  | '/apps/$app/events'
  | '/apps/$app/sessions'
  | '/apps/$app/flags'
  | '/apps/$app/jobs'
  | '/apps/$app/email'
  | '/apps/$app/realtime'
  | '/apps/$app/database'
  | '/apps/$app/storage'
  | '/apps/$app/deployments'
  | '/apps/$app/secrets'
  | '/apps/$app/cost'
  | '/apps/$app/settings';

export interface NavItem {
  readonly page: AppPage;
  readonly label: string;
  readonly icon: LucideIcon;
  /**
   * The part of the stage the page is about (`stageFeatures`): shown only when the live deployment
   * declares it, nor when nothing is live.
   */
  readonly feature?: StageFeature;
  /** How to add the part when the live deployment has none; `code` in backticks. */
  readonly absent?: string;
  /** What the page is, under its title when the stage has no such part; `code` in backticks. */
  readonly about?: string;
  /** More words ⌘K finds the page by (its views, what's on it). */
  readonly keywords?: readonly string[];
  /** The page's views (its `tab`s) that ⌘K opens directly. */
  readonly views?: readonly {
    readonly tab: string;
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
      { page: '/apps/$app', label: 'Overview', icon: LayoutDashboard },
      { page: '/apps/$app/deployments', label: 'Deployments', icon: Layers },
    ],
  },
  {
    label: 'Observe',
    items: [
      { page: '/apps/$app/logs', label: 'Logs', icon: ScrollText },
      { page: '/apps/$app/traces', label: 'Traces', icon: ChartGantt },
      { page: '/apps/$app/metrics', label: 'Metrics', icon: ChartSpline },
      { page: '/apps/$app/errors', label: 'Errors', icon: TriangleAlert },
      {
        page: '/apps/$app/vitals',
        label: 'Vitals',
        keywords: ['web vitals', 'lcp', 'inp', 'cls'],
        icon: Gauge,
        feature: 'analytics',
        about: 'Core Web Vitals at the 75th percentile of page loads, rated by Google’s thresholds.',
        absent: ANALYTICS,
      },
      { page: '/apps/$app/alerts', label: 'Alerts', icon: Bell },
    ],
  },
  {
    label: 'Product',
    items: [
      {
        page: '/apps/$app/analytics',
        label: 'Analytics',
        keywords: ['visitors', 'page views'],
        icon: Activity,
        feature: 'analytics',
        about: 'Visitors and page views, measured in the browsers that load this stage’s pages.',
        absent: ANALYTICS,
      },
      {
        page: '/apps/$app/events',
        label: 'Events',
        keywords: ['trends'],
        views: [
          { tab: 'funnels', label: 'Funnels', keywords: ['conversion'] },
          { tab: 'retention', label: 'Retention', keywords: ['cohort', 'cohorts', 'returning'] },
        ],
        icon: MousePointerClick,
        feature: 'analytics',
        about: 'What people do in the app: the events it tracks, the funnels they make, and who comes back.',
        absent: ANALYTICS,
      },
      {
        page: '/apps/$app/sessions',
        label: 'Sessions',
        keywords: ['replay', 'recordings'],
        icon: MonitorPlay,
        feature: 'analytics',
        about: 'Visits to the stage’s pages. Open one for its timeline and replay.',
        absent: ANALYTICS,
      },
      {
        page: '/apps/$app/flags',
        label: 'Flags',
        keywords: ['feature flags', 'experiments'],
        icon: Flag,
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
        page: '/apps/$app/jobs',
        label: 'Jobs',
        icon: ListChecks,
        feature: 'jobs',
        about: 'Queue, event, cron and invoke runs.',
        absent: 'Declare `queues`, `events` or `crons` in `plat.config.ts` and deploy.',
      },
      {
        page: '/apps/$app/email',
        label: 'Email',
        icon: Mail,
        feature: 'email',
        about: 'Mail the app sends, and what became of it.',
        absent: 'Set `email` in `plat.config.ts` and deploy.',
      },
      {
        page: '/apps/$app/realtime',
        label: 'Realtime',
        icon: Radio,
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
        page: '/apps/$app/database',
        label: 'Database',
        icon: Database,
        feature: 'db',
        about: 'Read-only view of the stage’s table.',
        absent: 'Set `db: true` in `plat.config.ts` and deploy.',
      },
      {
        page: '/apps/$app/storage',
        label: 'Storage',
        icon: HardDrive,
        feature: 'storage',
        about: 'Read-only view of the stage’s file stores.',
        absent: 'Declare `storage` in `plat.config.ts` and deploy.',
      },
    ],
  },
  {
    label: 'Configure',
    items: [
      {
        page: '/apps/$app/secrets',
        label: 'Secrets',
        // Short words: ⌘K matches letters in order, and a long phrase would catch others ("events").
        keywords: ['env', 'env vars', 'api key', 'keys'],
        icon: KeyRound,
      },
      {
        page: '/apps/$app/cost',
        label: 'Cost',
        keywords: ['billing', 'spend', 'aws bill'],
        icon: CircleDollarSign,
      },
      { page: '/apps/$app/settings', label: 'Settings', icon: Settings },
    ],
  },
];

/** The page's URL path for an app. */
export const appPath = (app: string, page: AppPage): string => page.replace('$app', encodeURIComponent(app));

/** Whether a sidebar item is the current page: Overview only on its own path, the rest on any page under theirs. */
export function isCurrent(path: string, app: string, page: AppPage): boolean {
  const href = appPath(app, page);
  return page === '/apps/$app'
    ? path === href || path === `${href}/`
    : path === href || path.startsWith(`${href}/`);
}

/** The sidebar item a path belongs to, if any. */
export function navItemOf(path: string, app: string): NavItem | undefined {
  return APP_NAV.flatMap((g) => g.items).find((item) => isCurrent(path, app, item.page));
}

/**
 * The app page on screen when the stage has no such part (no jobs, no
 * database…), and whether anything is live there: the page says so instead of
 * showing empty panels, and the top bar drops the time window.
 */
export function useAbsentPage(
  app: string | undefined,
  stage: string,
): { readonly item: NavItem; readonly live: boolean } | undefined {
  const path = useRouterState({ select: (r) => r.location.pathname });
  const { loaded, manifest } = useLiveManifestState(app, stage);
  const summary = Option.getOrUndefined(AsyncResult.value(useAppSummary(app)));
  const item = app ? navItemOf(path, app) : undefined;
  if (!item?.feature) return undefined;
  // The summary knows a live stage's parts with the first read; the manifest, after the deployment's.
  const features = manifest ? stageFeatures(manifest) : summary?.features?.[stage];
  if (features) return features.includes(item.feature) ? undefined : { item, live: true };
  return loaded ? { item, live: false } : undefined;
}

const PAGES_KEY = 'platform-console:pages';

/**
 * The pages that depend on the live deployment (Jobs, Email, Database…) a stage
 * had when this browser last saw it, so they show before the manifest arrives
 * instead of appearing under the cursor.
 */
function rememberedPages(app: string, stage: string): readonly AppPage[] | undefined {
  try {
    const all: unknown = JSON.parse(localStorage.getItem(PAGES_KEY) ?? '{}');
    const pages = (all as Record<string, unknown>)[`${app}/${stage}`];
    return Array.isArray(pages) ? (pages as AppPage[]) : undefined;
  } catch {
    return undefined;
  }
}

function rememberPages(app: string, stage: string, pages: readonly AppPage[]) {
  try {
    const all = JSON.parse(localStorage.getItem(PAGES_KEY) ?? '{}') as Record<string, unknown>;
    localStorage.setItem(PAGES_KEY, JSON.stringify({ ...all, [`${app}/${stage}`]: pages }));
  } catch {
    // Without storage the pages wait for the manifest, as on a first visit.
  }
}

const CONDITIONAL = APP_NAV.flatMap((g) => g.items).filter((item) => item.feature);

/** The pages of the parts a stage has. */
const pagesOf = (features: readonly StageFeature[]): AppPage[] =>
  CONDITIONAL.filter((item) => item.feature && features.includes(item.feature)).map((item) => item.page);

/**
 * The deployment-dependent pages a stage has: from the app summary (which
 * carries each stage's parts, so the sidebar knows them with the first read)
 * or the stage's live manifest; until either is read (or when it can't be),
 * what this browser saw last time; `undefined` on a first visit while loading.
 */
export function useStagePages(app: string, stage: string): readonly AppPage[] | undefined {
  const { loaded, manifest, failed } = useLiveManifestState(app, stage);
  const summary = Option.getOrUndefined(AsyncResult.value(useAppSummary(app)));
  // The apps list (read for the switcher) carries each app's prod parts: an app switched to is known
  // before its own summary answers.
  const inList = Option.getOrUndefined(AsyncResult.value(useAtomValue(appsAtom)))?.find(
    (a) => a.app.name === app,
  );
  const listed = summary?.features?.[stage] ?? inList?.features?.[stage];
  const present = manifest ? pagesOf(stageFeatures(manifest)) : listed ? pagesOf(listed) : undefined;
  // A string, so the effect runs when the pages change rather than on every new array.
  const presentKey = present?.join(',');
  useEffect(() => {
    if (presentKey !== undefined) {
      rememberPages(app, stage, presentKey ? (presentKey.split(',') as AppPage[]) : []);
    }
  }, [app, stage, presentKey]);
  return present ?? (loaded ? [] : (rememberedPages(app, stage) ?? (failed ? [] : undefined)));
}
