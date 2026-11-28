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
import { useLiveManifestState } from '../../data/hooks.ts';
import { relTime } from '../../format.ts';
import { useAutoRefresh, useStage, useSticky } from '../../lib/hooks.ts';
import { cn } from '../../lib/utils.ts';
import { flagsRoute } from '../../router.tsx';

export function FlagsPage() {
  const { app } = flagsRoute.useParams();
  const stage = useStage();
  return <Flags app={app} stage={stage} />;
}

const col = columns<FlagSummary>();

/** Columns a phone leaves out: a row keeps the flag, who gets what (under its name) and its switch. */
const WIDE_ONLY = { className: 'max-sm:hidden', headerClassName: 'max-sm:hidden' };
/** Left out until the page has room for every column: the table never scrolls sideways. */
const WIDEST_ONLY = { className: '@max-[64rem]:hidden', headerClassName: '@max-[64rem]:hidden' };

function flagColumns(app: string, stage: string) {
  return col.columns([
    col.accessor('name', {
      header: 'Flag',
      // On a phone it takes the room the switch leaves, and its name truncates there.
      meta: { className: 'max-sm:w-full max-sm:max-w-0' },
      cell: ({ row }) => {
        const f = row.original;
        // Wide, the pills follow the name on its line (a column of their own would be empty on most
        // rows) and the variants take the next; on a phone that line dissolves: the name has the first
        // line to itself, so no pill cuts it, and the pills lead the second, before who gets what.
        return (
          <div className="flex min-w-0 flex-col gap-0.5 max-sm:flex-row max-sm:flex-wrap max-sm:items-center max-sm:gap-x-2">
            <span className="flex min-w-0 items-center gap-2 max-sm:contents">
              {/* The row opens the flag on a click; the link is its way in from the keyboard. */}
              <Link
                to="/apps/$app/flags/$flag"
                params={{ app, flag: f.name }}
                onClick={(e) => e.stopPropagation()}
                className="truncate rounded-sm font-mono text-[13px] font-medium outline-hidden hover:underline focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid max-sm:basis-full"
              >
                {f.name}
              </Link>
              {!f.declared && <StatusPill tone="warn">Not declared</StatusPill>}
              {f.state.experiment && (
                <Link
                  to="/apps/$app/flags/$flag"
                  params={{ app, flag: f.name }}
                  search={(prev) => ({ ...prev, experiment: f.state.experiment?.id })}
                  onClick={(e) => e.stopPropagation()}
                  className="shrink-0 rounded-full outline-hidden focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid"
                >
                  <StatusPill tone="info">Experiment running</StatusPill>
                </Link>
              )}
            </span>
            <span className="truncate text-xs text-muted-foreground max-sm:hidden">
              {f.variants ? variantsOf(f).join(' · ') : 'On or off'}
            </span>
            {/* A phone shows who gets what here, in place of its own column. */}
            <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground sm:hidden">
              {rulesText(f.state)}
            </span>
          </div>
        );
      },
    }),
    col.accessor((f) => (f.state.enabled ? 1 : 0), {
      id: 'status',
      header: 'Status',
      cell: ({ row }) => <FlagSwitch app={app} stage={stage} flag={row.original} size="sm" stacked />,
    }),
    col.display({
      id: 'rules',
      header: 'Who gets what',
      meta: WIDE_ONLY,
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
      // Takes the room the other columns leave; its legend wraps rather than widening the table.
      meta: { className: 'w-full max-w-0 max-sm:hidden', headerClassName: 'max-sm:hidden' },
      cell: ({ row }) => (
        <Exposures
          variants={variantsOf(row.original)}
          exposures={row.original.exposures}
          className="w-full max-w-64"
        />
      ),
    }),
    col.accessor((f) => f.updatedAt ?? '', {
      id: 'updated',
      header: 'Changed',
      meta: WIDEST_ONLY,
      cell: ({ row }) => {
        const f = row.original;
        return f.updatedAt ? (
          <span className="flex flex-col text-[13px] whitespace-nowrap">
            <span className="text-muted-foreground">{relTime(f.updatedAt)}</span>
            {/* Who changed it, on a line of its own: the same two lines whether or not it says. */}
            <span className="truncate text-xs text-subtle">{f.updatedBy ?? '\u200b'}</span>
          </span>
        ) : (
          <span className="text-[13px] text-subtle">Never</span>
        );
      },
    }),
    col.display({
      id: 'actions',
      header: () => <span className="sr-only">Actions</span>,
      // On a phone a flag's page has its Delete.
      meta: { className: 'w-0 text-right max-sm:hidden', headerClassName: 'max-sm:hidden' },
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
  // A stage whose deployment declares no flags gets the layout's message, once its manifest is read:
  // until then a read without declared flags holds the stand-in, rather than an empty table first.
  const manifest = useLiveManifestState(app, stage);
  const loading = <TableLoading rows={4} rowHeight={62} />;
  const undecided = !manifest.loaded && !manifest.failed;
  return (
    <>
      <PageHeader
        title="Flags"
        description={
          <>
            Declared in <Mono>plat.config.ts</Mono>. Changes here reach the stage’s servers and browsers
            within 30 seconds, without a deploy.
          </>
        }
      />
      <Panel flush>
        <Loaded result={result} loading={loading}>
          {(r) =>
            undecided && !r.flags.some((f) => f.declared) ? (
              loading
            ) : (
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
                empty={
                  <EmptyState icon={<Flag />} title={`No flags on ${stage}`} className="py-16">
                    Declare them in <Mono>plat.config.ts</Mono> and deploy.
                  </EmptyState>
                }
              />
            )
          }
        </Loaded>
      </Panel>
    </>
  );
}
