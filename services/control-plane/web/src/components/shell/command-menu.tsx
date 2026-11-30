/**
 * ⌘K: jump to any app or org, any page of the current app, a time range, a
 * trace or (with analytics) a browser session by its id, or switch the color
 * scheme.
 */
import { useAtomValue } from '@effect/atom-react';
import { SESSION_ID_PATTERN } from '@ericminassian/platform-core';
import { useNavigate } from '@tanstack/react-router';
import {
  Dialog,
  DialogBackdrop,
  DialogContent,
  DialogTitle,
  type createDialogController,
} from '@ui-sdk/react/dialog';
import { Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Boxes, ChartGantt, Clock, Flag, Monitor, MonitorPlay, Moon, Shield, Sun, Users } from 'lucide-react';
import { useState } from 'react';
import { appsAtom, orgsAtom } from '../../data/atoms.ts';
import { useLiveManifest } from '../../data/hooks.ts';
import { colorScheme } from '../../lib/color-scheme.ts';
import { useAppName, useStage, useTime } from '../../lib/hooks.ts';
import { RANGE_PRESETS } from '../../lib/time.ts';
import { cn } from '../../lib/utils.ts';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
} from '../ui/command.tsx';
import { backdrop } from '../ui/dialog.tsx';
import { Kbd } from '../ui/kbd.tsx';
import { APP_NAV, useStagePages } from './nav.ts';
import { AppMark } from './sidebar.tsx';

const TRACE_ID = /^[0-9a-f]{16,64}$/i;

export function CommandMenu({
  controller,
  isAdmin,
}: {
  controller: ReturnType<typeof createDialogController<unknown, unknown>>;
  isAdmin: boolean;
}) {
  const navigate = useNavigate();
  const app = useAppName();
  const stage = useStage();
  const time = useTime();
  const manifest = useLiveManifest(app, stage);
  const apps = Option.getOrElse(AsyncResult.value(useAtomValue(appsAtom)), () => []).toSorted((a, b) =>
    a.app.name.localeCompare(b.app.name, undefined, { numeric: true }),
  );
  // The stage's declared flags, by name: a flag is a place to go, like a page.
  const flags = Object.keys(manifest?.flags ?? {}).toSorted();
  const [query, setQuery] = useState('');
  const trace = query.trim();
  const shown = useStagePages(app ?? '', stage);
  const pages = app
    ? APP_NAV.flatMap((g) => g.items).filter((item) => !item.feature || shown?.includes(item.page))
    : [];

  const run = (value: string) => {
    controller.close();
    const [kind, rest] = [value.slice(0, value.indexOf(':')), value.slice(value.indexOf(':') + 1)];
    if (kind === 'trace' && app)
      void navigate({ to: '/apps/$app/traces/$trace', params: { app, trace: rest } });
    else if (kind === 'session' && app)
      void navigate({ to: '/apps/$app/sessions/$sid', params: { app, sid: rest } });
    else if (kind === 'page' && app) void navigate({ to: rest as never, params: { app } as never });
    else if (kind === 'view' && app) {
      const [page, tab] = rest.split('?tab=');
      void navigate({ to: page as never, params: { app } as never, search: { tab } as never });
    } else if (kind === 'flag' && app)
      void navigate({ to: '/apps/$app/flags/$flag', params: { app, flag: rest } });
    else if (kind === 'app') void navigate({ to: '/apps/$app', params: { app: rest } });
    else if (kind === 'org') void navigate({ to: '/orgs/$org', params: { org: rest } });
    else if (kind === 'go') void navigate({ to: rest as '/' | '/orgs' | '/platform' });
    else if (kind === 'time') time.set({ range: rest });
    else if (kind === 'theme') colorScheme.set(rest as 'light' | 'dark' | 'system');
  };

  return (
    // The query is cleared as the palette opens, not as it closes: cleared on the way out, the whole
    // list would fill the palette while it fades.
    <Dialog controller={controller} onOpenChange={(open) => open && setQuery('')}>
      <DialogBackdrop className={backdrop} />
      <DialogContent
        className={cn(
          'fixed inset-x-0 top-[12dvh] z-50 mx-auto mb-0 flex h-fit max-h-[min(34rem,76dvh)] w-[min(40rem,calc(100vw-2rem))] flex-col overflow-hidden rounded-xl bg-popover p-0 text-foreground shadow-dialog outline-hidden popup-motion',
        )}
      >
        <DialogTitle className="sr-only">Search</DialogTitle>
        <Command query={query} onQueryChange={setQuery} onAction={run}>
          <CommandInput
            aria-label="Search pages, apps, traces and sessions"
            placeholder="Search pages, apps, a time range, or paste a trace or session id…"
          />
          <CommandEmpty>Nothing matches.</CommandEmpty>
          <CommandList>
            {app && TRACE_ID.test(trace) && (
              <CommandGroup>
                <CommandGroupLabel>Trace</CommandGroupLabel>
                <CommandItem value={`trace:${trace.toLowerCase()}`} label={trace} keywords={[trace]}>
                  <ChartGantt />
                  Open trace <span className="font-mono text-[13px]">{trace}</span>
                </CommandItem>
              </CommandGroup>
            )}
            {app && manifest?.analytics && SESSION_ID_PATTERN.test(trace.toLowerCase()) && (
              <CommandGroup>
                <CommandGroupLabel>Session</CommandGroupLabel>
                <CommandItem
                  value={`session:${trace.toLowerCase()}`}
                  label={trace}
                  keywords={[trace, 'session']}
                >
                  <MonitorPlay />
                  Open session <span className="font-mono text-[13px]">{trace}</span>
                </CommandItem>
              </CommandGroup>
            )}
            {app && (
              <CommandGroup>
                <CommandGroupLabel>{app}</CommandGroupLabel>
                {pages.flatMap((item) => [
                  <CommandItem
                    key={item.page}
                    value={`page:${item.page}`}
                    label={item.label}
                    keywords={[app, ...(item.keywords ?? [])]}
                  >
                    <item.icon />
                    {item.label}
                  </CommandItem>,
                  ...(item.views ?? []).map((view) => (
                    <CommandItem
                      key={`${item.page}?tab=${view.tab}`}
                      value={`view:${item.page}?tab=${view.tab}`}
                      label={view.label}
                      keywords={[app, item.label, ...(view.keywords ?? [])]}
                    >
                      <item.icon />
                      {view.label}
                      <span aria-hidden className="ml-auto text-xs text-subtle">
                        {item.label}
                      </span>
                    </CommandItem>
                  )),
                ])}
              </CommandGroup>
            )}
            {app && flags.length > 0 && (
              <CommandGroup>
                <CommandGroupLabel>Flags</CommandGroupLabel>
                {flags.map((name) => (
                  <CommandItem key={name} value={`flag:${name}`} label={name} keywords={['flag']}>
                    <Flag />
                    <span className="font-mono text-[13px]">{name}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
            <CommandGroup>
              <CommandGroupLabel>Apps</CommandGroupLabel>
              {apps.map((a) => (
                // Matched by name only: a description matched letter by letter makes noise ("dep" → atlas).
                <CommandItem key={a.app.name} value={`app:${a.app.name}`} label={a.app.name}>
                  <AppMark name={a.app.name} className="size-4 text-[9px]" />
                  {a.app.name}
                  {a.app.description && (
                    <span className="truncate text-xs text-subtle">{a.app.description}</span>
                  )}
                </CommandItem>
              ))}
            </CommandGroup>
            <OrgItems />
            <CommandGroup>
              <CommandGroupLabel>Platform</CommandGroupLabel>
              <CommandItem value="go:/" label="All apps">
                <Boxes />
                All apps
              </CommandItem>
              <CommandItem value="go:/orgs" label="Orgs" keywords={['members', 'teams']}>
                <Users />
                Orgs
              </CommandItem>
              {isAdmin && (
                <CommandItem value="go:/platform" label="Platform" keywords={['members', 'cost', 'edge']}>
                  <Shield />
                  Platform
                </CommandItem>
              )}
            </CommandGroup>
            {app && (
              <CommandGroup>
                <CommandGroupLabel>Time range</CommandGroupLabel>
                {RANGE_PRESETS.map((p) => (
                  <CommandItem
                    key={p.value}
                    value={`time:${p.value}`}
                    label={p.label}
                    keywords={['time', p.value]}
                  >
                    <Clock />
                    {p.label}
                    <CommandShortcut className="font-mono">{p.value}</CommandShortcut>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
            <CommandGroup>
              <CommandGroupLabel>Theme</CommandGroupLabel>
              <CommandItem
                value="theme:system"
                label="Use system theme"
                keywords={['theme', 'appearance', 'mode']}
              >
                <Monitor />
                Use system theme
              </CommandItem>
              <CommandItem
                value="theme:light"
                label="Light theme"
                keywords={['theme', 'appearance', 'light mode']}
              >
                <Sun />
                Light theme
              </CommandItem>
              <CommandItem
                value="theme:dark"
                label="Dark theme"
                keywords={['theme', 'appearance', 'dark mode']}
              >
                <Moon />
                Dark theme
              </CommandItem>
            </CommandGroup>
          </CommandList>
        </Command>
        <footer
          aria-hidden
          className="flex shrink-0 items-center gap-4 border-t bg-muted px-4 py-2 text-xs text-muted-foreground pointer-coarse:hidden"
        >
          <span className="inline-flex items-center gap-1.5">
            <Kbd>↑</Kbd>
            <Kbd>↓</Kbd>
            to move
          </span>
          <span className="inline-flex items-center gap-1.5">
            <Kbd>↵</Kbd>
            to open
          </span>
          <span className="ml-auto inline-flex items-center gap-1.5">
            <Kbd>esc</Kbd>
            to close
          </span>
        </footer>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The orgs you're in (an admin: every org), read once the palette opens: most
 * visits never open it, and it reads in the time it takes to type.
 */
function OrgItems() {
  const orgs = Option.getOrElse(AsyncResult.value(useAtomValue(orgsAtom)), () => []);
  if (orgs.length === 0) return null;
  return (
    <CommandGroup>
      <CommandGroupLabel>Orgs</CommandGroupLabel>
      {orgs.map((o) => (
        <CommandItem key={o.name} value={`org:${o.name}`} label={o.name} keywords={['org']}>
          <Users />
          {o.name}
          {o.description && <span className="truncate text-xs text-subtle">{o.description}</span>}
        </CommandItem>
      ))}
    </CommandGroup>
  );
}
