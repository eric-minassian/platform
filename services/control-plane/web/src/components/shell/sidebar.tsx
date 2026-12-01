/**
 * The sidebar: inside an app, its pages grouped by what they're for, under a
 * switcher for the app and its stage; elsewhere, the platform's own pages.
 * Folds to icons (⌘B) to give wide pages room.
 */
import { useAtomValue } from '@effect/atom-react';
import type { MeResponse } from '@ericminassian/platform-core';
import { Link, useNavigate, useRouterState } from '@tanstack/react-router';
import { usePreference } from '@ui-sdk/react/preferences';
import { useShortcutHint } from '@ui-sdk/react/shortcuts';
import { Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Boxes, Check, ChevronsUpDown, Lock, LogOut, PanelLeft, Search, Shield, Users } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { appsAtom } from '../../data/atoms.ts';
import { stageOf, useAppSummary, useFiringAlerts, useKnownApp } from '../../data/hooks.ts';
import { colorScheme } from '../../lib/color-scheme.ts';
import { useStage } from '../../lib/hooks.ts';
import { cn } from '../../lib/utils.ts';
import { isProtected, ProtectedMark } from '../access.tsx';
import { ScrollFade, StatusDot, statusTone } from '../page.tsx';
import { Avatar, AvatarFallback, AvatarImage } from '../ui/avatar.tsx';
import { Button } from '../ui/button.tsx';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from '../ui/command.tsx';
import { Kbd } from '../ui/kbd.tsx';
import {
  Menu,
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from '../ui/menu.tsx';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover.tsx';
import { Skeleton } from '../ui/skeleton.tsx';
import { Tip } from '../ui/tooltip.tsx';
import { APP_NAV, isCurrent, navItemOf, useStagePages } from './nav.ts';

export function BrandMark({ className }: { className?: string }) {
  return (
    <svg aria-hidden viewBox="0 0 16 16" className={cn('size-5 shrink-0', className)}>
      <rect
        x="0.75"
        y="0.75"
        width="14.5"
        height="14.5"
        rx="3.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <rect x="4.5" y="4.5" width="7" height="7" rx="1.5" fill="currentColor" />
    </svg>
  );
}

/** An app's mark: its first letter on a flat tint picked from its name, so apps tell apart at a glance. */
export function AppMark({ name, className }: { name: string; className?: string }) {
  const hues = [250, 285, 165, 45, 340, 205];
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const hue = hues[h % hues.length] ?? 250;
  return (
    <span
      aria-hidden
      className={cn(
        'grid size-5 shrink-0 place-items-center rounded-[5px] text-[11px] font-semibold text-white uppercase',
        className,
      )}
      style={{ background: `oklch(0.55 0.13 ${hue})` }}
    >
      {name.slice(0, 1)}
    </span>
  );
}

/*
 * Folding animates the width alone (240 → 52px) and keeps one layout: every
 * row starts at the same place, its icon sits where the folded rail centers it
 * (26px), and the words fade and clip as the edge passes over them.
 */
const label = (folded: boolean) =>
  cn('min-w-0 overflow-hidden whitespace-nowrap transition-opacity duration-150', folded && 'opacity-0');

// Hover is a step lighter than the current page's fill, so a resting pointer never reads as a second selection.
const navItem =
  'relative flex h-7 items-center gap-2.5 rounded-md px-2 text-sm pointer-coarse:h-9 text-muted-foreground outline-hidden transition-colors duration-100 hover:bg-muted hover:text-foreground active:bg-active focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring aria-[current=page]:bg-accent aria-[current=page]:font-medium aria-[current=page]:text-foreground aria-[current=page]:hover:bg-accent [&>svg]:size-4 [&>svg]:shrink-0';

export function Sidebar({
  me,
  folded,
  onFold,
  onSearch,
  onSignOut,
}: {
  /** Absent while the session is still being read. */
  me: MeResponse | undefined;
  folded: boolean;
  /** Folds or unfolds; absent where the sidebar can't fold, like the phone drawer. */
  onFold?: () => void;
  onSearch: () => void;
  onSignOut: () => void;
}) {
  const app = useKnownApp();
  const searchHint = useShortcutHint('mod+k');
  const search = (
    <Button
      variant="outline"
      onClick={onSearch}
      aria-label={folded ? 'Search' : undefined}
      aria-keyshortcuts={searchHint.ariaKeyshortcuts}
      className={cn(
        'w-full justify-start gap-2 overflow-hidden border-border font-normal text-subtle shadow-none transition-[background-color,border-color,padding] duration-200 hover:border-border-strong hover:bg-background hover:text-muted-foreground',
        folded
          ? 'border-transparent bg-transparent px-[7px] hover:border-transparent hover:bg-accent'
          : 'px-2',
      )}
    >
      <Search />
      <span className={cn(label(folded), 'flex-1 text-left')}>Find…</span>
      <Kbd
        aria-hidden="true"
        className={cn('transition-opacity pointer-coarse:hidden', folded && 'opacity-0')}
      >
        {searchHint.text}
      </Kbd>
    </Button>
  );
  return (
    <div className="flex h-full min-h-0 flex-col gap-1 px-2.5 py-3">
      <div className="flex h-8 items-center gap-2 px-1.5">
        <Link
          to="/"
          aria-label="platform, all apps"
          className="flex min-w-0 items-center gap-2 rounded-md font-semibold tracking-tight outline-hidden focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid"
        >
          <BrandMark />
          <span className={label(folded)}>platform</span>
        </Link>
        {onFold && (
          <Tip label="Fold sidebar" shortcut="mod+b">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Fold sidebar"
              onClick={onFold}
              inert={folded}
              className={cn('ml-auto text-subtle transition-opacity duration-150', folded && 'opacity-0')}
            >
              <PanelLeft />
            </Button>
          </Tip>
        )}
      </div>
      <div className="mt-2 mb-1 flex flex-col gap-1.5">
        {app && <ScopeSwitcher app={app} folded={folded} />}
        <Tip label="Search" shortcut="mod+k" side="right" disabled={!folded}>
          {search}
        </Tip>
      </div>
      <nav aria-label={app ? `${app} pages` : 'Platform'} className="-mx-1 flex min-h-0 flex-1 flex-col">
        {/* On a short window the list scrolls, and fades at the bottom while more is below. */}
        <ScrollFade className="min-h-0 flex-1 overflow-x-hidden px-1">
          {app ? <AppNav app={app} folded={folded} /> : <PlatformNav me={me} folded={folded} />}
        </ScrollFade>
      </nav>
      {folded && onFold && (
        <Tip label="Unfold sidebar" shortcut="mod+b" side="right">
          <Button
            variant="ghost"
            size="icon"
            aria-label="Unfold sidebar"
            onClick={onFold}
            className="animate-fade-in text-muted-foreground"
          >
            <PanelLeft />
          </Button>
        </Tip>
      )}
      {me ? (
        <UserMenu me={me} folded={folded} onSignOut={onSignOut} />
      ) : (
        <div aria-hidden className="mt-1 flex h-11 items-center gap-2.5 overflow-hidden px-0.5">
          <Skeleton className="size-7 shrink-0 rounded-full" />
          <Skeleton className={cn('h-3.5 w-20 transition-opacity', folded && 'opacity-0')} />
        </div>
      )}
    </div>
  );
}

function usePathname(): string {
  return useRouterState({ select: (s) => s.location.pathname });
}

function NavLink({
  to,
  params,
  label: name,
  icon: Icon,
  current,
  folded,
  badge,
}: {
  to: string;
  params?: Record<string, string>;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  current: boolean;
  folded: boolean;
  badge?: React.ReactNode;
}) {
  const link = (
    <Link
      to={to as never}
      params={params as never}
      // The router marks prefix matches active too; which item is current is decided here.
      activeOptions={{ exact: true, includeSearch: false }}
      aria-current={current ? 'page' : undefined}
      aria-label={folded ? name : undefined}
      className={navItem}
    >
      <Icon />
      <span className={label(folded)}>{name}</span>
      {badge && <span className={cn(folded ? 'absolute top-0.5 left-[22px]' : 'ml-auto')}>{badge}</span>}
    </Link>
  );
  // Folded, the name is a tooltip. Always wrapped, so folding doesn't remount the link and cut its fade.
  return (
    <Tip label={name} side="right" disabled={!folded}>
      {link}
    </Tip>
  );
}

/** A group's name; folded, a short rule in its place, at the same height so nothing below moves. */
function GroupLabel({ children, folded }: { children: string; folded: boolean }) {
  return (
    <div className="relative h-5 px-2">
      <h2 className={cn(label(folded), 'text-xs leading-4 font-medium text-subtle')}>{children}</h2>
      <div
        aria-hidden
        className={cn(
          'absolute top-2 left-1.5 h-px w-5 bg-border transition-opacity duration-150',
          !folded && 'opacity-0',
        )}
      />
    </div>
  );
}

function PlatformNav({ me, folded }: { me: MeResponse | undefined; folded: boolean }) {
  const path = usePathname();
  return (
    <ul className="flex flex-col gap-0.5">
      <li>
        <NavLink to="/" label="Apps" icon={Boxes} current={path === '/'} folded={folded} />
      </li>
      <li>
        <NavLink
          to="/orgs"
          label="Orgs"
          icon={Users}
          current={path === '/orgs' || path.startsWith('/orgs/')}
          folded={folded}
        />
      </li>
      {me?.role === 'admin' && (
        <li className="animate-fade-in">
          <NavLink
            to="/platform"
            label="Platform"
            icon={Shield}
            current={path === '/platform'}
            folded={folded}
          />
        </li>
      )}
    </ul>
  );
}

/**
 * The app pages listed before the first one that depends on the deployment: their rows never move.
 * Until a first visit knows the stage's pages, the sidebar lists these alone, so nothing drawn
 * then shifts under the pointer when the rest arrive.
 */
const STABLE_PAGES: ReadonlySet<string> = (() => {
  const items = APP_NAV.flatMap((g) => g.items);
  return new Set(
    items
      .slice(
        0,
        items.findIndex((item) => item.feature),
      )
      .map((item) => item.page),
  );
})();

function AppNav({ app, folded }: { app: string; folded: boolean }) {
  const stage = useStage();
  const path = usePathname();
  const alarms = useFiringAlerts(app, stage);
  const shown = useStagePages(app, stage);
  // Whether this sidebar first drew without knowing the stage's pages (a first visit).
  const [cold] = useState(shown === undefined);
  const list = useRef<HTMLDivElement>(null);
  const currentPage = navItemOf(path, app)?.page;
  // On a window too short for the whole list, the page you're on scrolls into it (again once the
  // stage's pages are known, which may move it).
  useEffect(() => {
    if (!currentPage || shown === undefined) return;
    list.current?.querySelector(`[data-page="${currentPage}"]`)?.scrollIntoView?.({ block: 'nearest' });
  }, [currentPage, shown]);
  return (
    <div ref={list} className="flex flex-col gap-2">
      {APP_NAV.map((group) => {
        const items = group.items.filter((item) =>
          shown === undefined
            ? STABLE_PAGES.has(item.page)
            : !item.feature ||
              shown.includes(item.page) ||
              // The page on screen is listed even when its part is missing, so the sidebar shows where you are.
              isCurrent(path, app, item.page),
        );
        if (items.length === 0) return null;
        // On a cold load, what arrives with the stage's pages fades in: a whole group, or the rows
        // below a group's stable ones.
        const groupArrives = cold && !group.items.some((item) => STABLE_PAGES.has(item.page));
        return (
          <section
            key={group.label ?? 'top'}
            aria-label={group.label}
            className={cn(groupArrives && 'animate-fade-in')}
          >
            {group.label && <GroupLabel folded={folded}>{group.label}</GroupLabel>}
            <ul className="flex flex-col gap-0.5">
              {items.map((item) => (
                <li
                  key={item.page}
                  data-page={item.page}
                  className={cn(cold && !groupArrives && !STABLE_PAGES.has(item.page) && 'animate-fade-in')}
                >
                  <NavLink
                    to={item.page}
                    params={{ app }}
                    label={item.label}
                    icon={item.icon}
                    current={isCurrent(path, app, item.page)}
                    folded={folded}
                    badge={
                      item.page === '/apps/$app/alerts' && alarms > 0 ? (
                        <span
                          className={cn(
                            'grid h-[18px] min-w-[18px] place-items-center rounded-full bg-bad-mark/15 px-1 text-[11px] font-semibold text-bad tabular',
                            folded && 'h-4 min-w-4 bg-bad-mark text-[10px] text-white',
                          )}
                        >
                          <span aria-hidden>{alarms}</span>
                          <span className="sr-only">, {alarms} firing</span>
                        </span>
                      ) : undefined
                    }
                  />
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

/**
 * Apps by org, orgs by name, when they're in more than one; otherwise one
 * group without a name. Always at least one group, for "All apps".
 */
export function groupByOrg<A extends { readonly app: { readonly org: string } }>(
  apps: readonly A[],
): Array<{ readonly org: string | undefined; readonly apps: readonly A[] }> {
  const orgs = [...new Set(apps.map((a) => a.app.org))].toSorted((a, b) => a.localeCompare(b));
  if (orgs.length <= 1) return [{ org: undefined, apps }];
  return orgs.map((org) => ({ org, apps: apps.filter((a) => a.app.org === org) }));
}

/** Picks the app (any app, landing on the same page) and its stage. */
function ScopeSwitcher({ app, folded }: { app: string; folded: boolean }) {
  const stage = useStage();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const apps = Option.getOrElse(AsyncResult.value(useAtomValue(appsAtom)), () => []).toSorted((a, b) =>
    a.app.name.localeCompare(b.app.name, undefined, { numeric: true }),
  );
  const groups = groupByOrg(apps);
  const allApps = (
    <CommandItem value="all:apps" label="All apps">
      <Boxes />
      All apps
    </CommandItem>
  );
  const summary = Option.getOrUndefined(AsyncResult.value(useAppSummary(app)));
  const current = stageOf(summary, stage);
  const stages = summary?.stages.filter((s) => s.status !== 'destroyed') ?? [];
  const locked = isProtected(summary?.app, stage);
  const path = usePathname();
  const rest = path.slice(`/apps/${encodeURIComponent(app)}`.length);
  // Another app opens on the same page (its Logs for these Logs); one thing's id (a deployment,
  // a trace) belongs to this app, so only the list it's in carries over.
  const samePage = rest.match(/^\/[^/]+/)?.[0] ?? '';
  const go = (nextApp: string, nextStage: string) => {
    setOpen(false);
    void navigate({
      to: `/apps/${encodeURIComponent(nextApp)}${nextApp === app ? rest : samePage}`,
      // Filters name this app's routes, deployments and rules: another app keeps only the window.
      search: (prev: Record<string, unknown>) => ({
        ...(nextApp === app ? prev : { range: prev.range, from: prev.from, to: prev.to }),
        stage: nextStage === 'prod' ? undefined : nextStage,
      }),
    } as never);
  };
  const trigger = (
    <PopoverTrigger
      aria-label={`${app}, ${stage}${locked ? ' (protected)' : ''}: switch app or stage`}
      className={cn(
        'flex h-10 w-full cursor-default items-center gap-2 overflow-hidden rounded-lg border bg-background text-left text-sm outline-hidden transition-[background-color,border-color,padding] duration-200 hover:border-border-strong focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring active:bg-muted data-open:border-border-strong',
        // Folded, the frame goes and the mark stays centered in the rail.
        folded
          ? 'border-transparent bg-transparent px-[5px] hover:border-transparent hover:bg-accent active:bg-active'
          : 'px-2',
      )}
    >
      <AppMark name={app} />
      <span className={cn(label(folded), 'flex-1 truncate font-medium')}>{app}</span>
      <span
        className={cn(
          'flex shrink-0 items-center gap-1.5 font-mono text-xs text-muted-foreground transition-opacity duration-150',
          folded && 'opacity-0',
        )}
      >
        <StatusDot tone={current ? statusTone(current.status) : 'muted'} className="size-1.5" />
        {stage}
        {/* Named by the trigger's label. */}
        {locked && <Lock aria-hidden className="size-3 text-subtle" />}
      </span>
      <ChevronsUpDown
        className={cn('size-3.5 shrink-0 text-subtle transition-opacity duration-150', folded && 'opacity-0')}
      />
    </PopoverTrigger>
  );
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tip label={`${app} · ${stage}`} side="right" disabled={!folded}>
        {trigger}
      </Tip>
      <PopoverContent align="start" side={folded ? 'right' : 'bottom'} className="w-72 p-0">
        <Command
          onAction={(value) => {
            const [kind, name] = [value.slice(0, value.indexOf(':')), value.slice(value.indexOf(':') + 1)];
            if (kind === 'stage') go(app, name);
            else if (kind === 'app') go(name, 'prod');
            else {
              setOpen(false);
              void navigate({ to: '/' });
            }
          }}
        >
          <CommandInput
            aria-label="Find an app or stage"
            placeholder="Find an app or stage…"
            className="h-10 text-sm"
          />
          <CommandEmpty className="py-6">No match.</CommandEmpty>
          <CommandList className="max-h-80">
            {stages.length > 0 && (
              <CommandGroup>
                <CommandGroupLabel>{app} stages</CommandGroupLabel>
                {stages.map((s) => (
                  <CommandItem key={s.stage} value={`stage:${s.stage}`} label={`${s.stage} stage`}>
                    <StatusDot tone={statusTone(s.status)} />
                    <span className="font-mono text-[13px]">{s.stage}</span>
                    {s.preview && <span className="text-xs text-subtle">preview</span>}
                    {isProtected(summary?.app, s.stage) && <ProtectedMark />}
                    {s.stage === stage && <Check className="ml-auto text-foreground" />}
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
            <CommandSeparator />
            {/* With apps in more than one org, each org's apps under its name. */}
            {groups.map((group) => (
              <CommandGroup key={group.org ?? 'apps'}>
                <CommandGroupLabel>{group.org ?? 'Apps'}</CommandGroupLabel>
                {group.apps.map((a) => (
                  <CommandItem
                    key={a.app.name}
                    value={`app:${a.app.name}`}
                    label={a.app.name}
                    keywords={group.org ? [group.org] : undefined}
                  >
                    <AppMark name={a.app.name} className="size-4 text-[9px]" />
                    {a.app.name}
                    {a.app.name === app && <Check className="ml-auto text-foreground" />}
                  </CommandItem>
                ))}
                {!group.org && allApps}
              </CommandGroup>
            ))}
            {groups[0]?.org !== undefined && (
              <>
                <CommandSeparator />
                <CommandGroup>{allApps}</CommandGroup>
              </>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

function UserMenu({ me, folded, onSignOut }: { me: MeResponse; folded: boolean; onSignOut: () => void }) {
  const scheme = usePreference(colorScheme);
  const navigate = useNavigate();
  return (
    <Menu
      onAction={(value) => {
        if (value === 'sign-out') onSignOut();
        else if (value === 'platform') void navigate({ to: '/platform' });
        else if (value === 'orgs') void navigate({ to: '/orgs' });
        else if (value === 'apps') void navigate({ to: '/' });
      }}
    >
      <MenuTrigger
        aria-label={`Account: ${me.github}`}
        className={cn(
          'mt-1 flex h-11 w-full cursor-default items-center gap-2.5 overflow-hidden rounded-md text-left outline-hidden transition-[background-color,padding] duration-200 hover:bg-accent focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring active:bg-active data-open:bg-accent',
          folded ? 'px-0.5' : 'px-2',
        )}
      >
        <Avatar aria-hidden="true" className="size-7">
          <AvatarImage
            src={`https://github.com/${encodeURIComponent(me.github)}.png?size=56`}
            alt=""
            className="animate-fade-in"
          />
          {/* A plain circle while the photo loads; the initials only when it's slow or fails. */}
          <AvatarFallback delay={1200}>{me.github.slice(0, 2)}</AvatarFallback>
        </Avatar>
        <span className={cn(label(folded), 'flex-1 leading-tight')}>
          <span className="block truncate text-sm font-medium">{me.github}</span>
          <span className="block text-xs text-subtle capitalize">{me.role}</span>
        </span>
        <ChevronsUpDown
          className={cn(
            'size-3.5 shrink-0 text-subtle transition-opacity duration-150',
            folded && 'opacity-0',
          )}
        />
      </MenuTrigger>
      <MenuContent side={folded ? 'right' : 'top'} align="start" className="w-60">
        <div className="px-2 py-1.5 text-xs text-subtle">
          Signed in as <span className="font-medium text-foreground">{me.github}</span>
        </div>
        <MenuSeparator />
        <MenuGroup>
          <MenuGroupLabel>Theme</MenuGroupLabel>
          <MenuRadioGroup name="theme" value={scheme.value} onValueChange={(next) => colorScheme.set(next)}>
            <MenuRadioItem value="system">System</MenuRadioItem>
            <MenuRadioItem value="light">Light</MenuRadioItem>
            <MenuRadioItem value="dark">Dark</MenuRadioItem>
          </MenuRadioGroup>
        </MenuGroup>
        <MenuSeparator />
        <MenuItem value="apps">
          <Boxes />
          All apps
        </MenuItem>
        <MenuItem value="orgs">
          <Users />
          Orgs
        </MenuItem>
        {me.role === 'admin' && (
          <MenuItem value="platform">
            <Shield />
            Platform
          </MenuItem>
        )}
        <MenuSeparator />
        <MenuItem value="sign-out">
          <LogOut />
          Sign out
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}
