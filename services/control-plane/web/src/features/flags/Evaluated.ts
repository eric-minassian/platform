/**
 * Where a flag is evaluated on a stage's servers: the routes and jobs that did over the last week,
 * the ones that did most first. What a page evaluates in the browser is among its exposures only.
 */
import type { UsesResponse } from '@ericminassian/platform-core';
import type { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { AsyncResult } from 'effect/reactivity';
import type { Html } from 'effect/ui/html';
import { type ApiFailure, failureOf } from '#domain/errors';
import { nodeWords } from '#domain/nodes';
import { type Here, nodeHref } from '../../links.ts';
import { windowArgs } from '../../queries/window.ts';
import { UnreadCell } from '../../ui/ErrorState.ts';
import { TwoLines } from '../../ui/IndexTable.ts';
import { NodeName } from '../../ui/NodeName.ts';
import { SkeletonText } from '../../ui/parts.ts';

/** A week, so a job that runs once in it is there. */
const WEEK = windowArgs({ range: '7d' }, 0);

/** The read both draw from: `GetUses` of the stage's last week. */
export const evaluationsOf = (app: AppName, stage: StageName) => ({ app, stage, window: WEEK });

type Uses = AsyncResult.AsyncResult<UsesResponse, ApiFailure>;

/** The nodes that evaluated it, as the answer has them: the most first. */
const evaluators = (uses: UsesResponse, flag: string): ReadonlyArray<string> =>
  uses.flags.filter((use) => use.flag === flag).map((use) => use.from);

const said = (id: string): string => {
  const { name, what } = nodeWords(id);
  return what === undefined ? name : `${name} ${what}`;
};

/** Why nothing is said to evaluate it: nothing did, or the SDK it runs doesn't count it. */
const noneOf = ({ sdk }: UsesResponse, stage: StageName) =>
  sdk.counts
    ? { words: 'Not on the server', title: `No route or job evaluated it on ${stage} in the last 7 days` }
    : { words: '—', title: `Counted from version ${sdk.min} of the SDK` };

/** A flag's cell in the list. */
export const EvaluatedCell = <M>(
  h: Html.H<M>,
  options: { readonly uses: Uses; readonly stage: StageName; readonly flag: string },
) => {
  const { uses, stage, flag } = options;
  if (!AsyncResult.isSuccess(uses))
    return failureOf(uses) === undefined
      ? SkeletonText(h, 'GET /api/search')
      : UnreadCell(h, `Couldn’t load what evaluates it on ${stage}`);
  const [first, ...rest] = evaluators(uses.value, flag);
  if (first === undefined) {
    const { words, title } = noneOf(uses.value, stage);
    return h.span.class('flag-none').attr('title', title).children(words);
  }
  const name = h.span.attr('title', said(first)).children(NodeName(h, first));
  return rest.length === 0
    ? name
    : TwoLines(h, name, h.span.attr('title', rest.map(said).join(', ')).children(`and ${rest.length} more`));
};

/** The most of them a flag's page names in its header. */
const NAMED = 3;

/** The same on its own page, each a way to what evaluates it. */
export const EvaluatedIn = <M>(
  h: Html.H<M>,
  options: {
    readonly uses: Uses;
    readonly app: AppName;
    readonly here: Here;
    readonly stage: StageName;
    readonly flag: string;
  },
) => {
  const { uses, app, here, stage, flag } = options;
  if (!AsyncResult.isSuccess(uses))
    return failureOf(uses) === undefined
      ? undefined
      : h.span.children('Evaluated in ', UnreadCell(h, `Couldn’t load what evaluates it on ${stage}`));
  const nodes = evaluators(uses.value, flag);
  if (nodes.length === 0) {
    const { title } = noneOf(uses.value, stage);
    return uses.value.sdk.counts ? h.span.attr('title', title).children('Not evaluated on the server') : null;
  }
  const rest = nodes.slice(NAMED);
  return h.span.children(
    'Evaluated in ',
    nodes.slice(0, NAMED).map((id, i, named) => {
      const { name, what } = nodeWords(id);
      return h.span.key(id).children(
        i === 0 ? '' : i === named.length - 1 && rest.length === 0 ? ' and ' : ', ',
        h.a
          .class('link mono')
          .attrs({ href: nodeHref(app, here, id), 'data-plain': '' })
          .children(name),
        what === undefined ? '' : ` ${what}`,
      );
    }),
    rest.length === 0
      ? null
      : h.span.attr('title', rest.map(said).join(', ')).children(` and ${rest.length} more`),
  );
};
