/**
 * What an issue's page holds the room of its sections under while they're read (`ui/held.ts`): the
 * issue, and for one never opened here the last of its kind.
 */
import type { IssueKind } from '@ericminassian/platform-core';
import type { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { sectionRoom, type UsualSection } from '../../ui/held.ts';

/**
 * The sections of one that's never been opened, nor any of its kind: a chart, a path, and a few lines each.
 */
const USUAL: Readonly<Record<IssueKind, ReadonlyArray<UsualSection>>> = {
  error: [
    { title: 'What', height: 216, phone: 214 },
    { title: 'Where', height: 92, phone: 252 },
    { title: 'Why', height: 244, phone: 360 },
    { title: 'Fix', height: 150, phone: 240 },
  ],
  alert: [
    { title: 'What', height: 182, phone: 182 },
    { title: 'Where', height: 100, phone: 252 },
    { title: 'Why', height: 270, phone: 420 },
    { title: 'Fix', height: 110, phone: 160 },
  ],
  dead: [
    { title: 'What', height: 122, phone: 122 },
    { title: 'Where', height: 100, phone: 252 },
    { title: 'Why', height: 272, phone: 346 },
    { title: 'Fix', height: 171, phone: 265 },
  ],
  secret: [
    { title: 'What', height: 142, phone: 214 },
    { title: 'Where', height: 84, phone: 160 },
    { title: 'Why', height: 84, phone: 122 },
    { title: 'Fix', height: 164, phone: 164 },
  ],
  down: [
    { title: 'What', height: 94, phone: 94 },
    { title: 'Where', height: 94, phone: 160 },
    { title: 'Why', height: 110, phone: 150 },
    { title: 'Fix', height: 100, phone: 140 },
  ],
};

export const issueRoom = (
  app: AppName,
  stage: StageName,
  issue: { readonly id: string; readonly kind: IssueKind },
) => ({ key: `issue:${app}/${stage}/${issue.id}`, like: `issue:${issue.kind}`, usual: USUAL[issue.kind] });

/** The room one of its sections keeps until everything in it is read. */
export const issuePart = (
  at: {
    readonly app: AppName;
    readonly stage: StageName;
    readonly issue: { readonly id: string; readonly kind: IssueKind };
  },
  title: string,
  reading: boolean,
) => {
  const { key, like, usual } = issueRoom(at.app, at.stage, at.issue);
  return sectionRoom(key, title, reading, like, usual);
};
