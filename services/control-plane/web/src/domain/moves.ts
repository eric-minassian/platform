/** What moving an app to another org changes, and for whom. */
import type { OrgRecord, PlatformMember } from '@ericminassian/platform-core';

export interface MoveSummary {
  /** The target org's members who don't manage the app yet. */
  readonly gain: ReadonlyArray<string>;
  /** The current org's members who stop managing it (platform admins keep every app). */
  readonly lose: ReadonlyArray<string>;
  /** The current org's members who stop being its members but keep it as admins. */
  readonly keptByAdmins: ReadonlyArray<string>;
  /**
   * CI's deploys from the repository stop being accepted: its owner isn't a platform member, and
   * is the GitHub account only the org it leaves links.
   */
  readonly ciStops: boolean;
  /** The repository's owner, lowercased. */
  readonly owner: string | undefined;
}

/** Who a move of the app (deployed from `repo`) from one org to another changes things for. */
export function moveSummary(
  repo: string,
  from: Pick<OrgRecord, 'members' | 'github'>,
  to: Pick<OrgRecord, 'members' | 'github'>,
  platform: ReadonlyArray<PlatformMember> | undefined,
): MoveSummary {
  const admins = new Set(platform?.filter((m) => m.role === 'admin').map((m) => m.github));
  const before = new Set(from.members.map((m) => m.github));
  const after = new Set(to.members.map((m) => m.github));
  const gain = [...after].filter((g) => !before.has(g));
  const lose = [...before].filter((g) => !after.has(g) && !admins.has(g));
  const keptByAdmins = [...before].filter((g) => !after.has(g) && admins.has(g));
  const owner = repo.split('/')[0]?.toLowerCase();
  // Until the platform's members are read, assume the owner is one: no warning rather than a wrong one.
  const isMember = platform?.some((m) => m.github.toLowerCase() === owner) ?? true;
  const ciStops = !isMember && from.github?.toLowerCase() === owner && to.github?.toLowerCase() !== owner;
  return { gain, lose, keptByAdmins, ciStops, owner };
}
