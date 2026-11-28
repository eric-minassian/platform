/**
 * A stage's feature flags: every flag the live deployment declares (and the
 * kept rules of ones it dropped), each with its switch, who gets what, the
 * users it pins, its last day's exposures by variant and its running
 * experiment. Changes reach servers and browsers within 30 seconds, without a
 * deploy.
 */
import { useAtomValue } from '@effect/atom-react';
import type { FlagSummary } from '@ericminassian/platform-core';
import { Link, useNavigate } from '@tanstack/react-router';
import { Flag } from 'lucide-react';
import { useMemo } from 'react';
import {
  DeleteFlag,
  Exposures,
  FlagSwitch,
  overridesText,
  rulesText,
  variantsOf,
} from '../../components/analytics/flags.tsx';
import { RequiresAnalytics } from '../../components/analytics/gate.tsx';
import { columns, DataTable } from '../../components/data-table.tsx';
import {
  EmptyState,
  Loaded,
  Mono,
  PageHeader,
  Panel,
  StatusPill,
  TableLoading,
} from '../../components/page.tsx';
import { flagsAtom } from '../../data/analytics.ts';
import { relTime } from '../../format.ts';
import { useAutoRefresh, useStage, useSticky } from '../../lib/hooks.ts';
import { cn } from '../../lib/utils.ts';
import { flagsRoute } from '../../router.tsx';

export function FlagsPage() {
  const { app } = flagsRoute.useParams();
  const stage = useStage();
  return (
    <RequiresAnalytics app={app} stage={stage} title="Flags" flags>
      <Flags app={app} stage={stage} />
    </RequiresAnalytics>
  );
}

const col = columns<FlagSummary>();

function flagColumns(app: string, stage: string) {
  return col.columns([
    col.accessor('name', {
      header: 'Flag',
      cell: ({ row }) => {
        const f = row.original;
        return (
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="flex min-w-0 items-center gap-2">
              {/* The row opens the flag on a click; the link is its way in from the keyboard. */}
              <Link
                to="/apps/$app/flags/$flag"
                params={{ app, flag: f.name }}
                onClick={(e) => e.stopPropagation()}
                className="truncate rounded-sm font-mono text-[13px] font-medium outline-hidden hover:underline focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid"
              >
                {f.name}
              </Link>
              {!f.declared && <StatusPill tone="warn">Not declared</StatusPill>}
            </span>
            <span className="truncate text-xs text-muted-foreground">
              {f.variants ? variantsOf(f).join(' · ') : 'On or off'}
            </span>
          </div>
        );
      },
    }),
    col.accessor((f) => (f.state.enabled ? 1 : 0), {
      id: 'status',
      header: 'Status',
      cell: ({ row }) => <FlagSwitch app={app} stage={stage} flag={row.original} size="sm" />,
    }),
    col.display({
      id: 'rules',
      header: 'Who gets what',
      cell: ({ row }) => {
        const s = row.original.state;
        return (
          <div
            className={cn(
              'flex min-w-0 flex-col gap-0.5 text-[13px]',
              !row.original.declared && 'opacity-60',
            )}
          >
            <span className="truncate">{rulesText(s)}</span>
            <span className="truncate text-xs text-muted-foreground">{overridesText(s)}</span>
          </div>
        );
      },
    }),
    col.display({
      id: 'exposures',
      header: 'Exposures, 24 hours',
      meta: { className: 'w-64' },
      cell: ({ row }) => (
        <Exposures variants={variantsOf(row.original)} exposures={row.original.exposures} className="w-56" />
      ),
    }),
    col.accessor((f) => (f.state.experiment ? 1 : 0), {
      id: 'experiment',
      header: 'Experiment',
      cell: ({ row }) => {
        const x = row.original.state.experiment;
        return x ? (
          <Link
            to="/apps/$app/flags/$flag"
            params={{ app, flag: row.original.name }}
            search={(prev) => ({ ...prev, experiment: x.id })}
            onClick={(e) => e.stopPropagation()}
            className="rounded-full outline-hidden focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid"
          >
            <StatusPill tone="info">Running</StatusPill>
          </Link>
        ) : (
          <span className="text-subtle">—</span>
        );
      },
    }),
    col.accessor((f) => f.updatedAt ?? '', {
      id: 'updated',
      header: 'Changed',
      cell: ({ row }) => {
        const f = row.original;
        return f.updatedAt ? (
          <span className="flex flex-col text-[13px] whitespace-nowrap">
            <span className="text-muted-foreground">{relTime(f.updatedAt)}</span>
            {f.updatedBy && <Mono className="truncate text-[11.5px] text-subtle">{f.updatedBy}</Mono>}
          </span>
        ) : (
          <span className="text-subtle">Never</span>
        );
      },
    }),
    col.display({
      id: 'actions',
      header: () => <span className="sr-only">Actions</span>,
      meta: { className: 'w-0 text-right' },
      cell: ({ row }) =>
        row.original.declared ? null : <DeleteFlag app={app} stage={stage} name={row.original.name} />,
    }),
  ]);
}

function Flags({ app, stage }: { app: string; stage: string }) {
  const navigate = useNavigate();
  const atom = flagsAtom({ app, stage });
  useAutoRefresh(atom, true);
  const result = useSticky(useAtomValue(atom));
  const tableColumns = useMemo(() => flagColumns(app, stage), [app, stage]);
  return (
    <>
      <PageHeader
        title="Flags"
        description="Declared in plat.config.ts. Changes here reach the stage’s servers and browsers within 30 seconds, without a deploy."
      />
      <Panel flush>
        <Loaded result={result} loading={<TableLoading rows={4} rowHeight={62} />}>
          {(r) => (
            <DataTable
              columns={tableColumns}
              data={r.flags.toSorted(
                (a, b) => Number(b.declared) - Number(a.declared) || a.name.localeCompare(b.name),
              )}
              getRowId={(f) => f.name}
              onRowClick={(f) =>
                void navigate({
                  to: '/apps/$app/flags/$flag',
                  params: { app, flag: f.name },
                  search: (prev) => prev,
                })
              }
              empty={<EmptyState icon={<Flag />} title={`No flags on ${stage} yet`} className="py-16" />}
            />
          )}
        </Loaded>
      </Panel>
    </>
  );
}
