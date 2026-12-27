/**
 * An issue in words: what kind it is, its title as a sentence (an unset
 * secret's own title is only its name), and what its count counts.
 */
import {
  type AppSummary,
  type Issue,
  type IssueKind,
  type IssueResolution,
  PROD_STAGE,
} from '@ericminassian/platform-core';
import { absurd } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import type { IconName } from '#ui/icons';
import { counted, fmtNum, type Tone } from './format.ts';

interface KindWords {
  readonly label: string;
  /** Several, as the filter lists them. */
  readonly many: string;
  readonly icon: IconName;
  readonly counts: readonly [one: string, many: string];
}

export const ISSUE_KINDS: Readonly<Record<IssueKind, KindWords>> = {
  alert: { label: 'Alert', many: 'Alerts firing', icon: 'siren', counts: ['time', 'times'] },
  error: { label: 'Error', many: 'Errors', icon: 'bug', counts: ['event', 'events'] },
  dead: {
    label: 'Dead letter',
    many: 'Dead letters',
    icon: 'inbox',
    counts: ['dead letter', 'dead letters'],
  },
  secret: { label: 'Unset secret', many: 'Unset secrets', icon: 'key-round', counts: ['use', 'uses'] },
  down: { label: 'Down', many: 'Stages down', icon: 'circle-x', counts: ['check', 'checks'] },
};

/** One stage's issue among an app's, as its list has it: what a page about it can say before its own read. */
export const issueListed = (
  issues: AsyncResult.AsyncResult<{ readonly issues: ReadonlyArray<Issue> }, unknown>,
  id: string,
  stage: string,
): Issue | undefined =>
  AsyncResult.isSuccess(issues)
    ? issues.value.issues.find((issue) => issue.id === id && issue.stage === stage)
    : undefined;

export const issueTitle = (issue: Issue): string => {
  switch (issue.kind) {
    case 'secret':
      return `${issue.title} isn’t set on ${issue.stage}`;
    case 'dead':
      return `${issue.count === undefined || issue.count === 1 ? 'Dead letter' : 'Dead letters'} on ${issue.title}`;
    case 'down':
      return `${issue.title} is down`;
    case 'alert':
    case 'error':
      return issue.title;
    default:
      return absurd<never>(issue.kind);
  }
};

/** How it stands: a firing one in red, the rest without a colour of their own. */
export const issueStatus = (issue: Issue): { readonly tone: Tone; readonly text: string } => {
  switch (issue.status) {
    case 'firing':
      return { tone: 'bad', text: 'Firing' };
    case 'muted':
      return { tone: 'muted', text: 'Muted' };
    case 'resolved':
      return { tone: 'ok', text: 'Resolved' };
    case 'open':
      return { tone: 'warn', text: 'Open' };
    default:
      return absurd<never>(issue.status);
  }
};

/** What its count counts, agreeing with it: "events", "dead letter", a rule's own "failed runs". */
export const countNoun = (issue: Issue): string => {
  const [one, many] = ISSUE_KINDS[issue.kind].counts;
  return issue.noun ?? (issue.count === 1 ? one : many);
};

/** "63 events", or undefined when it isn't something that's counted. */
export const countWords = (issue: Issue): string | undefined =>
  issue.count === undefined ? undefined : `${fmtNum(issue.count)} ${countNoun(issue)}`;

const HOW: Readonly<Record<IssueResolution['how'], string>> = {
  resolved: 'Resolved',
  recovered: 'Recovered',
  redriven: 'Redriven',
  discarded: 'Discarded',
  set: 'Set',
};

/** How a resolved one closed: "Resolved by demo", "Recovered". Undefined when that isn't kept. */
export const howResolved = (issue: Issue): string | undefined =>
  issue.resolved === undefined
    ? undefined
    : `${HOW[issue.resolved.how]}${issue.resolved.by === undefined ? '' : ` by ${issue.resolved.by}`}`;

/** Where it is, as a node: an unset secret and a stage that's down are the server's. */
export const issueWhere = (issue: Issue): string | undefined =>
  issue.where ?? (issue.kind === 'secret' || issue.kind === 'down' ? 'route' : undefined);

/** A span in a sentence: "23 minutes", "2 hours", "3 days". */
export const spanWords = (ms: number): string => {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return 'less than a minute';
  if (minutes < 90) return counted(minutes, 'minute');
  const hours = Math.round(minutes / 60);
  return hours < 48 ? counted(hours, 'hour') : counted(Math.round(hours / 24), 'day');
};

/** What an issue's id says it is, before it's read: `err:<fingerprint>`, `alert:<rule>`, `down`. */
export const kindOfId = (id: string): IssueKind => {
  const [prefix] = id.split(':');
  switch (prefix) {
    case 'alert':
    case 'dead':
    case 'secret':
    case 'down':
      return prefix;
    case undefined:
    default:
      return 'error';
  }
};

/** What needs attention: how many issues are open, and whether an alert is firing. */
export interface Attention {
  readonly open: number;
  readonly firing: boolean;
}

/**
 * An app's, as a stage's pages count it: production's has every stage's, as its Issues does; a preview's its
 * own.
 */
export const attentionOn = ({ issues }: AppSummary, stage: string): Attention | undefined => {
  if (issues === undefined) return undefined;
  const { open, firing } =
    stage === PROD_STAGE || issues.stages === undefined
      ? issues
      : (issues.stages[stage] ?? { open: 0, firing: 0 });
  return { open, firing: firing > 0 };
};
