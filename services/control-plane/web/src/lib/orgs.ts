/** What the console reads of an org about the viewer: their role there, and what that lets them do. */
import { type MeResponse, type OrgRecord, personalOrgName } from '@ericminassian/platform-core';
import { relTime } from '../format.ts';

/** GitHub logins are case-insensitive, as the server compares them. */
export const sameLogin = (a: string, b: string | undefined): boolean => a.toLowerCase() === b?.toLowerCase();

/** Whether `github` is one of the org's members. */
export const isOrgMember = (org: Pick<OrgRecord, 'members'>, github: string): boolean =>
  org.members.some((m) => sameLogin(m.github, github));

/** Owners manage their org; admins manage every org. */
export const managesOrg = (org: Pick<OrgRecord, 'members'>, me: MeResponse): boolean =>
  me.role === 'admin' || org.members.some((m) => sameLogin(m.github, me.github) && m.role === 'owner');

/** Your role in an org, in words: an admin outside it manages it all the same. */
export function roleLabel(org: Pick<OrgRecord, 'members'>, me: MeResponse | undefined): string | undefined {
  const role = org.members.find((m) => sameLogin(m.github, me?.github))?.role;
  if (role) return role === 'owner' ? 'Owner' : 'Member';
  return me?.role === 'admin' ? 'Admin' : undefined;
}

/**
 * What an org is, in a line: its description, else whose personal org it is
 * (where their apps go by default), else who made it and when.
 */
export function orgBlurb(
  org: Pick<OrgRecord, 'name' | 'description' | 'members' | 'createdBy' | 'createdAt'>,
) {
  if (org.description) return org.description;
  const holder = org.members.find((m) => personalOrgName(m.github) === org.name);
  if (holder) return `${holder.github}'s personal org`;
  return `Created by ${org.createdBy === 'platform' ? 'the platform' : org.createdBy}, ${relTime(org.createdAt)}`;
}
