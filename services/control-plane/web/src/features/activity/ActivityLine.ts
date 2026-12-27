/**
 * One change as a line: who, what they did and to what, then what it came to
 * (a deployment's message, what a flag was at before). The Activity page's rows
 * and every item's own activity draw it, so a change reads the same wherever
 * it's listed.
 */
import type { ActivityEvent } from '@ericminassian/platform-core';
import type { AppName } from '@ericminassian/platform-core/platform-api';
import type { Html } from 'effect/ui/html';
import { activityIcon, activityWords, type Said } from '#domain/activity';
import {
  channelHref,
  collectionHref,
  deploymentHref,
  flagHref,
  type Here,
  issueHref,
  jobHref,
  pageHref,
  rulesHref,
  settingsHref,
  storeHref,
  traceHref,
} from '../../links.ts';
import { Icon } from '../../ui/Icon.ts';

const phrase = <M>(h: Html.H<M>, parts: ReadonlyArray<Said>) =>
  parts
    .filter((part) => part !== '')
    .map((part, i) =>
      typeof part === 'string'
        ? h.span.key(String(i)).children(part)
        : h.span.key(String(i)).class('mono').children(part.id),
    );

/** The line itself: `demo set new-ranking to 50% on prod · was 25%`. */
export const ActivityLine = <M>(h: Html.H<M>, event: ActivityEvent) => {
  const { who, did, detail } = activityWords(event);
  return h.span
    .class('activity-text')
    .children(
      h.span.class('activity-line').children(h.b.class('activity-who').children(who), ' ', phrase(h, did)),
      detail === undefined ? null : h.span.class('activity-detail').children(phrase(h, detail)),
    );
};

/** The line on a list of its own, linked to where the change can be read in full, with when it was made. */
export const ActivityRow = <M>(
  h: Html.H<M>,
  event: ActivityEvent,
  options: {
    readonly href: string;
    /** Its age, and the moment itself for the tip. */
    readonly ago: (ts: string) => string;
    readonly when: (ts: string) => string;
    readonly icon?: boolean | undefined;
  },
) =>
  h.li
    .key(event.id)
    .class('activity-row')
    .children(
      h.a
        .class('activity-main')
        .attr('href', options.href)
        .children(
          options.icon ? Icon(h, activityIcon(event), 's') : null,
          ActivityLine(h, event),
          h.time
            .class('activity-ago tabular')
            .attrs({ datetime: event.ts, title: options.when(event.ts) })
            .children(options.ago(event.ts)),
        ),
    );

/** Where the thing it changed is, and what the link there says; undefined when it has no page. */
export const activityLink = (
  app: AppName,
  here: Here,
  event: ActivityEvent,
): { readonly href: string; readonly label: string } | undefined => {
  const at: Here = event.stage === undefined ? here : { ...here, stage: event.stage as Here['stage'] };
  const { target } = event;
  // The run it started, for a job run by hand.
  if (event.trace !== undefined)
    return { href: traceHref(app, at, event.trace, Date.parse(event.ts)), label: 'Open run' };
  if (event.deployment !== undefined)
    return { href: deploymentHref(app, at, event.deployment), label: 'Open deployment' };
  const [group] = event.kind.split('.');
  if (group === 'access') return { href: settingsHref(app, at, 'access'), label: 'Open access' };
  if (group === 'app') return { href: settingsHref(app, at), label: 'Open settings' };
  if (target === undefined) return undefined;
  switch (group) {
    case 'flag':
    case 'experiment':
      return { href: flagHref(app, at, target), label: 'Open flag' };
    case 'data': {
      const [collection = '', ...key] = target.split('/');
      // One document that's still there opens on it.
      const item = key.length === 0 || event.kind === 'data.delete' ? {} : { item: key.join('/') };
      return { href: collectionHref(app, at, collection, item), label: 'Open in Database' };
    }
    case 'storage':
      return { href: storeHref(app, at, target.split('/')[0]!), label: 'Open in Storage' };
    case 'job':
    case 'dead':
      return {
        href: jobHref(app, at, event.kind === 'job.invoke' ? 'invoke' : 'queue', target),
        label: 'Open job',
      };
    case 'cron':
      return { href: jobHref(app, at, 'cron', target), label: 'Open job' };
    case 'realtime':
      return { href: channelHref(app, at, target), label: 'Open channel' };
    case 'email':
      return { href: pageHref(app, 'Email', at), label: 'Open Email' };
    case 'alert':
      return { href: rulesHref(app, at), label: 'Open alert rules' };
    case 'issue':
      return { href: issueHref(app, at, target), label: 'Open issue' };
    case 'secret':
      return { href: settingsHref(app, at, 'secrets'), label: 'Open secrets' };
    case undefined:
    default:
      return undefined;
  }
};
