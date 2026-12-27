import type { Html } from 'effect/ui/html';
import { navItemOf } from '#domain/nav';
import { stageOf } from '../../links.ts';
import type { AppPageRoute } from '../../routes.ts';
import { EmptyState } from '../../ui/parts.ts';

/** A page's place on a stage nothing has been deployed to: what a deployment gives it (`NavItem.shows`). */
export const NothingLive = <M>(h: Html.H<M>, route: AppPageRoute) => {
  const item = navItemOf(route._tag);
  return EmptyState(h, {
    icon: item?.icon ?? 'layers',
    title: `Nothing is live on ${stageOf(route)}`,
    children: item?.shows === undefined ? undefined : [`Deploy the app to see ${item.shows}.`],
  });
};
