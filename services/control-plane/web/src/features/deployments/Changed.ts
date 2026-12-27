/**
 * What a deployment changed, thing by thing: what its config added, changed and removed, and the
 * routes whose 5xx or p95 moved once it was live. Each opens where it is now.
 */
import type { DeploymentImpact, DeploymentRecord, ManifestChange } from '@ericminassian/platform-core';
import type { AppName } from '@ericminassian/platform-core/platform-api';
import type { Html } from 'effect/ui/html';
import { CHANGE_WORD, changeValue } from '#domain/config-changes';
import { impactFigures, routeImpacts } from '#domain/impact';
import { flagHref, type Here, mapHref, settingsHref } from '../../links.ts';
import { Icon } from '../../ui/Icon.ts';
import { Section } from '../../ui/parts.ts';

/** Where a changed thing is now: its place on the map, its flag's page, the app's secrets. */
const hrefOf = (app: AppName, here: Here, change: ManifestChange): string | undefined => {
  if (change.change === 'removed') return undefined;
  switch (change.what) {
    case 'flag':
      return flagHref(app, here, change.name);
    case 'secret':
      return settingsHref(app, here, 'secrets');
    case 'env':
    case 'setting':
      return undefined;
    case 'channel':
    case 'cron':
    case 'event':
    case 'queue':
    case 'store':
    default:
      return mapHref(app, here, { item: `${change.what}:${change.name}` });
  }
};

/** What the config says a thing is for, else its value. */
const noteOf = (d: DeploymentRecord, change: ManifestChange): string | undefined =>
  (change.what === 'flag' ? d.manifest?.flags[change.name]?.description : undefined) ??
  (change.what === 'secret' ? d.manifest?.secretDescriptions?.[change.name] : undefined) ??
  changeValue(change);

/** The section's name. */
export const CHANGED = 'What changed on the map';

export const Changed = <M>(
  h: Html.H<M>,
  options: {
    readonly app: AppName;
    readonly here: Here;
    readonly deployment: DeploymentRecord;
    readonly impact: DeploymentImpact | undefined;
  },
) => {
  const { app, here, deployment: d, impact } = options;
  const { changes } = d;
  if (changes === undefined) return null;
  const rows = [
    ...changes.map((change) => ({
      key: `${change.what}:${change.name}`,
      word: CHANGE_WORD[change.change],
      kind: change.what as string,
      name: change.name,
      note: noteOf(d, change),
      href: hrefOf(app, here, change),
    })),
    ...(impact === undefined ? [] : routeImpacts(impact)).map((route) => ({
      key: `route:${route.name}`,
      word: route.bad ? 'Worse' : 'Better',
      kind: 'route',
      name: route.name,
      note: route.text,
      href: mapHref(app, here, { item: `route:${route.name}` }),
    })),
  ];
  return Section(h, {
    title: CHANGED,
    note:
      changes.length === 0
        ? h.span.children('code only · ', h.span.class('mono').children('plat.config.ts'), ' unchanged')
        : changes.length === 1
          ? '1 config change'
          : `${changes.length} config changes`,
    children: [
      rows.length === 0
        ? h.p
            .class('t-secondary')
            .children(
              impact === undefined || impact.before === null || impactFigures(impact) === undefined
                ? 'Nothing was declared or removed.'
                : 'No route’s 5xx or p95 moved, and nothing was declared or removed.',
            )
        : h.ul.class('changed').children(
            rows.map((row) => {
              const cells = [
                h.span.class('changed-word').children(row.word),
                h.span.class('changed-kind').children(row.kind),
                h.span.class('changed-name mono').children(row.name),
                h.span
                  .class('changed-note')
                  .attr('title', row.note)
                  .children(row.note ?? ''),
                row.href === undefined ? null : Icon(h, 'arrow-right', 's'),
              ];
              return h.li
                .key(row.key)
                .children(
                  row.href === undefined
                    ? h.div.class('changed-row').children(cells)
                    : h.a.class('changed-row').attr('href', row.href).children(cells),
                );
            }),
          ),
    ],
  });
};
