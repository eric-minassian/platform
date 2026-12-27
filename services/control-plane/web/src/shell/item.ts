/** The one thing of a list a page is about (a collection, a deployment, a flag), as its address says it. */
import { absurd, Schema } from 'effect';
import type { Html } from 'effect/ui/html';
import { shortId } from '#domain/format';
import type { AppNavTag } from '#domain/nav';
import { hereOf, orgsHref, pageHref, rulesHref, sessionsHref, trafficHref } from '../links.ts';
import { type AppPageRoute, AppRoute, eventOf, openRuleOf, speedPageOf } from '../routes.ts';
import { Icon } from '../ui/Icon.ts';

/** The routes of one thing of a list, whose name has the others beside it. */
const ITEM_TAGS = [
  'Issue',
  'Deployment',
  'Compare',
  'Collection',
  'Store',
  'Job',
  'Channel',
  'Session',
  'Flag',
  'Org',
  'Metrics',
  'Traffic',
  'Events',
] as const satisfies ReadonlyArray<AppRoute['_tag']>;
export const ItemRoute = AppRoute.subset(ITEM_TAGS);
export type ItemRoute = typeof ItemRoute.Type;
const isOfItemTag = Schema.is(ItemRoute);
/**
 * Metrics is about one thing on an alert rule's page alone, Traffic on a page's speed and Events on an
 * event's.
 */
export const isItemRoute = (route: AppRoute): route is ItemRoute =>
  isOfItemTag(route) &&
  (route._tag !== 'Metrics' || openRuleOf(route.search) !== undefined) &&
  (route._tag !== 'Traffic' || speedPageOf(route.search) !== undefined) &&
  (route._tag !== 'Events' || eventOf(route.search) !== undefined);

/** The thing a route names, as its breadcrumb names it: whether that's an identifier, and its list. */
interface Item {
  readonly id: string;
  readonly name: string;
  readonly mono: boolean;
  /** One of them ("collection"). */
  readonly noun: string;
  /** What the others are ("Collections"), and the way to all of them. */
  readonly list: { readonly label: string; readonly all: string; readonly href: string };
}

const inApp = (route: AppPageRoute, tag: AppNavTag, label: string) => ({
  label,
  all: `All ${label.toLowerCase().replace(/^open /, '')}`,
  href: pageHref(route.params.app, tag, hereOf(route)),
});

export const itemOf = (route: ItemRoute): Item => {
  switch (route._tag) {
    case 'Issue':
      return {
        id: route.params.issue,
        name: 'Issue',
        mono: false,
        noun: 'issue',
        list: inApp(route, 'Issues', 'Open issues'),
      };
    case 'Deployment':
      return {
        id: route.params.deployment,
        name: shortId(route.params.deployment),
        mono: true,
        noun: 'deployment',
        list: inApp(route, 'Deployments', 'Deployments'),
      };
    case 'Compare':
      return {
        id: `${route.search.head ?? ''}:${route.search.base ?? ''}`,
        name: 'Compare',
        mono: false,
        noun: 'comparison',
        list: inApp(route, 'Deployments', 'Deployments'),
      };
    case 'Collection':
      return {
        id: route.params.collection,
        name: route.params.collection,
        mono: true,
        noun: 'collection',
        list: inApp(route, 'Database', 'Collections'),
      };
    case 'Store':
      return {
        id: route.params.store,
        name: route.params.store,
        mono: true,
        noun: 'store',
        list: inApp(route, 'Storage', 'Stores'),
      };
    case 'Job':
      return {
        id: `${route.params.kind}:${route.params.name}`,
        name: route.params.name,
        mono: true,
        noun: 'job',
        list: inApp(route, 'Jobs', 'Jobs'),
      };
    case 'Channel':
      return {
        id: route.params.channel,
        name: route.params.channel,
        mono: true,
        noun: 'channel',
        list: inApp(route, 'Realtime', 'Channels'),
      };
    case 'Session':
      return {
        id: route.params.sid,
        name: route.params.sid,
        mono: true,
        noun: 'session',
        list: {
          ...inApp(route, 'Sessions', 'Sessions'),
          href: sessionsHref(route.params.app, hereOf(route), route.search.f),
        },
      };
    case 'Flag':
      return {
        id: route.params.flag,
        name: route.params.flag,
        mono: true,
        noun: 'flag',
        list: inApp(route, 'Flags', 'Flags'),
      };
    case 'Org':
      return {
        id: route.params.org,
        name: route.params.org,
        mono: false,
        noun: 'org',
        list: { label: 'Orgs', all: 'All orgs', href: orgsHref(hereOf(route)) },
      };
    case 'Metrics':
      return {
        id: openRuleOf(route.search) ?? '',
        name: 'Alert rule',
        mono: false,
        noun: 'alert rule',
        list: {
          label: 'Alert rules',
          all: 'All alert rules',
          href: rulesHref(route.params.app, hereOf(route)),
        },
      };
    case 'Traffic': {
      const page = speedPageOf(route.search) ?? '';
      return {
        id: page,
        name: page,
        mono: true,
        noun: 'page',
        list: {
          label: 'Pages',
          all: 'All pages',
          href: trafficHref(route.params.app, hereOf(route), {
            tab: 'speed',
            f: route.search.f,
            vital: route.search.vital,
          }),
        },
      };
    }
    case 'Events': {
      const event = eventOf(route.search) ?? '';
      return {
        id: event,
        name: event,
        mono: true,
        noun: 'event',
        list: inApp(route, 'Events', 'Events'),
      };
    }
    default:
      return absurd<never>(route);
  }
};

/**
 * What the item's switcher shows on: beside the breadcrumb's last name, or a phone's row under the top bar,
 * where it carries the name.
 */
export const ItemLook = Schema.Literals(['crumb', 'phone']);
export type ItemLook = typeof ItemLook.Type;

/** What the item is called, as the breadcrumb has it, and whether that's an identifier. */
interface Named {
  readonly name: string;
  readonly mono: boolean;
}

/** The switcher's button, which stands in its place until its code arrives too (`Toolbar`). */
export const switcherTrigger = ({ noun }: Item, look: ItemLook, { name }: Named) =>
  look === 'phone'
    ? { class: 'phone-switch', label: `${name}, switch ${noun}` }
    : { class: 'crumb-switch', label: `Switch ${noun}`, title: `Switch ${noun} (J, K)` };

export const switcherFace = <M>(h: Html.H<M>, look: ItemLook, { name, mono }: Named) => {
  const icon = Icon(h, 'chevrons-up-down', 's');
  return look === 'phone' ? [h.span.class(mono ? 'mono' : '').children(name), icon] : icon;
};
