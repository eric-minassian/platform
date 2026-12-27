/**
 * The platform as a whole, for admins: whether every app is up, what it all costs by app, the edge's
 * request floor, how much of each limit is used, and who the members are.
 */
import '../styles/platform.css';
import { type AdminOverview, type AppSummary, PROD_STAGE } from '@ericminassian/platform-core';
import { AppName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Head, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { stagesUp } from '#domain/deployments';
import { failureOf } from '#domain/errors';
import { counted, fmtCount } from '#domain/format';
import { sameLogin } from '#domain/orgs';
import { CostByApp } from '../features/platform/CostByApp.ts';
import { EdgeFloor } from '../features/platform/EdgeFloor.ts';
import { hereOf, pageHref } from '../links.ts';
import { ListApps } from '../queries/apps.ts';
import { CostLive } from '../queries/cost.ts';
import { GetAdminOverview, PlatformLive } from '../queries/platform.ts';
import { stageMemory } from '../queries/remembered.ts';
import { GetMe } from '../queries/session.ts';
import { AppRoute } from '../routes.ts';
import { ErrorState } from '../ui/ErrorState.ts';
import { heldRoom, HoldsHeights } from '../ui/held.ts';
import { HelpTip } from '../ui/HelpTip.ts';
import { MemberName } from '../ui/members.ts';
import { Page } from '../ui/Page.ts';
import { Link, Section, Skeleton, SkeletonText, Status } from '../ui/parts.ts';

const PlatformRoute = AppRoute.subset(['Platform']);

/** How many members there were last time: the next load holds as many rows. */
const membersMemory = stageMemory('platform-members', Schema.Finite);
const RememberMembers = Command.make('RememberMembers', { args: { rows: Schema.Finite } }, ({ rows }) =>
  membersMemory.write('platform', rows),
);

const PlatformMessage = UiSchema.TaggedEnum({ ReadOverview: {} });
type H = Html.H<typeof PlatformMessage.Type>;

export const PlatformPage = Html.component({
  name: 'PlatformPage',
  props: Schema.Struct({ route: PlatformRoute }),
  model: Schema.Struct({ members: Schema.NullOr(Schema.Finite) }),
  message: PlatformMessage,
  queries: {
    overview: {
      query: GetAdminOverview,
      args: () => ({}),
      onChange: () => PlatformMessage.ReadOverview(),
    },
    apps: { query: ListApps, args: () => ({}) },
    me: { query: GetMe, args: () => ({}) },
  },
})
  .make({
    init: () => ({ members: membersMemory.read('platform') }),
    update: {
      ReadOverview: ($) => {
        const { overview } = $.queries;
        if (!AsyncResult.isSuccess(overview)) return $.model;
        const rows = overview.value.members.length;
        return rows === $.model.members
          ? $.model
          : $.evolve({ members: rows }).run(RememberMembers.make({ rows }).pipe(Command.asNoop));
      },
    },
    head: () => [Head.title('Platform')],
    view: (h, model) => {
      const { route } = h.props;
      const { overview } = h.queries;
      const failure = failureOf(overview);
      const o = AsyncResult.isSuccess(overview) ? overview.value : undefined;
      const apps = AsyncResult.isSuccess(h.queries.apps) ? h.queries.apps.value : undefined;
      const me = AsyncResult.isSuccess(h.queries.me) ? h.queries.me.value.github : undefined;
      return Page(h, {
        title: 'Platform',
        children: [
          h.div.class('plat').children(
            failure !== undefined
              ? h.div.class('table-frame').children(
                  ErrorState(h, {
                    key: 'failed',
                    props: {
                      title: 'Couldn’t load the platform’s members and limits',
                      failure,
                      inline: true,
                    },
                  }),
                )
              : health(h, o, hereOf(route)),
            CostByApp(h, { key: 'cost', props: { route } }),
            EdgeFloor(h, { key: 'edge' }),
            failure !== undefined
              ? null
              : h.div.class('plat-two').children(limits(h, o, apps), members(h, o, me, model.members ?? 3)),
          ),
        ],
      });
    },
  })
  .pipe(Component.provide([CostLive, PlatformLive]));

/** Whether every app is up, and how much there is of them. */
const health = (h: H, o: AdminOverview | undefined, here: ReturnType<typeof hereOf>) => {
  if (o === undefined)
    return h.p
      .key('reading')
      .class('plat-health')
      .style(heldRoom('plat-health', true))
      .attr('aria-busy', 'true')
      .children(SkeletonText(h, 'Every app is up 5 apps, 6 stages'));
  const down = [...new Set(o.down)];
  return h.p
    .key('health')
    .class('plat-health')
    .onMount(HoldsHeights({ key: 'plat-health' }))
    .children(
      down.length === 0
        ? Status(h, 'ok', o.apps === 0 ? 'No apps yet' : 'Every app is up')
        : [
            Status(h, 'bad', 'Down'),
            h.span.children(
              down.flatMap((app, i) => [
                ...(i === 0 ? [] : [', ']),
                Link(h, pageHref(AppName.make(app), 'Overview', { time: here.time }))
                  .key(app)
                  .children(app),
              ]),
            ),
          ],
      h.span
        .class('t-secondary')
        .children(
          `${counted(o.apps, 'app')} · ${counted(o.stages, 'stage')}${o.previews === 0 ? '' : `, ${fmtCount(o.previews)} of them ${o.previews === 1 ? 'a preview' : 'previews'}`}`,
        ),
    );
};

/** What's used of each limit by whoever uses most of it. */
const limits = (h: H, o: AdminOverview | undefined, apps: ReadonlyArray<AppSummary> | undefined) => {
  const maker = apps === undefined ? undefined : mostApps(apps);
  const staged =
    apps === undefined ? undefined : apps.toSorted((a, b) => stagesUp(b).length - stagesUp(a).length).at(0);
  const stages = staged === undefined ? 0 : stagesUp(staged).length;
  return Section(h, {
    title: 'Limits',
    note: h.span.class('mono').children('platform.config.ts'),
    children: [
      h.div.class('plat-limits').children(
        meter(h, {
          label: 'Apps per member',
          used: maker?.count,
          most: o?.limits.appsPerMember,
          says:
            apps === undefined
              ? undefined
              : maker === undefined
                ? 'Nobody has created one'
                : `${maker.github} has created ${counted(maker.count, 'app')}`,
        }),
        meter(h, {
          label: 'Stages per app',
          used: apps === undefined ? undefined : stages,
          most: o?.limits.stagesPerApp,
          says:
            apps === undefined
              ? undefined
              : staged === undefined || stages === 0
                ? 'None deployed'
                : `${staged.app.name}: ${stagesUp(staged)
                    .map((stage) => stage.stage)
                    .toSorted((a, b) => Number(b === PROD_STAGE) - Number(a === PROD_STAGE))
                    .join(', ')}`,
        }),
        h.div
          .key('email')
          .class('plat-limit')
          .children(
            h.div
              .class('plat-limit-top')
              .children(
                h.span.children('Email recipients a day'),
                h.b.children(o === undefined ? SkeletonText(h, '2,000') : fmtCount(o.limits.emailsPerDay)),
              ),
            h.div
              .class('plat-limit-says')
              .children('For each stage, from 00:00 UTC. An app’s Email page counts its own.'),
          ),
      ),
    ],
  });
};

/** Who has created the most apps, which their limit counts. */
const mostApps = (apps: ReadonlyArray<AppSummary>) => {
  const counts = new Map<string, number>();
  for (const { app } of apps) counts.set(app.createdBy, (counts.get(app.createdBy) ?? 0) + 1);
  const [most] = [...counts].toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return most === undefined ? undefined : { github: most[0], count: most[1] };
};

const meter = (
  h: H,
  options: {
    readonly label: string;
    /** Undefined while it's read. */
    readonly used: number | undefined;
    readonly most: number | undefined;
    readonly says: string | undefined;
  },
) => {
  const { label, used, most, says } = options;
  const share = used === undefined || !most ? 0 : Math.min(1, used / most);
  return h.div
    .key(label)
    .class('plat-limit')
    .children(
      h.div
        .class('plat-limit-top')
        .children(
          h.span.children(label),
          used === undefined || most === undefined
            ? SkeletonText(h, '5 of 20')
            : h.span.children(h.b.children(fmtCount(used)), ` of ${fmtCount(most)}`),
        ),
      h.div
        .class('plat-meter')
        .attr('aria-hidden', 'true')
        .children(
          h.span
            .attr('data-tone', share > 0.8 ? 'warn' : undefined)
            .style({ width: `${(share * 100).toFixed(1)}%` }),
        ),
      h.div.class('plat-limit-says').children(says ?? SkeletonText(h, 'demo has created 5 apps')),
    );
};

const members = (h: H, o: AdminOverview | undefined, me: string | undefined, rows: number) =>
  Section(h, {
    title: 'Members',
    count: o?.members.length,
    beside: [
      HelpTip(h, {
        key: 'invite',
        props: {
          label: 'How to invite someone',
          text: 'Add their GitHub username to members in platform.config.ts, then deploy the platform.',
        },
      }),
    ],
    children: [
      h.div.class('table-frame').children(
        h.table
          .class('tbl plat-members')
          .attrs({ 'aria-label': 'Members', 'aria-busy': o === undefined ? 'true' : undefined })
          .children(
            h.thead
              .class('sr-only')
              .children(
                h.tr.children(
                  h.th.attr('scope', 'col').children('Member'),
                  h.th.attr('scope', 'col').children('Role'),
                ),
              ),
            h.tbody.children(
              o === undefined
                ? Array.from({ length: rows }, (_, i) =>
                    h.tr
                      .key(String(i))
                      .children(
                        h.td.children(
                          h.span
                            .class('member-name')
                            .children(
                              Skeleton(h, 'size-6 rounded-full'),
                              h.span.children(SkeletonText(h, 'rin-okada')),
                            ),
                        ),
                        h.td.children(SkeletonText(h, 'Member')),
                      ),
                  )
                : o.members
                    .toSorted(
                      (a, b) =>
                        Number(b.role === 'admin') - Number(a.role === 'admin') ||
                        a.github.localeCompare(b.github),
                    )
                    .map((member) =>
                      h.tr
                        .key(member.github)
                        .children(
                          h.td
                            .class('font-medium')
                            .children(
                              MemberName(
                                h,
                                member.github,
                                sameLogin(member.github, me) ? { note: 'you' } : {},
                              ),
                            ),
                          h.td.children(member.role === 'admin' ? 'Admin' : 'Member'),
                        ),
                    ),
            ),
          ),
      ),
    ],
  });
