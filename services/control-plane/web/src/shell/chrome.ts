/**
 * What the top bar says around a page, from its route alone: the time window
 * it reads (the picker, or a fixed one it can't change and why), and where it
 * is, as the breadcrumb and a phone's bar put it.
 */
import { shortTraceId } from '#domain/format';
import { navItemOf } from '#domain/nav';
import { pickedOnMap } from '#domain/nodes';
import { rangeLabel, RETENTION_SPANS, SPEED_SPAN } from '#domain/time';
import {
  appsHref,
  hereOf,
  mapHref,
  orgsHref,
  pageHref,
  rulesHref,
  sessionsHref,
  settingsHref,
  trafficHref,
} from '../links.ts';
import { type AppRoute, eventOf, isAppPage, isNewRule, openRuleOf, speedPageOf } from '../routes.ts';
import { isItemRoute, itemOf } from './item.ts';

/** The pages whose data is over the window: the picker is theirs. */
const TIMED: ReadonlySet<AppRoute['_tag']> = new Set([
  'Logs',
  'Jobs',
  'Realtime',
  'Channel',
  'Metrics',
  'Map',
  'Traffic',
  'Events',
  'Sessions',
]);

/** A window the page can't change: what it is, and why. */
export interface FixedWindow {
  readonly label: string;
  readonly why: string;
}

/** Whether the board is asked to compare the last two deployments. */
export const isComparingDeploys = (route: AppRoute): boolean =>
  route._tag === 'Metrics' && route.search.tab !== 'rules' && route.search.compare === true;

/**
 * The window a page reads: the viewer's pick, one of its own, or none. `alone`: the stage has no two
 * deployments to compare, so its board draws the pick all the same.
 */
export const windowOf = (route: AppRoute, alone = false): 'picked' | FixedWindow | undefined => {
  if (route._tag === 'Events' && route.search.tab === 'retention') {
    return {
      label: rangeLabel(RETENTION_SPANS[route.search.period ?? 'week']),
      why: 'Retention reads whole cohorts, whatever the range',
    };
  }
  if (route._tag === 'Traffic' && route.search.tab === 'speed') {
    return {
      label: rangeLabel(SPEED_SPAN),
      why: 'Speed reads the last 7 days, so each page has enough loads',
    };
  }
  // A job's own window is its runs'; its dead letters, config and changes aren't over time, and a
  // cron's schedule draws the week it's in.
  if (route._tag === 'Job')
    return (route.search.tab ?? 'runs') === 'runs' && route.params.kind !== 'cron' ? 'picked' : undefined;
  // What a stage sent is its last 30 days, whatever the range; how sending goes is over it.
  if (route._tag === 'Email') return route.search.tab === 'domain' ? 'picked' : undefined;
  // A tail has no window: it's from when it started.
  if (route._tag === 'Logs' && route.search.live && route.search.insights === undefined) return undefined;
  if (route._tag === 'Metrics') {
    // A rule's page previews it over the last day, as it says there.
    if (openRuleOf(route.search) !== undefined || isNewRule(route.search)) return undefined;
    if (isComparingDeploys(route) && !alone)
      return {
        label: '3 hours after each deploy',
        why: 'Compare draws the hours after each of the last two deployments',
      };
  }
  return TIMED.has(route._tag) ? 'picked' : undefined;
};

export interface Crumb {
  readonly label: string;
  readonly href?: string;
  readonly mono?: boolean;
  /** Its name is still being read: a shimmer until it lands. */
  readonly reading?: boolean;
}

/** What the thing a page is about is called, where its address only has an id (`Toolbar` reads it). */
export type LeafName = { readonly text: string } | 'reading' | undefined;

/**
 * Where a page is: its app, its list, and the one thing it's about. The last is the page itself.
 * `missing`: what the route names isn't there, so it's written whole, as the not-found page says it
 * (a trace's first characters could be any trace's).
 */
export const crumbsOf = (route: AppRoute, missing: boolean, leaf: LeafName): ReadonlyArray<Crumb> => {
  const here = hereOf(route);
  if (!isAppPage(route)) {
    switch (route._tag) {
      case 'Apps':
      case 'Orgs':
      case 'Platform':
        return [{ label: route._tag }];
      case 'Org':
        return [{ label: 'Orgs', href: orgsHref(here) }, { label: route.params.org }];
      case 'Login':
      case 'NotFound':
      default:
        return [{ label: 'Apps', href: appsHref(here) }, { label: 'Not found' }];
    }
  }
  const app = route.params.app;
  const root: Crumb = { label: app, href: pageHref(app, 'Overview', here) };
  if (route._tag === 'AppNotFound') return [root, { label: 'Not found' }];
  const item = navItemOf(route._tag, route._tag === 'Settings' ? route.search.tab : undefined);
  if (item === undefined) return [root];
  if (route._tag === 'Settings')
    return [root, { label: 'Settings', href: settingsHref(app, here) }, { label: item.label }];
  // A part picked on the map is a place on it, not a page of its own.
  if (route._tag === 'Map' && route.search.item !== undefined) {
    const { name, mono } = pickedOnMap(route.search.item);
    const lens = route.search.lens;
    return [root, { label: item.label, href: mapHref(app, here, { lens }) }, { label: name, mono }];
  }
  if (route._tag === 'Metrics' && (isNewRule(route.search) || isItemRoute(route))) {
    const rules = [
      root,
      { label: item.label, href: pageHref(app, 'Metrics', here) },
      { label: 'Alert rules', href: rulesHref(app, here) },
    ];
    if (isNewRule(route.search)) return [...rules, { label: 'New rule' }];
    if (leaf === 'reading') return [...rules, { label: 'Alert rule', reading: true }];
    // Without a name its rules couldn't be read, which doesn't say it isn't there.
    return [...rules, { label: missing ? 'Not found' : (leaf?.text ?? 'Alert rule') }];
  }
  const event = route._tag === 'Events' ? eventOf(route.search) : undefined;
  if (route._tag === 'Events' && event !== undefined) {
    return [root, { label: item.label, href: pageHref(app, 'Events', here) }, { label: event, mono: true }];
  }
  const speedOf = route._tag === 'Traffic' ? speedPageOf(route.search) : undefined;
  if (route._tag === 'Traffic' && speedOf !== undefined) {
    return [
      root,
      { label: item.label, href: pageHref(app, 'Traffic', here) },
      { label: 'Speed', href: trafficHref(app, here, { tab: 'speed', f: route.search.f }) },
      { label: speedOf, mono: true },
    ];
  }
  if (item.tag === route._tag) return [root, { label: item.label }];
  const list: Crumb = {
    label: item.label,
    href: route._tag === 'Session' ? sessionsHref(app, here, route.search.f) : pageHref(app, item.tag, here),
  };
  if (route._tag === 'Trace') {
    const id = route.params.trace;
    return [root, list, { label: missing ? id : shortTraceId(id), mono: true }];
  }
  if (!isItemRoute(route)) return [root, list];
  const { id, name, mono } = itemOf(route);
  if (missing) return [root, list, route._tag === 'Compare' ? { label: name } : { label: id, mono }];
  if (leaf === 'reading') return [root, list, { label: name, reading: true }];
  return [root, list, leaf === undefined ? { label: name, mono } : { label: leaf.text }];
};

/** The page's own name in a phone's bar, beside its app: its list's, for one thing of it. */
export const pageName = (route: AppRoute): string => {
  if (route._tag === 'Settings') return 'Settings';
  if (isAppPage(route)) return navItemOf(route._tag)?.label ?? 'Not found';
  return route._tag === 'Org' ? 'Orgs' : route._tag === 'NotFound' ? 'Not found' : route._tag;
};
