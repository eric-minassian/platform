/**
 * Starts a page's first reads on link intent (hover, focus, touch), before the click. Its code starts
 * with the shell's own declaration (`AppShell`). A walk of a page asks through the services of what
 * declares it, so this has every read those pages make first, which otherwise come with each page; it
 * loads once the first page is up.
 */
import { Schema } from 'effect';
import { Component, Router, View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import {
  ActivityPage,
  AppsPage,
  CollectionPage,
  ComparePage,
  CostPage,
  DatabasePage,
  DeploymentPage,
  DeploymentsPage,
  FlagPage,
  FlagsPage,
  IssuesPage,
  OrgPage,
  OrgsPage,
  SessionPage,
  SettingsPage,
  StoragePage,
  StorePage,
  TracePage,
} from '../pages/index.ts';
import { AnalyticsLive } from '../queries/analytics.ts';
import { CostLive } from '../queries/cost.ts';
import { DataLive } from '../queries/data.ts';
import { DocumentsLive } from '../queries/documents.ts';
import { EventsLive } from '../queries/events.ts';
import { FlagsLive } from '../queries/flags.ts';
import { JobsLive } from '../queries/jobs.ts';
import { NodeCostsLive } from '../queries/nodeCosts.ts';
import { ObserveLive } from '../queries/observe.ts';
import { OrgsLive } from '../queries/orgs.ts';
import { SecretsLive } from '../queries/secrets.ts';
import { SettingsLive } from '../queries/settings.ts';
import { TracesLive } from '../queries/traces.ts';
import { UsesLive } from '../queries/uses.ts';
import { AppRoute } from '../routes.ts';

export const PrefetchReads = Html.component({
  name: 'PrefetchReads',
  model: Schema.Null,
  message: Schema.Never,
})
  .make({
    init: () => null,
    update: ($) => $.model,
    // Pages whose first reads take the viewer's preferences (the refresh pace, the time zone) are left
    // out: Effect UI 4.2's prefetch walk can't read shared state (it reads an owner's value from
    // `shares`, which instances don't have), so their walk would throw and warn on every hover.
    subscriptions: () => [
      Router.prefetch(AppRoute, {
        Login: () => [],
        Apps: (route) => [Router.page(AppsPage, { route })],
        Orgs: (route) => [Router.page(OrgsPage, { route })],
        Org: (route) => [Router.page(OrgPage, { route })],
        Platform: () => [],
        Overview: () => [],
        Issues: (route) => [Router.page(IssuesPage, { route })],
        Issue: () => [],
        Deployments: (route) => [Router.page(DeploymentsPage, { route })],
        Deployment: (route) => [Router.page(DeploymentPage, { route })],
        Compare: (route) => [Router.page(ComparePage, { route })],
        Activity: (route) => [Router.page(ActivityPage, { route })],
        Logs: () => [],
        Trace: (route) => [Router.page(TracePage, { route })],
        Database: (route) => [Router.page(DatabasePage, { route })],
        Collection: (route) => [Router.page(CollectionPage, { route })],
        Storage: (route) => [Router.page(StoragePage, { route })],
        Store: (route) => [Router.page(StorePage, { route })],
        Jobs: () => [],
        Job: () => [],
        Email: () => [],
        Realtime: () => [],
        Channel: () => [],
        Metrics: () => [],
        Map: () => [],
        Cost: (route) => [Router.page(CostPage, { route })],
        Traffic: () => [],
        Events: () => [],
        Sessions: () => [],
        Session: (route) => [Router.page(SessionPage, { route })],
        Flags: (route) => [Router.page(FlagsPage, { route })],
        Flag: (route) => [Router.page(FlagPage, { route })],
        Settings: (route) => [Router.page(SettingsPage, { route })],
        AppNotFound: () => [],
        NotFound: () => [],
      }),
    ],
    view: () => View.text(''),
  })
  .pipe(
    Component.provide([
      AnalyticsLive,
      CostLive,
      DataLive,
      DocumentsLive,
      EventsLive,
      FlagsLive,
      JobsLive,
      NodeCostsLive,
      ObserveLive,
      OrgsLive,
      SecretsLive,
      SettingsLive,
      TracesLive,
      UsesLive,
    ]),
  );
