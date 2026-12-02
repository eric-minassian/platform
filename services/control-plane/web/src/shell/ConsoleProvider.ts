/**
 * The owner of the viewer's preferences: it shares them under `ConsoleKey`, and
 * saves a change in this browser. They start from what this browser saved
 * (`initialPrefs`, read by the entry module).
 */
import { Effect, Schema } from 'effect';
import { Command, Router } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { COLOR_SCHEME_KEY, Prefs, PREFS_KEY } from '#domain/prefs';
import {
  AppsPage,
  CostPage,
  DatabasePage,
  DeploymentPage,
  DeploymentsPage,
  ErrorsPage,
  FlagPage,
  FlagsPage,
  LoginPage,
  OrgPage,
  OrgsPage,
  SecretsPage,
  SessionPage,
  SettingsPage,
  StoragePage,
  TracePage,
} from '../pages/index.ts';
import { AppRoute } from '../routes.ts';
import { ConsoleKey, ConsoleMessage } from './ConsoleKey.ts';

/** Storage can be unavailable (a private window); the choice still holds for this tab. */
const SavePrefs = Command.make('SavePrefs', { args: { prefs: Prefs } }, ({ prefs }) =>
  Effect.sync(() => {
    const { scheme, ...rest } = prefs;
    // The stylesheet reads the scheme from `<html>`; the script in index.html set it at load.
    globalThis.document?.documentElement.setAttribute('data-color-scheme', scheme);
    try {
      globalThis.localStorage?.setItem(COLOR_SCHEME_KEY, scheme);
      globalThis.localStorage?.setItem(PREFS_KEY, JSON.stringify(rest));
    } catch {
      // Not saved: see above.
    }
  }),
);

export const ConsoleProvider = Html.component({
  name: 'ConsoleProvider',
  props: Schema.Struct({ initialPrefs: Prefs }),
  model: Prefs,
  message: ConsoleMessage,
  shares: { key: ConsoleKey, value: ({ model }) => model, schema: Prefs, receives: ['ChangedPrefs'] },
}).make({
  init: ($) => $.props.initialPrefs,
  // A page's code and first reads start on link intent (hover, focus, touch), before the click.
  // Pages whose first reads take the viewer's preferences (the refresh pace, the time zone) are left
  // out: Effect UI 4.2's prefetch walk can't read shared state (it reads an owner's value from
  // `shares`, which instances don't have), so their walk would throw and warn on every hover.
  subscriptions: () => [
    // A page's code and first reads start on link intent (hover, focus, touch), before the click.
    Router.prefetch(AppRoute, {
      Login: (route) => [Router.page(LoginPage, { route })],
      Apps: (route) => [Router.page(AppsPage, { route })],
      Orgs: (route) => [Router.page(OrgsPage, { route })],
      Org: (route) => [Router.page(OrgPage, { route })],
      Platform: () => [],
      Overview: () => [],
      Deployments: (route) => [Router.page(DeploymentsPage, { route })],
      Deployment: (route) => [Router.page(DeploymentPage, { route })],
      Logs: () => [],
      Traces: () => [],
      Trace: (route) => [Router.page(TracePage, { route })],
      Metrics: () => [],
      Errors: (route) => [Router.page(ErrorsPage, { route })],
      Alerts: () => [],
      Vitals: () => [],
      Analytics: () => [],
      Events: () => [],
      Sessions: () => [],
      Session: (route) => [Router.page(SessionPage, { route })],
      Flags: (route) => [Router.page(FlagsPage, { route })],
      Flag: (route) => [Router.page(FlagPage, { route })],
      Jobs: () => [],
      Email: () => [],
      Realtime: () => [],
      Database: (route) => [Router.page(DatabasePage, { route })],
      Storage: (route) => [Router.page(StoragePage, { route })],
      Secrets: (route) => [Router.page(SecretsPage, { route })],
      Cost: (route) => [Router.page(CostPage, { route })],
      Settings: (route) => [Router.page(SettingsPage, { route })],
      AppNotFound: () => [],
      NotFound: () => [],
    }),
  ],
  update: ($, { prefs }) => $.set(prefs).run(SavePrefs.make({ prefs }).pipe(Command.asNoop)),
});
