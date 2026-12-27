/**
 * An app's settings: General, Domains, Access and Secrets. The sidebar lists
 * them while it's open; where it isn't (folded, or on a phone) the page's own
 * tabs do.
 */
import '../../../styles/settings.css';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Component, Head } from 'effect/ui';
import { Html } from 'effect/ui/html';
import type { SettingsTab } from '#domain/nav';
import { Secrets } from '../../../features/secrets/Secrets.ts';
import { Access } from '../../../features/settings/Access.ts';
import { Domains } from '../../../features/settings/Domains.ts';
import { General } from '../../../features/settings/General.ts';
import { hereOf, pageTitle, settingsHref } from '../../../links.ts';
import { GetAppSummary } from '../../../queries/apps.ts';
import { DataLive } from '../../../queries/data.ts';
import { OrgsLive } from '../../../queries/orgs.ts';
import { SecretsLive } from '../../../queries/secrets.ts';
import { SettingsLive } from '../../../queries/settings.ts';
import { AppRoute } from '../../../routes.ts';
import { Page } from '../../../ui/Page.ts';
import { Subbar } from '../../../ui/Subbar.ts';

const SettingsRoute = AppRoute.subset(['Settings']);

const LABEL: Readonly<Record<SettingsTab, string>> = {
  general: 'General',
  domains: 'Domains',
  access: 'Access',
  secrets: 'Secrets',
};

export const SettingsPage = Html.component({
  name: 'SettingsPage',
  props: Schema.Struct({ route: SettingsRoute }),
  model: Schema.Null,
  message: Schema.Never,
  queries: { summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) } },
})
  .make({
    init: () => null,
    update: ($) => $.model,
    head: ({ props }) => [Head.title(pageTitle(LABEL[props.route.search.tab ?? 'general'], props.route))],
    view: (h) => {
      const { route } = h.props;
      const { summary } = h.queries;
      const open = route.search.tab ?? 'general';
      // The navigation marks Secrets the same way where it lists these.
      const unset = AsyncResult.isSuccess(summary) && (summary.value.issues?.secrets ?? 0) > 0;
      return Page(h, {
        title: LABEL[open],
        subbar: Subbar(h, {
          label: 'Settings',
          tabs: (Object.keys(LABEL) as ReadonlyArray<SettingsTab>).map((tab) => ({
            label: LABEL[tab],
            href: settingsHref(route.params.app, hereOf(route), tab),
            current: tab === open,
            ...(tab === 'secrets' && unset
              ? { tone: 'warn' as const, note: 'a secret is missing on a stage' }
              : {}),
          })),
        }).class('subbar-folded'),
        body:
          open === 'secrets'
            ? Secrets(h, { key: 'secrets', props: { route } })
            : open === 'domains'
              ? Domains(h, { key: 'domains', props: { route } })
              : open === 'access'
                ? Access(h, { key: 'access', props: { route } })
                : General(h, { key: 'general', props: { route } }),
      });
    },
  })
  .pipe(Component.provide([DataLive, OrgsLive, SecretsLive, SettingsLive]));
