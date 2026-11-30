/** Where you are, whether the API is answering, and the time window for pages that show data over time. */
import { Link, useMatches, useParams } from '@tanstack/react-router';
import { CloudOff, Menu, TriangleAlert } from 'lucide-react';
import { Fragment } from 'react';
import { useKnownApp, useMissingOrg } from '../../data/hooks.ts';
import { shortId } from '../../format.ts';
import { retryAll, useActivity } from '../../lib/activity.ts';
import { useAppName, useStage } from '../../lib/hooks.ts';
import { usePrefs } from '../../lib/prefs.tsx';
import { timeFormat } from '../../lib/time.ts';
import { cn } from '../../lib/utils.ts';
import { Button } from '../ui/button.tsx';
import { Tip } from '../ui/tooltip.tsx';
import { useAbsentPage } from './nav.ts';
import { TimePicker } from './time-picker.tsx';

interface Crumb {
  readonly key: string;
  readonly label: string;
  readonly to?:
    | '/apps/$app'
    | '/apps/$app/deployments'
    | '/apps/$app/traces'
    | '/apps/$app/sessions'
    | '/apps/$app/flags'
    | '/orgs';
  readonly mono?: boolean;
}

/**
 * The one thing a detail page is about, as its breadcrumb names it: an id
 * shortened, a flag or an org by name.
 */
export function thingOf(params: {
  deployment?: string | undefined;
  trace?: string | undefined;
  sid?: string | undefined;
  flag?: string | undefined;
  org?: string | undefined;
}): string | undefined {
  if (params.org) return params.org;
  if (params.deployment) return shortId(params.deployment);
  if (params.trace) return params.trace.slice(0, 8);
  // A session id is short enough to show whole, as its page does (only a long one is cut).
  if (params.sid) return params.sid.length <= 16 ? params.sid : `${params.sid.slice(0, 12)}…`;
  return params.flag;
}

const crumbLink =
  'rounded-sm text-muted-foreground outline-hidden hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid';

/** `notFound`: no route matched the path. */
export function TopBar({ onMenu, notFound = false }: { onMenu: () => void; notFound?: boolean }) {
  const matches = useMatches();
  const named = useAppName();
  const app = useKnownApp();
  const stage = useStage();
  const params: { deployment?: string; trace?: string; sid?: string; flag?: string; org?: string } =
    useParams({ strict: false });
  const leaf = matches.findLast((m) => m.staticData.title)?.staticData;
  const orgMissing = useMissingOrg(params.org);
  // Not found: no route, an app or org that doesn't exist (or isn't yours), or a path under an app
  // no page answers.
  const missing =
    notFound || orgMissing || (named !== undefined && (app === undefined || leaf === undefined));
  // A page for a part the stage lacks (no jobs…) has no data over time either.
  const absent = useAbsentPage(app, stage);
  const showsTime = !missing && !absent && matches.some((m) => m.staticData.time);
  const leafMatch = matches.findLast((m) => m.staticData.title);
  const view = leafMatch?.staticData.view?.(leafMatch.search as Record<string, unknown>);
  // A page about one thing names it by its id, after the list it belongs to.
  const thing = thingOf(params);
  // An app page's list belongs to the app; the orgs list stands alone.
  const parent = leaf?.parent && (app || leaf.parent.to === '/orgs') ? leaf.parent : undefined;
  const crumbs: Crumb[] = [
    ...(app ? [{ key: 'app', label: app, to: '/apps/$app' as const }] : []),
    ...(app && stage !== 'prod' ? [{ key: 'stage', label: stage, mono: true }] : []),
    ...(parent ? [{ key: 'parent', label: parent.title, to: parent.to }] : []),
    ...(leaf?.title
      ? [{ key: 'page', label: thing ?? leaf.title, mono: thing !== undefined && !params.org }]
      : []),
  ];
  if (missing) {
    crumbs.splice(app && leaf === undefined ? 1 : 0, crumbs.length, { key: 'page', label: 'Not found' });
  }
  return (
    <header className="sticky top-0 z-20 flex h-13 shrink-0 items-center gap-2 border-b bg-background/90 px-3 backdrop-blur-md md:px-5">
      <Button variant="ghost" size="icon-sm" aria-label="Open menu" className="md:hidden" onClick={onMenu}>
        <Menu />
      </Button>
      <nav aria-label="Breadcrumb" className="min-w-0">
        <ol className="flex min-w-0 items-center gap-2 text-sm whitespace-nowrap">
          {crumbs.map((c, i) => {
            const last = i === crumbs.length - 1;
            return (
              <Fragment key={c.key}>
                {i > 0 && (
                  <li
                    aria-hidden
                    className={cn('text-border-strong', !last && c.key !== 'app' && 'hidden sm:block')}
                  >
                    /
                  </li>
                )}
                {/* On a phone the app and the page fit; the stage and the list a page belongs to don't. */}
                <li
                  className={cn(
                    'min-w-0 truncate',
                    !last && c.key !== 'app' && 'hidden sm:block',
                    c.key === 'app' && !last && 'max-w-32 shrink-0 sm:max-w-none',
                    c.mono && 'font-mono text-[13px]',
                  )}
                >
                  {c.to === '/orgs' && !last ? (
                    <Link to="/orgs" className={crumbLink}>
                      {c.label}
                    </Link>
                  ) : c.to && c.to !== '/orgs' && app && !last ? (
                    <Link to={c.to} params={{ app }} className={crumbLink}>
                      {c.label}
                    </Link>
                  ) : last ? (
                    <span aria-current="page" className="font-medium">
                      {c.label}
                    </span>
                  ) : (
                    <span className="text-muted-foreground">{c.label}</span>
                  )}
                </li>
              </Fragment>
            );
          })}
        </ol>
      </nav>
      <div className="ml-auto flex shrink-0 items-center gap-2">
        <ApiStatus />
        {showsTime && <TimePicker {...(view?.atLeast ? { atLeast: view.atLeast } : {})} />}
      </div>
    </header>
  );
}

/** Shown while reads fail: data on screen is from the last read that worked. */
function ApiStatus() {
  const { failing, dataFrom } = useActivity();
  const { utc } = usePrefs();
  if (!failing) return null;
  const label = failing === 'offline' ? "Can't reach the API" : 'Some reads failed';
  const asOf =
    dataFrom === undefined ? undefined : timeFormat(utc, { hour: '2-digit', minute: '2-digit' })(dataFrom);
  return (
    <output className="flex h-7 animate-fade-in items-center gap-1.5 rounded-md border border-warn-mark/40 bg-warn-mark/8 pr-1 pl-2 text-[13px] text-warn">
      {failing === 'offline' ? (
        <CloudOff aria-hidden className="size-3.5 shrink-0" />
      ) : (
        <TriangleAlert aria-hidden className="size-3.5 shrink-0" />
      )}
      <span className="sr-only whitespace-nowrap lg:not-sr-only">
        {label}
        {asOf && <span className="tabular opacity-80"> · as of {asOf}</span>}
      </span>
      <Tip label={asOf ? `Showing data from ${asOf}` : label} type="description">
        <Button
          variant="ghost"
          size="xs"
          className="text-warn hover:bg-warn-mark/12 hover:text-warn"
          onClick={retryAll}
        >
          Retry
        </Button>
      </Tip>
    </output>
  );
}
