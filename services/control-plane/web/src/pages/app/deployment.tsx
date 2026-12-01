/**
 * One deployment: what it ran and where it came from, its event log
 * (followed every two seconds while it runs) and the manifest it deployed.
 * A succeeded deployment that isn't live can be rolled back to.
 */
import { useAtomValue } from '@effect/atom-react';
import type { AppRecord, DeploymentRecord, ResolvedManifest } from '@ericminassian/platform-core';
import { Link } from '@tanstack/react-router';
import { Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { ArrowUpRight, ScrollText } from 'lucide-react';
import { type ReactElement, useEffect, useRef } from 'react';
import { isProtected, ProtectedMark } from '../../components/access.tsx';
import {
  actorLabel,
  COMPUTE_LABEL,
  DeploymentSource,
  DeploymentState,
  inProgress,
  RollbackButton,
  tookOf,
  usePoll,
  useRollback,
} from '../../components/deployments/shared.tsx';
import {
  BackLink,
  Detail,
  ErrorNotice,
  Loaded,
  PanelLoading,
  Mono,
  PageHeader,
  Panel,
} from '../../components/page.tsx';
import { Badge } from '../../components/ui/badge.tsx';
import { Button } from '../../components/ui/button.tsx';
import { deploymentAtom } from '../../data/atoms.ts';
import { stageOf, useAppSummary } from '../../data/hooks.ts';
import { fmtDateTime, shortId } from '../../format.ts';
import { usePrefs } from '../../lib/prefs.tsx';
import { timeFormat } from '../../lib/time.ts';
import { deploymentRoute } from '../../router.tsx';

export function DeploymentPage(): ReactElement {
  const { app, deployment: id } = deploymentRoute.useParams();
  const atom = deploymentAtom(id);
  const result = useAtomValue(atom);
  const d = Option.getOrUndefined(AsyncResult.value(result));
  usePoll(atom, d && inProgress.has(d.status) ? 2_000 : undefined);
  const summary = Option.getOrUndefined(AsyncResult.value(useAppSummary(app)));
  const live = d ? stageOf(summary, d.stage)?.currentDeployment : undefined;
  const repo = summary?.app.repo;
  const { busy, rollBack } = useRollback(app);
  return (
    <>
      <BackLink
        to="/apps/$app/deployments"
        params={{ app }}
        search={(prev: Record<string, unknown>) => ({
          ...prev,
          stage: d && d.stage !== 'prod' ? d.stage : undefined,
        })}
      >
        Deployments
      </BackLink>
      <PageHeader
        title={
          <>
            <Mono className="text-2xl font-semibold tracking-tight">{shortId(id)}</Mono>
            {d && d.id === live && <Badge variant="info">Current</Badge>}
          </>
        }
        description={d ? (d.message?.split('\n')[0] ?? `Deployment to ${d.stage}`) : undefined}
        actions={
          d && (
            <>
              <Button
                variant="outline"
                size="sm"
                render={
                  <Link
                    to="/apps/$app/logs"
                    params={{ app }}
                    search={(prev) => ({
                      ...prev,
                      stage: d.stage === 'prod' ? undefined : d.stage,
                      f: { revs: [d.id] },
                    })}
                  />
                }
              >
                <ScrollText />
                View logs
              </Button>
              {d.id !== live && d.status === 'succeeded' && (
                <RollbackButton
                  stage={d.stage}
                  deployment={d}
                  busy={busy}
                  onRollback={() => rollBack(d.stage, d)}
                  trigger={<Button variant="outline" size="sm" />}
                  label={`Roll ${d.stage} back to this`}
                />
              )}
              {d.url && (
                <Button
                  size="sm"
                  render={<a href={d.url} target="_blank" rel="noreferrer" aria-label="Visit" />}
                >
                  Visit
                  <ArrowUpRight />
                </Button>
              )}
            </>
          )
        }
      />
      <Loaded result={result} loading={<PanelLoading rows={4} />}>
        {(dep) => (
          <div className="flex flex-col gap-5">
            {dep.error && <ErrorNotice error={dep.error} />}
            <Details d={dep} repo={repo} record={summary?.app} />
            <EventLog d={dep} />
            {dep.manifest && <ManifestSummary manifest={dep.manifest} />}
          </div>
        )}
      </Loaded>
    </>
  );
}

function Details({
  d,
  repo,
  record,
}: {
  d: DeploymentRecord;
  repo: string | undefined;
  record: AppRecord | undefined;
}) {
  const took = tookOf(d);
  return (
    <Panel>
      <div className="grid grid-cols-1 gap-x-10 gap-y-5 sm:grid-cols-2 @min-[48rem]:grid-cols-4">
        <Detail label="Status">
          <DeploymentState d={d} buildTime={false} />
        </Detail>
        <Detail label="Stage">
          <Mono>{d.stage}</Mono>
        </Detail>
        <Detail label="Created">
          {/* When, then who: two lines, as the pair won't fit a quarter-width cell on one. */}
          <span className="block tabular">{fmtDateTime(d.createdAt)}</span>
          <span className="block truncate text-[13px] font-normal text-muted-foreground">
            by {actorLabel(d.actor)}
          </span>
        </Detail>
        <Detail label="Build time">{took ?? (inProgress.has(d.status) ? 'still running' : '—')}</Detail>
        <Detail label="Source" className="sm:col-span-2">
          <DeploymentSource d={d} repo={repo} />
        </Detail>
        <Detail label="Compute">
          {d.compute ? COMPUTE_LABEL[d.compute] : '—'}
          {d.computeSwitchOf && (
            <span className="block text-xs text-muted-foreground">
              A switch by the platform: runs the build of{' '}
              <Mono className="text-xs">{shortId(d.computeSwitchOf)}</Mono> again.
            </span>
          )}
        </Detail>
        <Detail label="SDK">{d.sdk ? <Mono>{d.sdk}</Mono> : 'before 0.4.0'}</Detail>
        {d.url && (
          <Detail label="URL" className="sm:col-span-2">
            <span className="flex min-w-0 items-center gap-1.5">
              <a
                href={d.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex min-w-0 items-center gap-1 rounded-sm outline-hidden hover:underline focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid"
              >
                <span className="truncate">{d.url.replace(/^https?:\/\//, '')}</span>
                <ArrowUpRight className="size-3.5 shrink-0 text-subtle" />
              </a>
              {isProtected(record, d.stage) && <ProtectedMark />}
            </span>
          </Detail>
        )}
      </div>
    </Panel>
  );
}

const LEVEL_CLASS = { info: 'text-foreground', warn: 'text-warn', error: 'text-bad' } as const;

function EventLog({ d }: { d: DeploymentRecord }) {
  const end = useRef<HTMLDivElement>(null);
  const { utc } = usePrefs();
  const at = timeFormat(utc, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const running = inProgress.has(d.status);
  const lines = d.events.length;
  // Keeps the newest line in view while the log grows.
  useEffect(() => {
    if (running && lines > 0) end.current?.scrollIntoView({ block: 'nearest' });
  }, [lines, running]);
  return (
    <Panel
      flush
      title="Event log"
      description={running ? 'Following while it runs' : `${lines} events`}
      // The log's well reaches the card's edge: no rim under it.
      bodyClassName="flex flex-col pb-0"
    >
      <div className="max-h-[28rem] overflow-y-auto rounded-b-xl border-t bg-muted px-5 py-3 font-mono text-xs leading-6">
        {lines === 0 ? (
          <span className="text-muted-foreground">
            {running ? 'Waiting for the first step…' : 'No events.'}
          </span>
        ) : (
          d.events.map((e) => (
            <div
              key={`${e.ts}:${e.level}:${e.msg}:${e.resource ?? ''}`}
              className="grid grid-cols-[5.5rem_1fr] gap-x-3 break-words"
            >
              <span className="text-subtle tabular">{at(e.ts)}</span>
              <span className={LEVEL_CLASS[e.level]}>
                {e.msg}
                {e.resource && <span className="text-muted-foreground"> · {e.resource}</span>}
              </span>
            </div>
          ))
        )}
        <div ref={end} />
      </div>
    </Panel>
  );
}

function ManifestSummary({ manifest: m }: { manifest: ResolvedManifest }) {
  const queues = Object.keys(m.queues);
  const crons = Object.entries(m.crons);
  return (
    <Panel title="Manifest" description="What this deployment declared">
      <div className="grid grid-cols-1 gap-x-10 gap-y-5 sm:grid-cols-2 @min-[48rem]:grid-cols-4">
        <Detail label="Web" className="sm:col-span-2">
          {m.web ? (
            // Paths in mono, like every name around them; the settings in words.
            <>
              {m.web.server && (
                <>
                  server <Mono>{m.web.server}</Mono> ·{' '}
                </>
              )}
              {m.web.static && (
                <>
                  static <Mono>{m.web.static}</Mono>
                  {m.web.spa ? ' (SPA)' : ''} ·{' '}
                </>
              )}
              compute {m.web.compute} · {m.web.memoryMb} MB · {m.web.timeoutSeconds}s timeout
            </>
          ) : (
            <Off>None</Off>
          )}
        </Detail>
        <Detail label="Sign-in">
          {m.auth.enabled ? m.auth.required ? 'Required' : 'Optional' : <Off />}
        </Detail>
        <Detail label="Database">{m.db ? 'On' : <Off />}</Detail>
        <Detail label="Queues">
          <Names names={queues} />
        </Detail>
        <Detail label="Events">
          <Names names={m.events} />
        </Detail>
        <Detail label="Crons">
          {crons.length ? (
            <span className="flex flex-col">
              {crons.map(([name, c]) => (
                <span key={name}>
                  <Mono>{name}</Mono> <Mono className="text-muted-foreground">{c.schedule}</Mono>
                </span>
              ))}
            </span>
          ) : (
            <Off>None</Off>
          )}
        </Detail>
        <Detail label="Storage">
          <Names names={m.storage} />
        </Detail>
        <Detail label="Secrets">
          <Names names={m.secrets} />
        </Detail>
        <Detail label="Realtime">
          {m.realtime ? (
            <>
              <Names names={m.realtime.channels} /> ·{' '}
              {m.realtime.subscribe === 'signed-in' ? 'signed-in' : 'public'}
            </>
          ) : (
            <Off />
          )}
        </Detail>
        <Detail label="Email">
          {m.email ? `${m.email.name ?? 'On'} · ${m.email.dailyLimit} recipients a day` : <Off />}
        </Detail>
      </div>
    </Panel>
  );
}

function Names({ names }: { names: readonly string[] }) {
  if (names.length === 0) return <Off>None</Off>;
  return (
    <span className="font-mono text-[0.8125rem]">
      {names.map((n, i) => (
        <span key={n}>
          {i > 0 && <span className="text-subtle">, </span>}
          {n}
        </span>
      ))}
    </span>
  );
}

/** A part the deployment doesn't have: muted, so what it does have stands out. */
function Off({ children = 'Off' }: { children?: string }) {
  return <span className="font-normal text-muted-foreground">{children}</span>;
}
