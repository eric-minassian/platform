/**
 * The signed-in console: the sidebar on the canvas, and the page in a panel
 * beside it. The frame and the page render while the session is still being
 * read, so they load side by side; the API answers 401 for anyone signed out
 * and the client sends them to the login page.
 */
import { useAtomSet, useAtomValue } from '@effect/atom-react';
import type { MeResponse } from '@ericminassian/platform-core';
import { Unauthenticated } from '@ericminassian/platform-core/platform-api';
import { Outlet, useMatches, useParams, useRouterState } from '@tanstack/react-router';
import { createDialogController } from '@ui-sdk/react/dialog';
import { useShortcut } from '@ui-sdk/react/shortcuts';
import { Cause, Exit, Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { CloudOff, RotateCw } from 'lucide-react';
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState, useMemo } from 'react';
import { errorMessage, isUnreachable, logout } from '../../client.ts';
import { meAtom } from '../../data/atoms.ts';
import { useKnownApp, useMissingOrg } from '../../data/hooks.ts';
import { forgetFailures, retryAll } from '../../lib/activity.ts';
import { frameMoves } from '../../lib/frame-motion.ts';
import { useAppName, useMediaQuery, useStage } from '../../lib/hooks.ts';
import { usePrefs, useSidebarPref } from '../../lib/prefs.tsx';
import { cn } from '../../lib/utils.ts';
import { Button } from '../ui/button.tsx';
import { Drawer, DrawerContent, DrawerTitle } from '../ui/drawer.tsx';
import { CommandMenu } from './command-menu.tsx';
import { BrandMark, Sidebar } from './sidebar.tsx';
import { thingOf, TopBar } from './top-bar.tsx';

/** `notFound`: no route matched the path; the frame shows `children` (the message) instead of a page. */
export function Shell({ notFound = false, children }: { notFound?: boolean; children?: ReactNode }) {
  const result = useAtomValue(meAtom);
  const me = Option.getOrUndefined(AsyncResult.value(result));
  if (result._tag === 'Failure' && !me) {
    const signedOut = Cause.squash(result.cause) instanceof Unauthenticated;
    // Signed out: the client is already on its way to the login page.
    if (!signedOut) return <BootError error={result.cause} />;
  }
  return (
    <Console me={me} notFound={notFound}>
      {children}
    </Console>
  );
}

/** The session couldn't be read: nothing else would load either. */
function BootError({ error }: { error: unknown }) {
  return (
    <div className="grid h-dvh place-items-center bg-canvas p-4">
      <div className="flex w-full max-w-sm flex-col items-center gap-1 text-center">
        <div className="mb-5 flex items-center gap-2 font-semibold tracking-tight">
          <BrandMark />
          platform
        </div>
        <CloudOff aria-hidden className="mb-2 size-5 text-subtle" />
        <h1 className="text-base font-semibold tracking-tight">Can't reach the platform</h1>
        <p role="alert" className="text-sm text-pretty text-muted-foreground">
          {/* The title already says nothing answered; the body says what to do. */}
          {isUnreachable(error) ? 'Check your connection, then retry.' : errorMessage(error)}
        </p>
        <Button variant="outline" className="mt-4" onClick={retryAll}>
          <RotateCw />
          Retry
        </Button>
      </div>
    </div>
  );
}

function Console({
  me,
  notFound,
  children,
}: {
  me: MeResponse | undefined;
  notFound: boolean;
  children: ReactNode;
}) {
  const signOutAtom = useAtomSet(logout, { mode: 'promiseExit' });
  const { set } = usePrefs();
  const sidebar = useSidebarPref();
  // Between the phone layout and a wide window, the page gets the room unless someone chose otherwise.
  const narrow = useMediaQuery('(max-width: 1199px)');
  const folded = sidebar === 'auto' ? narrow : sidebar === 'folded';
  // The rail's width animates for 200ms: charts hold their measurements until it's done.
  const lastFolded = useRef(folded);
  useLayoutEffect(() => {
    if (lastFolded.current === folded) return;
    lastFolded.current = folded;
    frameMoves(220);
  }, [folded]);
  const [search] = useState(() => createDialogController<unknown, unknown>());
  // The phone menu is open on the page it was opened on: navigating closes it.
  const path = useRouterState({ select: (s) => s.location.pathname });
  const fill = useMatches({ select: (matches) => matches.some((m) => m.staticData.fill) });
  // The page drawn: its match changes when the router commits it, after the location does.
  const page = useMatches({ select: (matches) => matches.at(-1)?.pathname });
  // The top bar's failure notice speaks for the page drawn, not the last one's reads.
  useEffect(() => {
    if (page) forgetFailures();
  }, [page]);
  const [menuOpenOn, setMenuOpenOn] = useState<string | null>(null);
  const mobileNav = menuOpenOn === path;
  const setMobileNav = (open: boolean) => setMenuOpenOn(open ? path : null);
  useDocumentTitle(notFound);
  // One element for the page, so a re-render of the frame (the sidebar folding, the phone menu)
  // doesn't re-render the page under it.
  const outlet = useMemo(() => <Outlet />, []);

  const toggleFold = () => set({ sidebar: folded ? 'open' : 'folded' });
  useShortcut('mod+b', toggleFold, { description: 'Fold or unfold the sidebar' });
  useShortcut('mod+k', () => search.toggle(), { description: 'Search', allowInInput: true });

  const signOut = () =>
    void (async () => {
      if (Exit.isSuccess(await signOutAtom())) location.assign('/login');
    })();
  const openSearch = () => {
    setMobileNav(false);
    void search.open();
  };

  return (
    <div className="flex h-dvh min-h-0 bg-canvas">
      <a
        href="#main"
        className="sr-only rounded-md bg-foreground px-3 py-2 text-sm font-medium text-background shadow-popover outline-hidden focus-visible:not-sr-only focus-visible:fixed focus-visible:top-3 focus-visible:left-3 focus-visible:z-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring focus-visible:outline-solid"
      >
        Skip to content
      </a>
      <aside
        aria-label="Sidebar"
        className={cn(
          'hidden shrink-0 overflow-hidden transition-[width] duration-200 ease-out motion-reduce:transition-none md:block',
          folded ? 'w-13' : 'w-60',
        )}
      >
        {/* The rows narrow with the rail (their tooltips anchor to what's visible); words clip and fade. */}
        <Sidebar me={me} folded={folded} onFold={toggleFold} onSearch={openSearch} onSignOut={signOut} />
      </aside>
      <Drawer side="left" open={mobileNav} onOpenChange={setMobileNav}>
        <DrawerContent width="17rem" className="border-r border-l-0 bg-canvas" closeLabel="Close menu">
          <DrawerTitle className="sr-only">Menu</DrawerTitle>
          <Sidebar me={me} folded={false} onSearch={openSearch} onSignOut={signOut} />
        </DrawerContent>
      </Drawer>
      <div
        id="main-panel"
        data-scroll-restoration-id="main-panel"
        // A part too wide for the page scrolls inside itself; the panel, with the top bar, never scrolls sideways.
        className="relative flex min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-auto bg-background md:my-2 md:mr-2 md:rounded-xl md:border"
      >
        <TopBar onMenu={() => setMobileNav(true)} notFound={notFound} />
        <main
          id="main"
          tabIndex={-1}
          className={cn(
            'mx-auto flex w-full max-w-[1400px] min-w-0 flex-1 flex-col px-4 pt-6 outline-hidden md:px-8',
            fill ? 'pb-5' : 'pb-16',
          )}
        >
          {/*
           * A new page fades in; keyed by the page drawn, so moving within a page (filters, the
           * window) doesn't, and the page being left isn't drawn again under the new key first.
           * A container: page grids follow the room they have (the sidebar folds on its own below
           * 1200px), not the window's width.
           */}
          <div key={page} className="@container flex min-w-0 flex-1 animate-page flex-col gap-5">
            {notFound ? children : outlet}
          </div>
        </main>
      </div>
      <CommandMenu controller={search} isAdmin={me?.role === 'admin'} />
    </div>
  );
}

/**
 * "Logs · atlas · Platform": the page (with the id of the one thing it shows)
 * and the app in the tab's title.
 */
function useDocumentTitle(notFound: boolean) {
  const named = useAppName();
  const app = useKnownApp();
  const params: { deployment?: string; trace?: string; sid?: string; flag?: string; org?: string } =
    useParams({ strict: false });
  const orgMissing = useMissingOrg(params.org);
  const stage = useStage();
  const title = useMatches({
    select: (matches) => {
      const leaf = matches.findLast((m) => m.staticData.title);
      const view = leaf?.staticData.view?.(leaf.search as Record<string, unknown>);
      // A page's view (Funnels) leads, then the page it's a view of.
      return view ? `${view.title} · ${leaf?.staticData.title}` : leaf?.staticData.title;
    },
  });
  const thing = thingOf(params);
  // An unknown app or org, or a path under an app that no page answers.
  const missing =
    notFound || orgMissing || (named !== undefined && (app === undefined || title === undefined));
  const page = missing ? 'Not found' : thing ? `${title} ${thing}` : title;
  useEffect(() => {
    // A stage other than prod is part of where you are ("atlas pr-41"); the Platform page is named
    // like the product, and once is enough.
    const where = app && !missing ? (stage === 'prod' ? app : `${app} ${stage}`) : undefined;
    document.title = [...new Set([page, where, 'Platform'])].filter(Boolean).join(' · ');
  }, [page, app, missing, stage]);
}
